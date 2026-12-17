<div align="center">

# Task Timeline

**Your day as a timeline you can see, drag and finish.**

Every task is a card on a live timeline, split into colored tracks for each part of your life.
Plan with an AI, paste the plan in, and watch the "now" line move through your day.

![Task Timeline board](docs/screenshots/board.png)

</div>

---

## Why it's different

- **See time, not a list.** A to-do list hides how long things take. Here a 90 minute task *looks* 90 minutes long, so you spot an overbooked day before it happens.
- **One board for your whole life.** Work, side projects, learning, gym and breaks each get a colored track, side by side on the same clock.
- **Built to work with AI.** Copy your schedule into any AI chat, get a plan back, paste it in. AI agents can also add tasks straight to your board over a small HTTP API.
- **On your phone too.** Installs as an app, syncs across devices, and still opens offline.

---

## Features

### The timeline board
- **5 day window:** 3 days back, today and tomorrow. A glowing "now" line shows exactly where you are.
- **Double-click** empty space to add a task. **Drag** a card to move it in time or to another track. **Drag its edge** to resize.
- **Snaps to 10 minutes**, with a live start and end readout while you drag.
- **Select many** by dragging on empty space, then move them together.
- **Zoom** the time scale, or flip to a **vertical** layout.
- Finished tasks fade out, so what's left stands out.

### Tracks for every part of your life
- Rename, recolor, reorder and tag tracks. Add dividers between groups.
- A pinned **Breaks** track keeps rest visible next to the work.
- Overlaps are fine: parallel work goes on parallel tracks.

### Chain tasks together
![Dependencies](docs/screenshots/dependencies.png)

- Drag from one card's dot to another to say "this comes after that". The dashed line shows the chain.
- Back-to-back links show as a chain link. Hover any card for its full time, track and tags.

### Notes on every task
![Notes](docs/screenshots/notes.png)

- Open a side panel with full Markdown: checklists, quotes, code with syntax highlighting, pasted images.

### Paste a schedule, get a planned day ✨ New
![Paste schedule](docs/screenshots/paste-schedule.png)

- Copy a table from anywhere (ChatGPT, Claude, a doc, a training portal, a spreadsheet) and press **⌘V** on the board.
- A preview shows every row first: time, length, track, and which tracks are new.
- 12h or 24h times, start and end or a length, any column order. Rows already on the board are skipped.
- One **⌘Z** takes the whole paste back.

![After the paste](docs/screenshots/paste-result.png)

### Copy your schedule for an AI
- One click copies yesterday, today and tomorrow as clean Markdown tables, plus your free slots:

```text
## Today, Thu, Dec 17

| Time | Length | Track | Task | Status |
|---|---|---|---|---|
| 09:00–10:30 | 1h 30m | Coding | Ship search filters API | done |
| 14:00–16:00 | 2h | Coding | Build filter UI _(after: Write tests for filters)_ | in progress |
| 16:00–16:45 | 45m | Meetings | Design review with PM | planned |
| 17:00–18:00 | 1h | Learning | React course, ch. 4 | planned |
```

- Paste it into any AI chat and ask "where does a 2 hour task fit?" or "plan my evening".

### To-do planner
![To-dos](docs/screenshots/todos.png)

- A nestable to-do tree for everything that doesn't have a time yet.
- Link a to-do group to a task on the board, or schedule a to-do onto a track when you're ready to give it time.
- Deleted to-dos sit in a bin for 7 days.

### Focus timer
![Pomodoro](docs/screenshots/pomodoro.png)

- Built-in Pomodoro with focus, short and long breaks.
- Pick the task you're on: it glows on the board, the header shows the countdown, and each finished block is logged to its notes.

### Completed log
![Completed](docs/screenshots/completed.png)

- Everything you finished, grouped by day, with focused, break and idle time for each day.
- Idle gaps show up too, so you see where the day went. Switch to "Summaries only" to scroll through weeks.

### Backlog and tags
<p>
  <img src="docs/screenshots/backlog.png" width="49%" alt="Backlog">
  <img src="docs/screenshots/tags.png" width="49%" alt="Tags">
</p>

- Tasks that slip off the board land in the **Backlog**. Restore one, all, or drop them.
- Deleted tracks go to an **Archive**, restorable any time.
- **Tags** group tracks, with a page per tag.

### On your phone
![Phone](docs/screenshots/phone.png)

- Installs as an app (PWA), with big buttons for Tasks, Completed, Focus and Now.
- Syncs between devices, merges edits made on two devices at once, and opens read-only when offline.

### Undo everything
- **⌘Z** and **⌘⇧Z** work for every change: moves, edits, deletes, pastes.

---

## Get the most out of it

**① Plan the morning in 2 minutes**
1. Click **Copy schedule**.
2. Paste it into your AI chat along with what you want to get done today.
3. Copy the table it gives back, press **⌘V** on the board, then **Schedule**.

**② Paste schedules from work tools**
- Training plans, event agendas, interview loops: copy the table, **⌘V**, done.

**③ Give every area of life a track**
- Coding, Meetings, Learning, Health, Errands. Seeing them side by side shows what you're neglecting.

**④ Put breaks on the board first**
- Add lunch and short breaks to the Breaks track, then fill the rest. The Completed page tells you if you actually took them.

**⑤ Chain the big stuff**
- Split a big task into 45 to 90 minute cards and chain them. When the first one moves, you see what slips.

**⑥ Focus, then tick it off**
- Start the Pomodoro on the current card. Triple-click the card when it's done.

**⑦ Close the day**
- Open **Completed** to see what you got done. Push leftovers to the **Backlog** or drag them to tomorrow.

**⑧ Let your AI agents add tasks**
- Point an AI agent at the [HTTP API](docs/AI_API.md) and it can add, move and complete tasks for you. Its tasks get a small marker so you know who added them.

---

## Shortcuts

| Action | How |
|---|---|
| New task | Double-click empty space |
| Rename | Double-click a task |
| Mark done | Triple-click a task |
| Resize by 10 min | Click a task, then scroll on it (or ⌥ + scroll) |
| Select many | Drag on empty space |
| Delete | Del / Backspace |
| Undo / Redo | ⌘Z / ⌘⇧Z |
| Copy / paste tasks | ⌘C / ⌘V |
| Paste a schedule table | ⌘V on the board |
| Jump to now | **Now** button |

---

## Run it yourself

Needs Node 18+.

```bash
npm install
npm run dev        # http://localhost:5173, board saved to data/state.json
```

- `npm run build` / `npm run preview`: production build and serve
- `npm run serve`: build and serve the production bundle on :5173 (the one to install on a phone)
- Tests: `node test/merge.test.mjs`, `node test/scheduleSnapshot.test.mjs`, `node test/scheduleImport.test.mjs`

**Install on your phone** (phone and computer on the same Wi-Fi)
1. Run `npm run serve` and note the `Network:` URL it prints.
2. Open it on the phone in Chrome, then menu → **Add to Home screen**.
3. Open it once while the computer is awake so it caches. After that it opens offline (read-only) and syncs when the computer is up.

**Saving and sync.** There's no separate backend. The Vite server saves the whole board to `data/state.json` (git-ignored) with rotating backups, and serves:
- `/api/state` and `/api/assets` for the app itself (pasted images live in `data/assets/`)
- `/api/ai/*` for AI agents (set `TIMELINE_AI_TOKEN` to require a token), see [docs/AI_API.md](docs/AI_API.md)

Everything is also mirrored to `localStorage`, which is what the phone shows offline.

**Env vars:** `TIMELINE_DATA_DIR`, `TIMELINE_TZ`, `TIMELINE_AI_TOKEN`.

**Code:** `src/App.jsx` holds all state, `src/components/` the views, `src/lib/` the helpers, `server/` the state and AI API. See [ARCHITECTURE.md](ARCHITECTURE.md) for internals and [CLAUDE.md](CLAUDE.md) for notes when working on it with an AI agent.

<sub>Screenshots use a demo board.</sub>
