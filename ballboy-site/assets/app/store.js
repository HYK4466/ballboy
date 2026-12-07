/* Keeps each analysed match on this device (IndexedDB), so picking the same video again opens
 * instantly. Stores the loudness curve, never the video itself.
 * Two records per video: the match (big, written once) and the view (small, written often:
 * sensitivity and where you stopped watching).
 * Every function swallows errors (private mode, storage full): saving is a convenience only. */
const DB_NAME = "ballboy";
const STORE = "matches";

/** Same file = same name, size and date. The browser gives no better id for a picked file. */
export const fileKey = (file) => `${file.name}|${file.size}|${file.lastModified}`;

let dbPromise = null;
function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((e) => { dbPromise = null; throw e; });
  }
  return dbPromise;
}

function run(mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}

const get = (key) => run("readonly", (s) => s.get(key)).then((v) => v || null, () => null);
const put = (key, value) => run("readwrite", (s) => s.put(value, key)).then(() => true, () => false);

export const loadMatch = (key) => get(key);
export const saveMatch = (key, match) => put(key, match);
export const loadView = (key) => get(key + "#view");
export const saveView = (key, view) => put(key + "#view", view);
