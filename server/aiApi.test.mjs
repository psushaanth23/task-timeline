// Plain-node tests for the AI API: `node server/aiApi.test.mjs`
//
// Safety: the real data/state.json is only READ (to copy its exact persisted
// shapes into a temp dir); every write happens inside os.tmpdir(). A sha256 of
// the real file is checked before/after to prove it was never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  applyOps,
  buildBoard,
  helpDoc,
  makeAiMiddleware,
  windowOriginMs,
  civilToEpoch,
  isoInTz,
  parseTime,
  makeCtx,
  pickTimezone,
  ApiError,
} from './aiApi.js';
import { makeStore } from './stateStore.js';
import { makeStateMiddleware } from './stateApi.js';
import { hydrateTodos } from '../src/lib/todos.js';
import { PALETTE, LAYOUT } from '../src/lib/constants.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const realFile = path.resolve(here, '..', 'data', 'state.json');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const realShaBefore = fs.existsSync(realFile) ? sha(realFile) : null;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ai-test-'));
assert.ok(tmp.startsWith(os.tmpdir()), 'temp dir must live under tmpdir');

let pass = 0;
let fail = 0;
const failures = [];
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const clone = (x) => JSON.parse(JSON.stringify(x));
const MIN = 60000;

// ---- fixture: real state copy + a few pre-existing on-board tasks (temp only) ----
const realState = JSON.parse(fs.readFileSync(realFile, 'utf8'));
const TZ = 'Asia/Bangkok'; // +07:00, no DST
const NOW = Date.parse('2026-11-16T07:30:00Z'); // 14:30 local
const env = { tz: TZ, nowMs: () => NOW };
const ORIGIN = windowOriginMs(NOW, TZ); // 2026-11-13T00:00+07:00

function fixture() {
  const s = clone(realState);
  // the real file may have an empty board; inject realistic pre-existing tasks
  const lane = 1;
  s.tasks = [
    { id: 'idPRE1', title: 'Pre-existing A', lane, start: 4440, duration: 60, done: false, parentIds: [], notes: 'old notes', startMs: ORIGIN + 4440 * MIN },
    { id: 'idPRE2', title: 'Pre-existing B', lane, start: 4500, duration: 30, done: true, completedAt: 1700000000000, parentIds: ['idPRE1'], notes: '', startMs: ORIGIN + 4500 * MIN, todoId: 'tdPRE' },
    // legacy task: no startMs, positional start against the saved origin
    { id: 'idPRE3', title: 'Legacy', lane: 2, start: 100, duration: 20, parentIds: [], notes: '' },
  ];
  s.todos = [
    ...s.todos,
    { id: 'tdPRE', title: 'Linked todo', notes: '', parentId: null, done: true, taskId: 'idPRE2', createdAt: 1, deletedAt: null },
    { id: 'tdDEL', title: 'Deleted todo', notes: '', parentId: null, done: false, taskId: null, createdAt: 2, deletedAt: 12345 },
  ];
  return s;
}
const run = (state, ops, opts) => applyOps(state, ops, { ...env, ...opts });
const one = (state, op) => run(state, [op], { single: true });
const throws = (fn, status, re) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ApiError, 'expected ApiError, got ' + e);
    assert.equal(e.status, status, `status ${e.status}: ${e.message}`);
    if (re) assert.match(e.message, re);
    return e;
  }
  assert.fail('expected an ApiError(' + status + ') but nothing was thrown');
};

// Everything pre-existing that is NOT in `allowed` (set of ids per collection)
// must be deep-equal before/after.
function assertPreserved(before, after, { tasks = [], todos = [], tracksAppended = true } = {}) {
  for (const k of Object.keys(before)) {
    if (['tasks', 'todos', 'tracks'].includes(k)) continue;
    assert.deepEqual(after[k], before[k], `top-level key "${k}" changed`);
  }
  for (const t of before.tasks) {
    if (tasks.includes(t.id)) continue;
    assert.deepEqual(after.tasks.find((x) => x.id === t.id), t, `task ${t.id} changed`);
  }
  for (const t of before.todos) {
    if (todos.includes(t.id)) continue;
    assert.deepEqual(after.todos.find((x) => x.id === t.id), t, `todo ${t.id} changed`);
  }
  before.tracks.forEach((tr, i) => assert.deepEqual(after.tracks[i], tr, `track ${tr.id} changed/reordered`));
  assert.ok(after.tracks.length >= before.tracks.length);
  // relative order of pre-existing tasks/todos preserved
  const order = (arr, ids) => arr.filter((x) => ids.has(x.id)).map((x) => x.id);
  assert.deepEqual(order(after.todos, new Set(before.todos.map((x) => x.id))), before.todos.map((x) => x.id));
  assert.deepEqual(order(after.tasks, new Set(before.tasks.map((x) => x.id))), before.tasks.map((x) => x.id));
}

// ============================ time / window ============================

test('window origin = local midnight 3 days ago in the board timezone', () => {
  assert.equal(isoInTz(ORIGIN, TZ), '2026-11-13T00:00:00+07:00');
  assert.equal(isoInTz(windowOriginMs(NOW, 'UTC'), 'UTC'), '2026-11-13T00:00:00+00:00');
  // 2026-11-16T07:30Z is still Nov 15 23:30 in LA (PST, -08:00)
  assert.equal(isoInTz(windowOriginMs(NOW, 'America/Los_Angeles'), 'America/Los_Angeles'), '2026-11-12T00:00:00-08:00');
  // the same instant is a different board in different zones
  assert.notEqual(windowOriginMs(NOW, 'UTC'), windowOriginMs(NOW, TZ));
});

test('civilToEpoch handles DST (LA, 2026-03-08 spring forward)', () => {
  const tz = 'America/Los_Angeles';
  assert.equal(isoInTz(civilToEpoch(2026, 3, 8, 0, 0, 0, tz), tz), '2026-03-08T00:00:00-08:00');
  assert.equal(isoInTz(civilToEpoch(2026, 3, 9, 0, 0, 0, tz), tz), '2026-03-09T00:00:00-07:00');
  assert.equal(isoInTz(civilToEpoch(2026, 7, 4, 12, 0, 0, tz), tz), '2026-07-04T12:00:00-07:00');
  // window origin computed across the DST change lands on local midnight
  const now = civilToEpoch(2026, 3, 10, 12, 0, 0, tz);
  assert.equal(isoInTz(windowOriginMs(now, tz), tz), '2026-03-07T00:00:00-08:00');
});

test('parseTime: offset is absolute, naive uses TIMELINE_TZ, now, HH:MM, errors', () => {
  const ctx = makeCtx({ tasks: [], tracks: [], todos: [] }, env);
  assert.equal(parseTime('2026-11-16T14:00:00+07:00', ctx, 'start'), Date.parse('2026-11-16T07:00:00Z'));
  assert.equal(parseTime('2026-11-16T07:00:00Z', ctx, 'start'), Date.parse('2026-11-16T07:00:00Z'));
  assert.equal(parseTime('2026-11-16T14:00:00-05:00', ctx, 'start'), Date.parse('2026-11-16T19:00:00Z'));
  assert.equal(parseTime('2026-11-16T14:00', ctx, 'start'), Date.parse('2026-11-16T07:00:00Z'));
  assert.equal(parseTime('2026-11-16 14:00', ctx, 'start'), Date.parse('2026-11-16T07:00:00Z'));
  assert.equal(parseTime('now', ctx, 'start'), NOW);
  assert.equal(parseTime('09:15', ctx, 'start'), Date.parse('2026-11-16T02:15:00Z'));
  for (const badIn of ['tomorrow-ish', '2026-13-01T10:00', '2026-02-30T10:00', '25:00', '', 5 === 5 ? {} : 0]) {
    throws(() => parseTime(badIn, ctx, 'start'), 400);
  }
});

// ============================ help / board ============================

test('help document is self-describing', () => {
  const h = helpDoc(env, 'http://x');
  assert.equal(h.ok, true);
  assert.equal(h.timezone, TZ);
  const paths = h.endpoints.map((e) => e.method + ' ' + e.path);
  for (const p of [
    'GET /api/ai', 'GET /api/ai/rev', 'GET /api/ai/board', 'POST /api/ai/tracks', 'POST /api/ai/tasks', 'PATCH /api/ai/tasks/:id',
    'POST /api/ai/tasks/:id/complete', 'POST /api/ai/tasks/:id/uncomplete', 'POST /api/ai/tasks/:id/notes',
    'POST /api/ai/links', 'DELETE /api/ai/links', 'POST /api/ai/todos', 'PATCH /api/ai/todos/:id',
    'POST /api/ai/todos/:id/notes', 'POST /api/ai/batch',
  ]) assert.ok(paths.includes(p), 'help missing ' + p);
  assert.ok(h.endpoints.every((e) => e.purpose));
  assert.equal(h.board.start, '2026-11-13T00:00:00+07:00');
  assert.equal(h.board.end, '2026-11-18T00:00:00+07:00');
  assert.equal(h.board.days, LAYOUT.totalMin / 1440);
});

test('board view: shape, ISO times, soft-deleted todos excluded, dependsOn/dependents', () => {
  const s = fixture();
  const b = buildBoard(s, env);
  assert.equal(b.timezone, TZ);
  assert.equal(b.now, '2026-11-16T14:30:00+07:00');
  assert.equal(b.window.start, '2026-11-13T00:00:00+07:00');
  assert.equal(b.tracks.length, s.tracks.length);
  assert.deepEqual(Object.keys(b.tracks[0]), ['id', 'name', 'color', 'index']);
  const a = b.tasks.find((t) => t.id === 'idPRE1');
  assert.deepEqual(Object.keys(a), ['id', 'title', 'trackId', 'trackName', 'start', 'end', 'durationMin', 'done', 'completedAt', 'notes', 'dependsOn', 'dependents']);
  assert.equal(a.start, isoInTz(ORIGIN + 4440 * MIN, TZ));
  assert.equal(a.end, isoInTz(ORIGIN + 4500 * MIN, TZ));
  assert.deepEqual(a.dependents, ['idPRE2']);
  const bb = b.tasks.find((t) => t.id === 'idPRE2');
  assert.deepEqual(bb.dependsOn, ['idPRE1']);
  assert.equal(bb.completedAt, isoInTz(1700000000000, TZ));
  // legacy task (no startMs): derived from start against the saved origin
  const lg = b.tasks.find((t) => t.id === 'idPRE3');
  assert.equal(lg.start, isoInTz(s.origin + 100 * MIN, TZ));
  // todos: tree, no soft-deleted
  const flat = [];
  const walk = (n) => n.forEach((x) => (flat.push(x), walk(x.children)));
  walk(b.todos);
  assert.ok(!flat.some((x) => x.id === 'tdDEL'));
  const live = s.todos.filter((t) => !t.deletedAt);
  assert.equal(flat.length, live.length);
  assert.ok(b.todos.every((n) => Array.isArray(n.children)));
  // filters
  assert.equal(buildBoard(s, env, { track: s.tracks[1].name.toUpperCase() }).tasks.length, 2);
  assert.equal(buildBoard(s, env, { done: 'true' }).tasks.length, 1);
  assert.equal(buildBoard(s, env, { todos: 'false' }).todos, undefined);
  assert.equal(buildBoard(s, env, { date: '2026-11-16' }).tasks.length, 2); // PRE1 02:00, PRE2 03:15 local on Nov 16
  assert.equal(buildBoard(s, env, { date: '2026-11-15' }).tasks.length, 0);
});

// ============================ tracks ============================

test('createTrack: default color = next unused palette color; appended; no reorder', () => {
  const s = fixture();
  const r = one(s, { op: 'createTrack', name: 'Research' });
  assert.equal(r.changed, true);
  const tr = r.results[0].track;
  assert.equal(tr.name, 'Research');
  assert.equal(tr.index, s.tracks.length);
  const used = new Set(s.tracks.map((t) => t.color));
  assert.equal(tr.color, PALETTE.find((c) => !used.has(c)));
  const last = r.next.tracks[r.next.tracks.length - 1];
  assert.deepEqual(last, { id: tr.id, name: 'Research', color: tr.color, tagIds: [], createdBy: 'ai' });
  assertPreserved(s, r.next);
  assert.equal(s.tracks.length, r.next.tracks.length - 1, 'input state must not be mutated');
});

test('createTrack: explicit color, duplicates (case-insensitive), bad color/name', () => {
  const s = fixture();
  assert.equal(one(s, { op: 'createTrack', name: 'X', color: '#AABBCC' }).results[0].track.color, '#aabbcc');
  const dup = s.tracks[2].name;
  throws(() => one(s, { op: 'createTrack', name: dup.toUpperCase() }), 400, /already exists/);
  throws(() => one(s, { op: 'createTrack', name: '  ' + dup.toLowerCase() + ' ' }), 400, /already exists/);
  throws(() => one(s, { op: 'createTrack', name: 'Y', color: 'red' }), 400, /hex/);
  throws(() => one(s, { op: 'createTrack' }), 400, /name/);
});

// ============================ tasks ============================

test('createTask: explicit start (offset), shape mirrors client, startMs absolute', () => {
  const s = fixture();
  const r = one(s, { op: 'createTask', title: 'Write spec', track: s.tracks[3].name.toLowerCase(), start: '2026-11-16T16:00:00+07:00', durationMin: 60, notes: '- [ ] a' });
  const v = r.results[0].task;
  assert.equal(v.start, '2026-11-16T16:00:00+07:00');
  assert.equal(v.end, '2026-11-16T17:00:00+07:00');
  assert.equal(v.trackName, s.tracks[3].name);
  const raw = r.next.tasks.find((t) => t.id === v.id);
  const startMin = (Date.parse('2026-11-16T09:00:00Z') - ORIGIN) / MIN;
  assert.deepEqual(raw, { id: v.id, title: 'Write spec', lane: 3, start: startMin, duration: 60, done: false, parentIds: [], notes: '- [ ] a', startMs: ORIGIN + startMin * MIN, createdBy: 'ai' });
  assert.match(v.id, /^id\d+$/);
  assertPreserved(s, r.next);
});

test('createTask: naive ISO read in board tz; UTC "Z" absolute; "now" and HH:MM', () => {
  const s = fixture();
  const t = (start) => one(s, { op: 'createTask', title: 'T', track: 'timeline', start }).results[0].task.start;
  assert.equal(t('2026-11-16T18:00'), '2026-11-16T18:00:00+07:00');
  assert.equal(t('2026-11-16T11:00:00Z'), '2026-11-16T18:00:00+07:00');
  assert.equal(t('now'), '2026-11-16T14:30:00+07:00');
  assert.equal(t('19:30'), '2026-11-16T19:30:00+07:00');
});

test('createTask: snapping to the 10-min grid yields warnings', () => {
  const s = fixture();
  const r = one(s, { op: 'createTask', title: 'S', track: 'Timeline', start: '2026-11-16T14:03', durationMin: 27 });
  assert.equal(r.results[0].task.start, '2026-11-16T14:00:00+07:00');
  assert.equal(r.results[0].task.durationMin, 30);
  assert.equal(r.warnings.length, 2);
  const r2 = one(s, { op: 'createTask', title: 'S', track: 'Timeline', start: '2026-11-16T14:06', durationMin: 3 });
  assert.equal(r2.results[0].task.start, '2026-11-16T14:10:00+07:00');
  assert.equal(r2.results[0].task.durationMin, 10);
});

test('createTask: default slot = first free slot at/after now on that track', () => {
  const s = fixture();
  // put two tasks on the track covering now: 14:30-15:30 and 15:30-16:00
  let st = s;
  st = one(st, { op: 'createTask', title: 'blocker1', track: 'Timeline', start: '14:30', durationMin: 60 }).next;
  st = one(st, { op: 'createTask', title: 'blocker2', track: 'Timeline', start: '15:30', durationMin: 30 }).next;
  const r = one(st, { op: 'createTask', title: 'auto', track: 'Timeline' });
  assert.equal(r.results[0].task.start, '2026-11-16T16:00:00+07:00');
  assert.equal(r.results[0].task.durationMin, 30);
  // another track: lands right at now (rounded up to the grid)
  const r2 = one(st, { op: 'createTask', title: 'auto2', track: 'Work' });
  assert.equal(r2.results[0].task.start, '2026-11-16T14:30:00+07:00');
  // a gap that is too small is skipped
  let g = one(s, { op: 'createTask', title: 'g1', track: 'Code', start: '14:30', durationMin: 30 }).next;
  g = one(g, { op: 'createTask', title: 'g2', track: 'Code', start: '15:10', durationMin: 30 }).next; // gap 15:00-15:10
  assert.equal(one(g, { op: 'createTask', title: 'g3', track: 'Code', durationMin: 30 }).results[0].task.start, '2026-11-16T15:40:00+07:00');
});

test('createTask: after = starts at end of that task, same track, adds dependency', () => {
  const s = fixture();
  const r = run(s, [
    { op: 'createTask', ref: 'a', title: 'A', track: 'Timeline', start: '2026-11-16T16:00', durationMin: 60 },
    { op: 'createTask', ref: 'b', title: 'B', after: '$a', durationMin: 30 },
  ]);
  const [a, b] = r.results.map((x) => x.task);
  assert.equal(b.start, a.end);
  assert.equal(b.trackId, a.trackId);
  assert.deepEqual(b.dependsOn, [a.id]);
  assert.deepEqual(r.results[0].task.dependents, [b.id]);
  assert.deepEqual(r.refs, { a: a.id, b: b.id });
  // after + explicit start is ambiguous
  throws(() => one(s, { op: 'createTask', title: 'x', after: 'idPRE1', start: '17:00' }), 400, /either "start" or "after"/);
  // after + different explicit track
  const r2 = one(s, { op: 'createTask', title: 'x', after: 'idPRE1', track: 'Work' });
  assert.equal(r2.results[0].task.trackName, 'Work');
  assert.equal(r2.results[0].task.start, isoInTz(ORIGIN + 4500 * MIN, TZ));
});

test('createTask: dependsOn, unknown deps rejected, default track from dep', () => {
  const s = fixture();
  const r = one(s, { op: 'createTask', title: 'D', dependsOn: ['idPRE1', 'idPRE3'], track: 'Work' });
  assert.deepEqual(r.results[0].task.dependsOn, ['idPRE1', 'idPRE3']);
  throws(() => one(s, { op: 'createTask', title: 'D', track: 'Work', dependsOn: ['nope'] }), 400, /No task with dependsOn "nope"/);
  const r2 = one(s, { op: 'createTask', title: 'D2', dependsOn: 'idPRE1' });
  assert.equal(r2.results[0].task.trackId, s.tracks[1].id);
});

test('createTask: done:true stamps completedAt = now; hydrates as done', () => {
  const s = fixture();
  const v = one(s, { op: 'createTask', title: 'Did it', track: 'Work', start: '10:00', done: true }).results[0].task;
  assert.equal(v.done, true);
  assert.equal(v.completedAt, '2026-11-16T14:30:00+07:00');
});

test('createTask: validation (title, track, unknown track lists names, window)', () => {
  const s = fixture();
  throws(() => one(s, { op: 'createTask', track: 'Work' }), 400, /title/);
  throws(() => one(s, { op: 'createTask', title: 'x' }), 400, /"track" is required.*Available tracks: .*Work/s);
  const e = throws(() => one(s, { op: 'createTask', title: 'x', track: 'Nope' }), 400, /Unknown track "Nope"\. Available tracks: .*"Work"/);
  assert.ok(Array.isArray(e.extra.availableTracks));
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', start: 'banana' }), 400, /could not parse/);
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', durationMin: -5 }), 400, /positive/);
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', durationMin: 'abc' }), 400, /number/);
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', done: 'maybe' }), 400, /true or false/);
});

test('createTask: outside the board window -> 400 explaining the window', () => {
  const s = fixture();
  const before = clone(s);
  const early = throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-12T23:00:00+07:00' }), 400, /outside the board window/);
  assert.match(early.message, /2026-11-13T00:00:00\+07:00/);
  assert.match(early.message, /2026-11-18T00:00:00\+07:00/);
  assert.ok(early.extra.window);
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-18T00:00:00+07:00' }), 400, /outside/);
  // starts inside but spills past the end
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-17T23:30', durationMin: 60 }), 400, /outside/);
  // exactly fitting the last slot is fine
  assert.equal(one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-17T23:00', durationMin: 60 }).results[0].task.end, '2026-11-18T00:00:00+07:00');
  // first minute of the window is fine
  one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-13T00:00', durationMin: 10 });
  assert.deepEqual(s, before);
});

test('AI-created tasks survive the client hydrate path (hydrateTasks + isOffCanvas)', () => {
  // Replicates App.hydrateTasks / isOffCanvas verbatim.
  const hydrateTasks = (raw, originMs) =>
    raw.map((t) => {
      const parentIds = Array.isArray(t.parentIds) ? t.parentIds : t.parentId ? [t.parentId] : [];
      const start = typeof t.startMs === 'number' ? Math.round((t.startMs - originMs) / MIN) : Math.round(t.start || 0);
      const out = { ...t, start, done: !!t.done, parentIds, notes: typeof t.notes === 'string' ? t.notes : '' };
      delete out.startMs;
      return out;
    });
  const isOff = (t) => t.start + (t.duration || 0) <= 0 || t.start >= LAYOUT.totalMin;
  const s = fixture();
  const r = run(s, [
    { op: 'createTask', ref: 'a', title: 'First minute', track: 'Work', start: '2026-11-13T00:00', durationMin: 10 },
    { op: 'createTask', ref: 'b', title: 'Last slot', track: 'Work', start: '2026-11-17T23:50', durationMin: 10, done: true },
    { op: 'createTask', ref: 'c', title: 'mid', track: 'Code', start: 'now', dependsOn: ['$a', '$b'] },
  ]);
  const hyd = hydrateTasks(r.next.tasks, ORIGIN);
  for (const id of Object.values(r.refs)) {
    const raw = r.next.tasks.find((t) => t.id === id);
    const h = hyd.find((t) => t.id === id);
    assert.equal(h.start, raw.start, 'client re-derives the same start from startMs');
    assert.ok(!isOff(h), 'must not be swept to the backlog');
    assert.ok(h.lane >= 0 && h.lane < r.next.tracks.length);
    assert.ok(Number.isInteger(h.duration) && h.duration >= 10 && h.duration % 10 === 0);
    assert.ok(Array.isArray(h.parentIds) && typeof h.notes === 'string');
  }
  // dependencies reference tasks that stay on the board (partitionOffCanvas would prune otherwise)
  const ids = new Set(hyd.map((t) => t.id));
  hyd.forEach((t) => t.parentIds.forEach((p) => assert.ok(ids.has(p), 'dangling parentId ' + p)));
});

test('updateTask: title/start/duration/track/notes/appendNotes/done', () => {
  const s = fixture();
  const r = one(s, { op: 'updateTask', id: 'idPRE1', title: 'Renamed', start: '2026-11-16T20:00', durationMin: 90, track: 'Work', notes: 'fresh', appendNotes: 'extra para' });
  const v = r.results[0].task;
  assert.equal(v.title, 'Renamed');
  assert.equal(v.start, '2026-11-16T20:00:00+07:00');
  assert.equal(v.end, '2026-11-16T21:30:00+07:00');
  assert.equal(v.trackName, 'Work');
  assert.equal(v.notes, 'fresh\n\nextra para');
  const raw = r.next.tasks.find((t) => t.id === 'idPRE1');
  assert.equal(raw.lane, s.tracks.findIndex((t) => t.name === 'Work'));
  assert.equal(raw.startMs, ORIGIN + raw.start * MIN);
  assertPreserved(s, r.next, { tasks: ['idPRE1'] });
  // dependencies of the patched task are kept
  assert.deepEqual(r.next.tasks.find((t) => t.id === 'idPRE2').parentIds, ['idPRE1']);
  // legacy task (no startMs) gains startMs when its time is patched, other fields untouched
  const r2 = one(s, { op: 'updateTask', id: 'idPRE3', start: '2026-11-15T10:00' });
  const lg = r2.next.tasks.find((t) => t.id === 'idPRE3');
  assert.equal(typeof lg.startMs, 'number');
  assert.equal(lg.title, 'Legacy');
  // only duration given: start stays
  const r3 = one(s, { op: 'updateTask', id: 'idPRE1', durationMin: 120 });
  assert.equal(r3.results[0].task.start, isoInTz(ORIGIN + 4440 * MIN, TZ));
  assert.equal(r3.results[0].task.durationMin, 120);
});

test('updateTask: validation and no-op detection', () => {
  const s = fixture();
  throws(() => one(s, { op: 'updateTask', id: 'zzz', title: 'x' }), 404, /No task with id "zzz"/);
  throws(() => one(s, { op: 'updateTask', id: 'idPRE1' }), 400, /Nothing to update/);
  throws(() => one(s, { op: 'updateTask', id: 'idPRE1', start: '2026-12-25T10:00' }), 400, /outside the board window/);
  throws(() => one(s, { op: 'updateTask', id: 'idPRE1', track: 'Nope' }), 400, /Unknown track/);
  throws(() => one(s, { op: 'updateTask', id: 'idPRE1', title: '' }), 400, /empty/);
  const same = one(s, { op: 'updateTask', id: 'idPRE1', title: 'Pre-existing A' });
  assert.equal(same.changed, false);
  assert.deepEqual(same.next, s);
});

test('done/completedAt: complete, uncomplete, idempotent, linked todo sync', () => {
  const s = fixture();
  const c = one(s, { op: 'completeTask', id: 'idPRE1' });
  const raw = c.next.tasks.find((t) => t.id === 'idPRE1');
  assert.equal(raw.done, true);
  assert.equal(raw.completedAt, NOW);
  assert.equal(c.results[0].task.completedAt, '2026-11-16T14:30:00+07:00');
  // already-done task keeps its original completedAt and reports no change
  const again = one(s, { op: 'completeTask', id: 'idPRE2' });
  assert.equal(again.changed, false);
  assert.equal(again.next.tasks.find((t) => t.id === 'idPRE2').completedAt, 1700000000000);
  // uncomplete clears it (client: completedAt = null) and un-ticks the linked todo
  const u = one(s, { op: 'uncompleteTask', id: 'idPRE2' });
  const ut = u.next.tasks.find((t) => t.id === 'idPRE2');
  assert.equal(ut.done, false);
  assert.equal(ut.completedAt, null);
  assert.equal(u.next.todos.find((t) => t.id === 'tdPRE').done, false);
  assertPreserved(s, u.next, { tasks: ['idPRE2'], todos: ['tdPRE'] });
  // uncomplete of a never-completed task is a no-op (no stray completedAt key)
  const nu = one(s, { op: 'uncompleteTask', id: 'idPRE1' });
  assert.equal(nu.changed, false);
  assert.ok(!('completedAt' in nu.next.tasks.find((t) => t.id === 'idPRE1')));
  // via PATCH done
  const p = one(s, { op: 'updateTask', id: 'idPRE1', done: true });
  assert.equal(p.next.tasks.find((t) => t.id === 'idPRE1').completedAt, NOW);
  const p2 = one(p.next, { op: 'updateTask', id: 'idPRE1', done: false });
  assert.equal(p2.next.tasks.find((t) => t.id === 'idPRE1').completedAt, null);
});

test('notes: append as new markdown paragraph, trim, empty base, errors', () => {
  const s = fixture();
  const r = one(s, { op: 'addTaskNotes', id: 'idPRE1', text: '  second  ' });
  assert.equal(r.results[0].task.notes, 'old notes\n\nsecond');
  const r2 = one(r.next, { op: 'addTaskNotes', id: 'idPRE1', text: 'third' });
  assert.equal(r2.results[0].task.notes, 'old notes\n\nsecond\n\nthird');
  const r3 = one(s, { op: 'addTaskNotes', id: 'idPRE2', text: 'first' });
  assert.equal(r3.results[0].task.notes, 'first');
  throws(() => one(s, { op: 'addTaskNotes', id: 'idPRE1', text: '' }), 400, /text/);
  throws(() => one(s, { op: 'addTaskNotes', id: 'nope', text: 'x' }), 404);
});

// ============================ links ============================

test('links: add, idempotent, unlink, idempotent unlink', () => {
  const s = fixture();
  const l = one(s, { op: 'link', from: 'idPRE3', to: 'idPRE1' });
  assert.equal(l.changed, true);
  assert.deepEqual(l.next.tasks.find((t) => t.id === 'idPRE1').parentIds, ['idPRE3']);
  assert.deepEqual(l.results[0].link, { from: 'idPRE3', to: 'idPRE1', linked: true });
  const again = one(l.next, { op: 'link', from: 'idPRE3', to: 'idPRE1' });
  assert.equal(again.changed, false);
  assert.deepEqual(again.next, l.next);
  const un = one(l.next, { op: 'unlink', from: 'idPRE3', to: 'idPRE1' });
  assert.deepEqual(un.next.tasks.find((t) => t.id === 'idPRE1').parentIds, []);
  assert.equal(one(un.next, { op: 'unlink', from: 'idPRE3', to: 'idPRE1' }).changed, false);
  assertPreserved(s, l.next, { tasks: ['idPRE1'] });
});

test('links: reject self, unknown ids, direct and transitive cycles', () => {
  const s = fixture();
  throws(() => one(s, { op: 'link', from: 'idPRE1', to: 'idPRE1' }), 400, /itself/);
  throws(() => one(s, { op: 'link', from: 'ghost', to: 'idPRE1' }), 400, /No task with from "ghost"/);
  throws(() => one(s, { op: 'link', from: 'idPRE1', to: 'ghost' }), 400, /No task with to "ghost"/);
  // idPRE2 depends on idPRE1 -> making idPRE1 depend on idPRE2 is a cycle
  throws(() => one(s, { op: 'link', from: 'idPRE2', to: 'idPRE1' }), 400, /Cycle/);
  // transitive: PRE1 <- PRE2 <- PRE3 ; PRE3 -> PRE1 would loop
  const chain = one(s, { op: 'link', from: 'idPRE2', to: 'idPRE3' }).next;
  const e = throws(() => one(chain, { op: 'link', from: 'idPRE3', to: 'idPRE1' }), 400, /Cycle/);
  assert.match(e.message, /Legacy/);
});

// ============================ todos ============================

test('todos: create root + nested (placed after parent subtree), shape matches hydrateTodos', () => {
  const s = fixture();
  const r = run(s, [
    { op: 'createTodo', ref: 'p', text: 'Parent' },
    { op: 'createTodo', ref: 'c1', text: 'Child 1', parentId: '$p' },
    { op: 'createTodo', ref: 'g', text: 'Grandchild', parentId: '$c1', notes: 'gn' },
    { op: 'createTodo', ref: 'c2', text: 'Child 2', parentId: '$p', done: true },
  ]);
  const ids = r.refs;
  const order = r.next.todos.map((t) => t.id);
  const at = (k) => order.indexOf(ids[k]);
  assert.ok(at('p') < at('c1') && at('c1') < at('g') && at('g') < at('c2'), 'child2 lands after child1 subtree');
  assert.equal(r.next.todos[at('c1')].parentId, ids.p);
  assert.equal(r.next.todos[at('g')].parentId, ids.c1);
  assert.equal(r.next.todos[at('p')].parentId, null);
  assert.equal(r.next.todos[at('c2')].done, true);
  // exact client shape
  assert.deepEqual(Object.keys(r.next.todos[at('p')]).sort(), ['createdAt', 'createdBy', 'deletedAt', 'done', 'id', 'notes', 'parentId', 'taskId', 'title']);
  // the client's hydrateTodos must keep every AI-created field intact
  const hyd = hydrateTodos(r.next.todos);
  Object.values(ids).forEach((id) => assert.deepEqual(hyd.find((t) => t.id === id), r.next.todos.find((t) => t.id === id)));
  // pre-existing todos hydrate unchanged too (sanity: we did not break parentIds)
  assertPreserved(s, r.next);
  // board tree reflects the nesting
  const b = buildBoard(r.next, env);
  const root = b.todos.find((n) => n.id === ids.p);
  assert.deepEqual(root.children.map((c) => c.id), [ids.c1, ids.c2]);
  assert.equal(root.children[0].children[0].id, ids.g);
  assert.equal(root.children[0].children[0].notes, 'gn');
});

test('todos: validation (empty text, unknown/deleted parent, depth cap)', () => {
  const s = fixture();
  throws(() => one(s, { op: 'createTodo', text: '' }), 400, /text/);
  throws(() => one(s, { op: 'createTodo', text: 'x', parentId: 'ghost' }), 400, /No to-do with parentId/);
  throws(() => one(s, { op: 'createTodo', text: 'x', parentId: 'tdDEL' }), 400, /deleted bin/);
  const ops = [{ op: 'createTodo', ref: 'l0', text: 'L0' }];
  for (let i = 1; i <= 5; i++) ops.push({ op: 'createTodo', ref: 'l' + i, text: 'L' + i, parentId: '$l' + (i - 1) });
  const e = throws(() => run(s, ops), 400, /capped at 5 levels/);
  assert.equal(e.extra.failedOpIndex, 5);
  run(s, ops.slice(0, 5)); // 5 levels (depth 0..4) is fine
});

test('todos: update text/done/notes/appendNotes; done cascades to subtree + linked tasks', () => {
  const s = fixture();
  const base = run(s, [
    { op: 'createTodo', ref: 'p', text: 'P' },
    { op: 'createTodo', ref: 'c', text: 'C', parentId: '$p' },
  ]);
  const { p, c } = base.refs;
  const r = one(base.next, { op: 'updateTodo', id: p, text: 'P2', done: true, notes: 'n1', appendNotes: 'n2' });
  const pt = r.next.todos.find((t) => t.id === p);
  assert.equal(pt.title, 'P2');
  assert.equal(pt.notes, 'n1\n\nn2');
  assert.equal(r.next.todos.find((t) => t.id === c).done, true, 'ticking a parent ticks its children');
  assert.equal(r.results[0].todo.text, 'P2');
  // linked todo<->task sync (title, notes, done+completedAt)
  const lt = one(s, { op: 'updateTodo', id: 'tdPRE', text: 'Linked renamed', notes: 'shared', done: false });
  assert.equal(lt.next.tasks.find((t) => t.id === 'idPRE2').title, 'Linked renamed');
  assert.equal(lt.next.tasks.find((t) => t.id === 'idPRE2').notes, 'shared');
  assert.equal(lt.next.tasks.find((t) => t.id === 'idPRE2').done, false);
  assert.equal(lt.next.tasks.find((t) => t.id === 'idPRE2').completedAt, null);
  assert.ok(lt.results[0].linkedTask);
  // errors
  throws(() => one(s, { op: 'updateTodo', id: 'ghost', done: true }), 404);
  throws(() => one(s, { op: 'updateTodo', id: 'tdDEL', done: true }), 400, /deleted bin/);
  throws(() => one(s, { op: 'updateTodo', id: 'tdPRE' }), 400, /Nothing to update/);
  // todo notes endpoint
  const n = one(s, { op: 'addTodoNotes', id: 'tdPRE', text: 'more' });
  assert.equal(n.results[0].todo.notes, 'more');
  assert.equal(n.next.tasks.find((t) => t.id === 'idPRE2').notes, 'more');
  throws(() => one(s, { op: 'addTodoNotes', id: 'tdDEL', text: 'x' }), 400);
});

// ============================ batch ============================

test('batch: refs resolve across ops; one result per op; refs map returned', () => {
  const s = fixture();
  const r = run(s, [
    { op: 'createTrack', ref: 't', name: 'Launch' },
    { op: 'createTask', ref: 'a', title: 'Design', track: '$t', start: '09:00', durationMin: 60 },
    { op: 'createTask', ref: 'b', title: 'Build', after: '$a', durationMin: 120 },
    { op: 'createTask', ref: 'c', title: 'Ship', track: 'launch', start: '14:00' },
    { op: 'link', from: '$b', to: '$c' },
    { op: 'updateTask', id: '$c', appendNotes: 'go!' },
    { op: 'completeTask', id: '$a' },
    { op: 'createTodo', ref: 'td', text: 'Plan' },
    { op: 'createTodo', text: 'sub', parentId: '$td' },
  ]);
  assert.equal(r.results.length, 9);
  assert.equal(r.changed, true);
  const [, a, b, c] = r.results;
  assert.equal(a.task.trackName, 'Launch');
  assert.deepEqual(b.task.dependsOn, [a.task.id]);
  const final = buildBoard(r.next, env);
  const ft = (id) => final.tasks.find((t) => t.id === id);
  assert.deepEqual(ft(c.task.id).dependsOn, [b.task.id]);
  assert.equal(ft(c.task.id).notes, 'go!');
  assert.equal(ft(a.task.id).done, true);
  assert.deepEqual(Object.keys(r.refs).sort(), ['a', 'b', 'c', 't', 'td']);
  assertPreserved(s, r.next);
});

test('batch: all-or-nothing — a failing op leaves the input state untouched', () => {
  const s = fixture();
  const snapshot = clone(s);
  const e = throws(
    () =>
      run(s, [
        { op: 'createTrack', name: 'Will not persist' },
        { op: 'createTask', ref: 'a', title: 'ok', track: 'Work', start: '10:00' },
        { op: 'link', from: '$a', to: 'idPRE1' },
        { op: 'createTask', title: 'bad', track: 'Work', start: '2030-01-01T00:00' },
      ]),
    400,
    /ops\[3\] \(createTask\).*outside the board window/s,
  );
  assert.equal(e.extra.failedOpIndex, 3);
  assert.match(e.extra.note, /No changes were written/);
  assert.deepEqual(s, snapshot);
  // unknown ref / ref used before definition / duplicate ref / unknown op / bad shapes
  throws(() => run(s, [{ op: 'link', from: '$x', to: 'idPRE1' }]), 400, /unknown reference "\$x"/);
  throws(() => run(s, [{ op: 'createTask', ref: 'a', title: 'x', track: 'Work' }, { op: 'createTask', ref: 'a', title: 'y', track: 'Work' }]), 400, /already defined/);
  throws(() => run(s, [{ op: 'explode' }]), 400, /Unknown op "explode".*Supported ops/);
  throws(() => run(s, [null]), 400, /JSON object/);
  throws(() => run(s, []), 400, /non-empty/);
  throws(() => run(s, 'nope'), 400);
  throws(() => run(s, Array.from({ length: 201 }, () => ({ op: 'completeTask', id: 'idPRE1' }))), 400, /Too many ops/);
  assert.deepEqual(s, snapshot);
  // a cycle inside a batch also aborts the whole batch
  throws(
    () => run(s, [{ op: 'createTrack', name: 'Zed' }, { op: 'link', from: 'idPRE2', to: 'idPRE1' }]),
    400,
    /ops\[1\].*Cycle/s,
  );
});

test('batch: op names are case-insensitive; unknown fields produce warnings, not failures', () => {
  const s = fixture();
  const r = run(s, [{ op: 'CREATETASK', title: 'x', track: 'Work', start: '10:00', colour: 'red' }]);
  assert.equal(r.results[0].op, 'createTask');
  assert.ok(r.warnings.some((w) => /unknown field.*colour/.test(w)));
});

test('pure functions never mutate the input state', () => {
  const s = fixture();
  const snap = clone(s);
  run(s, [{ op: 'createTask', title: 'x', track: 'Work' }, { op: 'createTodo', text: 'y' }]);
  buildBoard(s, env);
  assert.deepEqual(s, snap);
});

// ============================ the "nothing else changes" sweep ============================

test('preservation: a big mixed batch touches only targeted records (real data shapes)', () => {
  const s = fixture();
  const before = clone(s);
  const r = run(s, [
    { op: 'createTrack', ref: 'tr', name: 'AI Track' },
    { op: 'createTask', ref: 'n1', title: 'N1', track: '$tr', start: '10:00' },
    { op: 'createTask', ref: 'n2', title: 'N2', after: '$n1' },
    { op: 'updateTask', id: 'idPRE1', appendNotes: 'touched' },
    { op: 'createTodo', ref: 'tn', text: 'new todo' },
    { op: 'updateTodo', id: 'tdPRE', notes: 'edited' },
  ]);
  assertPreserved(before, r.next, { tasks: ['idPRE1', 'idPRE2'], todos: ['tdPRE'] });
  assert.deepEqual(s, before);
  // explicitly check the big untouched collections byte-for-byte
  for (const k of ['backlog', 'tags', 'dividers', 'deletedTracks', 'view', 'origin', 'rev']) {
    assert.equal(JSON.stringify(r.next[k]), JSON.stringify(before[k]), k + ' changed');
  }
  assert.equal(JSON.stringify(r.next.tracks.slice(0, before.tracks.length)), JSON.stringify(before.tracks));
  assert.equal(r.next.todos.length, before.todos.length + 1);
  assert.equal(r.next.tasks.length, before.tasks.length + 2);
  // every pre-existing todo (incl. soft-deleted) still has its exact record
  const ed = r.next.todos.find((t) => t.id === 'tdPRE');
  assert.deepEqual({ ...ed, notes: before.todos.find((t) => t.id === 'tdPRE').notes }, before.todos.find((t) => t.id === 'tdPRE'));
  assert.ok(r.next.todos.find((t) => t.id === 'tdDEL').deletedAt === 12345);
  // the linked task mirrors the todo's edited notes
  assert.equal(r.next.tasks.find((t) => t.id === 'idPRE2').notes, 'edited');
});

// ============================ store + HTTP ============================

function listBackups(dir) {
  const d = path.join(dir, 'backups');
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => /^state-\d{4}-.*-rev\d+\.json$/.test(f)).sort() : [];
}
function freshDataDir(label) {
  const dir = fs.mkdtempSync(path.join(tmp, label + '-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...fixture(), rev: 41 }, null, 2));
  return dir;
}
async function withServer(dir, opts, fn) {
  const store = makeStore(dir, opts.storeOpts);
  const mw = makeAiMiddleware({ store, tz: TZ, nowMs: () => NOW, ...opts });
  const sm = makeStateMiddleware(store);
  const srv = http.createServer((req, res) => mw(req, res, () => sm(req, res, () => { res.statusCode = 404; res.end('{"fallthrough":true}'); })));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
  try {
    await fn(call, store);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

test('http: help + board + non-/api/ai paths fall through', async () => {
  const dir = freshDataDir('http1');
  await withServer(dir, {}, async (call) => {
    const h = await call('GET', '/api/ai');
    assert.equal(h.status, 200);
    assert.equal(h.json.timezone, TZ);
    assert.match(h.json.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const b = await call('GET', '/api/ai/board');
    assert.equal(b.status, 200);
    assert.equal(b.json.rev, 41);
    assert.deepEqual((await call('GET', '/api/ai/rev')).json, { ok: true, rev: 41 });
    assert.equal((await call('POST', '/api/ai/rev')).status, 405);
    assert.equal((await call('GET', '/api/nothing')).status, 404); // not ours; falls through
    assert.equal((await call('GET', '/api/state')).status, 200); // handled by the state middleware
    assert.equal((await call('GET', '/api/ai/nope')).status, 404);
    assert.equal((await call('PUT', '/api/ai/tasks')).status, 405);
    assert.equal((await call('GET', '/api/ai/batch')).status, 405);
  });
});

test('http: mutations bump rev once, write a backup, state.prev, atomically; 4xx writes nothing', async () => {
  const dir = freshDataDir('http2');
  const stateFile = path.join(dir, 'state.json');
  await withServer(dir, {}, async (call) => {
    assert.equal(listBackups(dir).length, 0);
    const t = await call('POST', '/api/ai/tracks', { name: 'Research' });
    assert.equal(t.status, 201);
    assert.equal(t.json.rev, 42);
    assert.equal(listBackups(dir).length, 1);
    assert.match(listBackups(dir)[0], /^state-\d{4}-.*-rev000041\.json$/);
    assert.ok(fs.existsSync(path.join(dir, 'state.prev.json')));
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).rev, 42);
    assert.ok(typeof JSON.parse(fs.readFileSync(stateFile, 'utf8')).savedAt === 'number');
    assert.ok(!fs.existsSync(stateFile + '.tmp'));

    const a = await call('POST', '/api/ai/tasks', { title: 'Write spec', track: 'research', start: '2026-11-16T16:00', durationMin: 60 });
    assert.equal(a.status, 201);
    assert.equal(a.json.rev, 43);
    const aid = a.json.task.id;
    const b = await call('POST', '/api/ai/tasks', { title: 'Review', after: aid });
    assert.equal(b.json.task.start, a.json.task.end);
    const bid = b.json.task.id;
    assert.equal((await call('PATCH', `/api/ai/tasks/${aid}`, { appendNotes: 'hello' })).json.task.notes, 'hello');
    assert.equal((await call('POST', `/api/ai/tasks/${aid}/notes`, { text: 'world' })).json.task.notes, 'hello\n\nworld');
    const done = await call('POST', `/api/ai/tasks/${aid}/complete`);
    assert.equal(done.json.task.done, true);
    assert.equal((await call('POST', `/api/ai/tasks/${aid}/uncomplete`)).json.task.done, false);
    // idempotent link: second call changes nothing and does not bump rev
    const l1 = await call('POST', '/api/ai/links', { from: 'idPRE1', to: aid });
    const l2 = await call('POST', '/api/ai/links', { from: 'idPRE1', to: aid });
    assert.equal(l1.json.changed, true);
    assert.equal(l2.json.changed, false);
    assert.equal(l2.json.rev, l1.json.rev);
    const del = await call('DELETE', '/api/ai/links', { from: 'idPRE1', to: aid });
    assert.equal(del.json.changed, true);
    assert.equal((await call('DELETE', `/api/ai/links?from=idPRE1&to=${aid}`)).json.changed, false);
    const td = await call('POST', '/api/ai/todos', { text: 'todo' });
    const tc = await call('POST', '/api/ai/todos', { text: 'child', parentId: td.json.todo.id });
    assert.equal(tc.json.todo.parentId, td.json.todo.id);
    assert.equal((await call('PATCH', `/api/ai/todos/${td.json.todo.id}`, { done: true })).json.todo.done, true);
    assert.equal((await call('POST', `/api/ai/todos/${td.json.todo.id}/notes`, { text: 'n' })).json.todo.notes, 'n');

    // failures write nothing
    const revBefore = JSON.parse(fs.readFileSync(stateFile, 'utf8')).rev;
    const nBackups = listBackups(dir).length;
    const shaBefore = sha(stateFile);
    const bad1 = await call('POST', '/api/ai/tasks', { title: 'x', track: 'Nope' });
    assert.equal(bad1.status, 400);
    assert.equal(bad1.json.ok, false);
    assert.match(bad1.json.error, /Available tracks/);
    assert.equal((await call('POST', '/api/ai/tracks', { name: 'RESEARCH' })).status, 400);
    assert.equal((await call('POST', '/api/ai/tasks', { title: 'x', track: 'Work', start: '2031-01-01T00:00' })).status, 400);
    assert.equal((await call('PATCH', '/api/ai/tasks/nonexistent', { title: 'x' })).status, 404);
    assert.equal((await call('POST', '/api/ai/links', { from: aid, to: aid })).status, 400);
    // bid was created with after:aid, so this link already exists: idempotent no-op, no rev bump
    const dupLink = await call('POST', '/api/ai/links', { from: aid, to: bid });
    assert.equal(dupLink.status, 200);
    assert.equal(dupLink.json.changed, false);
    assert.equal((await call('POST', '/api/ai/links', { from: bid, to: aid })).status, 400); // cycle
    assert.equal((await call('POST', '/api/ai/tasks', '{not json')).status, 400);
    assert.equal((await call('POST', '/api/ai/tasks', '[1,2]')).status, 400);
    const batchFail = await call('POST', '/api/ai/batch', { ops: [{ op: 'createTrack', name: 'Ghost' }, { op: 'createTask', title: 'q', track: 'Zilch' }] });
    assert.equal(batchFail.status, 400);
    assert.equal(batchFail.json.failedOpIndex, 1);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).rev, revBefore);
    assert.equal(listBackups(dir).length, nBackups);
    assert.equal(sha(stateFile), shaBefore, 'no failed/no-op request may touch state.json');
    const board = await call('GET', '/api/ai/board');
    assert.ok(!board.json.tracks.some((t) => t.name === 'Ghost'));
  });
});

test('http: batch = ONE rev bump and ONE backup for many ops', async () => {
  const dir = freshDataDir('http3');
  await withServer(dir, {}, async (call) => {
    const r = await call('POST', '/api/ai/batch', {
      ops: [
        { op: 'createTrack', name: 'Launch' },
        { op: 'createTask', ref: 'a', title: 'A', track: 'Launch', start: '09:00' },
        { op: 'createTask', ref: 'b', title: 'B', after: '$a' },
        { op: 'link', from: '$a', to: '$b' },
        { op: 'createTodo', text: 'T' },
      ],
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.rev, 42);
    assert.equal(r.json.results.length, 5);
    assert.equal(listBackups(dir).length, 1);
    const noop = await call('POST', '/api/ai/batch', { ops: [{ op: 'link', from: r.json.refs.a, to: r.json.refs.b }] });
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.rev, 42);
    assert.equal(listBackups(dir).length, 1);
  });
});

test('http: refuses to write when state.json is corrupt or missing', async () => {
  const dir = freshDataDir('http4');
  fs.writeFileSync(path.join(dir, 'state.json'), '{ this is not json');
  await withServer(dir, {}, async (call) => {
    const r = await call('POST', '/api/ai/tracks', { name: 'X' });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /not valid JSON/);
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), '{ this is not json');
    assert.equal(listBackups(dir).length, 0);
  });
  const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
  await withServer(empty, {}, async (call) => {
    assert.equal((await call('POST', '/api/ai/tracks', { name: 'X' })).status, 503);
    assert.ok(!fs.existsSync(path.join(empty, 'state.json')));
  });
});

test('http: optional bearer token', async () => {
  const dir = freshDataDir('http5');
  await withServer(dir, { token: 'sekret' }, async (call) => {
    assert.equal((await call('GET', '/api/ai')).status, 401);
    assert.equal((await call('POST', '/api/ai/tracks', { name: 'X' }, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await call('GET', '/api/ai', undefined, { Authorization: 'Bearer sekret' })).status, 200);
  });
});

test('store: backups are pruned to the cap, oldest first', () => {
  const dir = freshDataDir('prune');
  const store = makeStore(dir, { maxBackups: 5, minPruneAgeMs: 0 });
  for (let i = 0; i < 9; i++) store.commit(store.readState(), store.readState());
  const names = listBackups(dir);
  assert.equal(names.length, 5);
  assert.match(names[0], /-rev000045\.json$/); // revs 41..49 written; 45..49 kept
  assert.equal(store.readState().rev, 50);
});

test('store: prune orders by mtime (not name), handles old+new name formats, spares young + corrupt copies', () => {
  const dir = freshDataDir('prune2');
  const bdir = path.join(dir, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  const DAY = 86400000;
  const mk = (name, ageMs) => {
    const f = path.join(bdir, name);
    fs.writeFileSync(f, '{}');
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(f, t, t);
  };
  // after a restore/rev reset a LOW rev can be the NEWEST file: name order is a lie
  mk('state-rev000900-2026-01-01T00-00-00-000Z.json', 10 * DAY); // old format, oldest
  mk('state-2026-02-01T00-00-00-000Z-rev000002.json', 5 * DAY); // new format, low rev, newer
  mk('state-2026-03-01T00-00-00-000Z-rev000003.json', 3 * DAY);
  mk('state-2026-11-16T00-00-00-000Z-rev000001.json', 60000); // newest, lowest rev, young
  mk('state-corrupt-2025-01-01T00-00-00-000Z.json', 100 * DAY); // never pruned
  const store = makeStore(dir, { maxBackups: 2 }); // default 24h protection
  store.pruneBackups();
  const left = fs.readdirSync(bdir).sort();
  assert.deepEqual(left, [
    'state-2026-03-01T00-00-00-000Z-rev000003.json',
    'state-2026-11-16T00-00-00-000Z-rev000001.json',
    'state-corrupt-2025-01-01T00-00-00-000Z.json',
  ]);
  // young backups are never pruned even far beyond the cap
  const dir2 = freshDataDir('prune3');
  const s2 = makeStore(dir2, { maxBackups: 2 });
  for (let i = 0; i < 6; i++) s2.commit(s2.readState(), s2.readState());
  assert.equal(listBackups(dir2).length, 6);
});

test('store: commit over an UNPARSEABLE state.json first copies it to backups/state-corrupt-*', () => {
  const dir = freshDataDir('corruptcommit');
  fs.writeFileSync(path.join(dir, 'state.json'), '{ broken');
  const store = makeStore(dir);
  assert.throws(() => store.readStateStrict(), (e) => e.code === 'STATE_CORRUPT');
  store.commit(null, { tasks: [] });
  const c = fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('state-corrupt-'));
  assert.equal(c.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'backups', c[0]), 'utf8'), '{ broken');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).rev, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'state.json.tmp')));
});

test('http /api/state: GET and PUT refuse a corrupt state.json (500 STATE_CORRUPT), never overwrite', async () => {
  const dir = freshDataDir('corruptapi');
  fs.writeFileSync(path.join(dir, 'state.json'), '{ broken');
  await withServer(dir, {}, async (call) => {
    const g = await call('GET', '/api/state');
    assert.equal(g.status, 500);
    assert.equal(g.json.error, 'STATE_CORRUPT');
    assert.ok(!('tasks' in g.json));
    const p = await call('PUT', '/api/state', { tasks: [], tracks: [] });
    assert.equal(p.status, 500);
    assert.equal(p.json.error, 'STATE_CORRUPT');
    const p2 = await call('PUT', '/api/state', { tasks: [], tracks: [], baseRev: 0, force: true });
    assert.equal(p2.status, 500);
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), '{ broken');
    assert.equal(listBackups(dir).length, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'backups')) || fs.readdirSync(path.join(dir, 'backups')).length === 0);
  });
  const empty = fs.mkdtempSync(path.join(tmp, 'emptyapi-'));
  await withServer(empty, {}, async (call) => {
    const g = await call('GET', '/api/state');
    assert.deepEqual(g.json, { tasks: null, rev: 0 }); // genuinely missing still means "nothing yet"
    assert.equal((await call('PUT', '/api/state', { tasks: [], tracks: [] })).json.rev, 1);
  });
});

test('http /api/state: stale baseRev ALWAYS 409 (force ignored); no-baseRev force keeps the regression guard', async () => {
  const dir = freshDataDir('force');
  await withServer(dir, {}, async (call) => {
    const g = (await call('GET', '/api/state')).json;
    assert.equal(g.rev, 41);
    const stale = await call('PUT', '/api/state', { ...g, baseRev: 3, force: true });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.conflict, true);
    assert.equal(stale.json.rev, 41);
    assert.equal((await call('PUT', '/api/state', { ...g, baseRev: 3 })).status, 409);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).rev, 41);
    // no baseRev + force + regressing (fewer todos) -> refused
    const fewer = await call('PUT', '/api/state', { ...g, todos: g.todos.slice(1), force: true });
    assert.equal(fewer.status, 409);
    assert.equal(fewer.json.refusedForce, true);
    // no baseRev + force + non-regressing -> accepted
    const ok = await call('PUT', '/api/state', { ...g, force: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.rev, 42);
    // correct baseRev (the beacon case) -> accepted
    assert.equal((await call('PUT', '/api/state', { ...g, baseRev: 42 })).json.rev, 43);
    // force/baseRev never persist
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.ok(!('force' in disk) && !('baseRev' in disk) && !('writeId' in disk));
  });
});

test('http: writeId -> lastWriteId; AI writes stamp ai-<uuid>; clients cannot forge it', async () => {
  const dir = freshDataDir('wid');
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  await withServer(dir, {}, async (call) => {
    const g = (await call('GET', '/api/state')).json;
    const r1 = await call('PUT', '/api/state', { ...g, baseRev: 41, writeId: 'w-abc' });
    assert.equal(r1.json.rev, 42);
    assert.equal(disk().lastWriteId, 'w-abc');
    assert.ok(!('writeId' in disk()));
    assert.equal((await call('GET', '/api/state')).json.lastWriteId, 'w-abc');
    // AI mutation replaces it with an ai- id
    const t = await call('POST', '/api/ai/tracks', { name: 'Stamp' });
    assert.equal(t.json.rev, 43);
    assert.match(disk().lastWriteId, /^ai-[0-9a-f-]{36}$/);
    const first = disk().lastWriteId;
    // AI no-op does not touch it
    const noop = await call('POST', '/api/ai/batch', { ops: [{ op: 'completeTask', id: 'idPRE2' }] });
    assert.equal(noop.json.changed, false);
    assert.equal(disk().lastWriteId, first);
    await call('POST', '/api/ai/todos', { text: 'again' });
    assert.notEqual(disk().lastWriteId, first);
    // a PUT without writeId clears it; a forged lastWriteId in the body is dropped
    const g2 = (await call('GET', '/api/state')).json;
    await call('PUT', '/api/state', { ...g2, baseRev: g2.rev, lastWriteId: 'forged' });
    assert.ok(!('lastWriteId' in disk()));
    // the client must never see its own id on an AI write: ai ids are never client ids
    await call('PUT', '/api/state', { ...(await call('GET', '/api/state')).json, baseRev: disk().rev, writeId: 'w-2' });
    assert.equal(disk().lastWriteId, 'w-2');
  });
});

test('store: lockfile — taken during commit window, released after, stale lock stolen, live lock -> 503', async () => {
  const dir = freshDataDir('lock');
  const store = makeStore(dir, { lockTimeoutMs: 150 });
  let seen = false;
  store.withLock(() => {
    seen = fs.existsSync(store.lockFile);
    // reentrant call inside the same process must not deadlock
    store.withLock(() => {});
  });
  assert.ok(seen);
  assert.ok(!fs.existsSync(store.lockFile), 'lock removed after use');
  assert.throws(() => store.withLock(() => { throw new Error('boom'); }), /boom/);
  assert.ok(!fs.existsSync(store.lockFile), 'lock removed after an exception');
  // stale lock (older than 15s) is stolen
  fs.writeFileSync(store.lockFile, '99999 0');
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(store.lockFile, old, old);
  let ran = false;
  store.withLock(() => { ran = true; });
  assert.ok(ran);
  // a fresh lock held by someone else: wait, then STATE_LOCKED; over HTTP -> 503 and nothing written
  fs.writeFileSync(store.lockFile, '99999 ' + Date.now());
  const before = sha(path.join(dir, 'state.json'));
  assert.throws(() => store.withLock(() => {}), (e) => e.code === 'STATE_LOCKED');
  await withServer(dir, { storeOpts: { lockTimeoutMs: 150 } }, async (call) => {
    const r = await call('POST', '/api/ai/tracks', { name: 'Blocked' }); // live lock held by "another process"
    assert.equal(r.status, 503);
    assert.match(r.json.error, /locked/);
    assert.equal((await call('PUT', '/api/state', { tasks: [], tracks: [] })).status, 503);
    assert.equal((await call('GET', '/api/state')).status, 200); // reads never need the lock
    assert.equal(sha(path.join(dir, 'state.json')), before, 'nothing written while locked');
    fs.unlinkSync(store.lockFile);
    assert.equal((await call('POST', '/api/ai/tracks', { name: 'After lock' })).status, 201);
  });
  assert.notEqual(sha(path.join(dir, 'state.json')), before);
  assert.ok(!fs.existsSync(store.lockFile));
});

test('timezone: state.timezone > TIMELINE_TZ > server zone, reported in /board and help', async () => {
  assert.deepEqual(pickTimezone({ timezone: 'America/Los_Angeles' }, 'Asia/Bangkok'), { tz: 'America/Los_Angeles', tzSource: 'state' });
  assert.deepEqual(pickTimezone({ timezone: 'Not/AZone' }, 'Asia/Bangkok'), { tz: 'Asia/Bangkok', tzSource: 'env' });
  assert.deepEqual(pickTimezone({}, 'Asia/Bangkok'), { tz: 'Asia/Bangkok', tzSource: 'env' });
  const srv = pickTimezone({}, undefined);
  assert.equal(srv.tzSource, 'server');
  assert.equal(srv.tz, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const dir = freshDataDir('tz');
  const f = path.join(dir, 'state.json');
  { const st = JSON.parse(fs.readFileSync(f, 'utf8')); delete st.timezone; fs.writeFileSync(f, JSON.stringify(st, null, 2)); } // independent of the real file's timezone
  await withServer(dir, {}, async (call) => {
    let b = (await call('GET', '/api/ai/board')).json;
    assert.equal(b.timezone, TZ);
    assert.equal(b.timezoneSource, 'env');
    assert.equal((await call('GET', '/api/ai')).json.timezoneSource, 'env');
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), timezone: 'America/Los_Angeles' }));
    b = (await call('GET', '/api/ai/board')).json;
    assert.equal(b.timezone, 'America/Los_Angeles');
    assert.equal(b.timezoneSource, 'state');
    assert.match(b.now, /-08:00$/);
    assert.equal(b.window.start, '2026-11-12T00:00:00-08:00'); // window follows the state zone
    const h = (await call('GET', '/api/ai')).json;
    assert.equal(h.timezone, 'America/Los_Angeles');
    assert.equal(h.timezoneSource, 'state');
    // mutations use it too: naive ISO is read in the state's zone
    const t = await call('POST', '/api/ai/tasks', { title: 'LA', track: 'Work', start: '2026-11-15T10:00', durationMin: 30 });
    assert.equal(t.json.task.start, '2026-11-15T10:00:00-08:00');
    // the AI commit preserves the timezone key
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).timezone, 'America/Los_Angeles');
  });
});

test('ids in the backlog / archive -> 409 with a clear message (not 404); unknown stays 404', () => {
  const s = fixture();
  s.backlog = [{ id: 'idBL1', title: 'Old thing', duration: 30, done: false, notes: '', startMs: ORIGIN - 86400000, trackId: 'x', trackName: 'Work', trackColor: '#fff', backloggedAt: 1 }];
  s.deletedTracks = [{ id: 'trkDEL', name: 'Gone Track', color: '#000', tagIds: [], deletedAt: 1, tasks: [{ id: 'idARC1', title: 'Archived task', lane: 0, start: 0, duration: 10 }] }];
  const bl = throws(() => one(s, { op: 'updateTask', id: 'idBL1', title: 'x' }), 409, /in the backlog.*scheduled 2026-11-12T00:00:00\+07:00.*Do NOT recreate/s);
  assert.equal(bl.extra.location, 'backlog');
  const ar = throws(() => one(s, { op: 'completeTask', id: 'idARC1' }), 409, /archived with deleted track "Gone Track".*Do NOT recreate/s);
  assert.equal(ar.extra.location, 'archive');
  throws(() => one(s, { op: 'addTaskNotes', id: 'idBL1', text: 'x' }), 409);
  throws(() => one(s, { op: 'link', from: 'idBL1', to: 'idPRE1' }), 409, /backlog/);
  throws(() => one(s, { op: 'createTask', title: 'x', track: 'Work', dependsOn: ['idARC1'] }), 409, /archived/);
  throws(() => one(s, { op: 'createTask', title: 'x', after: 'idBL1' }), 409);
  throws(() => one(s, { op: 'updateTask', id: 'idNOPE', title: 'x' }), 404);
});

// ============================ createdBy provenance ============================

test("createdBy: created tasks/todos/tracks carry 'ai'; views expose it; notes are unmarked", () => {
  const s = fixture();
  const r = run(s, [
    { op: 'createTrack', ref: 'tr', name: 'Prov Track' },
    { op: 'createTask', ref: 'a', title: 'AI task', track: '$tr', start: '2026-11-16T16:00' },
    { op: 'createTodo', ref: 'p', text: 'AI todo' },
    { op: 'createTodo', ref: 'c', text: 'AI child', parentId: '$p' },
  ]);
  const task = r.next.tasks.find((t) => t.id === r.refs.a);
  assert.equal(task.createdBy, 'ai');
  assert.equal(r.next.tracks.find((t) => t.id === r.refs.tr).createdBy, 'ai');
  assert.equal(r.next.todos.find((t) => t.id === r.refs.p).createdBy, 'ai');
  assert.equal(r.next.todos.find((t) => t.id === r.refs.c).createdBy, 'ai');
  // mutation responses expose it
  assert.equal(r.results[1].task.createdBy, 'ai');
  assert.equal(r.results[2].todo.createdBy, 'ai');
  // single-op create (the POST /tasks, /todos path)
  assert.equal(one(s, { op: 'createTask', title: 'x', track: 'Work', start: '2026-11-16T18:00' }).results[0].task.createdBy, 'ai');
  assert.equal(one(s, { op: 'createTodo', text: 'x' }).results[0].todo.createdBy, 'ai');
  // /board exposes it for tasks and the to-do tree; hand-made records omit the key
  const b = buildBoard(r.next, env);
  assert.equal(b.tasks.find((t) => t.id === r.refs.a).createdBy, 'ai');
  assert.equal(b.todos.find((t) => t.id === r.refs.p).createdBy, 'ai');
  assert.equal(b.todos.find((t) => t.id === r.refs.p).children[0].createdBy, 'ai');
  assert.ok(!('createdBy' in b.tasks.find((t) => t.id === 'idPRE1')));
  assert.ok(!('createdBy' in b.todos.find((t) => t.id === 'tdPRE')));
  // never 'user'
  assert.ok(![...r.next.tasks, ...r.next.todos, ...r.next.tracks].some((x) => x.createdBy === 'user'));
  // notes are not records: nothing marked, and no createdBy added to the target
  const n = one(s, { op: 'addTaskNotes', id: 'idPRE1', text: 'hello' });
  assert.ok(!('createdBy' in n.next.tasks.find((t) => t.id === 'idPRE1')));
  assert.ok(!('createdBy' in n.results[0].task));
});

test("createdBy: PATCH/complete/notes/links never add it to a user record, nor change an existing one", () => {
  const s = fixture();
  s.tasks.find((t) => t.id === 'idPRE3').createdBy = 'ai'; // already AI-made
  const has = (st, id, kind = 'tasks') => 'createdBy' in st[kind].find((t) => t.id === id);
  let cur = s;
  const steps = [
    { op: 'updateTask', id: 'idPRE1', title: 'Renamed', start: '2026-11-16T20:00', notes: 'n', appendNotes: 'm', done: true },
    { op: 'updateTask', id: 'idPRE1', track: 'Code' },
    { op: 'completeTask', id: 'idPRE1' },
    { op: 'uncompleteTask', id: 'idPRE1' },
    { op: 'addTaskNotes', id: 'idPRE1', text: 'x' },
    { op: 'link', from: 'idPRE3', to: 'idPRE1' },
    { op: 'unlink', from: 'idPRE3', to: 'idPRE1' },
    { op: 'updateTask', id: 'idPRE3', title: 'Legacy renamed', done: true },
    { op: 'updateTodo', id: 'tdPRE', text: 'Renamed todo', done: false, appendNotes: 'z' },
    { op: 'addTodoNotes', id: 'tdPRE', text: 'more' },
  ];
  for (const op of steps) {
    cur = one(cur, op).next;
    assert.equal(has(cur, 'idPRE1'), false, 'user task gained createdBy after ' + op.op);
    assert.equal(has(cur, 'tdPRE', 'todos'), false, 'user todo gained createdBy after ' + op.op);
    assert.equal(cur.tasks.find((t) => t.id === 'idPRE3').createdBy, 'ai', 'existing createdBy changed after ' + op.op);
  }
  // an existing non-'ai' value is never rewritten either
  const odd = clone(s);
  odd.todos.find((t) => t.id === 'tdPRE').createdBy = 'other';
  assert.equal(one(odd, { op: 'updateTodo', id: 'tdPRE', text: 'again' }).next.todos.find((t) => t.id === 'tdPRE').createdBy, 'other');
});

test("createdBy: survives client hydrateTasks/hydrateTodos paths", () => {
  const hydrateTasks = (raw, originMs) =>
    raw.map((t) => {
      const parentIds = Array.isArray(t.parentIds) ? t.parentIds : t.parentId ? [t.parentId] : [];
      const start = typeof t.startMs === 'number' ? Math.round((t.startMs - originMs) / MIN) : Math.round(t.start || 0);
      const out = { ...t, start, done: !!t.done, parentIds, notes: typeof t.notes === 'string' ? t.notes : '' };
      delete out.startMs;
      return out;
    });
  const s = fixture();
  const r = run(s, [
    { op: 'createTask', ref: 'a', title: 'AI task', track: 'Work', start: '2026-11-16T16:00' },
    { op: 'createTodo', ref: 'p', text: 'AI todo' },
  ]);
  assert.equal(hydrateTasks(r.next.tasks, ORIGIN).find((t) => t.id === r.refs.a).createdBy, 'ai');
  assert.equal(hydrateTodos(r.next.todos).find((t) => t.id === r.refs.p).createdBy, 'ai');
  // user records stay unmarked through hydrate
  assert.ok(!('createdBy' in hydrateTasks(r.next.tasks, ORIGIN).find((t) => t.id === 'idPRE1')));
  assert.ok(!('createdBy' in hydrateTodos(r.next.todos).find((t) => t.id === 'tdPRE')));
});

test("createdBy: documented in GET /api/ai help and docs/AI_API.md", () => {
  assert.ok(helpDoc(env).conventions.some((c) => /createdBy/.test(c) && /"ai"/.test(c)));
  const doc = fs.readFileSync(path.resolve(here, '..', 'docs', 'AI_API.md'), 'utf8');
  assert.match(doc, /createdBy/);
});

// ============================ runner ============================

for (const [name, fn] of tests) {
  try {
    await fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (e) {
    fail++;
    failures.push([name, e]);
    console.log('  FAIL ' + name + '\n       ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n       '));
  }
}

const realShaAfter = fs.existsSync(realFile) ? sha(realFile) : null;
const realIntact = realShaBefore === realShaAfter;
console.log(realIntact ? '  ok   real data/state.json untouched (sha256 identical)' : '  FAIL real data/state.json CHANGED');
if (!realIntact) fail++;
else pass++;
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed (${pass + fail} total)`);
process.exit(fail ? 1 : 0);
