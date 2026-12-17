// AI API: a small, forgiving JSON HTTP API (base /api/ai) that lets another
// Claude session build the user's timeline with curl.
//
// Layout of this file:
//   1. time / timezone helpers (Intl only, no deps)
//   2. pure operations on a parsed state object (applyOps) — every endpoint is
//      a thin wrapper that turns into one op; /batch runs many in one transaction
//   3. read-only views (board / help)
//   4. the HTTP middleware factory (makeAiMiddleware)
//
// The persisted shapes mirror src/App.jsx EXACTLY (see serializeTasks /
// hydrateTasks / hydrateTodos): tasks carry both `start` (minutes from the
// window origin) and an absolute `startMs`; the client re-derives `start` from
// `startMs` on load. `lane` is an index into `tracks`. Todos are a flat array
// with `parentId` nesting (array order = display order).
import { randomUUID } from 'node:crypto';
import { PALETTE, LAYOUT, DAYS_BEFORE, DAYS_AFTER, genTrackId } from '../src/lib/constants.js';
import { genTodoId, MAX_TODO_DEPTH, subtreeIds, depthOf } from '../src/lib/todos.js';

export const SNAP_MIN = 10;
const MS_PER_MIN = 60000;
const DEFAULT_DURATION = 30;
const MAX_OPS = 200;
const MAX_TEXT = 100000;

export class ApiError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}
const bad = (msg, extra) => new ApiError(400, msg, extra);

// ---------------------------------------------------------------------------
// 1. Time / timezone
// ---------------------------------------------------------------------------

export function resolveTimezone(name) {
  const candidate = name && String(name).trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch (err) {
      /* invalid IANA name: fall through to the system zone */
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function isValidTimezone(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name.trim() });
    return true;
  } catch (err) {
    return false;
  }
}

// Which zone does the board use? Preference: state.timezone (the browser's own
// zone, written by the app), then TIMELINE_TZ, then the server's zone.
export function pickTimezone(state, envTz) {
  if (state && isValidTimezone(state.timezone)) return { tz: state.timezone.trim(), tzSource: 'state' };
  if (isValidTimezone(envTz)) return { tz: String(envTz).trim(), tzSource: 'env' };
  return { tz: resolveTimezone(), tzSource: 'server' };
}

const dtfCache = new Map();
function dtf(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

// Civil (wall-clock) fields of an instant in `tz`.
export function partsAt(ms, tz) {
  const p = {};
  for (const x of dtf(tz).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}

// UTC offset of `tz` at instant `ms`, in ms (positive east of UTC).
export function offsetAt(ms, tz) {
  const p = partsAt(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

// Wall-clock time in `tz` -> epoch ms (two-pass so DST edges resolve sanely).
export function civilToEpoch(y, m, d, h, mi, s, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  const e1 = guess - offsetAt(guess, tz);
  return guess - offsetAt(e1, tz);
}

const p2 = (n) => String(n).padStart(2, '0');

// ISO-8601 with the zone's numeric offset, e.g. 2026-11-16T14:00:00+07:00.
export function isoInTz(ms, tz) {
  const p = partsAt(ms, tz);
  const off = Math.round(offsetAt(ms, tz) / MS_PER_MIN);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return (
    p.y + '-' + p2(p.m) + '-' + p2(p.d) + 'T' + p2(p.h) + ':' + p2(p.mi) + ':' + p2(p.s) + sign + p2(Math.floor(a / 60)) + ':' + p2(a % 60)
  );
}

// Pixel-0 of the board = local midnight DAYS_BEFORE days ago, in `tz` — the same
// instant the browser computes with localMidnightDaysAgoMs(DAYS_BEFORE).
export function windowOriginMs(nowMs, tz) {
  const p = partsAt(nowMs, tz);
  const base = new Date(Date.UTC(p.y, p.m - 1, p.d - DAYS_BEFORE));
  return civilToEpoch(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), 0, 0, 0, tz);
}

const TIME_HELP =
  'Use "now", an ISO time with an offset ("2026-11-16T14:00:00+07:00" or "...Z" — absolute), a naive ISO time ' +
  '("2026-11-16T14:00" — read in the board timezone), or "HH:MM" (today, board timezone).';

// Parse a user-supplied time into epoch ms.
export function parseTime(input, ctx, field) {
  if (typeof input === 'number' && isFinite(input)) return input;
  if (typeof input !== 'string' || !input.trim()) {
    throw bad(`"${field}" must be a time string. ${TIME_HELP}`);
  }
  const s = input.trim();
  if (s.toLowerCase() === 'now') return ctx.nowMs;
  let m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const hh = +m[1];
    const mm = +m[2];
    if (hh > 23 || mm > 59) throw bad(`"${field}": "${s}" is not a valid clock time. ${TIME_HELP}`);
    const t = partsAt(ctx.nowMs, ctx.tz);
    return civilToEpoch(t.y, t.m, t.d, hh, mm, 0, ctx.tz);
  }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(s);
  if (!m) throw bad(`"${field}": could not parse "${s}". ${TIME_HELP}`);
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const [h, mi, sec] = [+(m[4] || 0), +(m[5] || 0), +(m[6] || 0)];
  const chk = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (
    chk.getUTCFullYear() !== y ||
    chk.getUTCMonth() !== mo - 1 ||
    chk.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    sec > 59
  ) {
    throw bad(`"${field}": "${s}" is not a real calendar date/time. ${TIME_HELP}`);
  }
  const zone = m[7];
  if (zone) {
    if (zone.toUpperCase() === 'Z') return chk.getTime();
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const oh = +digits.slice(0, 2);
    const om = +(digits.slice(2) || 0);
    return chk.getTime() - sign * (oh * 60 + om) * MS_PER_MIN;
  }
  return civilToEpoch(y, mo, d, h, mi, sec, ctx.tz);
}

const snap = (min) => Math.round(min / SNAP_MIN) * SNAP_MIN;

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export function makeCtx(state, env) {
  const tz = env.tz || resolveTimezone();
  const tzSource = env.tzSource || (env.tz ? 'env' : 'server');
  const nowMs = typeof env.nowMs === 'function' ? env.nowMs() : Date.now();
  const originMs = windowOriginMs(nowMs, tz);
  return {
    state,
    tz,
    tzSource,
    nowMs,
    originMs,
    totalMin: LAYOUT.totalMin,
    warnings: [],
    prefix: '',
    refs: {},
    changed: false,
  };
}

const warn = (ctx, msg) => ctx.warnings.push(ctx.prefix + msg);
const nowMinOf = (ctx) => (ctx.nowMs - ctx.originMs) / MS_PER_MIN;
const iso = (ctx, ms) => isoInTz(ms, ctx.tz);
const winStartMs = (ctx) => ctx.originMs;
const winEndMs = (ctx) => ctx.originMs + ctx.totalMin * MS_PER_MIN;

function windowText(ctx) {
  return (
    `The board is a fixed ${LAYOUT.totalMin / 1440}-day canvas: ${iso(ctx, winStartMs(ctx))} (local midnight ${DAYS_BEFORE} days ago) ` +
    `up to ${iso(ctx, winEndMs(ctx))} (exclusive; end of ${DAYS_AFTER === 1 ? 'tomorrow' : 'day +' + DAYS_AFTER}), timezone ${ctx.tz}.`
  );
}

function assertInWindow(ctx, startMin, durMin, label) {
  if (startMin < 0 || startMin + durMin > ctx.totalMin) {
    const s = iso(ctx, ctx.originMs + startMin * MS_PER_MIN);
    const e = iso(ctx, ctx.originMs + (startMin + durMin) * MS_PER_MIN);
    throw bad(`${label} (${s} -> ${e}) is outside the board window. ${windowText(ctx)} Pick a start/duration that fits entirely inside it.`, {
      window: { start: iso(ctx, winStartMs(ctx)), end: iso(ctx, winEndMs(ctx)) },
    });
  }
}

// ---------------------------------------------------------------------------
// Lookups / validation helpers
// ---------------------------------------------------------------------------

function str(v, field, { required = true, max = 500, allowEmpty = false } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`"${field}" is required (a string).`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`"${field}" must be a string.`);
  const t = v.trim();
  if (!t && !allowEmpty) throw bad(`"${field}" must not be empty.`);
  if (t.length > max) throw bad(`"${field}" is too long (max ${max} characters).`);
  return t;
}

function bool(v, field) {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw bad(`"${field}" must be true or false.`);
}

function num(v, field) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !isFinite(n)) throw bad(`"${field}" must be a number.`);
  return n;
}

const pick = (b, names) => {
  for (const n of names) if (b[n] !== undefined && b[n] !== null) return [b[n], n];
  return [undefined, names[0]];
};

function idList(v, field) {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : [v];
  for (const x of arr) if (typeof x !== 'string' || !x) throw bad(`"${field}" must be a task id or an array of task ids.`);
  return [...new Set(arr)];
}

function trackList(ctx) {
  const names = ctx.state.tracks.map((t) => `"${t.name}"`).join(', ');
  return names || '(none yet — create one with POST /api/ai/tracks)';
}

function findTrack(ctx, ref, field = 'track') {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw bad(`"${field}" must be a track name or id. Available tracks: ${trackList(ctx)}.`);
  }
  const tracks = ctx.state.tracks;
  let i = tracks.findIndex((t) => t.id === ref);
  if (i < 0) {
    const key = ref.trim().toLowerCase();
    i = tracks.findIndex((t) => String(t.name).trim().toLowerCase() === key);
  }
  if (i < 0) {
    throw bad(`Unknown track "${ref}". Available tracks: ${trackList(ctx)}. Create a new one with POST /api/ai/tracks {"name": "..."}.`, {
      availableTracks: tracks.map((t) => t.name),
    });
  }
  return { track: tracks[i], index: i };
}

function findTask(ctx, id, field = 'id', status = 400) {
  if (typeof id !== 'string' || !id) throw bad(`"${field}" must be a task id (see GET /api/ai/board).`);
  const t = ctx.state.tasks.find((x) => x.id === id);
  if (!t) {
    // Not on the board, but it may exist elsewhere: say so (409) so the caller
    // does not recreate a task the user still has.
    const bl = (ctx.state.backlog || []).find((x) => x && x.id === id);
    if (bl) {
      const when = typeof bl.startMs === 'number' ? ` (it was scheduled ${iso(ctx, bl.startMs)})` : '';
      throw new ApiError(
        409,
        `Task "${id}" ("${bl.title || ''}") is in the backlog${when}: it aged off the board and is not editable via the API. ` +
          `Do NOT recreate it; ask the user to restore it from the app's backlog page (#/backlog), then retry.`,
        { location: 'backlog', taskId: id },
      );
    }
    for (const d of ctx.state.deletedTracks || []) {
      const at = (d && d.tasks || []).find((x) => x && x.id === id);
      if (at) {
        throw new ApiError(
          409,
          `Task "${id}" ("${at.title || ''}") is archived with deleted track "${d.name || ''}" and is not editable via the API. ` +
            `Do NOT recreate it; ask the user to restore the track from the app's archive page (#/archive), then retry.`,
          { location: 'archive', taskId: id, track: d.name || null },
        );
      }
    }
    throw new ApiError(status, `No task with ${field} "${id}" on the board. Task ids come from GET /api/ai/board (tasks[].id).`);
  }
  return t;
}

function findTodo(ctx, id, field = 'id', status = 400) {
  if (typeof id !== 'string' || !id) throw bad(`"${field}" must be a to-do id (see GET /api/ai/board -> todos).`);
  const t = ctx.state.todos.find((x) => x.id === id);
  if (!t) throw new ApiError(status, `No to-do with ${field} "${id}". To-do ids come from GET /api/ai/board (todos[].id).`);
  return t;
}

function checkUnknown(ctx, b, allowed, opName) {
  const extra = Object.keys(b).filter((k) => k !== 'op' && k !== 'ref' && !allowed.includes(k));
  if (extra.length) warn(ctx, `${opName}: ignored unknown field(s): ${extra.join(', ')}. Allowed: ${allowed.join(', ')}.`);
}

function uniqueId(ctx, make) {
  const taken = new Set();
  const s = ctx.state;
  s.tasks.forEach((t) => taken.add(t.id));
  (s.backlog || []).forEach((t) => t && taken.add(t.id));
  (s.deletedTracks || []).forEach((d) => (d.tasks || []).forEach((t) => taken.add(t.id)));
  (s.todos || []).forEach((t) => taken.add(t.id));
  s.tracks.forEach((t) => taken.add(t.id));
  for (let i = 0; i < 1000; i++) {
    const id = make();
    if (!taken.has(id)) return id;
  }
  throw new ApiError(500, 'Could not allocate a unique id.');
}

// Task id format mirrors the client: 'id' + Date.now() + random.
const genTaskId = (ctx) => uniqueId(ctx, () => 'id' + Date.now() + Math.floor(Math.random() * 9999));

function appendNote(existing, text) {
  const base = typeof existing === 'string' ? existing.replace(/\s+$/, '') : '';
  const add = text.trim();
  return base ? base + '\n\n' + add : add;
}

// ---------------------------------------------------------------------------
// Task time helpers
// ---------------------------------------------------------------------------

// Mirrors hydrateTasks: absolute `startMs` wins; legacy tasks fall back to
// `start` measured against the blob's saved origin.
function taskStartMs(ctx, t) {
  if (typeof t.startMs === 'number') return t.startMs;
  const base = typeof ctx.state.origin === 'number' ? ctx.state.origin : ctx.originMs;
  return base + (t.start || 0) * MS_PER_MIN;
}
const taskStartMin = (ctx, t) => Math.round((taskStartMs(ctx, t) - ctx.originMs) / MS_PER_MIN);
const taskDur = (t) => (typeof t.duration === 'number' && t.duration > 0 ? t.duration : SNAP_MIN);

function setTaskStart(ctx, t, startMin) {
  t.start = startMin;
  t.startMs = ctx.originMs + startMin * MS_PER_MIN;
}

function findFreeSlot(ctx, lane, durMin, floorMin) {
  let c = Math.max(0, Math.ceil(floorMin / SNAP_MIN) * SNAP_MIN);
  const spans = ctx.state.tasks
    .filter((t) => t.lane === lane)
    .map((t) => [taskStartMin(ctx, t), taskStartMin(ctx, t) + taskDur(t)]);
  for (let guard = 0; guard < 100000; guard++) {
    if (c + durMin > ctx.totalMin) return null;
    const hit = spans.find(([s, e]) => s < c + durMin && e > c);
    if (!hit) return c;
    c = Math.ceil(hit[1] / SNAP_MIN) * SNAP_MIN;
  }
  return null;
}

function snapDuration(ctx, raw, field) {
  const n = num(raw, field);
  if (n <= 0) throw bad(`"${field}" must be a positive number of minutes.`);
  const snapped = Math.max(SNAP_MIN, snap(n));
  if (snapped !== n) warn(ctx, `${field} ${n} snapped to ${snapped} (tasks use a ${SNAP_MIN}-minute grid).`);
  return snapped;
}

// ---------------------------------------------------------------------------
// 2. Operations. Each takes (ctx, body) and mutates ctx.state (a private clone),
//    returning { kind ids } describing what to render. They set ctx.changed.
// ---------------------------------------------------------------------------

// Provenance stamp: every record CREATED through this API carries
// createdBy:'ai'. Absent = made by hand (never written as 'user'). Only the
// create* ops set it; updates/notes/links never add, change or remove it.
const CREATED_BY_AI = 'ai';

const TASK_CREATE_FIELDS = ['title', 'name', 'track', 'trackId', 'trackName', 'start', 'durationMin', 'duration', 'notes', 'done', 'dependsOn', 'after'];
const TASK_PATCH_FIELDS = ['id', 'title', 'name', 'start', 'durationMin', 'duration', 'track', 'trackId', 'trackName', 'notes', 'appendNotes', 'done'];

function opCreateTrack(ctx, b) {
  checkUnknown(ctx, b, ['name', 'color'], 'createTrack');
  const name = str(b.name, 'name', { max: 80 });
  const key = name.toLowerCase();
  const dup = ctx.state.tracks.find((t) => String(t.name).trim().toLowerCase() === key);
  if (dup) {
    throw bad(`A track named "${dup.name}" already exists (id ${dup.id}). Track names are unique (case-insensitive) — reuse it by passing track: "${dup.name}" when creating tasks, or choose a different name.`, {
      existingTrackId: dup.id,
    });
  }
  let color = b.color;
  if (color === undefined || color === null) {
    const used = new Set(ctx.state.tracks.map((t) => String(t.color).toLowerCase()));
    color = PALETTE.find((c) => !used.has(c)) || PALETTE[ctx.state.tracks.length % PALETTE.length];
  } else {
    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color.trim())) {
      throw bad(`"color" must be a 6-digit hex like "#38bdf8". Palette: ${PALETTE.join(', ')}. Omit it to auto-pick the next unused palette color.`);
    }
    color = color.trim().toLowerCase();
  }
  const track = { id: uniqueId(ctx, genTrackId), name, color, tagIds: [], createdBy: CREATED_BY_AI };
  ctx.state.tracks.push(track);
  ctx.changed = true;
  return { track: track.id };
}

function opCreateTask(ctx, b) {
  checkUnknown(ctx, b, TASK_CREATE_FIELDS, 'createTask');
  const title = str(pick(b, ['title', 'name'])[0], 'title', { max: 500 });
  const notes = b.notes === undefined || b.notes === null ? '' : str(b.notes, 'notes', { required: false, max: MAX_TEXT, allowEmpty: true });
  const done = b.done === undefined ? false : bool(b.done, 'done');

  // Dependencies: `after` is a dependency that also fixes the start/track.
  const deps = idList(b.dependsOn, 'dependsOn');
  let afterTask = null;
  if (b.after !== undefined && b.after !== null) {
    afterTask = findTask(ctx, b.after, 'after');
    if (!deps.includes(afterTask.id)) deps.push(afterTask.id);
  }
  const depTasks = deps.map((id) => findTask(ctx, id, 'dependsOn'));

  // Track.
  const [trackRef] = pick(b, ['track', 'trackId', 'trackName']);
  let laneIdx;
  if (trackRef !== undefined) laneIdx = findTrack(ctx, trackRef).index;
  else if (afterTask) laneIdx = afterTask.lane;
  else if (depTasks.length) laneIdx = depTasks[0].lane;
  else throw bad(`"track" is required (a track name or id) unless you pass "after". Available tracks: ${trackList(ctx)}.`);
  if (!ctx.state.tracks[laneIdx]) throw bad('The referenced task sits on a track that no longer exists; pass an explicit "track".');

  // Duration.
  const [durRaw, durField] = pick(b, ['durationMin', 'duration']);
  const duration = durRaw === undefined ? DEFAULT_DURATION : snapDuration(ctx, durRaw, durField);

  // Start.
  let startMin;
  if (b.start !== undefined && b.start !== null) {
    if (afterTask) throw bad('Pass either "start" or "after" (after = start exactly when that task ends), not both.');
    const ms = parseTime(b.start, ctx, 'start');
    startMin = snap((ms - ctx.originMs) / MS_PER_MIN);
    const exact = (ms - ctx.originMs) / MS_PER_MIN;
    if (startMin !== exact) warn(ctx, `start snapped to ${iso(ctx, ctx.originMs + startMin * MS_PER_MIN)} (${SNAP_MIN}-minute grid).`);
  } else if (afterTask) {
    startMin = taskStartMin(ctx, afterTask) + taskDur(afterTask);
  } else {
    let floor = nowMinOf(ctx);
    for (const d of depTasks) floor = Math.max(floor, taskStartMin(ctx, d) + taskDur(d));
    startMin = findFreeSlot(ctx, laneIdx, duration, floor);
    if (startMin === null) {
      throw bad(`No free ${duration}-minute slot left on track "${ctx.state.tracks[laneIdx].name}" before the end of the board window. ${windowText(ctx)} Pass an explicit "start" or pick another track.`);
    }
  }
  assertInWindow(ctx, startMin, duration, 'The task');

  const task = {
    id: genTaskId(ctx),
    title,
    lane: laneIdx,
    start: startMin,
    duration,
    done,
    parentIds: depTasks.map((d) => d.id),
    notes,
    startMs: ctx.originMs + startMin * MS_PER_MIN,
    createdBy: CREATED_BY_AI,
  };
  if (done) task.completedAt = ctx.nowMs;
  ctx.state.tasks.push(task);
  ctx.changed = true;
  return { task: task.id };
}

// Mirrors App.toggleDone: stamp/clear completedAt and keep a linked to-do's
// tick in step.
function setTaskDone(ctx, task, done) {
  if (done) {
    if (!task.done) {
      task.done = true;
      task.completedAt = ctx.nowMs;
      ctx.changed = true;
    }
  } else if (task.done || (task.completedAt !== undefined && task.completedAt !== null)) {
    task.done = false;
    task.completedAt = null;
    ctx.changed = true;
  }
  if (task.todoId) {
    const td = ctx.state.todos.find((t) => t.id === task.todoId);
    if (td && !!td.done !== done) {
      td.done = done;
      ctx.changed = true;
    }
  }
}

function opUpdateTask(ctx, b) {
  checkUnknown(ctx, b, TASK_PATCH_FIELDS, 'updateTask');
  const task = findTask(ctx, b.id, 'id', 404);
  const before = JSON.stringify(task);
  const beforeTodos = task.todoId ? JSON.stringify(ctx.state.todos.find((t) => t.id === task.todoId) || null) : null;
  const [trackRef] = pick(b, ['track', 'trackId', 'trackName']);
  const [durRaw, durField] = pick(b, ['durationMin', 'duration']);
  const fields = ['title', 'name', 'start', 'notes', 'appendNotes', 'done'].filter((f) => b[f] !== undefined && b[f] !== null);
  if (!fields.length && trackRef === undefined && durRaw === undefined) {
    throw bad(`Nothing to update. Pass at least one of: title, start, durationMin, track, notes, appendNotes, done.`);
  }

  if (b.title !== undefined || b.name !== undefined) task.title = str(pick(b, ['title', 'name'])[0], 'title', { max: 500 });
  if (trackRef !== undefined) task.lane = findTrack(ctx, trackRef).index;

  let timeChanged = false;
  let newStartMin = taskStartMin(ctx, task);
  let newDur = taskDur(task);
  if (b.start !== undefined && b.start !== null) {
    const ms = parseTime(b.start, ctx, 'start');
    const exact = (ms - ctx.originMs) / MS_PER_MIN;
    newStartMin = snap(exact);
    if (newStartMin !== exact) warn(ctx, `start snapped to ${iso(ctx, ctx.originMs + newStartMin * MS_PER_MIN)} (${SNAP_MIN}-minute grid).`);
    timeChanged = true;
  }
  if (durRaw !== undefined) {
    newDur = snapDuration(ctx, durRaw, durField);
    timeChanged = true;
  }
  if (timeChanged) {
    assertInWindow(ctx, newStartMin, newDur, 'The updated task');
    setTaskStart(ctx, task, newStartMin);
    task.duration = newDur;
  }
  if (b.notes !== undefined && b.notes !== null) task.notes = str(b.notes, 'notes', { max: MAX_TEXT, allowEmpty: true });
  if (b.appendNotes !== undefined && b.appendNotes !== null) {
    task.notes = appendNote(task.notes, str(b.appendNotes, 'appendNotes', { max: MAX_TEXT }));
  }
  if (b.done !== undefined && b.done !== null) setTaskDone(ctx, task, bool(b.done, 'done'));

  const afterTodos = task.todoId ? JSON.stringify(ctx.state.todos.find((t) => t.id === task.todoId) || null) : null;
  if (JSON.stringify(task) !== before || afterTodos !== beforeTodos) ctx.changed = true;
  return { task: task.id };
}

function opCompleteTask(ctx, b, done) {
  checkUnknown(ctx, b, ['id'], done ? 'completeTask' : 'uncompleteTask');
  const task = findTask(ctx, b.id, 'id', 404);
  setTaskDone(ctx, task, done);
  return { task: task.id };
}

function opAddTaskNotes(ctx, b) {
  checkUnknown(ctx, b, ['id', 'text'], 'addTaskNotes');
  const task = findTask(ctx, b.id, 'id', 404);
  const text = str(b.text, 'text', { max: MAX_TEXT });
  task.notes = appendNote(task.notes, text);
  ctx.changed = true;
  return { task: task.id };
}

// `to` depends on `from`: the connector is drawn from -> to, stored on the child
// as parentIds (exactly what App.connectDep does).
function opLink(ctx, b, add) {
  checkUnknown(ctx, b, ['from', 'to'], add ? 'link' : 'unlink');
  const from = findTask(ctx, b.from, 'from');
  const to = findTask(ctx, b.to, 'to');
  if (from.id === to.id) throw bad('A task cannot depend on itself ("from" and "to" are the same task).');
  const pids = Array.isArray(to.parentIds) ? to.parentIds : [];
  const has = pids.includes(from.id);
  if (add) {
    if (!has) {
      // Cycle check: would `from` already (transitively) depend on `to`?
      const byId = new Map(ctx.state.tasks.map((t) => [t.id, t]));
      const stack = [[from.id, [from.id]]];
      const seen = new Set();
      while (stack.length) {
        const [id, path] = stack.pop();
        if (id === to.id) {
          const chain = path.map((x) => `"${byId.get(x)?.title ?? x}"`);
          throw bad(
            `Cycle: "${from.title}" already depends (directly or transitively) on "${to.title}", so making "${to.title}" depend on "${from.title}" would create a loop. Existing dependency path (each depends on the next): ${chain.join(' -> ')}.`,
          );
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const t = byId.get(id);
        for (const p of (t && t.parentIds) || []) stack.push([p, [...path, p]]);
      }
      to.parentIds = [...pids, from.id];
      ctx.changed = true;
    }
  } else if (has) {
    to.parentIds = pids.filter((p) => p !== from.id);
    ctx.changed = true;
  }
  return { link: { from: from.id, to: to.id, linked: add }, tasks: [from.id, to.id] };
}

const TODO_CREATE_FIELDS = ['text', 'title', 'parentId', 'notes', 'done'];
const TODO_PATCH_FIELDS = ['id', 'text', 'title', 'done', 'notes', 'appendNotes'];

function opCreateTodo(ctx, b) {
  checkUnknown(ctx, b, TODO_CREATE_FIELDS, 'createTodo');
  if (!Array.isArray(ctx.state.todos)) ctx.state.todos = [];
  const todos = ctx.state.todos;
  const title = str(pick(b, ['text', 'title'])[0], 'text', { max: 500 });
  const notes = b.notes === undefined || b.notes === null ? '' : str(b.notes, 'notes', { max: MAX_TEXT, allowEmpty: true });
  const done = b.done === undefined ? false : bool(b.done, 'done');
  let parent = null;
  if (b.parentId !== undefined && b.parentId !== null) {
    parent = findTodo(ctx, b.parentId, 'parentId');
    if (parent.deletedAt) throw bad(`Parent to-do "${parent.id}" is in the deleted bin; pick a live parent.`);
    if (depthOf(todos, parent) + 1 > MAX_TODO_DEPTH - 1) {
      throw bad(`To-do nesting is capped at ${MAX_TODO_DEPTH} levels; "${parent.title}" is already at the deepest allowed level.`);
    }
  }
  const todo = {
    id: uniqueId(ctx, genTodoId),
    title,
    notes,
    parentId: parent ? parent.id : null,
    done,
    taskId: null,
    createdAt: ctx.nowMs,
    deletedAt: null,
    createdBy: CREATED_BY_AI,
  };
  if (parent) {
    // Land inside the parent's group, after its existing subtree (App.addTodo).
    const ids = subtreeIds(todos, parent.id);
    let at = -1;
    todos.forEach((t, i) => {
      if (ids.includes(t.id)) at = i;
    });
    todos.splice(at + 1, 0, todo);
  } else {
    todos.push(todo);
  }
  ctx.changed = true;
  return { todo: todo.id };
}

function opUpdateTodo(ctx, b) {
  checkUnknown(ctx, b, TODO_PATCH_FIELDS, 'updateTodo');
  const todo = findTodo(ctx, b.id, 'id', 404);
  if (todo.deletedAt) throw bad(`To-do "${todo.id}" is in the deleted bin and cannot be edited via the API.`);
  const textRaw = pick(b, ['text', 'title'])[0];
  if ([textRaw, b.done, b.notes, b.appendNotes].every((v) => v === undefined || v === null)) {
    throw bad('Nothing to update. Pass at least one of: text, done, notes, appendNotes.');
  }
  const linked = todo.taskId ? ctx.state.tasks.find((t) => t.id === todo.taskId) : null;
  const before = JSON.stringify([ctx.state.todos, linked]);
  if (textRaw !== undefined && textRaw !== null) {
    todo.title = str(textRaw, 'text', { max: 500 });
    if (linked) linked.title = todo.title; // a linked board task carries the same name
  }
  if (b.notes !== undefined && b.notes !== null) {
    todo.notes = str(b.notes, 'notes', { max: MAX_TEXT, allowEmpty: true });
    if (linked) linked.notes = todo.notes; // one note, two views
  }
  if (b.appendNotes !== undefined && b.appendNotes !== null) {
    todo.notes = appendNote(todo.notes, str(b.appendNotes, 'appendNotes', { max: MAX_TEXT }));
    if (linked) linked.notes = todo.notes;
  }
  if (b.done !== undefined && b.done !== null) {
    const next = bool(b.done, 'done');
    // App.toggleTodoDone: ticking a to-do ticks its whole subtree + linked tasks.
    const ids = subtreeIds(ctx.state.todos, todo.id);
    ctx.state.todos.forEach((t) => {
      if (ids.includes(t.id) && !t.deletedAt) t.done = next;
    });
    ctx.state.todos.forEach((t) => {
      if (!ids.includes(t.id) || !t.taskId || t.deletedAt) return;
      const bt = ctx.state.tasks.find((x) => x.id === t.taskId);
      if (bt) {
        bt.done = next;
        bt.completedAt = next ? bt.completedAt || ctx.nowMs : null;
      }
    });
  }
  if (JSON.stringify([ctx.state.todos, linked]) !== before) ctx.changed = true;
  return { todo: todo.id };
}

function opAddTodoNotes(ctx, b) {
  checkUnknown(ctx, b, ['id', 'text'], 'addTodoNotes');
  const todo = findTodo(ctx, b.id, 'id', 404);
  if (todo.deletedAt) throw bad(`To-do "${todo.id}" is in the deleted bin and cannot be edited via the API.`);
  const text = str(b.text, 'text', { max: MAX_TEXT });
  todo.notes = appendNote(todo.notes, text);
  const linked = todo.taskId ? ctx.state.tasks.find((t) => t.id === todo.taskId) : null;
  if (linked) linked.notes = todo.notes;
  ctx.changed = true;
  return { todo: todo.id };
}

const OPS = {
  createtrack: ['createTrack', opCreateTrack],
  createtask: ['createTask', opCreateTask],
  updatetask: ['updateTask', opUpdateTask],
  completetask: ['completeTask', (c, b) => opCompleteTask(c, b, true)],
  uncompletetask: ['uncompleteTask', (c, b) => opCompleteTask(c, b, false)],
  addtasknotes: ['addTaskNotes', opAddTaskNotes],
  link: ['link', (c, b) => opLink(c, b, true)],
  unlink: ['unlink', (c, b) => opLink(c, b, false)],
  createtodo: ['createTodo', opCreateTodo],
  updatetodo: ['updateTodo', opUpdateTodo],
  addtodonotes: ['addTodoNotes', opAddTodoNotes],
};
export const OP_NAMES = Object.values(OPS).map((o) => o[0]);

const ID_FIELDS = ['id', 'from', 'to', 'after', 'parentId', 'track', 'trackId', 'dependsOn'];

function resolveRefs(ctx, b) {
  const sub = (v, field) => {
    if (typeof v !== 'string' || v[0] !== '$') return v;
    const name = v.slice(1);
    if (!Object.prototype.hasOwnProperty.call(ctx.refs, name)) {
      const have = Object.keys(ctx.refs);
      throw bad(`"${field}": unknown reference "${v}". Refs defined so far: ${have.length ? have.map((r) => '$' + r).join(', ') : '(none)'}. A ref must be declared with "ref" on an EARLIER createTrack/createTask/createTodo op.`);
    }
    return ctx.refs[name];
  };
  const out = { ...b };
  for (const f of ID_FIELDS) {
    if (out[f] === undefined) continue;
    out[f] = Array.isArray(out[f]) ? out[f].map((x) => sub(x, f)) : sub(out[f], f);
  }
  return out;
}

// Run a list of ops atomically against a private clone of `state`. Either every
// op applies (returns the new state) or an ApiError is thrown and nothing —
// not even the caller's object — has been touched.
export function applyOps(state, ops, env) {
  if (!Array.isArray(ops) || !ops.length) throw bad('"ops" must be a non-empty array of operations.');
  if (ops.length > MAX_OPS) throw bad(`Too many ops (${ops.length}); the limit is ${MAX_OPS} per batch.`);
  const work = structuredClone(state);
  if (!Array.isArray(work.tasks) || !Array.isArray(work.tracks)) {
    throw new ApiError(500, 'state.json has no tasks/tracks arrays; open the app once so it can initialise the file, then retry.');
  }
  if (!Array.isArray(work.todos)) work.todos = [];
  const ctx = makeCtx(work, env);
  const single = ops.length === 1 && env.single;
  const done = [];
  ops.forEach((raw, i) => {
    ctx.prefix = single ? '' : `ops[${i}]: `;
    const fail = (e) => {
      if (!(e instanceof ApiError)) throw e;
      if (single) throw e;
      throw new ApiError(e.status, `ops[${i}]${raw && raw.op ? ` (${raw.op})` : ''}: ${e.message}`, {
        ...e.extra,
        failedOpIndex: i,
        note: 'No changes were written (the batch is all-or-nothing). Fix this op and resend the whole batch.',
      });
    };
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('each op must be a JSON object like {"op":"createTask", ...}.');
      const entry = typeof raw.op === 'string' ? OPS[raw.op.trim().toLowerCase()] : null;
      if (!entry) throw bad(`Unknown op ${JSON.stringify(raw.op)}. Supported ops: ${OP_NAMES.join(', ')}.`);
      if (raw.ref !== undefined) {
        if (typeof raw.ref !== 'string' || !/^[A-Za-z_][\w-]*$/.test(raw.ref)) throw bad('"ref" must be a short name like "a" or "design_task".');
        if (Object.prototype.hasOwnProperty.call(ctx.refs, raw.ref)) throw bad(`ref "${raw.ref}" is already defined by an earlier op.`);
      }
      const res = entry[1](ctx, resolveRefs(ctx, raw));
      if (raw.ref !== undefined) {
        const created = res.task || res.track || res.todo;
        if (!created || !/^create/.test(entry[0])) warn(ctx, `"ref" is only meaningful on create* ops; ignored on ${entry[0]}.`);
        else ctx.refs[raw.ref] = created;
      }
      done.push({ op: entry[0], ref: raw.ref, ...res });
    } catch (e) {
      fail(e);
    }
  });
  const results = done.map((r) => renderResult(ctx, r));
  return { next: work, results, changed: ctx.changed, warnings: ctx.warnings, refs: ctx.refs };
}

// ---------------------------------------------------------------------------
// 3. Views
// ---------------------------------------------------------------------------

function makeViewer(ctx) {
  const tasks = ctx.state.tasks;
  const ids = new Set(tasks.map((t) => t.id));
  const dependents = new Map();
  for (const t of tasks) {
    for (const p of Array.isArray(t.parentIds) ? t.parentIds : []) {
      if (!dependents.has(p)) dependents.set(p, []);
      dependents.get(p).push(t.id);
    }
  }
  const trackView = (tr, index) => ({ id: tr.id, name: tr.name, color: tr.color, index });
  const taskView = (t) => {
    const startMs = taskStartMs(ctx, t);
    const dur = taskDur(t);
    const track = ctx.state.tracks[t.lane];
    const view = {
      id: t.id,
      title: t.title,
      trackId: track ? track.id : null,
      trackName: track ? track.name : null,
      start: iso(ctx, startMs),
      end: iso(ctx, startMs + dur * MS_PER_MIN),
      durationMin: dur,
      done: !!t.done,
      completedAt: typeof t.completedAt === 'number' ? iso(ctx, t.completedAt) : null,
      notes: typeof t.notes === 'string' ? t.notes : '',
      dependsOn: (Array.isArray(t.parentIds) ? t.parentIds : []).filter((p) => ids.has(p)),
      dependents: dependents.get(t.id) || [],
    };
    if (t.todoId) view.todoId = t.todoId;
    if (t.createdBy) view.createdBy = t.createdBy;
    return view;
  };
  const todoView = (t) => {
    const view = {
      id: t.id,
      text: t.title,
      done: !!t.done,
      notes: typeof t.notes === 'string' ? t.notes : '',
      parentId: t.parentId || null,
      taskId: t.taskId || null,
    };
    if (t.createdBy) view.createdBy = t.createdBy;
    return view;
  };
  return { trackView, taskView, todoView, byTaskId: (id) => tasks.find((t) => t.id === id) };
}

function renderResult(ctx, r) {
  const v = makeViewer(ctx);
  const out = { op: r.op };
  if (r.ref !== undefined) out.ref = r.ref;
  if (r.track) {
    const i = ctx.state.tracks.findIndex((t) => t.id === r.track);
    out.track = v.trackView(ctx.state.tracks[i], i);
  }
  if (r.task) out.task = v.taskView(v.byTaskId(r.task));
  if (r.tasks) out.tasks = r.tasks.map((id) => v.taskView(v.byTaskId(id)));
  if (r.link) out.link = r.link;
  if (r.todo) {
    const td = ctx.state.todos.find((t) => t.id === r.todo);
    out.todo = v.todoView(td);
    const lt = td.taskId ? v.byTaskId(td.taskId) : null;
    if (lt) out.linkedTask = v.taskView(lt);
  }
  return out;
}

function todoTree(ctx, v) {
  const all = ctx.state.todos || [];
  const ids = new Set(all.map((t) => t.id));
  const deleted = new Set(all.filter((t) => t.deletedAt).map((t) => t.id));
  const kids = new Map();
  const roots = [];
  for (const t of all) {
    if (t.deletedAt) continue;
    const pid = t.parentId && ids.has(t.parentId) && t.parentId !== t.id ? t.parentId : null;
    if (pid === null) roots.push(t);
    else if (!deleted.has(pid)) {
      if (!kids.has(pid)) kids.set(pid, []);
      kids.get(pid).push(t);
    }
  }
  const build = (t, seen) => {
    const node = { id: t.id, text: t.title, done: !!t.done, notes: typeof t.notes === 'string' ? t.notes : '', taskId: t.taskId || null, children: [] };
    if (t.createdBy) node.createdBy = t.createdBy;
    if (seen.has(t.id)) return node;
    const s2 = new Set(seen).add(t.id);
    node.children = (kids.get(t.id) || []).map((c) => build(c, s2));
    return node;
  };
  return roots.map((t) => build(t, new Set()));
}

export function buildBoard(state, env, query = {}) {
  const ctx = makeCtx(state, env);
  const v = makeViewer(ctx);
  let tasks = ctx.state.tasks.slice();
  const warnings = [];
  if (query.track) {
    const { index } = findTrack(ctx, query.track, 'track');
    tasks = tasks.filter((t) => t.lane === index);
  }
  if (query.done === 'true' || query.done === 'false') tasks = tasks.filter((t) => !!t.done === (query.done === 'true'));
  if (query.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(query.date);
    if (!m) throw bad('"date" must be YYYY-MM-DD (interpreted in the board timezone).');
    const d0 = civilToEpoch(+m[1], +m[2], +m[3], 0, 0, 0, ctx.tz);
    const next = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1));
    const d1 = civilToEpoch(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, ctx.tz);
    tasks = tasks.filter((t) => {
      const s = taskStartMs(ctx, t);
      return s < d1 && s + taskDur(t) * MS_PER_MIN > d0;
    });
  }
  tasks.sort((a, b) => taskStartMs(ctx, a) - taskStartMs(ctx, b) || a.lane - b.lane);
  const board = {
    ok: true,
    rev: typeof state.rev === 'number' ? state.rev : 0,
    now: iso(ctx, ctx.nowMs),
    timezone: ctx.tz,
    timezoneSource: ctx.tzSource,
    window: {
      start: iso(ctx, winStartMs(ctx)),
      end: iso(ctx, winEndMs(ctx)),
      totalMinutes: ctx.totalMin,
      snapMinutes: SNAP_MIN,
      note: 'Tasks must lie fully inside [start, end). Times snap to the 10-minute grid.',
    },
    tracks: ctx.state.tracks.map((t, i) => v.trackView(t, i)),
    tasks: tasks.map(v.taskView),
  };
  if (query.todos !== 'false') board.todos = todoTree(ctx, v);
  board.backlogCount = Array.isArray(state.backlog) ? state.backlog.length : 0;
  if (warnings.length) board.warnings = warnings;
  return board;
}

export function helpDoc(env, baseUrl) {
  const ctx = makeCtx({ tracks: [], tasks: [], todos: [] }, env);
  const B = baseUrl || '$BASE';
  const J = "-H 'Content-Type: application/json'";
  // A date that is always inside the window (tomorrow, board timezone) for the PATCH example.
  const tomorrow = isoInTz(ctx.nowMs + 86400000, ctx.tz).slice(0, 10);
  return {
    ok: true,
    name: 'task-timeline AI API',
    summary:
      'Build the user\'s timeline over HTTP/JSON. Tasks are cards on a fixed multi-day board, grouped into tracks (swimlanes); dependencies are lines drawn from one task to another; to-dos are a nestable checklist. Read GET /api/ai/board first to see what exists.',
    baseUrl: B,
    auth: 'If the server was started with TIMELINE_AI_TOKEN, every /api/ai request (including this one) needs "Authorization: Bearer <token>" (it does not cover /api/state). Otherwise no auth.',
    curlNote: 'Add -k when the server uses a self-signed/mkcert certificate. Always send Content-Type: application/json on POST/PATCH/DELETE.',
    now: iso(ctx, ctx.nowMs),
    timezone: ctx.tz,
    timezoneSource: ctx.tzSource,
    timezoneNote: 'Preference order: state.timezone (the browser\'s zone, written by the app), then TIMELINE_TZ, then the server zone. timezoneSource says which one is in use.',
    board: {
      start: iso(ctx, winStartMs(ctx)),
      end: iso(ctx, winEndMs(ctx)),
      days: LAYOUT.totalMin / 1440,
      snapMinutes: SNAP_MIN,
      note: 'Every task must lie entirely inside this window (start >= board start, end <= board end), else 400. Start/duration snap to the 10-minute grid (a warning is returned when snapping changes a value).',
    },
    timeFormats: [
      '"now"',
      'ISO with offset, absolute: "2026-11-16T14:00:00+07:00" or "2026-11-16T07:00:00Z"',
      'naive ISO, read in the board timezone (' + ctx.tz + '): "2026-11-16T14:00" or "2026-11-16 14:00"',
      'clock time today in the board timezone: "14:30"',
    ],
    conventions: [
      'All responses are JSON. Success: {"ok":true,"rev":N,"changed":bool,...} (201 for a single create endpoint that changed something, else 200). Failure: {"ok":false,"error":"...",...extra} with a non-2xx status; validation errors are 4xx and NOTHING is written. 401 = bad/missing token, 500 = state.json unreadable (never overwritten), 503 = no state.json yet or the write lock stayed held for 5 s (retry).',
      'A request that changes nothing (e.g. re-linking, setting done on a done task) returns "changed":false and writes nothing (no rev bump, no backup).',
      'Unknown task ids: 404 when it is the id being edited (path id, or id of updateTask/completeTask/uncompleteTask/addTaskNotes and the to-do equivalents), 400 when it is a reference in the body (after, dependsOn, from, to, parentId). An id that is in the backlog or in an archived (deleted) track returns 409 instead: do NOT recreate it, ask the user to restore it in the app.',
      'Every mutation returns the created/updated record(s) in the same shape as /board, plus the new `rev`.',
      'Provenance: every task, to-do and track CREATED through this API is stamped createdBy:"ai". /board and mutation responses show `createdBy` on tasks and to-dos; it is omitted for records the user made by hand (never "user"). Only create ops set it; PATCH/complete/notes/links never add, change or remove it. Notes are not marked.',
      'Track references accept a track NAME (case-insensitive) or id. Task/to-do references are ids from /board.',
      'Dependencies: "to depends on from" draws a connector from -> to. Cycles, self-links and unknown ids are rejected. Linking/unlinking is idempotent.',
      'In the app, tasks move together as one block when dragged if they touch end-to-start on the SAME track (e.g. created with "after"; unless the user detached that seam) or are connected by a dependency link (dependsOn, after, /links), even across tracks.',
      'There are deliberately NO delete endpoints for tasks, to-dos or tracks.',
      'Writes go through the same commit path as the browser: rev bump, a timestamped backup of the previous state in data/backups/ (restorable by hand; pruned oldest-first by mtime beyond 100, never younger than 24h), state.prev.json, fsynced atomic tmp+rename under a cross-process lockfile.',
    ],
    endpoints: [
      {
        method: 'GET',
        path: '/api/ai',
        purpose: 'This document.',
      },
      {
        method: 'GET',
        path: '/api/ai/board',
        purpose: 'Compact view of the board: now, timezone, window, tracks, tasks (with dependsOn/dependents), to-do tree.',
        query: { track: 'only tasks on this track (name or id; unknown = 400)', done: 'true|false (tasks only)', date: 'YYYY-MM-DD: only tasks overlapping that day in the board timezone', todos: '"false" to omit the to-do tree' },
        example: `curl -s ${B}/api/ai/board`,
      },
      {
        method: 'GET',
        path: '/api/ai/rev',
        purpose: 'Cheap poll: returns only {ok, rev}, the current revision of the stored state.',
        example: `curl -s ${B}/api/ai/rev`,
      },
      {
        method: 'POST',
        path: '/api/ai/tracks',
        purpose: 'Create a track (appended at the bottom).',
        body: { name: 'string, required, unique case-insensitive', color: '#rrggbb, optional (default: next unused palette color)' },
        example: `curl -s ${J} -X POST ${B}/api/ai/tracks -d '{"name":"Research"}'`,
      },
      {
        method: 'POST',
        path: '/api/ai/tasks',
        purpose: 'Create a task.',
        body: {
          title: 'string, required',
          track: 'track name or id. Required unless `after` (or dependsOn) is given — then defaults to that task\'s track (the first dependsOn task\'s track if there is no after)',
          start: 'time (see timeFormats). If omitted (and no `after`): first free slot at/after now (and after the end of any dependsOn tasks) on that track; 400 if none fits the window. An explicit start/after is not collision-checked',
          durationMin: 'minutes, default 30, snapped to 10, min 10',
          notes: 'markdown string',
          done: 'boolean, default false (true stamps completedAt = now)',
          dependsOn: 'array of task ids this task depends on',
          after: 'task id: start exactly when that task ends, default the same track, and add it as a dependency (combining it with a non-null start is a 400 error)',
        },
        example: `curl -s ${J} -X POST ${B}/api/ai/tasks -d '{"title":"Write spec","track":"Research","start":"14:00","durationMin":60,"notes":"- [ ] outline"}'`,
      },
      {
        method: 'PATCH',
        path: '/api/ai/tasks/:id',
        purpose: 'Edit a task. Only the fields you send change.',
        body: {
          title: 'string',
          start: 'time',
          durationMin: 'minutes',
          track: 'name or id (moves the task to that track)',
          notes: 'REPLACES the notes',
          appendNotes: 'appended as a new markdown paragraph',
          done: 'true sets completedAt=now (kept if already done); false clears it',
        },
        example: `curl -s ${J} -X PATCH ${B}/api/ai/tasks/TASK_ID -d '{"start":"${tomorrow}T09:00","appendNotes":"Moved because of review."}'`,
      },
      { method: 'POST', path: '/api/ai/tasks/:id/complete', purpose: 'Mark done (stamps completedAt).', example: `curl -s -X POST ${B}/api/ai/tasks/TASK_ID/complete` },
      { method: 'POST', path: '/api/ai/tasks/:id/uncomplete', purpose: 'Mark not done (clears completedAt).', example: `curl -s -X POST ${B}/api/ai/tasks/TASK_ID/uncomplete` },
      {
        method: 'POST',
        path: '/api/ai/tasks/:id/notes',
        purpose: 'Append a markdown paragraph to the task\'s notes.',
        body: { text: 'string, required' },
        example: `curl -s ${J} -X POST ${B}/api/ai/tasks/TASK_ID/notes -d '{"text":"Blocked on API access."}'`,
      },
      {
        method: 'POST',
        path: '/api/ai/links',
        purpose: 'Make `to` depend on `from` (draws the connector from -> to). Idempotent. Rejects self-links, unknown ids, cycles.',
        body: { from: 'task id (prerequisite)', to: 'task id (dependent)' },
        example: `curl -s ${J} -X POST ${B}/api/ai/links -d '{"from":"ID_A","to":"ID_B"}'`,
      },
      {
        method: 'DELETE',
        path: '/api/ai/links',
        purpose: 'Remove a dependency. Idempotent. (from/to may also be query params.)',
        body: { from: 'task id', to: 'task id' },
        example: `curl -s ${J} -X DELETE ${B}/api/ai/links -d '{"from":"ID_A","to":"ID_B"}'`,
      },
      {
        method: 'POST',
        path: '/api/ai/todos',
        purpose: 'Create a to-do (checklist item). With parentId it becomes a child (max 5 levels).',
        body: { text: 'string, required', parentId: 'to-do id, optional', notes: 'markdown, optional', done: 'boolean, optional' },
        example: `curl -s ${J} -X POST ${B}/api/ai/todos -d '{"text":"Prepare demo","parentId":"TODO_ID"}'`,
      },
      {
        method: 'PATCH',
        path: '/api/ai/todos/:id',
        purpose: 'Edit a to-do. done is applied to the to-do AND all its live descendants, and to every board task linked to any of them (as in the app). text/notes are mirrored onto a linked task.',
        body: { text: 'string', done: 'boolean', notes: 'replace', appendNotes: 'append paragraph' },
        example: `curl -s ${J} -X PATCH ${B}/api/ai/todos/TODO_ID -d '{"done":true}'`,
      },
      {
        method: 'POST',
        path: '/api/ai/todos/:id/notes',
        purpose: 'Append a markdown paragraph to a to-do\'s notes.',
        body: { text: 'string, required' },
        example: `curl -s ${J} -X POST ${B}/api/ai/todos/TODO_ID/notes -d '{"text":"See the doc."}'`,
      },
      {
        method: 'POST',
        path: '/api/ai/batch',
        purpose: 'Apply many ops atomically (max 200): all-or-nothing, ONE rev bump, ONE backup. Op names are case-insensitive. Use "ref" on create* ops and "$ref" in later ops\' id fields (id, from, to, after, parentId, track, trackId, dependsOn; a string starting with "$" there must be a defined ref).',
        ops: {
          createTrack: 'name, color?',
          createTask: 'title, track?, start?, durationMin?, notes?, done?, dependsOn?, after?  (+ ref)',
          updateTask: 'id, title?, start?, durationMin?, track?, notes?, appendNotes?, done?',
          completeTask: 'id',
          uncompleteTask: 'id',
          addTaskNotes: 'id, text',
          link: 'from, to',
          unlink: 'from, to',
          createTodo: 'text, parentId?, notes?, done?  (+ ref)',
          updateTodo: 'id, text?, done?, notes?, appendNotes?',
          addTodoNotes: 'id, text',
        },
        example:
          `curl -s ${J} -X POST ${B}/api/ai/batch -d '{"ops":[` +
          `{"op":"createTrack","name":"Launch"},` +
          `{"op":"createTask","ref":"a","title":"Design","track":"Launch","start":"09:00","durationMin":60},` +
          `{"op":"createTask","ref":"b","title":"Build","after":"$a","durationMin":120},` +
          `{"op":"createTask","ref":"c","title":"Ship","track":"Launch","dependsOn":["$b"],"start":"15:00"}` +
          `]}'`,
        response: '{"ok":true,"rev":N,"changed":true,"results":[{op,ref,task|track|todo},...],"refs":{"a":"<id>",...},"warnings":[]}. On failure: 4xx with failedOpIndex (for a per-op error) and nothing written.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 4. HTTP middleware
// ---------------------------------------------------------------------------

function jsonOut(res, status, obj, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(obj, null, 2));
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new ApiError(413, 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Route table: [method, regex, builder(match, body, query) -> ops[]]
const ROUTES = [
  ['POST', /^\/tracks$/, (m, b) => [{ ...b, op: 'createTrack' }]],
  ['POST', /^\/tasks$/, (m, b) => [{ ...b, op: 'createTask' }]],
  ['PATCH', /^\/tasks\/([^/]+)$/, (m, b) => [{ ...b, op: 'updateTask', id: m[1] }]],
  ['POST', /^\/tasks\/([^/]+)\/complete$/, (m) => [{ op: 'completeTask', id: m[1] }]],
  ['POST', /^\/tasks\/([^/]+)\/uncomplete$/, (m) => [{ op: 'uncompleteTask', id: m[1] }]],
  ['POST', /^\/tasks\/([^/]+)\/notes$/, (m, b) => [{ ...b, op: 'addTaskNotes', id: m[1] }]],
  ['POST', /^\/links$/, (m, b) => [{ ...b, op: 'link' }]],
  ['DELETE', /^\/links$/, (m, b, q) => [{ from: q.from, to: q.to, ...b, op: 'unlink' }]],
  ['POST', /^\/todos$/, (m, b) => [{ ...b, op: 'createTodo' }]],
  ['PATCH', /^\/todos\/([^/]+)$/, (m, b) => [{ ...b, op: 'updateTodo', id: m[1] }]],
  ['POST', /^\/todos\/([^/]+)\/notes$/, (m, b) => [{ ...b, op: 'addTodoNotes', id: m[1] }]],
];

export function makeAiMiddleware({ store, tz, token, nowMs } = {}) {
  // Per-request env: the board timezone may come from the state itself.
  const envFor = (state) => ({ ...pickTimezone(state, tz), nowMs });

  const loadState = () => {
    let cur;
    try {
      cur = store.readStateStrict();
    } catch (err) {
      throw new ApiError(500, String(err.message) + ' Refusing to write; fix or restore data/state.json (backups are in data/backups/).');
    }
    if (!cur) throw new ApiError(503, 'No data/state.json exists yet. Open the app once so it creates the file, then retry.');
    return cur;
  };

  return (req, res, next) => {
    const rawUrl = req.url || '';
    const qi = rawUrl.indexOf('?');
    const urlPath = qi < 0 ? rawUrl : rawUrl.slice(0, qi);
    if (urlPath !== '/api/ai' && !urlPath.startsWith('/api/ai/')) return next();

    const run = async () => {
      if (token) {
        const auth = String(req.headers.authorization || '');
        if (auth !== 'Bearer ' + token) {
          throw new ApiError(401, 'Unauthorized: send "Authorization: Bearer <TIMELINE_AI_TOKEN>".');
        }
      }
      const sub = urlPath.slice('/api/ai'.length).replace(/\/+$/, '') || '/';
      const method = (req.method || 'GET').toUpperCase();
      const query = Object.fromEntries(new URLSearchParams(qi < 0 ? '' : rawUrl.slice(qi + 1)));
      // Behind a same-host reverse proxy (Caddy on the VM rewrites Host to
      // localhost:5173), advertise the public URL from X-Forwarded-* instead.
      const remote = (req.socket && req.socket.remoteAddress) || '';
      const viaLocalProxy = /^(127\.|::1$|::ffff:127\.)/.test(remote);
      const fwd = (h) => (viaLocalProxy && typeof req.headers[h] === 'string' ? req.headers[h].split(',')[0].trim() : '');
      const proto = fwd('x-forwarded-proto') || (req.socket && req.socket.encrypted ? 'https' : 'http');
      const hostHdr = fwd('x-forwarded-host') || req.headers.host || req.headers[':authority']; // HTTP/2 has :authority, no Host
      const baseUrl = hostHdr ? `${proto}://${hostHdr}` : '$BASE';

      if (sub === '/') {
        if (method !== 'GET') throw new ApiError(405, 'Use GET /api/ai.');
        let st = null;
        try {
          st = store.readStateStrict();
        } catch (err) {
          /* help must work even when the state is unreadable */
        }
        return jsonOut(res, 200, helpDoc(envFor(st), baseUrl));
      }
      if (sub === '/rev') {
        if (method !== 'GET') throw new ApiError(405, 'Use GET /api/ai/rev.');
        const cur = loadState();
        return jsonOut(res, 200, { ok: true, rev: cur && typeof cur.rev === 'number' ? cur.rev : 0 });
      }
      if (sub === '/board') {
        if (method !== 'GET') throw new ApiError(405, 'Use GET /api/ai/board.');
        const st = loadState();
        return jsonOut(res, 200, buildBoard(st, envFor(st), query));
      }

      // Mutations.
      let ops;
      let batch = false;
      let body = {};
      if (method !== 'GET') {
        const text = await readBody(req);
        if (text.trim()) {
          try {
            body = JSON.parse(text);
          } catch (err) {
            throw bad('Request body is not valid JSON: ' + err.message);
          }
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad('Request body must be a JSON object.');
      }
      if (sub === '/batch') {
        if (method !== 'POST') throw new ApiError(405, 'Use POST /api/ai/batch.');
        ops = body.ops;
        batch = true;
      } else {
        let matchedPath = false;
        for (const [m, re, build] of ROUTES) {
          const mm = re.exec(sub);
          if (!mm) continue;
          matchedPath = true;
          if (m !== method) continue;
          ops = build(mm, body, query);
          break;
        }
        if (!ops) {
          if (matchedPath) throw new ApiError(405, `Method ${method} not allowed on /api/ai${sub}. GET /api/ai lists every endpoint.`);
          throw new ApiError(404, `Unknown endpoint ${method} /api/ai${sub}. GET /api/ai lists every endpoint.`);
        }
      }

      // Read -> validate+apply -> commit, with no await in between (atomic in
      // Node) and under the cross-process lock (atomic across processes).
      const { out, rev } = store.withLock(() => {
        const cur = loadState();
        const out = applyOps(cur, ops, { ...envFor(cur), single: !batch });
        let rev = typeof cur.rev === 'number' ? cur.rev : 0;
        // lastWriteId marks the writer: never a client's writeId.
        if (out.changed) rev = store.commit(cur, out.next, { lastWriteId: 'ai-' + randomUUID() }).rev;
        return { out, rev };
      });
      const common = { ok: true, rev, changed: out.changed };
      if (batch) {
        return jsonOut(res, 200, { ...common, results: out.results, refs: out.refs, warnings: out.warnings });
      }
      const { op, ...rest } = out.results[0];
      return jsonOut(res, method === 'POST' && out.changed && /^create/.test(op) ? 201 : 200, { ...common, ...rest, warnings: out.warnings });
    };

    run().catch((err) => {
      if (err instanceof ApiError) {
        return jsonOut(res, err.status, { ok: false, error: err.message, ...err.extra });
      }
      if (err && err.code === 'STATE_LOCKED') return jsonOut(res, 503, { ok: false, error: String(err.message) });
      return jsonOut(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
    });
  };
}
