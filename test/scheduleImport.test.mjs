// Run: node test/scheduleImport.test.mjs
import assert from 'node:assert/strict';
import {
  parseScheduleText,
  parseTimeRange,
  parseLength,
  parseDone,
  planImport,
} from '../src/lib/scheduleImport.js';
import { buildScheduleSnapshot } from '../src/lib/scheduleSnapshot.js';
import { localMidnightDaysAgoMs } from '../src/lib/time.js';
import { PALETTE } from '../src/lib/constants.js';

let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log('ok -', name);
};

const H = (h, m = 0) => h * 60 + m;
const originMs = localMidnightDaysAgoMs(3);
const TODAY = 3 * 1440;
const nowMs = originMs + (TODAY + H(12)) * 60000;
const tracks = [
  { id: 'b', name: 'Breaks', color: PALETTE[0] },
  { id: 'w', name: 'Work', color: PALETTE[1] },
  { id: 'g', name: 'GovCloud', color: PALETTE[2] },
];
const board = (tasks = []) => ({ tasks, tracks, originMs, totalMin: 5 * 1440, nowMs });

t('time ranges: 24h, 12h, mixed meridiem, dashes, midnight', () => {
  assert.deepEqual(parseTimeRange('19:50–20:20'), { start: H(19, 50), end: H(20, 20) });
  assert.deepEqual(parseTimeRange('2:00 PM–3:30 PM'), { start: H(14), end: H(15, 30) });
  assert.deepEqual(parseTimeRange('2 - 3:30pm'), { start: H(14), end: H(15, 30) });
  assert.deepEqual(parseTimeRange('11:30–12:30 PM'), { start: H(11, 30), end: H(12, 30) });
  assert.deepEqual(parseTimeRange('11 AM to 1 PM'), { start: H(11), end: H(13) });
  assert.deepEqual(parseTimeRange('10pm—1am'), { start: H(22), end: 1440 + H(1) });
  assert.deepEqual(parseTimeRange('23:00-24:00'), { start: H(23), end: 1440 });
  assert.deepEqual(parseTimeRange('12:00 AM–1:00 AM'), { start: 0, end: H(1) });
  assert.deepEqual(parseTimeRange('9:15'), { start: H(9, 15), end: null });
  assert.equal(parseTimeRange('soon'), null);
  assert.equal(parseTimeRange('25:00-26:00'), null);
});

t('lengths and status', () => {
  assert.equal(parseLength('30m'), 30);
  assert.equal(parseLength('1h 30m'), 90);
  assert.equal(parseLength('1.5h'), 90);
  assert.equal(parseLength('2 hrs'), 120);
  assert.equal(parseLength('1:15'), 75);
  assert.equal(parseLength('45'), 45);
  assert.equal(parseLength('—'), null);
  assert.equal(parseDone('done'), true);
  assert.equal(parseDone('✅ Done'), true);
  assert.equal(parseDone('not done (past)'), false);
  assert.equal(parseDone('in progress'), false);
  assert.equal(parseDone('planned'), false);
  assert.equal(parseDone(''), false);
});

t('bare markdown table goes on today', () => {
  const p = parseScheduleText(`
Here's your day:

| Time | Length | Track | Task | Status |
|---|---|---|---|---|
| 2:00 PM–3:30 PM | 1h 30m | Work | Review **PCM** PR | not done |
| 19:50–20:20 | 30m | GovCloud | GovCloud backlog work (P3) | done |
| 4–4:15 PM | 15m | Breaks | Tea \\| snack |  |
`);
  assert.equal(p.errors.length, 0);
  assert.equal(p.hasDayHeadings, false);
  assert.deepEqual(
    p.rows.map((r) => [r.day, r.start, r.duration, r.track, r.title, r.done]),
    [
      [0, H(14), 90, 'Work', 'Review PCM PR', false],
      [0, H(19, 50), 30, 'GovCloud', 'GovCloud backlog work (P3)', true],
      [0, H(16), 15, 'Breaks', 'Tea | snack', false],
    ],
  );
});

t('columns in any order, extra columns, tab-separated paste', () => {
  const p = parseScheduleText('#\tTask\tWhen\tDuration\tLane\n1\tStandup\t12:00 PM - 12:30 PM\t30m\tWork\n2\tGym\t7 pm\t1h\tPersonal\n');
  assert.deepEqual(
    p.rows.map((r) => [r.title, r.start, r.duration, r.track]),
    [
      ['Standup', H(12), 30, 'Work'],
      ['Gym', H(19), 60, 'Personal'],
    ],
  );
});

t('start/end columns, and a table with no header row', () => {
  let p = parseScheduleText('| Start | End | Task |\n|-|-|-|\n| 9:00 | 10:15 | Deep work |');
  assert.deepEqual(p.rows.map((r) => [r.start, r.duration, r.track]), [[H(9), 75, '']]);
  p = parseScheduleText('| 9:00–9:30 | 30m | Work | Inbox zero |\n| 9:30–10:00 | 30m | Code | Fix flaky test |');
  assert.deepEqual(p.rows.map((r) => [r.start, r.track, r.title]), [
    [H(9), 'Work', 'Inbox zero'],
    [H(9, 30), 'Code', 'Fix flaky test'],
  ]);
});

t('bad rows are reported, not dropped silently', () => {
  const p = parseScheduleText('| Time | Task |\n|---|---|\n| later | Something |\n| 10:00-11:00 | Real one |');
  assert.equal(p.rows.length, 1);
  assert.equal(p.errors.length, 1);
  assert.match(p.errors[0].reason, /later/);
});

t('round trip: the app\'s own Copy schedule output imports back onto the same slots', () => {
  const src = [
    { id: 'a', title: 'Yesterday thing', lane: 1, start: TODAY - 1440 + H(10), duration: 60, done: true, parentIds: [] },
    { id: 'b', title: 'Late night', lane: 2, start: TODAY - 1440 + H(23), duration: 120, done: false, parentIds: [] },
    { id: 'c', title: 'Lunch', lane: 0, start: TODAY + H(13), duration: 30, done: false, parentIds: [] },
    { id: 'd', title: 'Follow-up', lane: 1, start: TODAY + H(14), duration: 40, done: false, parentIds: ['c'] },
    { id: 'e', title: 'Plan sprint', lane: 1, start: TODAY + 1440 + H(9), duration: 90, done: false, parentIds: [] },
  ];
  const text = buildScheduleSnapshot({ tasks: src, tracks, originMs, nowMs, timeZone: 'Test/Zone' });
  const p = parseScheduleText(text);
  assert.equal(p.hasDayHeadings, true);
  assert.equal(p.errors.length, 0);
  assert.equal(p.rows.length, 5, 'the midnight-crossing task is not imported twice');
  const plan = planImport(p, board(), { palette: PALETTE });
  assert.equal(plan.newTracks.length, 0);
  assert.deepEqual(
    plan.create.map((x) => [x.title, x.lane, x.startOff, x.duration, x.done]).sort(),
    src.map((x) => [x.title, x.lane, x.start, x.duration, x.done]).sort(),
  );
  // Pasting it again onto a board that already has them adds nothing.
  const again = planImport(p, board(src), { palette: PALETTE });
  assert.equal(again.create.length, 0);
  assert.equal(again.skipped.length, 5);
  assert.ok(again.skipped.every((s) => s.reason === 'Already on the board'));
});

t('"put everything on today" ignores day headings', () => {
  const p = parseScheduleText('## Tomorrow — Thu\n\n| Time | Task |\n|--|--|\n| 9:00–10:00 | Plan |');
  assert.equal(planImport(p, board(), {}).create[0].startOff, TODAY + 1440 + H(9));
  assert.equal(planImport(p, board(), { allToday: true }).create[0].startOff, TODAY + H(9));
});

t('unknown tracks are created once each, matched case-insensitively, with unused colors', () => {
  const p = parseScheduleText(
    '| Time | Track | Task |\n|-|-|-|\n| 9-10 am | TradingEye | A |\n| 10-11 am | tradingeye | B |\n| 11-12 | work | C |\n| 1-2 pm | Apps | D |',
  );
  const plan = planImport(p, board(), { palette: PALETTE });
  assert.deepEqual(plan.newTracks.map((x) => x.name), ['TradingEye', 'Apps']);
  assert.deepEqual(plan.create.map((x) => x.lane), [3, 3, 1, 4]);
  assert.deepEqual(plan.create.map((x) => x.newTrack), [true, true, false, true]);
  assert.ok(plan.newTracks.every((x) => !tracks.some((tr) => tr.color === x.color)));
});

t('rows with no track use the chosen default track, else the first non-Breaks track', () => {
  const p = parseScheduleText('| Time | Task |\n|-|-|\n| 9:00-9:30 | X |');
  assert.equal(planImport(p, board(), {}).create[0].lane, 1);
  assert.equal(planImport(p, board(), { defaultTrackId: 'g' }).create[0].lane, 2);
});

t('snaps to 10 minutes, keeps a 10 minute minimum, skips rows off the board', () => {
  const p = parseScheduleText('| Time | Length | Task |\n|-|-|-|\n| 9:07 | 3m | Tiny |\n| 9:00-9:25 | | Odd |');
  const c = planImport(p, board(), {}).create;
  assert.deepEqual(c.map((x) => [x.startOff - TODAY, x.duration, x.snapped]), [
    [H(9, 10), 10, true],
    [H(9), 30, true],
  ]);
  const late = parseScheduleText('## Tomorrow\n| Time | Task |\n|-|-|\n| 11pm-2am | Too late |');
  const plan = planImport(late, board(), {});
  assert.equal(plan.create.length, 0);
  assert.match(plan.skipped[0].reason, /Outside/);
  // A skipped row never creates a track of its own.
  const off = planImport(parseScheduleText('## Tomorrow\n| Time | Track | Task |\n|-|-|-|\n| 11pm-2am | Night shift | X |'), board(), {});
  assert.equal(off.newTracks.length, 0);
  assert.equal(off.skipped[0].trackName, 'Night shift');
});

t('empty-day placeholder and free lines are ignored', () => {
  const p = parseScheduleText('## Today — Wed\n\n_No tasks._\n\n**Free:** 09:00–24:00 (15h)\n');
  assert.equal(p.rows.length, 0);
  assert.equal(p.errors.length, 0);
});

console.log(`\n${n} passed`);
