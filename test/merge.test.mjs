// Run: node test/merge.test.mjs
import assert from 'node:assert/strict';
import { hydrateTodos } from '../src/lib/todos.js';
import { mergeStates, mergeNotes, extrasOf, sameData } from '../src/lib/merge.js';

let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log('ok -', name);
};

const trk = (id, name = id) => ({ id, name, color: '#fff', tagIds: [] });
const task = (id, lane, extra = {}) => ({
  id, title: id, lane, startMs: 1000, duration: 30, done: false, parentIds: [], notes: '', ...extra,
});
const todo = (id, extra = {}) => ({ id, title: id, notes: '', parentId: null, done: false, taskId: null, createdAt: 1, deletedAt: null, ...extra });
const mk = (o = {}) => ({
  tasks: [], tracks: [trk('A'), trk('B')], tags: [], deletedTracks: [], dividers: [], backlog: [], todos: [], view: { zoom: 4 }, origin: 0, ...o,
});
const ids = (l) => l.map((x) => x.id);
const clone = (x) => JSON.parse(JSON.stringify(x));

const base = mk({ tasks: [task('t1', 0), task('t2', 1)], todos: [todo('d1'), todo('d2', { parentId: 'd1' })] });

t('idle adopt: local == base -> server verbatim', () => {
  const server = clone(base);
  server.tasks.push(task('ai1', 0, { startMs: 5000 }));
  server.tasks[0].done = true;
  server.rev = 7;
  const m = mergeStates(base, clone(base), server);
  assert.deepEqual(ids(m.tasks), ['t1', 't2', 'ai1']);
  assert.equal(m.tasks[0].done, true);
  assert.ok(sameData(m, server));
});

t('local-only edit survives; server untouched', () => {
  const local = clone(base);
  local.tasks[1].title = 'renamed';
  const m = mergeStates(base, local, clone(base));
  assert.equal(m.tasks.find((x) => x.id === 't2').title, 'renamed');
  assert.ok(sameData(m, local));
});

t('server-only add + local edit: both kept', () => {
  const local = clone(base);
  local.tasks[0].title = 'mine';
  const server = clone(base);
  server.tasks.push(task('ai1', 1));
  const m = mergeStates(base, local, server);
  assert.deepEqual(ids(m.tasks).sort(), ['ai1', 't1', 't2']);
  assert.equal(m.tasks.find((x) => x.id === 't1').title, 'mine');
  assert.equal(m.tasks.find((x) => x.id === 'ai1').lane, 1);
});

t('both add: both kept, order stable', () => {
  const local = clone(base);
  local.tasks.push(task('mine', 0));
  const server = clone(base);
  server.tasks.push(task('ai1', 0));
  const m = mergeStates(base, local, server);
  assert.deepEqual(ids(m.tasks).sort(), ['ai1', 'mine', 't1', 't2']);
});

t('same-record conflict: different fields merge, same field -> local', () => {
  const local = clone(base);
  local.tasks[0].title = 'local title';
  local.tasks[0].duration = 60;
  const server = clone(base);
  server.tasks[0].title = 'server title';
  server.tasks[0].done = true;
  server.tasks[0].completedAt = 99;
  const m = mergeStates(base, local, server);
  const r = m.tasks.find((x) => x.id === 't1');
  assert.equal(r.title, 'local title'); // true conflict -> local
  assert.equal(r.duration, 60); // local-only field
  assert.equal(r.done, true); // server-only field
  assert.equal(r.completedAt, 99);
});

t('notes: both appended -> both texts kept; divergent -> local + marked server text', () => {
  const b = mk({ tasks: [task('t1', 0, { notes: 'hello' })] });
  const l = clone(b); l.tasks[0].notes = 'hello\nmine';
  const s = clone(b); s.tasks[0].notes = 'hello\nai';
  let m = mergeStates(b, l, s);
  assert.ok(m.tasks[0].notes.includes('mine') && m.tasks[0].notes.includes('ai'));
  const l2 = clone(b); l2.tasks[0].notes = 'totally mine';
  const s2 = clone(b); s2.tasks[0].notes = 'totally ai';
  m = mergeStates(b, l2, s2);
  assert.ok(m.tasks[0].notes.startsWith('totally mine') && m.tasks[0].notes.includes('totally ai'));
});

t('parentIds: set merge (both add different deps)', () => {
  const b = mk({ tasks: [task('a', 0), task('b', 0), task('c', 0), task('x', 1)] });
  const l = clone(b); l.tasks[3].parentIds = ['a'];
  const s = clone(b); s.tasks[3].parentIds = ['b'];
  const m = mergeStates(b, l, s);
  assert.deepEqual(m.tasks.find((x) => x.id === 'x').parentIds.sort(), ['a', 'b']);
});

t('local delete vs server edit -> deleted (documented); keepOnLocalDelete keeps it', () => {
  const local = clone(base);
  local.tasks = local.tasks.filter((x) => x.id !== 't1');
  const server = clone(base);
  server.tasks[0].done = true;
  let m = mergeStates(base, local, server);
  assert.deepEqual(ids(m.tasks), ['t2']);
  m = mergeStates(base, local, server, { keepOnLocalDelete: true });
  assert.deepEqual(ids(m.tasks), ['t1', 't2']);
});

t('local delete vs server untouched -> deleted; server delete vs local edit -> kept', () => {
  const local = clone(base);
  local.tasks = local.tasks.filter((x) => x.id !== 't1');
  let m = mergeStates(base, local, clone(base));
  assert.deepEqual(ids(m.tasks), ['t2']);
  const l2 = clone(base); l2.tasks[0].title = 'edited';
  const s2 = clone(base); s2.tasks = s2.tasks.filter((x) => x.id !== 't1');
  m = mergeStates(base, l2, s2);
  assert.deepEqual(ids(m.tasks).sort(), ['t1', 't2']);
  assert.equal(m.tasks.find((x) => x.id === 't1').title, 'edited');
});

t('server adds track + tasks on it; lanes re-derived when local reordered tracks', () => {
  const local = clone(base);
  local.tracks = [trk('B'), trk('A')]; // user reordered
  local.tasks = [task('t1', 1), task('t2', 0)]; // t1 on A (now index 1), t2 on B (index 0)
  const server = clone(base);
  server.tracks.push(trk('C'));
  server.tasks.push(task('ai1', 2), task('ai2', 0)); // ai1 on C, ai2 on A
  const m = mergeStates(base, local, server);
  assert.deepEqual(ids(m.tracks), ['B', 'A', 'C']);
  const lane = (id) => m.tasks.find((x) => x.id === id).lane;
  const trackOf = (id) => m.tracks[lane(id)].id;
  assert.equal(trackOf('t1'), 'A');
  assert.equal(trackOf('t2'), 'B');
  assert.equal(trackOf('ai1'), 'C');
  assert.equal(trackOf('ai2'), 'A');
});

t('local archived a track while server added a task to it -> task kept in archive', () => {
  const local = clone(base);
  local.tracks = [trk('A')];
  local.tasks = [task('t1', 0)];
  local.deletedTracks = [{ id: 'B', name: 'B', color: '#fff', tagIds: [], deletedAt: 5, tasks: [task('t2', 1)] }];
  const server = clone(base);
  server.tasks.push(task('ai1', 1)); // on B
  const m = mergeStates(base, local, server);
  assert.deepEqual(ids(m.tracks), ['A']);
  assert.deepEqual(ids(m.deletedTracks[0].tasks).sort(), ['ai1', 't2']);
  assert.ok(!m.tasks.some((x) => x.id === 'ai1'));
});

t('local deleted dep parent, server linked new child to it -> dangling parentId pruned, child kept', () => {
  const local = clone(base);
  local.tasks = local.tasks.filter((x) => x.id !== 't1');
  const server = clone(base);
  server.tasks.push(task('ai1', 0, { parentIds: ['t1'] }));
  const m = mergeStates(base, local, server);
  assert.deepEqual(m.tasks.find((x) => x.id === 'ai1').parentIds, []);
});

t('todo tree: server adds child, local reparents; cycle repaired', () => {
  const local = clone(base);
  local.todos.push(todo('d3'));
  local.todos[0].parentId = 'd3'; // d1 under d3 (local)
  const server = clone(base);
  server.todos.push(todo('ai1', { parentId: 'd1' }));
  server.todos.push(todo('d3'));
  server.todos[2 - 0 + 0]; // noop
  server.todos.find((x) => x.id === 'd3').parentId = 'd1'; // d3 under d1 (server) -> cycle with local
  const m = mergeStates(base, local, server);
  assert.ok(m.todos.some((x) => x.id === 'ai1' && x.parentId === 'd1'));
  const byId = Object.fromEntries(m.todos.map((x) => [x.id, x]));
  // no cycle: walking up from every node terminates
  for (const x of m.todos) {
    let cur = x, hops = 0;
    while (cur && cur.parentId) { cur = byId[cur.parentId]; if (++hops > 20) assert.fail('cycle'); }
  }
});

t('todo soft-delete + server completes todo -> both fields applied', () => {
  const local = clone(base);
  local.todos[0].deletedAt = 123;
  const server = clone(base);
  server.todos[0].done = true;
  const m = mergeStates(base, local, server);
  assert.equal(m.todos[0].deletedAt, 123);
  assert.equal(m.todos[0].done, true);
});

t('view/top-level: local-changed wins, cache without view takes server', () => {
  const l = clone(base); l.view = { zoom: 8 };
  const s = clone(base); s.view = { zoom: 4, orientation: 'vertical' };
  let m = mergeStates(base, l, s);
  assert.equal(m.view.zoom, 8);
  assert.equal(m.view.orientation, 'vertical');
  const l2 = clone(base); delete l2.view;
  m = mergeStates(base, l2, s);
  assert.deepEqual(m.view, s.view);
});

t('null base (unknown): union, nothing dropped', () => {
  const local = clone(base); local.tasks.push(task('mine', 0));
  const server = clone(base); server.tasks.push(task('ai1', 0));
  const m = mergeStates(null, local, server);
  assert.deepEqual(ids(m.tasks).sort(), ['ai1', 'mine', 't1', 't2']);
});

t('inputs are not mutated; idempotent', () => {
  const local = clone(base); local.tasks[0].title = 'x';
  const server = clone(base); server.tasks.push(task('ai1', 0));
  const ls = JSON.stringify(local), ss = JSON.stringify(server), bs = JSON.stringify(base);
  const m1 = mergeStates(base, local, server);
  assert.equal(JSON.stringify(local), ls); assert.equal(JSON.stringify(server), ss); assert.equal(JSON.stringify(base), bs);
  const m2 = mergeStates(server, m1, server);
  assert.ok(sameData(m1, m2));
});

t('stale-phone scenario: local (old cache) vs base same -> never regresses server', () => {
  const server = clone(base);
  server.tasks.push(task('ai1', 0), task('ai2', 1));
  server.todos.push(todo('ai-d'));
  const m = mergeStates(base, clone(base), server);
  assert.ok(sameData(m, server));
});

// ---- review fixes ----------------------------------------------------------

t('MED6: several orphans of one vanished track resurrect it ONCE', () => {
  const b0 = mk({ tasks: [task('t1', 0)], tracks: [trk('A'), trk('B')] });
  const local = clone(b0); // user hard-deleted track B (no archive entry)
  local.tracks = [trk('A')];
  const server = clone(b0);
  server.tasks.push(task('s1', 1), task('s2', 1), task('s3', 1));
  const m = mergeStates(b0, local, server);
  assert.deepEqual(ids(m.tracks), ['A', 'B']);
  assert.equal(new Set(ids(m.tracks)).size, m.tracks.length);
  ['s1', 's2', 's3'].forEach((id) => assert.equal(m.tasks.find((x) => x.id === id).lane, 1));
});

t('MED7: local moves task->backlog while server edits it: one copy, edit kept', () => {
  const b0 = mk({ tasks: [task('t1', 0, { notes: 'n' })] });
  const local = clone(b0);
  const mv = local.tasks.shift();
  delete mv.lane; delete mv.startMs;
  mv.title = 'moved';
  local.backlog.push(mv);
  const server = clone(b0);
  server.tasks[0].notes = 'n\nAI appended';
  const m = mergeStates(b0, local, server);
  const all = [...ids(m.tasks), ...ids(m.backlog)].filter((x) => x === 't1');
  assert.equal(all.length, 1);
  assert.equal(m.tasks.length, 0);
  assert.equal(m.backlog[0].title, 'moved');
  assert.equal(m.backlog[0].notes, 'n\nAI appended');
});

t('MED7: server moves task->backlog while local edits it: one copy, local edit merged', () => {
  const b0 = mk({ tasks: [task('t1', 0)] });
  const local = clone(b0); local.tasks[0].title = 'mine';
  const server = clone(b0);
  const mv = server.tasks.shift(); delete mv.lane; delete mv.startMs;
  server.backlog.push(mv);
  const m = mergeStates(b0, local, server);
  assert.equal(m.tasks.length, 0);
  assert.equal(m.backlog.length, 1);
  assert.equal(m.backlog[0].title, 'mine');
});

t('MED7: both sides move it to different slices: no duplicate, local slice wins', () => {
  const b0 = mk({ tasks: [task('t1', 0)] });
  const local = clone(b0); const a = local.tasks.shift(); delete a.lane; local.backlog.push(a);
  const server = clone(b0); const c = server.tasks.shift();
  server.deletedTracks.push({ id: 'X', name: 'X', tasks: [c] });
  const m = mergeStates(b0, local, server);
  const n1 = m.tasks.length + m.backlog.length + m.deletedTracks.reduce((q, d) => q + d.tasks.length, 0);
  assert.equal(n1, 1);
  assert.equal(m.backlog.length, 1);
});

t('LOW13: todo cycle breaks ONE edge, descendants stay attached', () => {
  const b0 = mk({ todos: [todo('a'), todo('b'), todo('c', { parentId: 'b' })] });
  const local = clone(b0); local.todos[0].parentId = 'b'; // a under b
  const server = clone(b0); server.todos[1].parentId = 'a'; // b under a
  const m = mergeStates(b0, local, server);
  const p = Object.fromEntries(m.todos.map((x) => [x.id, x.parentId]));
  const roots = m.todos.filter((x) => x.parentId == null);
  assert.equal(roots.length, 1, JSON.stringify(p));
  assert.equal(p.c, 'b'); // c was not detached
});

t('LOW13: depth is clamped to MAX_TODO_DEPTH', () => {
  const chain = [];
  for (let i = 0; i < 9; i++) chain.push(todo('n' + i, { parentId: i ? 'n' + (i - 1) : null }));
  const local = mk({ todos: chain });
  const m = mergeStates(null, local, mk());
  const depth = (id) => { let d = 0, c = m.todos.find((x) => x.id === id); while (c && c.parentId) { c = m.todos.find((x) => x.id === c.parentId); d++; } return d; };
  assert.equal(Math.max(...m.todos.map((x) => depth(x.id))), 5);
  assert.equal(m.todos.length, 9);
});

t('LOW15: archived track tasks merge by id (both sides add)', () => {
  const dt = (tasks) => ({ id: 'X', name: 'X', tasks });
  const b0 = mk({ deletedTracks: [dt([task('o1', 0)])] });
  const local = clone(b0); local.deletedTracks[0].tasks.push(task('mine', 0));
  const server = clone(b0); server.deletedTracks[0].tasks.push(task('theirs', 0)); server.deletedTracks[0].tasks[0].title = 'edited';
  const m = mergeStates(b0, local, server);
  assert.deepEqual(ids(m.deletedTracks[0].tasks).sort(), ['mine', 'o1', 'theirs']);
  assert.equal(m.deletedTracks[0].tasks.find((x) => x.id === 'o1').title, 'edited');
});

t('unknown top-level keys survive (timezone, lastWriteId)', () => {
  const b0 = mk({ timezone: 'UTC', lastWriteId: 'w1' });
  const local = clone(b0); local.timezone = 'Asia/Kolkata'; local.tasks.push(task('mine', 0));
  const server = clone(b0); server.lastWriteId = 'w2'; server.newKey = { a: 1 };
  const m = mergeStates(b0, local, server);
  assert.equal(m.timezone, 'Asia/Kolkata');
  assert.equal(m.lastWriteId, 'w2');
  assert.deepEqual(m.newKey, { a: 1 });
  const m2 = mergeStates(b0, { ...clone(b0), lastWriteId: undefined }, server);
  assert.equal(m2.lastWriteId, 'w2');
});

t('sameData ignores unknown/meta keys', () => {
  assert.ok(sameData(mk({ lastWriteId: 'a', rev: 3 }), mk({ lastWriteId: 'b', rev: 9 })));
});

t('extrasOf: unknown top-level keys only', () => {
  const e = extrasOf({ tasks: [], view: {}, origin: 1, rev: 3, lastWriteId: 'x', timezone: 'UTC', foo: { a: 1 } });
  assert.deepEqual(e, { timezone: 'UTC', foo: { a: 1 } });
});

t('MED8: mergeNotes is three-way (start, draft, current)', () => {
  assert.equal(mergeNotes('a', 'a', 'a\nAI'), 'a\nAI'); // untouched draft never clobbers
  assert.equal(mergeNotes('a', 'a+me', 'a'), 'a+me');
  const m = mergeNotes('a', 'a\nme', 'a\nAI');
  assert.ok(m.includes('me') && m.includes('AI'));
  assert.equal(mergeNotes('a', 'x', 'x'), 'x');
});

t('LOW12: dirty cache with unknown base (null) + keepOnLocalDelete keeps both sides', () => {
  const local = clone(base); local.tasks.push(task('mine', 0)); local.tasks.splice(0, 1); // deleted t1 locally
  const server = clone(base); server.tasks.push(task('ai1', 0));
  const m = mergeStates(null, local, server, { keepOnLocalDelete: true });
  assert.deepEqual(ids(m.tasks).sort(), ['ai1', 'mine', 't1', 't2']);
});

t('MED5: server data equal to local -> sameData (no merge needed)', () => {
  const server = clone(base); server.rev = 9; server.lastWriteId = 'w';
  assert.ok(sameData(clone(base), server));
});

t('#agent: createdBy survives merge (tasks, todos, backlog) and todo hydration', () => {
  const server = clone(base);
  server.tasks.push(task('ai1', 0, { createdBy: 'ai' }));
  server.todos.push(todo('aid', { createdBy: 'ai' }));
  server.backlog.push({ ...task('aib', 0, { createdBy: 'ai', done: true }), trackId: 'A', trackName: 'A', trackColor: '#fff' });
  const local = clone(base);
  local.tasks[0].title = 'edited locally';
  const m = mergeStates(base, local, server);
  assert.equal(m.tasks.find((x) => x.id === 'ai1').createdBy, 'ai');
  assert.equal(m.todos.find((x) => x.id === 'aid').createdBy, 'ai');
  assert.equal(m.backlog.find((x) => x.id === 'aib').createdBy, 'ai');
  assert.equal(m.tasks.find((x) => x.id === 't1').createdBy, undefined);
  // Later local edit of the agent item keeps the flag (field-level merge).
  const base2 = clone(m);
  const local2 = clone(m); local2.tasks.find((x) => x.id === 'ai1').title = 'mine now';
  const m2 = mergeStates(base2, local2, clone(m));
  assert.equal(m2.tasks.find((x) => x.id === 'ai1').createdBy, 'ai');
  const h = hydrateTodos(m2.todos);
  assert.equal(h.find((x) => x.id === 'aid').createdBy, 'ai');
  assert.equal(h.find((x) => x.id === 'd1').createdBy, undefined);
});

console.log(`\n${n} tests passed`);
