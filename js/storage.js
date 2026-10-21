/**
 * IndexedDB persistence.
 *
 * Transcript metadata and audio payloads live in two separate stores so the
 * history list can be rendered (and searched) without ever pulling megabytes of
 * audio into memory. Legacy single-store databases are migrated on first open.
 */
import { DB } from './config.js';

const LEGACY_DB_NAME = 'VoiceTranscriptDB_v2';
const LEGACY_STORE = 'recordings';

let dbPromise = null;

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB.name, DB.version);

    req.onupgradeneeded = () => {
      const db = req.result;

      if (!db.objectStoreNames.contains(DB.meta)) {
        const store = db.createObjectStore(DB.meta, { keyPath: 'id', autoIncrement: true });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('language', 'language', { unique: false });
        store.createIndex('source', 'source', { unique: false });
      }

      if (!db.objectStoreNames.contains(DB.blobs)) {
        db.createObjectStore(DB.blobs);
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };

    req.onerror = () => reject(req.error || new Error('无法打开数据库'));
    req.onblocked = () => reject(new Error('数据库被其他标签页占用，请关闭后重试'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });

  return dbPromise;
}

/* ------------------------------------------------------------------ */
/* Legacy migration                                                    */
/* ------------------------------------------------------------------ */

function legacyDbExists() {
  return new Promise((resolve) => {
    if (!indexedDB.databases) return resolve(false);
    try {
      indexedDB.databases().then((dbs) => {
        resolve(dbs.some((d) => d.name === LEGACY_DB_NAME));
      }).catch(() => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

function readLegacyRecords() {
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(LEGACY_DB_NAME);
    } catch {
      resolve([]);
      return;
    }
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LEGACY_STORE)) {
        db.close();
        resolve([]);
        return;
      }
      const tx = db.transaction(LEGACY_STORE, 'readonly');
      const all = tx.objectStore(LEGACY_STORE).getAll();
      all.onsuccess = () => {
        db.close();
        resolve(all.result || []);
      };
      all.onerror = () => {
        db.close();
        resolve([]);
      };
    };
  });
}

async function migrateLegacyData(db) {
  if (!(await legacyDbExists())) return 0;

  const legacy = await readLegacyRecords();
  if (!legacy.length) {
    await new Promise((resolve) => {
      const del = indexedDB.deleteDatabase(LEGACY_DB_NAME);
      del.onsuccess = del.onerror = del.onblocked = () => resolve();
    });
    return 0;
  }

  const tx = db.transaction([DB.meta, DB.blobs], 'readwrite');
  const meta = tx.objectStore(DB.meta);
  const blobs = tx.objectStore(DB.blobs);

  for (const rec of legacy) {
    const { audioBlob, ...metaFields } = rec;
    const id = await requestToPromise(
      meta.add({
        timestamp: metaFields.timestamp || Date.now(),
        transcript: metaFields.transcript || ' ',
        language: metaFields.language || 'zh-CN',
        source: metaFields.source || 'mic',
        model: metaFields.model || 'whisper-base',
        segments: Array.isArray(metaFields.segments) ? metaFields.segments : [],
        duration: metaFields.duration || 0,
        hasAudio: !!audioBlob,
      })
    );
    if (audioBlob) blobs.put(audioBlob, id);
  }

  await txDone(tx);

  await new Promise((resolve) => {
    const del = indexedDB.deleteDatabase(LEGACY_DB_NAME);
    del.onsuccess = del.onerror = del.onblocked = () => resolve();
  });

  return legacy.length;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export async function addRecording({
  audioBlob,
  transcript,
  language,
  source,
  segments,
  model,
  duration = 0,
}) {
  const db = await openDatabase();
  const tx = db.transaction([DB.meta, DB.blobs], 'readwrite');
  const meta = tx.objectStore(DB.meta);

  const id = await requestToPromise(
    meta.add({
      timestamp: Date.now(),
      transcript: transcript || ' ',
      language: language || 'zh-CN',
      source: source || 'mic',
      model: model || 'whisper-base',
      segments: (segments || []).map((s) => ({
        start: Number(s.start) || 0,
        end: Number(s.end) || 0,
        text: String(s.text || ''),
      })),
      duration: Number(duration) || 0,
      hasAudio: !!audioBlob,
    })
  );

  if (audioBlob) {
    try {
      tx.objectStore(DB.blobs).put(audioBlob, id);
    } catch (err) {
      // A full disk must not lose the transcript itself.
      console.warn('保存音频失败，仅保存转写文本:', err);
    }
  }

  await txDone(tx);
  return id;
}

export async function updateRecording(id, updates) {
  const db = await openDatabase();
  const tx = db.transaction(DB.meta, 'readwrite');
  const store = tx.objectStore(DB.meta);
  const existing = await requestToPromise(store.get(id));
  if (!existing) {
    tx.abort();
    throw new Error('记录不存在');
  }
  store.put({ ...existing, ...updates, id: existing.id });
  await txDone(tx);
}

export async function getRecording(id) {
  const db = await openDatabase();
  const tx = db.transaction(DB.meta, 'readonly');
  return requestToPromise(tx.objectStore(DB.meta).get(id));
}

export async function getAudioBlob(id) {
  const db = await openDatabase();
  const tx = db.transaction(DB.blobs, 'readonly');
  return requestToPromise(tx.objectStore(DB.blobs).get(id));
}

/**
 * Lists recordings newest-first.
 * @returns {Promise<{items: object[], total: number}>}
 */
export async function listRecordings({ query, language, source, limit = 10, offset = 0 } = {}) {
  const db = await openDatabase();
  const tx = db.transaction(DB.meta, 'readonly');
  const store = tx.objectStore(DB.meta);
  const index = store.index('timestamp');

  const needle = query ? query.toLowerCase() : null;
  const matches = [];
  let total = 0;

  await new Promise((resolve, reject) => {
    const cursorReq = index.openCursor(null, 'prev');
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        resolve();
        return;
      }
      const rec = cursor.value;
      let ok = true;
      if (language && rec.language !== language) ok = false;
      if (ok && source && rec.source !== source) ok = false;
      if (ok && needle) {
        const inTranscript = (rec.transcript || '').toLowerCase().includes(needle);
        const inSegments = (rec.segments || []).some((s) =>
          (s.text || '').toLowerCase().includes(needle)
        );
        ok = inTranscript || inSegments;
      }
      if (ok) {
        total += 1;
        if (total > offset) matches.push(rec);
      }
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });

  return { items: matches.slice(0, limit), total };
}

export async function deleteRecording(id) {
  const db = await openDatabase();
  const tx = db.transaction([DB.meta, DB.blobs], 'readwrite');
  tx.objectStore(DB.meta).delete(id);
  tx.objectStore(DB.blobs).delete(id);
  await txDone(tx);
}

export async function deleteAllRecordings() {
  const db = await openDatabase();
  const tx = db.transaction([DB.meta, DB.blobs], 'readwrite');
  tx.objectStore(DB.meta).clear();
  tx.objectStore(DB.blobs).clear();
  await txDone(tx);
}

export async function getStorageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  try {
    const { usage, quota } = await navigator.storage.estimate();
    return { usage: usage || 0, quota: quota || 0 };
  } catch {
    return null;
  }
}

/** Wipes every local artefact: recordings, model cache and service worker caches. */
export async function clearAllData() {
  const db = await openDatabase();
  await deleteAllRecordings();

  try {
    indexedDB.deleteDatabase('vtw-model-cache');
  } catch { /* ignore */ }
  try {
    indexedDB.deleteDatabase('transformers-cache');
  } catch { /* ignore */ }

  if ('caches' in window) {
    const keys = await caches.keys();
    // Only touch caches that belong to this app.
    const own = keys.filter((k) => k.startsWith('pwa-cache') || k === 'transformers-cache');
    await Promise.all(own.map((k) => caches.delete(k)));
  }
}

/** One-time migration of legacy data; safe to call on every boot. */
export async function initStorage() {
  const db = await openDatabase();
  await migrateLegacyData(db);
  return db;
}
