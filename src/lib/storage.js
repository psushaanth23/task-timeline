const DATA_KEY = 'timeline-todo-v2';
const VIEW_KEY = 'timeline-todo-view';

// The board cache. Everything the next boot needs to recover from a crash or a
// refused unload-beacon lives under ONE key, written with ONE setItem, so the
// pieces can never be seen out of step (and two tabs of the same browser can't
// mix one tab's dirty flag with another's cache/base):
//   { base, local, rev, dirty, tabId, pendingWriteId }
//     base            last state this client and the server agreed on (disk-shaped)
//     local           the live state as of the last edit (disk-shaped)
//     rev             the server revision `base` corresponds to
//     dirty           `local` holds edits the server hasn't acknowledged
//     tabId           the tab that wrote this snapshot
//     pendingWriteId  id of the last write whose outcome is unknown (a beacon)
// (see App.jsx syncing + lib/merge.js)
const SYNC_KEY = 'timeline-todo-sync2';

// Pre-atomic layout (separate cache / sync / dirty keys), read once for upgrade.
const LEGACY_SYNC_KEY = 'timeline-todo-sync';
const LEGACY_DIRTY_KEY = 'timeline-todo-dirty';

const validBlob = (s) => !!(s && typeof s === 'object' && Array.isArray(s.tasks));

function readRaw() {
  try {
    const raw = localStorage.getItem(SYNC_KEY);
    if (!raw) return null;
    const r = JSON.parse(raw);
    return r && typeof r === 'object' ? r : null;
  } catch (e) {
    return null; // corrupt storage
  }
}

export function loadSyncRecord() {
  const r = readRaw();
  if (r && validBlob(r.local)) {
    return {
      base: validBlob(r.base) ? r.base : null,
      local: r.local,
      rev: typeof r.rev === 'number' ? r.rev : null,
      dirty: !!r.dirty,
      tabId: r.tabId || null,
      pendingWriteId: r.pendingWriteId || null,
    };
  }
  try {
    const raw = localStorage.getItem(DATA_KEY);
    if (!raw) return null;
    const local = JSON.parse(raw);
    if (!validBlob(local)) return null;
    let meta = null;
    try {
      meta = JSON.parse(localStorage.getItem(LEGACY_SYNC_KEY) || 'null');
    } catch (e) {
      /* ignore */
    }
    return {
      base: meta && validBlob(meta.base) ? meta.base : null,
      local,
      rev: meta && typeof meta.rev === 'number' ? meta.rev : null,
      dirty: localStorage.getItem(LEGACY_DIRTY_KEY) === '1',
      tabId: null,
      pendingWriteId: null,
    };
  } catch (e) {
    return null;
  }
}

// Fast-paint cache (the `local` half of the record), or null.
export function loadData() {
  const r = loadSyncRecord();
  return r ? r.local : null;
}

// Write the record. A tab never CLEARS another tab's unsynced snapshot: if the
// stored record is dirty and belongs to a different tab, a clean write from this
// tab is dropped (that tab, or the next boot, still has edits to merge).
export function saveSyncRecord(rec) {
  try {
    const cur = readRaw();
    if (cur && cur.dirty && cur.tabId && cur.tabId !== rec.tabId && !rec.dirty) return false;
  } catch (e) {
    /* ignore */
  }
  const body = {
    base: rec.base || null,
    local: rec.local,
    rev: typeof rec.rev === 'number' ? rec.rev : null,
    dirty: !!rec.dirty,
    tabId: rec.tabId || null,
    pendingWriteId: rec.pendingWriteId || null,
  };
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify(body));
    return true;
  } catch (e) {
    /* quota: retry without the (large) base; the next boot then merges with an
       unknown base, which keeps both sides' records (see adoptOnLoad) */
  }
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify({ ...body, base: null }));
    return true;
  } catch (e) {
    return false;
  }
}

export function loadView() {
  try {
    const raw = localStorage.getItem(VIEW_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    /* ignore */
  }
  return null;
}

export function saveView(v) {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(v));
  } catch (e) {
    /* ignore */
  }
}
