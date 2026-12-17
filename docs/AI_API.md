# AI API (`/api/ai`)

An HTTP/JSON API so another Claude session (or any script) can build the user's timeline with `curl`.
It runs inside the same Vite server as the app (dev **and** `vite preview` / `npm run serve`), reads and
writes the same `data/state.json`, and uses the same commit path as the browser (`server/stateStore.js`):
`rev` bump, a timestamped backup of the outgoing state in `data/backups/`, `state.prev.json`, and an
fsynced atomic tmp+rename under a cross-process lockfile (`data/state.json.lock`).
Backups are pruned oldest-first **by file mtime** once there are more than 100, but a backup younger than
24 h is never pruned, so right after a burst of writes the folder holds more than 100.
`state-corrupt-*.json` copies (made if an unreadable `state.json` is ever overwritten) are never pruned.

The server is self-describing: **`GET /api/ai`** returns the full endpoint list, field docs, time
formats and curl examples. This file is the short version.

Where to find this: the live help JSON is at `<BASE_URL>/api/ai` (the user gives you the base URL).

## Environment variables (set when starting the server)

| Var | Meaning |
| --- | --- |
| `TIMELINE_DATA_DIR` | Use this directory instead of `<repo>/data` (state.json, backups/, assets/). For testing. |
| `TIMELINE_TZ` | IANA zone for the board (e.g. `Asia/Bangkok`). Zone preference: `state.timezone` (written by the app = the browser's zone), then `TIMELINE_TZ`, then the server's zone. `/board` and `GET /api/ai` report `timezone` and `timezoneSource` (`state`/`env`/`server`). It must match the browser's zone, or the window is offset. |
| `TIMELINE_AI_TOKEN` | Optional. If set, every `/api/ai` and `/api/ai/*` request needs `Authorization: Bearer <token>` (it does not protect `/api/state`). Unset = no auth. `npm run dev` / `npm run serve` listen on all interfaces (`--host`), so set a token if the LAN is not trusted; a deployment that binds `127.0.0.1` behind a reverse proxy is only as exposed as the proxy. |

The API code lives in `server/aiApi.js` (+ `server/stateStore.js`, `server/stateApi.js`); `vite.config.js` only
mounts it, and reads the env vars above once at startup. After changing any of those files or env vars,
restart the server: `npm run serve` / `vite preview` never reload them, and `npm run dev` only restarts itself
when Vite notices the config or its imports changed.

## The board window

The canvas is a fixed **5-day** window: local midnight **3 days ago** up to (exclusive) the end of
**tomorrow**, in the board timezone. (Older docs say 48h; the code in `src/lib/constants.js` wins.)
Every task must lie entirely inside it (`start >= window.start`, `end <= window.end`) or the request
fails with 400 and a message stating the window. `GET /api/ai/board` shows `window.start/end`.
Starts and durations snap to a 10-minute grid (a warning is returned when snapping changes a value).

## Time formats

- `"now"`
- ISO **with offset** = absolute: `2026-11-16T14:00:00+07:00`, `2026-11-16T07:00:00Z`
- **Naive** ISO = read in the board timezone: `2026-11-16T14:00` or `2026-11-16 14:00`
- Clock time today in the board timezone: `"14:30"`

All times in responses are ISO with the board timezone's offset.

## Endpoints

| Method + path | Purpose |
| --- | --- |
| `GET /api/ai` | Self-describing help. |
| `GET /api/ai/board` | now, timezone, window, tracks, tasks (sorted by start, with `dependsOn`/`dependents`), to-do tree (soft-deleted excluded), `backlogCount`. Query (tasks only): `track=<name or id>` (unknown = 400), `done=true\|false`, `date=YYYY-MM-DD` (tasks overlapping that day in the board timezone), `todos=false` (omit the to-do tree). |
| `GET /api/ai/rev` | `{ok, rev}` only. Cheap poll. |
| `POST /api/ai/tracks` | `{name, color?}` |
| `POST /api/ai/tasks` | `{title, track?, start?, durationMin?, notes?, done?, dependsOn?, after?}` |
| `PATCH /api/ai/tasks/:id` | any of `title, start, durationMin, track, notes (replace), appendNotes, done` |
| `POST /api/ai/tasks/:id/complete` / `/uncomplete` | done toggle (`completedAt` stamped / cleared) |
| `POST /api/ai/tasks/:id/notes` | `{text}` appended as a new markdown paragraph |
| `POST /api/ai/links` / `DELETE /api/ai/links` | `{from, to}`: `to` depends on `from`. Idempotent. Self-links, unknown ids and cycles are 400. (DELETE also accepts `?from=&to=`.) |
| `POST /api/ai/todos` | `{text, parentId?, notes?, done?}` (max 5 levels) |
| `PATCH /api/ai/todos/:id` | `{text?, done?, notes?, appendNotes?}` (`done` is applied to the to-do and all its live descendants, and to every board task linked to any of them) |
| `POST /api/ai/todos/:id/notes` | `{text}` |
| `POST /api/ai/batch` | `{ops:[...]}` atomic, `$ref` placeholders (below) |

There are **no delete endpoints** for tasks, to-dos or tracks.

### Semantics worth knowing

- `track` accepts a track **name** (case-insensitive) or id. An unknown track returns 400 listing the available ones.
- `durationMin` defaults to 30 (snapped to 10, minimum 10).
- No `start` and no `after`: the task goes in the first free slot on its track at/after now (and after the end of its `dependsOn` tasks); 400 if no slot is left in the window. An explicit `start` or `after` is not collision-checked, so it can overlap other tasks.
- `after: "<taskId>"`: starts exactly when that task ends, defaults to that task's track, and adds the dependency. Combining it with a non-null `start` is a 400 error. If `track` is omitted but `dependsOn` is given, the track defaults to the first dependency's track.
- In the app, tasks move together as one block when dragged if they touch end-to-start on the SAME track (unless the user detached that seam) **or** are connected by a dependency link (`dependsOn`, `after`, `/links`), even across tracks.
- Appending notes never replaces: `notes` in PATCH replaces, `appendNotes` and `/notes` append.
- A request that changes nothing (e.g. re-linking) returns `"changed": false` and writes nothing.
- A task id that is not on the board but is in the backlog or in an archived (deleted) track returns **409** explaining where it is (do not recreate it; ask the user to restore it in the app). This applies wherever a task id is read (path id, `after`, `dependsOn`, `from`, `to`).
- A task id that exists nowhere: **404** when it is the id being edited (`/tasks/:id...`, batch `updateTask`/`completeTask`/`uncompleteTask`/`addTaskNotes`, same for to-dos), but **400** when it is a reference in the body (`after`, `dependsOn`, `from`, `to`, to-do `parentId`).
- Corrupt `state.json` -> 500 (never overwritten); a held cross-process lock that does not clear within 5 s -> 503 (retry); no `state.json` yet -> 503 (open the app once). `GET /api/ai` still works when the state is unreadable.
- Errors: `{ok:false, error, ...}`. Validation errors are 4xx with **nothing written**. For a batch, an error in one op includes `failedOpIndex` (and the whole batch is rolled back); a bad `ops` array (empty, not an array, over 200) is a plain 400 without it.
- Success: `{ok:true, rev, changed, task|track|todo|results, warnings}` (links return `link` + `tasks`; a to-do with a linked task also returns `linkedTask`). A single-endpoint create that changed something returns **201**, everything else 200. Records have the same shape as `/board`.

### Provenance (`createdBy`)

Every task, to-do and track **created** through the API (single endpoints and batch `createTask` / `createTodo` /
`createTrack`) is stamped `createdBy: "ai"` in `state.json`. A record without `createdBy` was made by hand; the
API never writes `"user"`. `GET /api/ai/board` and mutation responses expose `createdBy` on tasks and to-dos (omitted
when absent; to-do tree nodes too). Only create ops set it: PATCH, complete/uncomplete, notes and links never add,
change or remove an existing record's `createdBy`. Notes are not marked. The same fact is stated in `GET /api/ai` (`conventions`).

### Batch ops

`createTrack, createTask, updateTask, completeTask, uncompleteTask, addTaskNotes, link, unlink, createTodo, updateTodo, addTodoNotes`
(names are case-insensitive, max 200 ops). Give a create op a `"ref": "name"` (letters, digits, `_`, `-`; unique within the batch); later ops can use `"$name"` in
`id, from, to, after, parentId, track, trackId, dependsOn` (and only there; any string starting with `$` in those fields must be a defined ref).
All ops succeed or none are written: ONE rev bump, ONE backup (nothing is written if no op changed anything).
The response includes `results[]` (one per op) and `refs` (`{name: id}`).

## Instructions for a Claude session (copy-paste)

```text
You can edit the user's task timeline through an HTTP API.

BASE=<BASE_URL>   # the user's live timeline URL (they will give it to you; real cert, no -k needed)
# Local dev/serve instead: BASE=https://localhost:5173 (needs curl -k for the mkcert/self-signed cert)
# If an auth token is configured, add:  -H "Authorization: Bearer <TOKEN>"
# Always send:  -H 'Content-Type: application/json'  on POST/PATCH/DELETE

1. FIRST run:  curl -sk $BASE/api/ai       (full, current endpoint reference + the board window + timezone)
2. THEN run:   curl -sk $BASE/api/ai/board  (what already exists: tracks, tasks, to-dos, ids)
3. Never invent ids. Use ids from /board or from a response. Tracks may be referenced by name.
4. Times: ISO with offset (absolute), or without offset (board timezone), or "now" / "14:30".
   Every task must fit entirely inside the board window shown by the API (about 5 days). 10-minute grid.
5. Prefer ONE POST /api/ai/batch for multi-step plans: atomic, and "$ref" lets later ops use ids of earlier ones.
6. Read errors: a 4xx means nothing was written; the message says how to fix the request. Fix and resend.
7. There is no delete. To "remove" a task from the plan, move it or mark it done and say so in its notes.
8. Do not rewrite existing notes; append with POST /api/ai/tasks/:id/notes.
9. After changes, re-read /api/ai/board and confirm they look right. Do not touch data/ on disk directly.

Typical flows
  Add a task:        POST /api/ai/tasks {"title":"Write spec","track":"Work","start":"14:00","durationMin":60}
  Chain a follow-up: POST /api/ai/tasks {"title":"Review","after":"<id of Write spec>","durationMin":30}
  Finish a task:     POST /api/ai/tasks/<id>/complete
  Add context:       POST /api/ai/tasks/<id>/notes {"text":"Blocked on API access."}
  Link tasks:        POST /api/ai/links {"from":"<prereq id>","to":"<dependent id>"}
  To-do tree:        POST /api/ai/todos {"text":"Prepare demo"}  then {"text":"Slides","parentId":"<id>"}
```

## Batch example

```bash
curl -sk -H 'Content-Type: application/json' -X POST $BASE/api/ai/batch -d '{
  "ops": [
    {"op":"createTrack","ref":"t","name":"Launch"},
    {"op":"createTask","ref":"a","title":"Design","track":"$t","start":"09:00","durationMin":60},
    {"op":"createTask","ref":"b","title":"Build","after":"$a","durationMin":120},
    {"op":"createTask","ref":"c","title":"Ship","track":"Launch","start":"15:00","dependsOn":["$b"]},
    {"op":"updateTask","id":"$a","appendNotes":"Kickoff notes here."},
    {"op":"createTodo","ref":"p","text":"Launch checklist"},
    {"op":"createTodo","text":"Announce","parentId":"$p"}
  ]
}'
# -> {"ok":true,"rev":N,"changed":true,"results":[...],"refs":{"t":"...","a":"...","b":"...","c":"...","p":"..."},"warnings":[]}
```

## Interaction with the browser

The browser polls `/api/state` (every ~2.5 s) and adopts disk changes; a browser save made against a stale `rev` gets a
409 (the client merges). AI writes are committed synchronously (read, validate, apply, write with no await
in between) and inside the same cross-process lockfile the browser's saves use, so they can't interleave
with each other or with a browser save, even from a second server process. Tasks the API creates carry both `start` and the
absolute `startMs`, exactly like the app's own saved tasks, and survive the client's hydrate and
off-canvas sweep. Tests: `node server/aiApi.test.mjs` (no deps, works on a temp copy of the data).
