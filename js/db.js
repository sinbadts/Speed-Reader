// Storage layer: IndexedDB wrapper.
// Stores:
//   docs     – saved texts {id, title, source, text, wordCount, position, chapters, addedAt, lastReadAt, finishedAt}
//   sessions – reading sessions {id, docId, start, end, words, activeMs, wpmSetting, mode}
//   quizzes  – comprehension results {id, docId, at, score, total, selfRating, recall}
//   kv       – settings and small values {key, value}

const DB_NAME = 'speed-reader';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('sessions')) {
        const s = db.createObjectStore('sessions', { keyPath: 'id' });
        s.createIndex('start', 'start');
      }
      if (!db.objectStoreNames.contains('quizzes')) db.createObjectStore('quizzes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // iPhone can drop the database connection while the app is in the background.
      // Forget it so the next call opens a fresh one.
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Run one request; if the connection was lost (a known iPhone Safari problem after
// the app sits in the background), reopen the database and try once more.
async function run(name, mode, fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      const db = await open();
      const tx = db.transaction(name, mode);
      const result = await wrap(fn(tx.objectStore(name)));
      if (mode === 'readwrite') {
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Save was cancelled'));
        });
      }
      return result;
    } catch (e) {
      dbPromise = null;
      if (attempt >= 1) throw e;
    }
  }
}

export const db = {
  get: (name, key) => run(name, 'readonly', (s) => s.get(key)),
  all: (name) => run(name, 'readonly', (s) => s.getAll()),
  put: (name, value) => run(name, 'readwrite', (s) => s.put(value)),
  del: (name, key) => run(name, 'readwrite', (s) => s.delete(key)),
  clear: (name) => run(name, 'readwrite', (s) => s.clear()),
  async getKV(key, fallback) {
    const row = await db.get('kv', key);
    return row ? row.value : fallback;
  },
  async setKV(key, value) { return db.put('kv', { key, value }); },
  // Doc summaries without loading the whole text into the UI layer (IDB still reads it).
  async listDocs() {
    const docs = await db.all('docs');
    return docs
      .map(({ text, ...rest }) => rest)
      .sort((a, b) => (b.lastReadAt || b.addedAt) - (a.lastReadAt || a.addedAt));
  },
};

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Ask the browser not to evict our data (helps on iOS, not a guarantee).
export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    }
  } catch (_) { /* ignore */ }
  return false;
}
