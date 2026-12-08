// Backup and restore: everything except the audio cache, as one JSON object.
// Kept independent of the UI so other storage (e.g. cloud sync) can reuse it.

import { docs } from './db.js';
import { settings, DEFAULTS_KEYS, SECRET_KEYS } from './settings.js';
import { loadStats, saveStats, mergeStats } from './stats.js';

// Deleted documents are remembered (id -> time) so sync doesn't bring them back.
const DELETED_KEY = 'voice-reader-deleted';
export function loadDeleted() {
  try {
    return JSON.parse(localStorage.getItem(DELETED_KEY)) || {};
  } catch {
    return {};
  }
}
export function recordDeletion(id) {
  const d = loadDeleted();
  d[id] = Date.now();
  localStorage.setItem(DELETED_KEY, JSON.stringify(d));
}

export async function buildBackup({ includeKeys = false } = {}) {
  const s = settings.all();
  if (!includeKeys) for (const k of SECRET_KEYS) delete s[k];
  return {
    app: 'voice-reader',
    version: 1,
    exportedAt: new Date().toISOString(),
    // offlineAudio describes this device's audio cache, which isn't in the backup.
    docs: (await docs.all()).map(({ offlineAudio, ...d }) => d),
    settings: s,
    stats: loadStats(),
    deleted: loadDeleted(),
  };
}

// Most recent change: reading position and bookmarks update updatedAt.
const stamp = (d) => Math.max(d.updatedAt || 0, d.openedAt || 0, d.createdAt || 0);

// Union by sentence index; on conflict keep the longer note.
function mergeBookmarks(a = [], b = []) {
  const byIndex = new Map(a.map((x) => [x.i, x]));
  let added = 0;
  for (const x of b) {
    const have = byIndex.get(x.i);
    if (!have) {
      byIndex.set(x.i, x);
      added++;
    } else if ((x.note || '').length > (have.note || '').length) {
      byIndex.set(x.i, { ...have, note: x.note });
      added++;
    }
  }
  return { list: [...byIndex.values()].sort((p, q) => p.i - q.i), changed: added };
}

// Returns { added, updated, unchanged, settingsApplied }. Throws on a file that isn't a backup.
export async function restoreBackup(json, { applySettings = false } = {}) {
  if (!json || typeof json !== 'object' || json.app !== 'voice-reader' || !Array.isArray(json.docs)) {
    throw new Error('That file isn’t a Voice Reader backup.');
  }
  const existing = new Map((await docs.all()).map((d) => [d.id, d]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let removed = 0;

  // Deletions: union both lists; a deletion wins unless the document changed after it.
  const deleted = { ...loadDeleted() };
  for (const [id, t] of Object.entries(json.deleted || {})) {
    if (typeof t === 'number' && !(deleted[id] >= t)) deleted[id] = t;
  }
  localStorage.setItem(DELETED_KEY, JSON.stringify(deleted));
  for (const [id, t] of Object.entries(deleted)) {
    const local = existing.get(id);
    if (local && stamp(local) <= t) {
      await docs.delete(id);
      existing.delete(id);
      removed++;
    }
  }

  for (const incoming of json.docs) {
    if (!incoming || typeof incoming.id !== 'string' || !Array.isArray(incoming.sentences)) continue;
    if (deleted[incoming.id] >= stamp(incoming)) continue;
    const { offlineAudio, ...clean } = incoming;
    const local = existing.get(incoming.id);
    if (!local) {
      await docs.put({ chapters: [], bookmarks: [], ...clean });
      added++;
      continue;
    }
    const useIncoming = stamp(incoming) > stamp(local);
    // Keep this device's downloaded-audio flag whichever copy wins.
    const base = useIncoming ? { ...clean, offlineAudio: local.offlineAudio } : local;
    const other = useIncoming ? local : incoming;
    const { list, changed } = mergeBookmarks(base.bookmarks, other.bookmarks);
    if (!useIncoming && !changed) {
      unchanged++;
      continue;
    }
    await docs.put({ ...base, bookmarks: list });
    updated++;
  }

  saveStats(mergeStats(loadStats(), json.stats));

  const patch = {};
  const incoming = json.settings && typeof json.settings === 'object' ? json.settings : {};
  for (const k of DEFAULTS_KEYS) {
    if (!(k in incoming)) continue;
    if (SECRET_KEYS.includes(k)) {
      if (incoming[k]) patch[k] = incoming[k]; // keys are only in the file if it was exported with them
    } else if (applySettings) {
      patch[k] = incoming[k];
    }
  }
  if (Object.keys(patch).length) settings.set(patch);
  return { added, updated, unchanged, removed, settingsApplied: Object.keys(patch).length > 0 };
}
