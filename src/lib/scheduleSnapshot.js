// "Copy schedule": a plain-text (Markdown) snapshot of yesterday, today and
// tomorrow — every task with its time, length, track and state, plus the free
// gaps between them — meant to be pasted into another AI chat so it can see how
// busy the user is and where a new task could fit.
import { pad, MS_PER_MIN } from './time.js';

const MIN_GAP = 20; // free gaps shorter than this aren't worth listing

const hm = (ms) => {
  const d = new Date(ms);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
};
const dur = (m) => {
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  return h && r ? `${h}h ${r}m` : h ? `${h}h` : `${r}m`;
};
const dayLabel = (ms) =>
  new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
// Local midnight `offset` days from the day containing `ms` (setDate = DST-safe).
const midnight = (ms, offset = 0) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
};
// Markdown table cells can't contain a raw pipe or newline.
const cell = (s) => String(s || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();

// Free intervals in [from, to) not covered by any busy interval (all in ms).
function freeGaps(busy, from, to) {
  const spans = busy
    .map(([s, e]) => [Math.max(s, from), Math.min(e, to)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let cur = from;
  for (const [s, e] of spans) {
    if (s > cur) gaps.push([cur, s]);
    cur = Math.max(cur, e);
  }
  if (to > cur) gaps.push([cur, to]);
  return gaps.filter(([s, e]) => (e - s) / MS_PER_MIN >= MIN_GAP);
}

// tasks: board tasks ({ id, title, start (min from origin), duration, lane, done, parentIds })
export function buildScheduleSnapshot({ tasks, tracks, originMs, nowMs = Date.now(), timeZone }) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
  const items = (tasks || []).map((t) => {
    const startMs = originMs + Math.round(t.start || 0) * MS_PER_MIN;
    const endMs = startMs + (t.duration || 0) * MS_PER_MIN;
    return { t, startMs, endMs, track: (tracks[t.lane] || {}).name || '—' };
  });
  const byId = Object.fromEntries(items.map((x) => [x.t.id, x]));
  const today = midnight(nowMs);
  const lines = [
    `# My schedule — yesterday, today, tomorrow`,
    ``,
    `Now: ${dayLabel(nowMs)}, ${hm(nowMs)} (${tz}). Times are 24h local.`,
    `"Free" = no task on any track; gaps under ${MIN_GAP}m are omitted. Today's free time is listed from now on.`,
  ];

  [['Yesterday', -1], ['Today', 0], ['Tomorrow', 1]].forEach(([name, off]) => {
    const from = midnight(today, off);
    const to = midnight(today, off + 1);
    const day = items
      .filter((x) => x.startMs < to && x.endMs > from)
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const busyMin = day.reduce((n, x) => n + (Math.min(x.endMs, to) - Math.max(x.startMs, from)) / MS_PER_MIN, 0);
    lines.push('', `## ${name} — ${dayLabel(from)}`, '');
    if (!day.length) {
      lines.push('_No tasks._');
    } else {
      lines.push(`${day.length} task${day.length === 1 ? '' : 's'}, ${dur(busyMin)} scheduled (overlaps counted per task).`, '');
      lines.push('| Time | Length | Track | Task | Status |', '|---|---|---|---|---|');
      day.forEach((x) => {
        const status = x.t.done
          ? 'done'
          : x.endMs <= nowMs ? 'not done (past)' : x.startMs <= nowMs ? 'in progress' : 'planned';
        const after = (x.t.parentIds || []).map((p) => byId[p] && byId[p].t.title).filter(Boolean);
        const task = cell(x.t.title || 'Untitled') + (after.length ? ` _(after: ${cell(after.join(', '))})_` : '');
        lines.push(`| ${hm(x.startMs)}–${hm(x.endMs)} | ${dur((x.endMs - x.startMs) / MS_PER_MIN)} | ${cell(x.track)} | ${task} | ${status} |`);
      });
    }
    if (off >= 0) {
      const gapFrom = off === 0 ? Math.max(from, Math.ceil(nowMs / (10 * MS_PER_MIN)) * 10 * MS_PER_MIN) : from;
      const gaps = gapFrom < to ? freeGaps(day.map((x) => [x.startMs, x.endMs]), gapFrom, to) : [];
      lines.push('', `**Free:** ${gaps.length ? gaps.map(([s, e]) => `${hm(s)}–${e === to ? '24:00' : hm(e)} (${dur((e - s) / MS_PER_MIN)})`).join(', ') : 'none'}`);
    }
  });
  return lines.join('\n') + '\n';
}
