// /api/state + /api/assets middleware (the browser's persistence API). Lives in
// its own module so it can be tested without Vite. All disk writes go through the
// shared store (server/stateStore.js): rev bump, rotating backups, fsynced atomic
// tmp+rename, cross-process lock.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Supported image types <-> file extensions for the asset endpoint.
const TYPE_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
};
const EXT_TO_TYPE = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

export const makeStateMiddleware = (store) => {
    const { assetsDir } = store;

    // "Would this incoming write lose data relative to what's on disk?" Used
    // only to gate a no-baseRev forced (beacon) write. Conservative: any drop
    // in task/todo/backlog count, or any task/todo flipping done→undone, counts
    // as a regression we refuse to force through blindly.
    const wouldRegress = (cur, next) => {
      const len = (x) => (Array.isArray(x) ? x.length : 0);
      if (len(next.tasks) < len(cur.tasks)) return true;
      if (len(next.todos) < len(cur.todos)) return true;
      if (len(next.backlog) < len(cur.backlog)) return true;
      const doneById = (arr) => {
        const m = new Map();
        (Array.isArray(arr) ? arr : []).forEach((t) => t && t.id != null && m.set(t.id, !!t.done));
        return m;
      };
      for (const key of ['tasks', 'todos']) {
        const before = doneById(cur[key]);
        const after = doneById(next[key]);
        for (const [id, wasDone] of before) {
          if (wasDone && after.has(id) && !after.get(id)) return true; // done -> undone
        }
      }
      return false;
    };

    return (req, res, next) => {
      const url = (req.url || '').split('?')[0];

      const sendJson = (status, obj) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(obj));
      };

      // --- Image asset store: bytes live on disk under data/assets/, keyed by
      // a content hash; only the short /api/assets/<hash>.<ext> URL is ever
      // stored in state.json (keeps state small + scalable). ---
      if (url === '/api/assets' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          try {
            const buf = Buffer.concat(chunks);
            if (!buf.length) {
              sendJson(400, { ok: false, error: 'Empty body' });
              return;
            }
            const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            const ext = TYPE_TO_EXT[ct];
            if (!ext) {
              sendJson(415, { ok: false, error: 'Unsupported content-type: ' + ct });
              return;
            }
            // 32 hex chars of sha256 → dedupes identical bytes, no collisions
            // in practice, and safe as a filename.
            const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
            const name = hash + '.' + ext;
            fs.mkdirSync(assetsDir, { recursive: true });
            const dest = path.join(assetsDir, name);
            if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
            sendJson(200, { url: '/api/assets/' + name });
          } catch (err) {
            sendJson(500, { ok: false, error: String(err && err.message ? err.message : err) });
          }
        });
        req.on('error', (err) => {
          sendJson(500, { ok: false, error: String(err && err.message ? err.message : err) });
        });
        return;
      }

      if (url.startsWith('/api/assets/') && req.method === 'GET') {
        const name = url.slice('/api/assets/'.length);
        // Only ever serve the exact hash.ext pattern we generate — this alone
        // rejects "..", slashes and any path traversal.
        if (!/^[a-f0-9]{16,64}\.[a-z0-9]+$/.test(name)) {
          sendJson(400, { ok: false, error: 'Bad asset name' });
          return;
        }
        const file = path.join(assetsDir, name);
        // Defense in depth: ensure the resolved path stays inside assetsDir.
        if (file !== path.join(assetsDir, path.basename(file)) || !file.startsWith(assetsDir + path.sep)) {
          sendJson(400, { ok: false, error: 'Bad asset path' });
          return;
        }
        if (!fs.existsSync(file)) {
          sendJson(404, { ok: false, error: 'Not found' });
          return;
        }
        const ext = name.split('.').pop();
        res.statusCode = 200;
        res.setHeader('Content-Type', EXT_TO_TYPE[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.end(fs.readFileSync(file));
        return;
      }

      if (url !== '/api/state') {
        next();
        return;
      }

      // Read what's on disk, with its revision. `rev` is a counter the file
      // carries; clients send back the rev they based their edit on so a
      // device holding a stale snapshot can't silently overwrite newer work.
      // STRICT read: a state.json that exists but does not parse is an ERROR
      // (500 STATE_CORRUPT), never "no state" — treating it as empty made GET
      // look like a fresh install and let the next PUT overwrite the file.
      const failJson = (err) => {
        if (err && err.code === 'STATE_CORRUPT') {
          sendJson(500, { ok: false, error: 'STATE_CORRUPT', detail: String(err.message) });
        } else if (err && err.code === 'STATE_LOCKED') {
          sendJson(503, { ok: false, error: 'STATE_LOCKED', detail: String(err.message) });
        } else {
          sendJson(500, { ok: false, error: String(err && err.message ? err.message : err) });
        }
      };

      if (req.method === 'GET') {
        try {
          const cur = store.readStateStrict();
          if (cur) {
            sendJson(200, { ...cur, rev: typeof cur.rev === 'number' ? cur.rev : 0 });
          } else {
            sendJson(200, { tasks: null, rev: 0 });
          }
        } catch (err) {
          failJson(err);
        }
        return;
      }

      if (req.method === 'PUT' || req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(body);
          } catch (err) {
            sendJson(400, { ok: false, error: 'Invalid JSON: ' + String(err && err.message ? err.message : err) });
            return;
          }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(400, { ok: false, error: 'Body must be a JSON object' });
            return;
          }
          try {
            // read -> check -> commit under the cross-process lock.
            const outcome = store.withLock(() => {
              const cur = store.readStateStrict(); // throws STATE_CORRUPT: never overwrite an unreadable file
              const curRev = cur && typeof cur.rev === 'number' ? cur.rev : 0;
              const baseRev = typeof parsed.baseRev === 'number' ? parsed.baseRev : null;
              // Compare-and-set: a write based on an older revision is ALWAYS
              // refused (`force` does not override a numeric baseRev) and the
              // current state comes back so the client can reconcile.
              if (cur && baseRev !== null && baseRev !== curRev) {
                return { status: 409, body: { ok: false, conflict: true, rev: curRev, state: { ...cur, rev: curRev } } };
              }
              // A forced write with NO baseRev is a last-gasp beacon from a tab
              // that never learned the current rev. Refuse one that would
              // REGRESS the data (fewer tasks, or a done→undone flip); there is
              // nothing to reconcile against, so keep what is on disk.
              if (cur && parsed.force && baseRev === null && wouldRegress(cur, parsed)) {
                return { status: 409, body: { ok: false, conflict: true, rev: curRev, state: { ...cur, rev: curRev }, refusedForce: true } };
              }
              // Shared commit path: rev bump + rotating backup of the outgoing
              // state + state.prev.json + fsynced atomic tmp/rename; the body's
              // writeId is stored as lastWriteId (see stateStore.js).
              const next = store.commit(cur, parsed);
              return { status: 200, body: { ok: true, rev: next.rev } };
            });
            sendJson(outcome.status, outcome.body);
          } catch (err) {
            failJson(err);
          }
        });
        req.on('error', (err) => {
          sendJson(500, { ok: false, error: String(err && err.message ? err.message : err) });
        });
        return;
      }

      // Unsupported method on /api/state.
      res.statusCode = 405;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Allow', 'GET, PUT, POST');
      res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    };
};
