// Small IndexedDB wrapper: a "docs" store for books and an "audio" store
// that caches synthesized cloud audio so you never pay twice for the same text.

const DB_NAME = 'voice-reader';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(store, mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        const req = fn(s);
        t.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

export const docs = {
  all: () => tx('docs', 'readonly', (s) => s.getAll()),
  get: (id) => tx('docs', 'readonly', (s) => s.get(id)),
  put: (doc) => tx('docs', 'readwrite', (s) => s.put(doc)),
  delete: (id) => tx('docs', 'readwrite', (s) => s.delete(id)),
};

export const audioCache = {
  get: (key) => tx('audio', 'readonly', (s) => s.get(key)),
  put: (key, blob) => tx('audio', 'readwrite', (s) => s.put(blob, key)),
  clear: () => tx('audio', 'readwrite', (s) => s.clear()),
  delete: (key) => tx('audio', 'readwrite', (s) => s.delete(key)),
  count: () => tx('audio', 'readonly', (s) => s.count()),
};

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
