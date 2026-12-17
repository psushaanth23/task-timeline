// Pure three-way merge of two divergent copies of the app state, so a client with
// unsynced local edits and a server that moved on (another device, or the AI API
// writing data/state.json directly) can be reconciled WITHOUT losing either side.
//
// Everything here works on the DISK-shaped blob ({ tasks, tracks, tags,
// deletedTracks, dividers, backlog, todos, view, origin, ... }; tasks carry an
// absolute `startMs`) and has no React / DOM / clock dependency, so it can be
// unit-tested with plain `node` (see test/merge.test.mjs).
//
//   mergeStates(base, local, server, opts) -> merged blob
//
//   base   the last state this client and the server agreed on (null = unknown)
//   local  what this client holds now (base + the user's unsynced edits)
//   server what the server holds now  (base + someone else's edits)
//
// Rules (record level, keyed by `id`):
//   - changed on one side only            -> that side's version
//   - added on either side                -> kept (added on both: field merge)
//   - changed on both sides               -> FIELD-level three-way merge; a field
//                                            both sides changed differently takes
//                                            the LOCAL value (set-like arrays such
//                                            as parentIds/tagIds are unioned, and
//                                            notes text keeps both writers' text)
//   - deleted locally, untouched on server-> deleted
//   - deleted locally, EDITED on server   -> DELETED (the user's explicit intent
//                                            wins; the server's edit was to a
//                                            record they threw away). The server
//                                            backups keep the old copy.
//                                            `keepOnLocalDelete` flips this to
//                                            "keep it" for callers whose `base`
//                                            may be stale (cold-boot recovery).
//   - deleted on server, edited locally   -> KEPT (local edit wins, nothing lost)
//   - deleted on server, untouched locally-> deleted
// A record the server newly CREATED is never dropped (it is not in `base`, so it
// can only look "added", never "deleted locally").
//
// Tasks reference their track by positional `lane` index, which is meaningless
// across two different tracks arrays, so tasks are merged by track ID and the
// lane is re-derived from the merged tracks.

import { MAX_TODO_DEPTH } from './todos.js';

export const RECORD_SLICES = ['tasks', 'todos', 'tracks', 'backlog', 'tags', 'dividers', 'deletedTracks'];
// Server-owned bookkeeping; never merged, never copied from the local side.
const META_KEYS = new Set(['rev', 'savedAt', 'baseRev', 'force', 'writeId']);
// Written by the server only (id of the last client write it applied): always
// taken from the server copy, never merged or sourced from the local side.
const SERVER_KEYS = ['lastWriteId'];

// Top-level keys the client does not model itself (written by another producer,
// e.g. `timezone`, or anything the AI API adds). They are carried through every
// load/merge/save so a whole-file PUT never silently drops them.
const KNOWN_KEYS = new Set([...RECORD_SLICES, 'origin', 'view', ...META_KEYS, ...SERVER_KEYS]);
export function extrasOf(blob) {
  const out = {};
  if (blob && typeof blob === 'object') {
    Object.keys(blob).forEach((k) => {
      if (!KNOWN_KEYS.has(k) && blob[k] !== undefined) out[k] = blob[k];
    });
  }
  return out;
}

export function stable(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  const keys = Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}
const eq = (a, b) => stable(a) === stable(b);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isPrimArr = (v) => Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object');

const keyOf = (rec) => (rec && rec.id != null ? String(rec.id) : 'j:' + stable(rec));

// ---- field-level conflict resolution --------------------------------------

function mergeText(b, l, s) {
  const base = typeof b === 'string' ? b : '';
  if (l.startsWith(base) && s.startsWith(base)) {
    // Both only appended to the common text: keep both appendices.
    const addL = l.slice(base.length);
    const addS = s.slice(base.length);
    if (!addS || addL.includes(addS)) return l;
    if (!addL || addS.includes(addL)) return s;
    return l + (addL.endsWith('\n') || addS.startsWith('\n') ? '' : '\n') + addS;
  }
  if (l.includes(s)) return l;
  if (s.includes(l)) return s;
  // Genuinely divergent rewrites: local wins, but the other writer's text is
  // appended (clearly marked) instead of silently discarded.
  return l + '\n\n---\n_Also edited elsewhere at the same time:_\n\n' + s;
}

// Three-way merge of one notes string: `start` is the text an editor opened
// with, `draft` what the user typed, `current` what the record holds now.
export function mergeNotes(start, draft, current) {
  if (draft === current) return draft;
  if (draft === start) return current; // user changed nothing
  if (current === start) return draft; // nobody else changed it
  return mergeText(start, draft, current);
}

function resolveConflict(key, b, l, s) {
  if (key === 'notes' && typeof l === 'string' && typeof s === 'string') return mergeText(b, l, s);
  if (isPrimArr(l) && isPrimArr(s) && (b === undefined || isPrimArr(b))) {
    // Set semantics (parentIds, tagIds): (base + adds) - removals, local order first.
    const B = new Set(b || []);
    const L = new Set(l);
    const S = new Set(s);
    // Local order first, minus anything the server removed; then server additions.
    const out = l.filter((x) => !(B.has(x) && !S.has(x)));
    s.forEach((x) => {
      if (!B.has(x) && !L.has(x) && !out.includes(x)) out.push(x);
    });
    return out;
  }
  return l; // same field changed differently on both sides: local user edit wins
}

// Field-level three-way merge of one record (plain object). Any of b/l/s may be
// undefined/{}-like (record absent on that side).
function mergeRecord(b, l, s) {
  const B = b || {};
  const L = l || {};
  const S = s || {};
  const out = {};
  const keys = new Set([...Object.keys(B), ...Object.keys(L), ...Object.keys(S)]);
  for (const k of keys) {
    if (META_KEYS.has(k)) continue;
    const bv = B[k];
    const lv = L[k];
    const sv = S[k];
    let v;
    if (eq(lv, sv)) v = lv;
    else if (eq(lv, bv)) v = sv; // local didn't touch it
    else if (eq(sv, bv)) v = lv; // server didn't touch it
    else v = resolveConflict(k, bv, lv, sv);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// ---- list merge (keyed by id) ---------------------------------------------

function indexList(list) {
  const m = new Map();
  const order = [];
  (Array.isArray(list) ? list : []).forEach((rec) => {
    const k = keyOf(rec);
    if (!m.has(k)) order.push(k);
    m.set(k, rec);
  });
  return { m, order };
}

const sameSeq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export function mergeList(baseList, localList, serverList, opts = {}) {
  const B = indexList(baseList);
  const L = indexList(localList);
  const S = indexList(serverList);
  const survivors = new Map();

  const all = new Set([...B.order, ...L.order, ...S.order]);
  for (const k of all) {
    const b = B.m.get(k);
    const l = L.m.get(k);
    const s = S.m.get(k);
    const inB = B.m.has(k);
    const inL = L.m.has(k);
    const inS = S.m.has(k);
    let rec;
    if (!inB) {
      rec = inL && inS ? mergeRecord(undefined, l, s) : inL ? l : s;
    } else if (inL && inS) {
      rec = eq(l, s) ? l : mergeRecord(b, l, s);
    } else if (inL) {
      // Gone from the server: drop it only if the user didn't touch it.
      rec = eq(l, b) ? undefined : l;
    } else if (inS) {
      // Deleted locally: the delete wins unless the caller says our base is unsafe.
      rec = opts.keepOnLocalDelete ? s : undefined;
    }
    if (rec !== undefined) survivors.set(k, rec);
  }

  // Order: take the order of whichever side reordered (local preferred), then
  // slot the other side's records in after their predecessor.
  const restrict = (order, set) => order.filter((k) => set.has(k));
  const localMoved = !sameSeq(restrict(L.order, B.m), restrict(B.order, L.m));
  const serverMoved = !sameSeq(restrict(S.order, B.m), restrict(B.order, S.m));
  const useServer = serverMoved && !localMoved;
  const primary = useServer ? S.order : L.order;
  const secondary = useServer ? L.order : S.order;

  const result = primary.filter((k) => survivors.has(k));
  const inResult = new Set(result);
  const place = (order) => {
    order.forEach((k, i) => {
      if (!survivors.has(k) || inResult.has(k)) return;
      // New record at the tail of its own list (the usual "appended" case) goes to
      // the end; otherwise it follows its closest predecessor that is already in.
      const hasLater = order.slice(i + 1).some((x) => inResult.has(x));
      let at = hasLater ? 0 : result.length;
      for (let j = i - 1; hasLater && j >= 0; j--) {
        const idx = result.indexOf(order[j]);
        if (idx >= 0) {
          at = idx + 1;
          break;
        }
      }
      result.splice(at, 0, k);
      inResult.add(k);
    });
  };
  place(secondary);
  // Records that exist only in base-order terms can't appear here; anything left
  // (shouldn't happen) is appended so nothing is dropped.
  for (const k of survivors.keys()) if (!inResult.has(k)) result.push(k);
  return result.map((k) => survivors.get(k));
}

// ---- tasks <-> track ids ----------------------------------------------------

// Replace positional `lane` with a stable `_track` id so tasks can be diffed
// across tracks arrays; drop the redundant minute `start` when the absolute
// `startMs` is present (the two are one fact and would otherwise conflict).
function prepTasks(tasks, tracks) {
  return (Array.isArray(tasks) ? tasks : []).map((t) => {
    const { lane, ...rest } = t;
    const out = { ...rest };
    if (typeof out.startMs === 'number') delete out.start;
    const tr = Array.isArray(tracks) ? tracks[lane] : null;
    if (tr && tr.id != null) out._track = tr.id;
    else out._lane = lane;
    return out;
  });
}

function finishTasks(tasks, tracks) {
  const idx = new Map(tracks.map((t, i) => [t.id, i]));
  const orphans = [];
  const out = [];
  tasks.forEach((t) => {
    const { _track, _lane, ...rest } = t;
    if (_track != null) {
      if (idx.has(_track)) out.push({ ...rest, lane: idx.get(_track) });
      else orphans.push({ task: rest, track: _track });
    } else {
      out.push({ ...rest, lane: _lane });
    }
  });
  return { tasks: out, orphans };
}

// ---- to-do tree repair ----------------------------------------------------

// Two sides can each re-parent so the union is a cycle (A under B and B under A),
// which would make both vanish from the tree view. Break exactly ONE edge per
// cycle (the member latest in list order becomes a root; its descendants stay
// attached to it), then clamp depth to MAX_TODO_DEPTH by hoisting too-deep nodes
// under their ancestor at the cap. Dangling parents are nulled too.
function repairTodoTree(todos) {
  const byId = new Map(todos.map((t) => [t.id, t]));
  const order = new Map(todos.map((t, i) => [t.id, i]));
  const parent = new Map();
  todos.forEach((t) =>
    parent.set(t.id, t.parentId != null && byId.has(t.parentId) && t.parentId !== t.id ? t.parentId : null),
  );
  const done = new Set();
  for (const t of todos) {
    if (done.has(t.id)) continue;
    const path = [];
    const onPath = new Map();
    let cur = t.id;
    while (cur != null && !done.has(cur)) {
      if (onPath.has(cur)) {
        const cyc = path.slice(onPath.get(cur));
        parent.set(cyc.reduce((a, b) => (order.get(b) > order.get(a) ? b : a)), null);
        break;
      }
      onPath.set(cur, path.length);
      path.push(cur);
      cur = parent.get(cur);
    }
    path.forEach((id) => done.add(id));
  }
  const kids = new Map();
  todos.forEach((t) => {
    const p = parent.get(t.id);
    if (p != null) {
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(t.id);
    }
  });
  const walk = (path) => {
    for (const c of kids.get(path[path.length - 1]) || []) {
      let childPath;
      if (path.length > MAX_TODO_DEPTH) {
        parent.set(c, path[MAX_TODO_DEPTH - 1]);
        childPath = [...path.slice(0, MAX_TODO_DEPTH), c];
      } else childPath = [...path, c];
      walk(childPath);
    }
  };
  todos.forEach((t) => {
    if (parent.get(t.id) == null) walk([t.id]);
  });
  return todos.map((t) => (parent.get(t.id) === (t.parentId == null ? null : t.parentId) ? t : { ...t, parentId: parent.get(t.id) }));
}

// ---- records that moved between slices ------------------------------------

// A task can be moved tasks <-> backlog <-> an archived track (same id, new
// slice). The per-slice merges see that as "deleted here / added there", which
// can leave two copies, or drop an edit the other side made to the old copy.
// Settle each such id: keep ONE copy in the slice the moving side chose
// (local wins when both moved it), and three-way merge the other copy's field
// edits into it.
const MOVE_SLICES = ['tasks', 'backlog', 'deletedTracks'];

function locate(blob) {
  const m = new Map();
  const put = (id, kind, rec) => {
    if (id != null && !m.has(id)) m.set(id, { kind, rec });
  };
  const arr = (k) => (Array.isArray(blob && blob[k]) ? blob[k] : []);
  arr('tasks').forEach((r) => r && put(r.id, 'tasks', r));
  arr('backlog').forEach((r) => r && put(r.id, 'backlog', r));
  arr('deletedTracks').forEach((d) => d && (d.tasks || []).forEach((r) => r && put(r.id, 'deletedTracks', r)));
  return m;
}

const plainRec = (r) => {
  if (!r) return undefined;
  const { lane, _lane, _track, ...rest } = r;
  if (typeof rest.startMs === 'number') delete rest.start;
  return rest;
};

function reconcileMoves(B, L, S, merged) {
  const lb = locate(B);
  const ll = locate(L);
  const ls = locate(S);
  const lm = locate(merged);
  // Every occurrence in the merged result, to find duplicates.
  const count = new Map();
  const bump = (r) => r && r.id != null && count.set(r.id, (count.get(r.id) || 0) + 1);
  merged.tasks.forEach(bump);
  merged.backlog.forEach(bump);
  merged.deletedTracks.forEach((d) => (d.tasks || []).forEach(bump));

  const fix = new Map(); // id -> { kind, rec }
  for (const [id, cur] of lm) {
    const b0 = lb.get(id);
    const l0 = ll.get(id);
    const s0 = ls.get(id);
    const movedL = b0 && l0 && l0.kind !== b0.kind;
    const movedS = b0 && s0 && s0.kind !== b0.kind;
    if (!(count.get(id) > 1) && !movedL && !movedS) continue;
    let kind = cur.kind;
    if (movedL) kind = l0.kind;
    else if (movedS) kind = s0.kind;
    else if (l0 && s0 && l0.kind !== s0.kind) kind = l0.kind; // both added it, in different slices
    // The copy to keep: the one now sitting in the chosen slice.
    const pool = [];
    const gather = (r, k) => r && r.id === id && pool.push({ kind: k, rec: r });
    merged.tasks.forEach((r) => gather(r, 'tasks'));
    merged.backlog.forEach((r) => gather(r, 'backlog'));
    merged.deletedTracks.forEach((d) => (d.tasks || []).forEach((r) => gather(r, 'deletedTracks')));
    const keep = pool.find((p) => p.kind === kind) || pool[0];
    let rec = plainRec(keep.rec);
    // Field edits made to the copy in a slice we are NOT keeping.
    const baseRec = plainRec(b0 && b0.rec);
    for (const side of [l0, s0]) {
      if (!side || side.kind === keep.kind) continue;
      const other = plainRec(side.rec);
      if (!eq(other, baseRec)) rec = mergeRecord(baseRec, rec, other);
    }
    for (const p of pool) {
      if (p === keep) continue;
      const other = plainRec(p.rec);
      if (!eq(other, rec)) rec = mergeRecord(baseRec, rec, other);
    }
    if (keep.rec.lane !== undefined) rec.lane = keep.rec.lane;
    fix.set(id, { kind: keep.kind, rec });
  }
  if (!fix.size) return merged;

  const place = (r, k) => (fix.has(r.id) && fix.get(r.id).kind === k ? fix.get(r.id).rec : r);
  const used = new Set();
  const keepOnce = (r, k) => {
    if (!r || !fix.has(r.id)) return true;
    const f = fix.get(r.id);
    if (f.kind !== k || used.has(r.id)) return false;
    used.add(r.id);
    return true;
  };
  return {
    tasks: merged.tasks.filter((r) => keepOnce(r, 'tasks')).map((r) => place(r, 'tasks')),
    backlog: merged.backlog.filter((r) => keepOnce(r, 'backlog')).map((r) => place(r, 'backlog')),
    deletedTracks: merged.deletedTracks.map((d) => ({
      ...d,
      tasks: (d.tasks || []).filter((r) => keepOnce(r, 'deletedTracks')).map((r) => place(r, 'deletedTracks')),
    })),
  };
}

// ---- top level ------------------------------------------------------------

export function mergeStates(base, local, server, opts = {}) {
  const b = base || {};
  const l = local || {};
  const s = server || {};
  const out = {};

  // Non-record top-level keys (view prefs, origin, ...): field-level 3-way. A key
  // the local blob doesn't carry at all (e.g. the localStorage cache has no
  // `view`) is not a local edit, so the server's value stands.
  const rest = (blob) => {
    const r = {};
    Object.keys(blob).forEach((k) => {
      if (!RECORD_SLICES.includes(k) && !META_KEYS.has(k) && !SERVER_KEYS.includes(k)) r[k] = blob[k];
    });
    return r;
  };
  const lRest = rest(l);
  const sRest = rest(s);
  Object.keys(sRest).forEach((k) => {
    if (!(k in lRest)) lRest[k] = sRest[k];
  });
  const topKeys = new Set([...Object.keys(rest(b)), ...Object.keys(lRest), ...Object.keys(sRest)]);
  const bRest = rest(b);
  for (const k of topKeys) {
    const bv = bRest[k];
    const lv = lRest[k];
    const sv = sRest[k];
    let v;
    if (eq(lv, sv)) v = lv;
    else if (eq(lv, bv)) v = sv;
    else if (eq(sv, bv)) v = lv;
    else v = isObj(lv) && isObj(sv) ? mergeRecord(bv, lv, sv) : lv;
    if (v !== undefined) out[k] = v;
  }

  SERVER_KEYS.forEach((k) => {
    if (s[k] !== undefined) out[k] = s[k];
  });

  const pick = (blob, slice) => (Array.isArray(blob[slice]) ? blob[slice] : undefined);
  const listOf = (slice, fn) => {
    // A slice the local blob doesn't carry at all is "no local opinion".
    if (pick(l, slice) === undefined) return pick(s, slice) !== undefined ? pick(s, slice) : [];
    return fn(pick(b, slice) || [], pick(l, slice), pick(s, slice) || []);
  };
  const plain = (slice) => listOf(slice, (B, L, S) => mergeList(B, L, S, opts));

  const tags = plain('tags');
  const tagIds = new Set(tags.map((t) => t.id));
  let tracks = plain('tracks').map((t) =>
    Array.isArray(t.tagIds) ? { ...t, tagIds: t.tagIds.filter((id) => tagIds.has(id)) } : t,
  );
  let deletedTracks = plain('deletedTracks').map((d) => {
    // Each archived track carries the tasks that lived on it: merge those by id
    // too, instead of letting the field-level merge take one side's array whole.
    const find = (blob) => (pick(blob, 'deletedTracks') || []).find((x) => x && x.id === d.id);
    const eb = find(b);
    const el = find(l);
    const es = find(s);
    if (!d || d.id == null || (!el && !es)) return d;
    const arr = (e) => (e && Array.isArray(e.tasks) ? e.tasks : undefined);
    const lT = arr(el) !== undefined ? arr(el) : arr(es) || [];
    const sT = arr(es) !== undefined ? arr(es) : lT;
    return { ...d, tasks: mergeList(arr(eb) || [], lT, sT, opts) };
  });

  const mergedTasks =
    pick(l, 'tasks') === undefined
      ? prepTasks(pick(s, 'tasks') || [], pick(s, 'tracks'))
      : mergeList(
          prepTasks(pick(b, 'tasks') || [], pick(b, 'tracks')),
          prepTasks(pick(l, 'tasks'), pick(l, 'tracks')),
          prepTasks(pick(s, 'tasks') || [], pick(s, 'tracks')),
          opts,
        );
  // A task whose track no longer exists in the merge (e.g. the user archived the
  // track while the server was adding to it) is never dropped: it joins the
  // archived copy of that track, or the track is resurrected if it's gone entirely.
  const fin = finishTasks(mergedTasks, tracks);
  let tasks = fin.tasks;
  const resurrected = new Map(); // track id -> index in `tracks` (one copy, however many orphans)
  fin.orphans.forEach(({ task, track }) => {
    const ai = deletedTracks.findIndex((d) => d.id === track);
    if (ai >= 0) {
      const d = deletedTracks[ai];
      deletedTracks = deletedTracks.slice();
      deletedTracks[ai] = { ...d, tasks: [...(d.tasks || []), { ...task, lane: 0 }] };
      return;
    }
    if (resurrected.has(track)) {
      tasks = [...tasks, { ...task, lane: resurrected.get(track) }];
      return;
    }
    const ti = tracks.findIndex((t) => t.id === track);
    if (ti >= 0) {
      tasks = [...tasks, { ...task, lane: ti }];
      return;
    }
    const src = [pick(s, 'tracks'), pick(l, 'tracks'), pick(b, 'tracks')]
      .filter(Boolean)
      .map((arr) => arr.find((t) => t.id === track))
      .find(Boolean);
    if (src) {
      tracks = [...tracks, src];
      resurrected.set(track, tracks.length - 1);
      tasks = [...tasks, { ...task, lane: tracks.length - 1 }];
    } else {
      tasks = [...tasks, { ...task, lane: 0 }];
    }
  });
  // Dependencies on tasks that no longer exist are dropped.
  const live = new Set(tasks.map((t) => t.id));
  tasks = tasks.map((t) =>
    Array.isArray(t.parentIds) && t.parentIds.some((p) => !live.has(p))
      ? { ...t, parentIds: t.parentIds.filter((p) => live.has(p)) }
      : t,
  );

  const moved = reconcileMoves(b, l, s, { tasks, backlog: plain('backlog'), deletedTracks });
  out.tasks = moved.tasks;
  out.tracks = tracks;
  out.tags = tags;
  out.deletedTracks = moved.deletedTracks;
  out.dividers = plain('dividers');
  out.backlog = moved.backlog;
  out.todos = repairTodoTree(plain('todos'));
  return out;
}

// Do two disk-shaped blobs hold the same data? (ignores view/origin/rev noise)
export function sameData(a, b) {
  return RECORD_SLICES.every((k) => eq((a || {})[k] || [], (b || {})[k] || []));
}
