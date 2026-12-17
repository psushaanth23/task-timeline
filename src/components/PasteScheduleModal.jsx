import React from 'react';
import { hexToRgba } from '../lib/color.js';
import { durLabel, fmt } from '../lib/time.js';
import { parseScheduleText, planImport } from '../lib/scheduleImport.js';

// "Paste schedule": paste a table of planned tasks (Markdown from a chat, or a
// table copied from a page), see exactly what will land where, then schedule
// all of it in one step (one undo). Parsing and placement live in
// lib/scheduleImport.js; this is only the dialog.

const mono = "'JetBrains Mono',ui-monospace,monospace";
const ACCENT = '#38bdf8';
const DAY_WORD = { '-1': 'Yesterday', 0: 'Today', 1: 'Tomorrow' };

const EXAMPLE = `| Time | Length | Track | Task | Status |
|---|---|---|---|---|
| 2:00 PM–3:30 PM | 1h 30m | Work | Review the PR | |
| 4:00 PM–4:15 PM | 15m | Breaks | Tea | |`;

function Row({ r, tracks, newTracks, timeFormat, showDay, dim, reason }) {
  const track = r.lane < 0 ? { name: r.trackName } : r.lane < tracks.length ? tracks[r.lane] : newTracks[r.lane - tracks.length];
  const color = (track && track.color) || '#94a3b8';
  const startOfDay = ((r.startOff % 1440) + 1440) % 1440;
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'auto 1fr',
        gap: '2px 10px',
        padding: '7px 10px',
        borderRadius: '8px',
        background: dim ? 'transparent' : 'rgba(255,255,255,.035)',
        border: '1px solid ' + (dim ? 'rgba(255,255,255,.04)' : 'rgba(255,255,255,.06)'),
        opacity: dim ? 0.55 : 1,
      }}
    >
      <span style={{ gridRow: 'span 2', alignSelf: 'stretch', width: '3px', borderRadius: '2px', background: hexToRgba(color, 0.9) }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: '13px',
            color: '#e7e9ee',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            textDecoration: r.done ? 'line-through' : 'none',
            textDecorationColor: 'rgba(231,233,238,.4)',
          }}
          title={r.title}
        >
          {r.title}
        </span>
        {r.done && <span style={{ flex: 'none', fontFamily: mono, fontSize: '10px', color: '#4ade80' }}>done</span>}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px', fontFamily: mono, fontSize: '10.5px', color: 'rgba(231,233,238,.55)' }}>
        <span>
          {showDay ? DAY_WORD[r.day] + ' ' : ''}
          {fmt(startOfDay, timeFormat)} · {durLabel(r.duration)}
        </span>
        <span style={{ color: hexToRgba(color, 0.95) }}>{track ? track.name : '?'}</span>
        {r.newTrack && (
          <span style={{ padding: '0 5px', borderRadius: '4px', border: '1px solid ' + hexToRgba(ACCENT, 0.4), color: ACCENT, fontSize: '9.5px' }}>new track</span>
        )}
        {reason && <span style={{ color: '#fbbf24' }}>{reason}</span>}
      </div>
    </div>
  );
}

export default function PasteScheduleModal({ initialText = '', tasks, tracks, originMs, totalMin, palette, timeFormat, onCancel, onImport }) {
  const [text, setText] = React.useState(initialText);
  const [allToday, setAllToday] = React.useState(false);
  const [defaultTrackId, setDefaultTrackId] = React.useState('');
  const areaRef = React.useRef(null);
  // Re-read the clock each time the text changes, so "today" is right even if
  // the dialog sits open past midnight.
  const nowMs = React.useMemo(() => Date.now(), [text, allToday]);

  React.useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.focus();
    if (initialText) el.setSelectionRange(0, 0);
  }, []);

  const parsed = React.useMemo(() => parseScheduleText(text), [text]);
  const plan = React.useMemo(
    () => planImport(parsed, { tasks, tracks, originMs, totalMin, nowMs }, { allToday, defaultTrackId, palette }),
    [parsed, tasks, tracks, originMs, totalMin, nowMs, allToday, defaultTrackId, palette],
  );
  const needsDefault = parsed.rows.some((r) => !String(r.track || '').trim());
  const showDay = parsed.hasDayHeadings && !allToday;
  const count = plan.create.length;
  const submit = () => count && onImport({ text, allToday, defaultTrackId });

  const label = { fontSize: '11px', fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase', color: 'rgba(231,233,238,.55)', fontFamily: mono };

  return (
    <div
      role="presentation"
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onCancel();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        background: 'rgba(4,6,10,.62)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
        animation: 'confirmFadeIn .14s ease-out',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="paste-sched-title"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
          else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
        onPaste={(e) => e.stopPropagation()}
        style={{
          width: '560px',
          maxWidth: '100%',
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
          boxSizing: 'border-box',
          padding: '18px 18px 16px',
          borderRadius: '14px',
          background: 'linear-gradient(180deg, rgba(20,24,32,.98), rgba(13,16,22,.98))',
          border: '1px solid rgba(255,255,255,.1)',
          boxShadow: '0 24px 60px rgba(0,0,0,.6)',
          color: '#e7e9ee',
          fontFamily: "'Space Grotesk',sans-serif",
          animation: 'confirmPopIn .16s ease-out',
        }}
      >
        <div id="paste-sched-title" style={{ fontSize: '16px', fontWeight: 700, color: '#f5f6fa' }}>
          Paste schedule
        </div>
        <div style={{ marginTop: '4px', fontSize: '12.5px', color: 'rgba(231,233,238,.6)', lineHeight: 1.45 }}>
          Paste a table with a time and a task per row. Rows land on today, on the track the table names.
        </div>

        <textarea
          ref={areaRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={EXAMPLE}
          spellCheck={false}
          style={{
            marginTop: '12px',
            flex: 'none',
            height: text ? '96px' : '130px',
            resize: 'vertical',
            boxSizing: 'border-box',
            width: '100%',
            padding: '10px 12px',
            borderRadius: '9px',
            border: '1px solid rgba(255,255,255,.12)',
            background: 'rgba(0,0,0,.35)',
            color: '#e7e9ee',
            fontFamily: mono,
            fontSize: '11.5px',
            lineHeight: 1.5,
            outline: 'none',
            whiteSpace: 'pre',
          }}
        />

        {(parsed.hasDayHeadings || needsDefault) && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', marginTop: '10px', fontSize: '12px', color: 'rgba(231,233,238,.75)' }}>
            {parsed.hasDayHeadings && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                <input type="checkbox" checked={allToday} onChange={(e) => setAllToday(e.target.checked)} />
                Put every row on today (ignore the day headings)
              </label>
            )}
            {needsDefault && tracks.length > 0 && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                Rows with no track go on
                <select
                  value={defaultTrackId}
                  onChange={(e) => setDefaultTrackId(e.target.value)}
                  style={{ background: 'rgba(0,0,0,.4)', color: '#e7e9ee', border: '1px solid rgba(255,255,255,.14)', borderRadius: '6px', padding: '2px 6px', fontSize: '12px' }}
                >
                  <option value="">{(tracks.find((t) => t.name.trim().toLowerCase() !== 'breaks') || tracks[0]).name}</option>
                  {tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', marginTop: '12px' }}>
          {text.trim() && !parsed.rows.length && !parsed.errors.length && (
            <div style={{ fontSize: '12.5px', color: '#fbbf24' }}>No table found. Each row needs a time (like 2:00 PM–3:30 PM) and a task.</div>
          )}
          {count > 0 && (
            <>
              <div style={{ ...label, marginBottom: '6px' }}>
                Will schedule <span style={{ color: '#e7e9ee' }}>{count}</span>
                {plan.newTracks.length > 0 && (
                  <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500, color: ACCENT }}>
                    {' '}
                    + {plan.newTracks.length} new track{plan.newTracks.length === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {plan.create.map((r, i) => (
                  <Row key={'c' + i} r={r} tracks={tracks} newTracks={plan.newTracks} timeFormat={timeFormat} showDay={showDay} />
                ))}
              </div>
            </>
          )}
          {plan.skipped.length > 0 && (
            <>
              <div style={{ ...label, margin: '12px 0 6px' }}>Skipped {plan.skipped.length}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {plan.skipped.map((r, i) => (
                  <Row key={'s' + i} r={r} tracks={tracks} newTracks={plan.newTracks} timeFormat={timeFormat} showDay={showDay} dim reason={r.reason} />
                ))}
              </div>
            </>
          )}
          {parsed.errors.length > 0 && (
            <>
              <div style={{ ...label, margin: '12px 0 6px', color: '#fbbf24' }}>Couldn't read {parsed.errors.length}</div>
              {parsed.errors.map((e, i) => (
                <div key={'e' + i} style={{ fontFamily: mono, fontSize: '10.5px', color: 'rgba(231,233,238,.55)', padding: '3px 0' }}>
                  <span style={{ color: '#fbbf24' }}>{e.reason}:</span> {e.text.length > 90 ? e.text.slice(0, 90) + '…' : e.text}
                </div>
              ))}
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px', marginTop: '14px' }}>
          <span style={{ flex: 1, fontSize: '11px', color: 'rgba(231,233,238,.4)', fontFamily: mono }}>{count ? '⌘↵ to schedule · ⌘Z undoes it' : ''}</span>
          <button type="button" className="confirm-btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="confirm-btn is-primary" disabled={!count} onClick={submit}>
            {count ? `Schedule ${count} task${count === 1 ? '' : 's'}` : 'Schedule'}
          </button>
        </div>
      </div>
    </div>
  );
}
