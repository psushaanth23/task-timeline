// Shared on-disk state store. This is the ONE commit path used by both the
// browser's PUT /api/state and the AI API (/api/ai/*), so every write — no matter
// who makes it — gets the identical safety net:
//   * rev bump + savedAt stamp
//   * a rotating, timestamped backup of the OUTGOING state (keep the last 100,
//     never pruning anything younger than 24h; a corrupt file is copied aside)
//   * state.prev.json (back-compat with older tooling)
//   * atomic tmp-file (fsynced) + rename, under a cross-process lockfile
//
// `dataDir` defaults to <root>/data; TIMELINE_DATA_DIR overrides it (testing).
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BACKUPS = 100;
// Backups younger than this are never pruned, even beyond the cap, so a burst of
// writes (or a restore + rev reset) can never eat the history that matters most.
export const MIN_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;

export function resolveDataDir(root) {
  const env = process.env.TIMELINE_DATA_DIR;
  return env && env.trim() ? path.resolve(env.trim()) : path.resolve(root, 'data');
}

// Rotating backups are named state-<iso>-rev<rev>.json (older builds used
// state-rev<rev>-<iso>.json; both are recognised). state-corrupt-*.json files
// (copies of an unparseable state.json) deliberately match NEITHER pattern, so
// they are never pruned.
const BACKUP_RE = /^(?:state-\d{4}-\d\d-\d\dT.+-rev\d+|state-rev\d+-.+)\.json$/;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms) => Atomics.wait(sleepCell, 0, 0, ms);

export function makeStore(dataDir, opts = {}) {
  const maxBackups = opts.maxBackups || MAX_BACKUPS;
  const lockTimeoutMs = typeof opts.lockTimeoutMs === 'number' ? opts.lockTimeoutMs : LOCK_TIMEOUT_MS;
  const minPruneAgeMs = typeof opts.minPruneAgeMs === 'number' ? opts.minPruneAgeMs : MIN_PRUNE_AGE_MS;
  const stateFile = path.join(dataDir, 'state.json');
  const assetsDir = path.join(dataDir, 'assets');
  const backupsDir = path.join(dataDir, 'backups');
  const lockFile = stateFile + '.lock';
  const isoStamp = () => new Date().toISOString().replace(/[:.]/g, '-');

  // Delete the OLDEST backups (by mtime — names are not a reliable order across
  // a restore/rev reset) beyond maxBackups, but never one younger than
  // minPruneAgeMs.
  const pruneBackups = () => {
    let names;
    try {
      names = fs.readdirSync(backupsDir).filter((f) => BACKUP_RE.test(f));
    } catch (err) {
      return;
    }
    if (names.length <= maxBackups) return;
    const files = [];
    for (const f of names) {
      try {
        files.push({ f, m: fs.statSync(path.join(backupsDir, f)).mtimeMs });
      } catch (err) {
        /* vanished */
      }
    }
    files.sort((a, b) => a.m - b.m || (a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
    const now = Date.now();
    for (const { f, m } of files.slice(0, Math.max(0, files.length - maxBackups))) {
      if (now - m < minPruneAgeMs) break; // sorted oldest-first: everything after is younger
      try {
        fs.unlinkSync(path.join(backupsDir, f));
      } catch (err) {
        /* best-effort */
      }
    }
  };

  // Lenient read: null when the file is missing OR unparseable. Only for
  // callers that can safely treat "unreadable" as "absent" (none write with it).
  const readState = () => {
    if (!fs.existsSync(stateFile)) return null;
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (err) {
      return null;
    }
  };

  // Strict read for callers that must never overwrite what they cannot read:
  // returns null if the file is missing, THROWS (code STATE_CORRUPT) if it exists
  // but is not valid JSON.
  const readStateStrict = () => {
    if (!fs.existsSync(stateFile)) return null;
    const raw = fs.readFileSync(stateFile, 'utf8');
    try {
      return JSON.parse(raw);
    } catch (err) {
      const e = new Error('state.json exists but is not valid JSON: ' + err.message);
      e.code = 'STATE_CORRUPT';
      throw e;
    }
  };

  // Cross-process mutex around read -> check -> commit (O_EXCL lockfile). Within
  // one Node process the sync read-modify-write is already atomic; this protects
  // against a second server/process (e.g. dev + preview) on the same data dir.
  // A lock older than LOCK_STALE_MS is presumed orphaned and stolen.
  let held = false;
  const withLock = (fn) => {
    if (held) return fn();
    fs.mkdirSync(dataDir, { recursive: true });
    const t0 = Date.now();
    let fd;
    for (;;) {
      try {
        fd = fs.openSync(lockFile, 'wx');
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
            fs.unlinkSync(lockFile);
            continue;
          }
        } catch (e2) {
          continue; // lock vanished between open and stat: retry
        }
        if (Date.now() - t0 > lockTimeoutMs) {
          const e = new Error('state.json is locked by another writer; retry shortly.');
          e.code = 'STATE_LOCKED';
          throw e;
        }
        sleepMs(15);
      }
    }
    try {
      fs.writeSync(fd, process.pid + ' ' + Date.now());
    } catch (e) {
      /* informational only */
    }
    try {
      fs.closeSync(fd);
    } catch (e) {
      /* ignore */
    }
    held = true;
    try {
      return fn();
    } finally {
      held = false;
      try {
        fs.unlinkSync(lockFile);
      } catch (e) {
        /* ignore */
      }
    }
  };

  const fsyncDir = () => {
    try {
      const d = fs.openSync(dataDir, 'r');
      try {
        fs.fsyncSync(d);
      } finally {
        fs.closeSync(d);
      }
    } catch (e) {
      /* not supported everywhere (e.g. Windows); best-effort */
    }
  };

  // Synchronous on purpose: callers read, decide and commit with no await in
  // between (and inside withLock for other processes).
  // `cur` is the state just read from disk (or null), `parsed` the new state.
  // `extra.lastWriteId` overrides the stored lastWriteId (AI API); otherwise the
  // body's `writeId` (browser) becomes `lastWriteId`, or it is cleared.
  // Returns the object that was written (with the new rev).
  const commit = (cur, parsed, extra = {}) => {
    const curRev = cur && typeof cur.rev === 'number' ? cur.rev : 0;
    const next = { ...parsed, rev: curRev + 1, savedAt: Date.now() };
    delete next.baseRev;
    delete next.force;
    delete next.writeId;
    const wid = extra.lastWriteId != null ? extra.lastWriteId : parsed.writeId;
    if (typeof wid === 'string' && wid) next.lastWriteId = wid;
    else delete next.lastWriteId;
    fs.mkdirSync(dataDir, { recursive: true });
    // Rotating, timestamped backups of the OUTGOING state before we overwrite it.
    if (fs.existsSync(stateFile)) {
      if (cur) {
        try {
          fs.mkdirSync(backupsDir, { recursive: true });
          const name = 'state-' + isoStamp() + '-rev' + String(curRev).padStart(6, '0') + '.json';
          fs.copyFileSync(stateFile, path.join(backupsDir, name));
          // Keep state.prev.json too for backward-compat with any tooling.
          fs.copyFileSync(stateFile, path.join(dataDir, 'state.prev.json'));
          pruneBackups();
        } catch (err) {
          /* backup is best-effort */
        }
      } else {
        // The file on disk did not parse. Never overwrite it without keeping a
        // copy; if the copy fails we must NOT proceed (throws).
        fs.mkdirSync(backupsDir, { recursive: true });
        fs.copyFileSync(stateFile, path.join(backupsDir, 'state-corrupt-' + isoStamp() + '.json'));
      }
    }
    const tmp = stateFile + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(next, null, 2), null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, stateFile);
    fsyncDir();
    return next;
  };

  return { dataDir, stateFile, assetsDir, backupsDir, lockFile, readState, readStateStrict, commit, pruneBackups, withLock };
}
