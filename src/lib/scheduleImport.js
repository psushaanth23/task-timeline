// "Paste schedule": turn a pasted table of planned tasks (the Markdown tables an
// AI chat hands out, or a table copied from a rendered page, which arrives as
// tab-separated text) into board tasks.
//
// Two pure steps, no React / DOM / clock, so both run under plain `node`
// (see test/scheduleImport.test.mjs):
//
//   parseScheduleText(text)           -> { rows, errors, hasDayHeadings }
//   planImport(parsed, board, opts)   -> { create, newTracks, skipped }
//
// Accepted table shape (columns are found by header name, any order; unknown
// columns are ignored):
//
//   | Time            | Length | Track    | Task               | Status   |
//   | 2:00 PM–3:30 PM | 1h 30m | Work     | Review the PR      | not done |
//   | 19:50-20:20     | 30m    | Blockers | GovCloud backlog   | done     |
//
// Time: "14:00–15:30", "2:00 PM–3:30 PM", "2–3:30 PM", "11:30–12:30 PM", "2pm",
// "14:00" (+ Length), en/em dash, hyphen or "to". 12h and 24h both work.
// Markdown headings that say Yesterday / Today / Tomorrow (as in the app's own
// "Copy schedule" output) put the rows under them on that day; everything else
// lands on today.

import { MS_PER_MIN } from './time.js';

export const IMPORT_SNAP = 10;
export const IMPORT_DEFAULT_MIN = 30;

const COLS = {
  time: ['time', 'when', 'slot', 'time slot', 'timing', 'schedule'],
  start: ['start', 'from', 'starts', 'start time', 'begin'],
  end: ['end', 'to', 'ends', 'end time', 'until', 'finish'],
  length: ['length', 'duration', 'dur', 'mins', 'minutes', 'len', 'time needed'],
  track: ['track', 'lane', 'timeline', 'category', 'area', 'stream', 'project'],
  task: ['task', 'title', 'what', 'activity', 'item', 'name', 'description', 'todo', 'to-do', 'work'],
  status: ['status', 'state', 'done', 'progress'],
  notes: ['notes', 'note', 'details', 'detail', 'comment', 'comments', 'why'],
};

const norm = (s) =>
  String(s || '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

// Strip Markdown emphasis and escapes from a cell, keep the words.
export function cleanCell(s) {
  return String(s || '')
    .replace(/\\\|/g, '|')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Split one table line into cells. Pipe rows ("| a | b |") win; otherwise tabs.
function splitRow(line) {
  if (line.includes('|')) {
    const cells = [];
    let cur = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\' && line[i + 1] === '|') {
        cur += '\\|';
        i++;
      } else if (ch === '|') {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    if (cells.length && !cells[0].trim()) cells.shift();
    if (cells.length && !cells[cells.length - 1].trim()) cells.pop();
    return cells.length >= 2 ? cells.map(cleanCell) : null;
  }
  if (line.includes('\t')) {
    const cells = line.split('\t').map(cleanCell);
    return cells.filter(Boolean).length >= 2 ? cells : null;
  }
  return null;
}

const isSeparatorRow = (cells) => cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s/g, '')) || c === '');

// ---- time ---------------------------------------------------------------

// "2", "2:30", "14:05", "2.30", "2pm", "2:30 p.m.", "noon", "midnight".
// -> { h, m, mer: 'am' | 'pm' | null } or null.
export function parseClock(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return null;
  if (s === 'noon' || s === 'midday') return { h: 12, m: 0, mer: 'pm' };
  if (s === 'midnight') return { h: 0, m: 0, mer: null };
  const m = s.match(/^(\d{1,2})(?:[:.h](\d{2}))?\s*(a|p)?\.?\s*(?:m\.?)?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = m[2] ? Number(m[2]) : 0;
  const mer = m[3] ? (m[3] === 'a' ? 'am' : 'pm') : null;
  if (mi > 59) return null;
  if (mer ? h < 1 || h > 12 : h > 24) return null;
  return { h, m: mi, mer };
}

const to24 = (c, mer) => {
  if (!mer) return (c.h % 24) * 60 + c.m;
  const h = c.h % 12 + (mer === 'pm' ? 12 : 0);
  return h * 60 + c.m;
};

// A whole time cell -> { start, end } in minutes from that day's midnight
// (end may pass 1440 when the slot crosses midnight; end is null if the cell
// only gives a start).
export function parseTimeRange(raw) {
  const s = String(raw || '')
    .replace(/[\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  const parts = s.split(/\s*(?:-|\bto\b|\buntil\b|→)\s*/i).filter((p) => p !== '');
  if (parts.length === 1) {
    const c = parseClock(parts[0]);
    return c ? { start: to24(c, c.mer), end: null } : null;
  }
  if (parts.length !== 2) return null;
  const a = parseClock(parts[0]);
  const b = parseClock(parts[1]);
  if (!a || !b) return null;
  let start;
  let end;
  if (a.mer && b.mer) {
    start = to24(a, a.mer);
    end = to24(b, b.mer);
  } else if (b.mer) {
    // "2-3:30 PM": start shares the end's half of the day, unless that puts it
    // after the end ("11:30-12:30 PM" is 11:30 AM).
    end = to24(b, b.mer);
    start = to24(a, b.mer);
    if (start > end) start = to24(a, b.mer === 'pm' ? 'am' : 'pm');
  } else if (a.mer) {
    start = to24(a, a.mer);
    end = to24(b, a.mer);
    if (end <= start) end = to24(b, a.mer === 'pm' ? 'am' : 'pm');
  } else {
    start = to24(a, null);
    end = to24(b, null);
  }
  if (end <= start) end += 1440; // crosses midnight
  return { start, end };
}

// "30m", "1h 30m", "1.5h", "90", "1:30", "45 min", "2 hrs" -> minutes or null.
export function parseLength(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  let m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = s.match(/^(\d+(?:\.\d+)?)$/);
  if (m) return Math.round(Number(m[1]));
  const h = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
  const mm = s.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
  if (!h && !mm) return null;
  return Math.round((h ? Number(h[1]) * 60 : 0) + (mm ? Number(mm[1]) : 0));
}

export function parseDone(raw) {
  const s = norm(raw);
  if (!s) return false;
  if (/\bnot\b|\bpending\b|\btodo\b|\bto do\b|\bupcoming\b|\bplanned\b|\bopen\b|⬜|☐|❌/.test(s)) return false;
  return /\bdone\b|\bcomplete|\bfinished\b|✅|✓|✔|☑|^x$|^yes$/.test(s);
}

// ---- table ----------------------------------------------------------------

function headerMap(cells) {
  const map = {};
  cells.forEach((c, i) => {
    const n = norm(c);
    for (const [key, names] of Object.entries(COLS)) {
      if (map[key] === undefined && names.includes(n)) {
        map[key] = i;
        return;
      }
    }
  });
  const hasTime = map.time !== undefined || map.start !== undefined;
  return hasTime && map.task !== undefined ? map : null;
}

// No header row: guess the columns from one data row.
function guessMap(cells) {
  const map = {};
  cells.forEach((c, i) => {
    if (map.time === undefined && parseTimeRange(c) && /\d/.test(c)) map.time = i;
  });
  if (map.time === undefined) return null;
  cells.forEach((c, i) => {
    if (i !== map.time && map.length === undefined && /[a-z]/i.test(c) && parseLength(c) !== null && c.length <= 12)
      map.length = i;
  });
  const rest = cells.map((c, i) => [c, i]).filter(([, i]) => i !== map.time && i !== map.length);
  if (!rest.length) return null;
  // Longest remaining cell is the task; a short one before it is the track.
  const longest = rest.reduce((a, b) => (b[0].length > a[0].length ? b : a));
  map.task = longest[1];
  const shorter = rest.filter(([, i]) => i !== map.task);
  if (shorter.length) map.track = shorter[0][1];
  return map;
}

// A heading that names exactly one of yesterday / today / tomorrow. A title
// like "My schedule — yesterday, today, tomorrow" names several, so it's not
// a day heading.
const dayFromHeading = (line) => {
  const s = norm(line.replace(/^#+/, ''));
  const hits = [
    [/\byesterday\b/, -1],
    [/\btoday\b|\btonight\b/, 0],
    [/\btomorrow\b/, 1],
  ].filter(([re]) => re.test(s));
  return hits.length === 1 ? hits[0][1] : null;
};

// The app's own "Copy schedule" adds "_(after: X)_" to a task's title.
const stripAfter = (t) => t.replace(/\s*_?\(after:[^)]*\)_?\s*$/i, '').trim();

export function parseScheduleText(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const rows = [];
  const errors = [];
  let map = null;
  let day = 0;
  let hasDayHeadings = false;

  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const isTableLine = line.includes('|') || raw.includes('\t');
    if (!isTableLine && (/^#{1,6} /.test(line) || /^\*\*[^*]+\*\*:?$/.test(line))) {
      const d = dayFromHeading(line);
      if (d !== null) {
        day = d;
        hasDayHeadings = true;
        map = null; // each day's table brings its own header
      }
      return;
    }
    const cells = splitRow(raw);
    if (!cells) return;
    if (isSeparatorRow(cells)) return;
    const hdr = headerMap(cells);
    if (hdr) {
      map = hdr;
      return;
    }
    const m = map || guessMap(cells);
    if (!m) {
      errors.push({ line: idx + 1, text: line, reason: 'No time column found' });
      return;
    }
    const get = (k) => (m[k] !== undefined ? cells[m[k]] || '' : '');
    const title = stripAfter(get('task'));
    if (!title || /^_?no tasks\.?_?$/i.test(title)) return;

    let range = null;
    if (m.time !== undefined) range = parseTimeRange(get('time'));
    else {
      const st = parseTimeRange(get('start'));
      const en = m.end !== undefined ? parseTimeRange(get('end')) : null;
      if (st) range = { start: st.start, end: en ? en.start : st.end };
      if (range && range.end !== null && range.end <= range.start) range.end += 1440;
    }
    if (!range) {
      errors.push({ line: idx + 1, text: line, reason: 'Could not read the time "' + (get('time') || get('start')) + '"' });
      return;
    }
    const lenCell = parseLength(get('length'));
    let duration = range.end !== null ? range.end - range.start : lenCell;
    if (!duration || duration <= 0) duration = lenCell || IMPORT_DEFAULT_MIN;

    // A task that runs past midnight is listed under both days in a
    // multi-day paste; keep only the first listing.
    if (
      hasDayHeadings &&
      rows.some(
        (p) =>
          p.day === day - 1 &&
          p.start + p.duration > 1440 &&
          p.start === range.start &&
          p.title === title &&
          p.track === get('track'),
      )
    )
      return;

    rows.push({
      line: idx + 1,
      day,
      title,
      track: get('track'),
      start: range.start,
      duration,
      done: parseDone(get('status')),
      notes: get('notes'),
    });
  });

  return { rows, errors, hasDayHeadings };
}

// ---- placement ---------------------------------------------------------

const keyName = (s) => norm(s).replace(/\s+/g, '');
const snap = (min) => Math.round(min / IMPORT_SNAP) * IMPORT_SNAP;

// Local midnight `offset` days from the day containing `ms` (setDate = DST-safe).
export function midnightOf(ms, offset = 0) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
}

// board: { tasks, tracks, originMs, totalMin, nowMs }
// opts:  { allToday, defaultTrackId, palette }
// -> {
//   create:    [{ ...preview fields, lane, startOff, duration, done, newTrack }]
//   newTracks: [{ name, color }]   appended after the existing tracks, in order
//   skipped:   [{ ...row, reason }]
// }
export function planImport(parsed, board, opts = {}) {
  const { tasks = [], tracks = [], originMs, totalMin, nowMs = Date.now() } = board;
  const palette = opts.palette || [];
  const create = [];
  const skipped = [];
  const newTracks = [];

  const laneByName = new Map();
  tracks.forEach((t, i) => {
    const k = keyName(t.name);
    if (k && !laneByName.has(k)) laneByName.set(k, i);
  });
  let defaultLane = tracks.findIndex((t) => t.id === opts.defaultTrackId);
  if (defaultLane < 0) defaultLane = tracks.findIndex((t) => keyName(t.name) !== 'breaks');
  if (defaultLane < 0) defaultLane = 0;

  const usedColors = new Set(tracks.map((t) => t.color));
  const nextColor = () => {
    const c = palette.find((p) => !usedColors.has(p)) || palette[(tracks.length + newTracks.length) % (palette.length || 1)] || '#94a3b8';
    usedColors.add(c);
    return c;
  };

  // Existing board tasks by (lane, start, title) so a repeat paste is a no-op.
  const existing = new Set(tasks.map((t) => t.lane + '|' + Math.round(t.start) + '|' + keyName(t.title)));

  (parsed.rows || []).forEach((r) => {
    const dayOffset = opts.allToday ? 0 : r.day;
    const dayMs = midnightOf(nowMs, dayOffset);
    const startOff = snap(Math.round((dayMs - originMs) / MS_PER_MIN) + r.start);
    const duration = Math.max(IMPORT_SNAP, snap(r.duration));
    const snapped = startOff !== Math.round((dayMs - originMs) / MS_PER_MIN) + r.start || duration !== r.duration;

    const base = { ...r, day: dayOffset, startOff, duration, snapped, startMs: originMs + startOff * MS_PER_MIN };
    const tk = keyName(r.track);

    // Off the board: skip before choosing a track, so no empty track is made for it.
    if (startOff < 0 || startOff + duration > totalMin) {
      const known = tk ? laneByName.get(tk) : tracks.length ? defaultLane : undefined;
      skipped.push({
        ...base,
        lane: known === undefined ? -1 : known,
        trackName: known === undefined ? r.track || 'Imported' : undefined,
        newTrack: false,
        reason: 'Outside the board (it shows 3 days back to tomorrow)',
      });
      return;
    }

    let lane;
    if (!tk) {
      if (!tracks.length && !laneByName.has('imported')) {
        newTracks.push({ name: 'Imported', color: nextColor() });
        laneByName.set('imported', tracks.length + newTracks.length - 1);
      }
      lane = tracks.length ? defaultLane : laneByName.get('imported');
    } else if (laneByName.has(tk)) lane = laneByName.get(tk);
    else {
      lane = tracks.length + newTracks.length;
      newTracks.push({ name: r.track.trim(), color: nextColor() });
      laneByName.set(tk, lane);
    }
    const row = { ...base, lane, newTrack: lane >= tracks.length };
    const k = lane + '|' + startOff + '|' + keyName(r.title);
    if (existing.has(k)) {
      skipped.push({ ...row, reason: 'Already on the board' });
      return;
    }
    existing.add(k);
    create.push(row);
  });

  return { create, newTracks, skipped };
}
