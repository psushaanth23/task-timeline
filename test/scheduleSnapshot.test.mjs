// Run: node test/scheduleSnapshot.test.mjs
import assert from 'node:assert/strict';
import { buildScheduleSnapshot } from '../src/lib/scheduleSnapshot.js';
import { localMidnightDaysAgoMs } from '../src/lib/time.js';

let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log('ok -', name);
};

// Origin = midnight 3 days ago; "now" = today 12:00 local. Minutes are from origin.
const originMs = localMidnightDaysAgoMs(3);
const TODAY = 3 * 1440;
const nowMs = originMs + (TODAY + 12 * 60) * 60000;
const tracks = [{ id: 'a', name: 'Work' }, { id: 'b', name: 'Breaks' }];
const task = (id, start, duration, extra = {}) => ({ id, title: id, lane: 0, start, duration, done: false, parentIds: [], ...extra });
const snap = (tasks) => buildScheduleSnapshot({ tasks, tracks, originMs, nowMs, timeZone: 'Test/Zone' });

t('three day sections, timezone, empty days', () => {
  const out = snap([]);
  assert.match(out, /## Yesterday/);
  assert.match(out, /## Today/);
  assert.match(out, /## Tomorrow/);
  assert.match(out, /Test\/Zone/);
  assert.equal(out.match(/_No tasks\._/g).length, 3);
  assert.match(out, /## Tomorrow[\s\S]*\*\*Free:\*\* 00:00–24:00 \(24h\)/);
});

t('statuses, track names, dependency note, pipe escaping', () => {
  const out = snap([
    task('Past open', TODAY + 9 * 60, 30),
    task('Past done', TODAY + 10 * 60, 30, { done: true }),
    task('Now | here', TODAY + 11 * 60 + 50, 30, { lane: 1 }),
    task('Later', TODAY + 14 * 60, 60, { parentIds: ['Now | here'] }),
  ]);
  assert.match(out, /\| 09:00–09:30 \| 30m \| Work \| Past open \| not done \(past\) \|/);
  assert.match(out, /Past done \| done \|/);
  assert.match(out, /\| Breaks \| Now \\\| here \| in progress \|/);
  assert.match(out, /Later _\(after: Now \\\| here\)_ \| planned \|/);
});

t('free gaps: today from now (rounded to 10m), skip short gaps, merge overlaps', () => {
  const out = snap([
    task('A', TODAY + 13 * 60, 60),
    task('B', TODAY + 13 * 60 + 30, 60), // overlaps A -> busy 13:00-14:30
    task('C', TODAY + 14 * 60 + 40, 30), // 10m gap before it: omitted
  ]);
  assert.match(out, /## Today[\s\S]*\*\*Free:\*\* 12:00–13:00 \(1h\), 15:10–24:00 \(8h 50m\)/);
});

t('tasks crossing midnight appear on both days and yesterday lists no free time', () => {
  const out = snap([task('Late', TODAY - 60, 120)]); // yesterday 23:00 -> today 01:00
  assert.match(out, /## Yesterday[\s\S]*23:00–01:00[\s\S]*## Today[\s\S]*23:00–01:00/);
  assert.doesNotMatch(out.split('## Today')[0], /\*\*Free:\*\*/);
});

console.log(`\n${n} tests passed`);
