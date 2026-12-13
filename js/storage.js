/**
 * IndexedDB persistence.
 *
 * Transcript metadata and audio payloads live in separate stores so the
 * history list can be rendered (and searched) without ever pulling megabytes of
 * audio into memory. Recording chunks are written while capture is running so
 * an interrupted session can be recovered on the next boot.
 */
import { DB, AUDIO } from './config.js';

const LEGACY_DB_NAME = 'VoiceTranscriptDB_v2';
const LEGACY_STORE = 'recordings';
const LEGACY_MARKER = 'legacyMigrated';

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

function buildSearchText(transcript, segments) {
  const parts = [transcript || ''];
  (segments || []).forEach((s) => parts.push(s.text || ''));
  return parts.join(' ').toLowerCase();
}

function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB.name, DB.version);

    req.onupgradeneeded = () => {
      const db = req.result;

      let meta;
      if (!db.objectStoreNames.contains(DB.meta)) {
        meta = db.createObjectStore(DB.meta, { keyPath: 'id', autoIncrement: true });
        meta.createIndex('timestamp', 'timestamp', { unique: false });
        meta.createIndex('language', 'language', { unique: false });
        meta.createIndex('source', 'source', { unique: false });
      } else {
        meta = req.transaction.objectStore(DB.meta);
      }
      if (!meta.indexNames.contains('legacyId')) {
        meta.createIndex('legacyId', 'legacyId', { unique: true });
      }

      if (!db.objectStoreNames.contains(DB.blobs)) {
        db.createObjectStore(DB.blobs);
      }

      if (!db.objectStoreNames.contains(DB.sessions)) {
        db.createObjectStore(DB.sessions, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(DB.chunks)) {
        const chunks = db.createObjectStore(DB.chunks, { keyPath: 'seq', autoIncrement: true });
        chunks.createIndex('sessionId', 'sessionId', { unique: false });
        chunks.createIndex('sessionIndex', ['sessionId', 'index'], { unique: true });
      }

      if (!db.objectStoreNames.contains(DB.app)) {
        db.createObjectStore(DB.app, { keyPath: 'key' });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } finally {
          dbPromise = null;
        }
      };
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
      }).catch(() => resolve(true));
    } catch {
      // If the API cannot answer, attempt the migration instead of assuming
      // there is nothing to migrate.
      resolve(true);
    }
  });
}

function readLegacyRecords() {
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(LEGACY_DB_NAME);
    } catch {
      resolve(null);
      return;
    }
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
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
        resolve(null);
      };
    };
  });
}

async function migrateLegacyData(db) {
  const marker = await requestToPromise(
    db.transaction(DB.app, 'readonly').objectStore(DB.app).get(LEGACY_MARKER)
  );
  if (marker && marker.value) return 0;
  const hasDatabasesApi = typeof indexedDB.databases === 'function';
  if (hasDatabasesApi && !(await legacyDbExists())) {
    await new Promise((resolve) => {
      const tx = db.transaction(DB.app, 'readwrite');
      tx.objectStore(DB.app).put({ key: LEGACY_MARKER, value: true, migratedAt: Date.now() });
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    });
    return 0;
  }

  const legacy = await readLegacyRecords();
  if (legacy === null) return 0;
  if (legacy.length) {
    const tx = db.transaction([DB.meta, DB.blobs, DB.app], 'readwrite');
    const meta = tx.objectStore(DB.meta);
    const blobs = tx.objectStore(DB.blobs);

    for (const rec of legacy) {
      const { audioBlob, ...metaFields } = rec;
      const transcript = metaFields.transcript || ' ';
      const segments = Array.isArray(metaFields.segments) ? metaFields.segments : [];
      const addReq = meta.add({
        legacyId: rec.id != null ? String(rec.id) : `legacy-${metaFields.timestamp || Date.now()}`,
        timestamp: metaFields.timestamp || Date.now(),
        transcript,
        searchText: buildSearchText(transcript, segments),
        language: metaFields.language || 'zh-CN',
        source: metaFields.source || 'mic',
        model: metaFields.model || 'whisper-base',
        segments,
        duration: metaFields.duration || 0,
        hasAudio: !!audioBlob,
      });
      addReq.onerror = (event) => {
        if (addReq.error && addReq.error.name === 'ConstraintError') event.preventDefault();
      };
      addReq.onsuccess = () => {
        if (audioBlob) blobs.put(audioBlob, addReq.result);
      };
    }

    tx.objectStore(DB.app).put({ key: LEGACY_MARKER, value: true, migratedAt: Date.now() });
    await txDone(tx);
  } else {
    await new Promise((resolve) => {
      const tx = db.transaction(DB.app, 'readwrite');
      tx.objectStore(DB.app).put({ key: LEGACY_MARKER, value: true, migratedAt: Date.now() });
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    });
  }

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
  interrupted = false,
}) {
  const db = await openDatabase();
  const text = transcript || ' ';
  const cleanSegments = (segments || []).map((s) => ({
    start: Number(s.start) || 0,
    end: Number(s.end) || 0,
    text: String(s.text || ''),
  }));
  const record = {
    timestamp: Date.now(),
    transcript: text,
    searchText: buildSearchText(text, cleanSegments),
    language: language || 'zh-CN',
    source: source || 'mic',
    model: model || 'whisper-base',
    segments: cleanSegments,
    duration: Number(duration) || 0,
    hasAudio: !!audioBlob,
    ...(interrupted ? { interrupted: true } : {}),
  };

  // Write metadata first, in its own transaction, so a full disk can never
  // lose the transcript because the audio blob failed.
  const id = await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.meta, 'readwrite');
    const req = tx.objectStore(DB.meta).add(record);
    let value;
    req.onsuccess = () => {
      value = req.result;
    };
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error || req.error || new Error('保存记录失败'));
    tx.onabort = () => reject(tx.error || new Error('保存记录失败'));
  });

  if (!audioBlob) return { id, audioSaved: false, audioError: null };

  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB.blobs, 'readwrite');
      tx.objectStore(DB.blobs).put(audioBlob, id);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('保存音频失败'));
    });
    return { id, audioSaved: true, audioError: null };
  } catch (err) {
    console.warn('保存音频失败，仅保存转写文本:', err);
    try {
      await new Promise((resolve) => {
        const tx = db.transaction(DB.meta, 'readwrite');
        const store = tx.objectStore(DB.meta);
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          const rec = getReq.result;
          if (rec) {
            rec.hasAudio = false;
            store.put(rec);
          }
        };
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      });
    } catch {
      /* metadata already saved; nothing else to do */
    }
    return { id, audioSaved: false, audioError: err };
  }
}

export async function updateRecording(id, updates) {
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.meta, 'readwrite');
    const store = tx.objectStore(DB.meta);
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const existing = getReq.result;
      if (!existing) {
        reject(new Error('记录不存在'));
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
        return;
      }
      const next = { ...existing, ...updates, id: existing.id };
      next.searchText = buildSearchText(next.transcript, next.segments);
      store.put(next);
    };
    getReq.onerror = () => reject(getReq.error || new Error('读取记录失败'));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('更新记录失败'));
    tx.onabort = () => reject(tx.error || new Error('更新记录失败'));
  });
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
  const unfiltered = !needle && !language && !source;
  const matches = [];
  let total = 0;
  let seen = 0;

  if (unfiltered) {
    if (limit <= 0) {
      total = await requestToPromise(store.count());
      return { items: [], total };
    }
    // Queue the count before the cursor so the readonly transaction stays
    // alive across both requests; awaiting a count can let it auto-close.
    const countPromise = requestToPromise(store.count());
    try {
      await new Promise((resolve, reject) => {
        const cursorReq = index.openCursor(null, 'prev');
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve();
            return;
          }
          if (seen >= offset && matches.length < limit) matches.push(cursor.value);
          seen += 1;
          if (matches.length >= limit) {
            resolve();
            return;
          }
          cursor.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error);
      });
      total = await countPromise;
    } catch (err) {
      countPromise.catch(() => {});
      throw err;
    }
    return { items: matches, total };
  }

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
        const haystack = rec.searchText || buildSearchText(rec.transcript, rec.segments);
        ok = haystack.includes(needle);
      }
      if (ok) {
        total += 1;
        if (total > offset && matches.length < limit) matches.push(rec);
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

/* ------------------------------------------------------------------ */
/* In-progress recording sessions                                      */
/* ------------------------------------------------------------------ */

function sessionId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function createRecordingSession({ mimeType, source, language, model } = {}) {
  const db = await openDatabase();
  const session = {
    id: sessionId(),
    startedAt: Date.now(),
    mimeType: mimeType || 'audio/webm',
    source: source || 'mic',
    language: language || 'zh-CN',
    model: model || 'whisper-base',
    status: 'recording',
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.sessions, 'readwrite');
    tx.objectStore(DB.sessions).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('创建录音会话失败'));
  });
  return session.id;
}

export async function touchRecordingSession(id) {
  if (!id) return;
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.sessions, 'readwrite');
    const store = tx.objectStore(DB.sessions);
    const req = store.get(id);
    req.onsuccess = () => {
      const session = req.result;
      if (session) {
        session.updatedAt = Date.now();
        store.put(session);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('更新录音会话失败'));
  });
}

/** Persists the transcript produced so far so crash recovery keeps the text. */
export async function saveRecordingSessionProgress(id, { segments, transcript }) {
  if (!id) return;
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.sessions, 'readwrite');
    const store = tx.objectStore(DB.sessions);
    const req = store.get(id);
    req.onsuccess = () => {
      const session = req.result;
      if (!session) return;
      session.segments = Array.isArray(segments) ? segments : [];
      session.transcript = transcript || '';
      session.updatedAt = Date.now();
      store.put(session);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('更新录音进度失败'));
  });
}

export async function appendSessionChunk(id, blob, index) {
  if (!id || !blob) return;
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.chunks, 'readwrite');
    tx.objectStore(DB.chunks).put({
      sessionId: id,
      index: Number(index) || 0,
      timestamp: Date.now(),
      blob,
    });
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('保存录音分块失败'));
  });
}

function readSessionChunks(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB.chunks, 'readonly');
    const index = tx.objectStore(DB.chunks).index('sessionId');
    const req = index.getAll(IDBKeyRange.only(id));
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.index - b.index));
    req.onerror = () => reject(req.error || new Error('读取录音分块失败'));
  });
}

export async function readSessionAudio(id, mimeType) {
  const db = await openDatabase();
  const chunks = await readSessionChunks(db, id);
  if (!chunks.length) return null;
  return new Blob(chunks.map((c) => c.blob), { type: mimeType || 'audio/webm' });
}

export async function deleteRecordingSession(id) {
  if (!id) return;
  const db = await openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([DB.sessions, DB.chunks], 'readwrite');
    tx.objectStore(DB.sessions).delete(id);
    const index = tx.objectStore(DB.chunks).index('sessionId');
    const cursorReq = index.openCursor(IDBKeyRange.only(id));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('删除录音会话失败'));
  });
}

/**
 * Converts sessions that stopped receiving chunks into recoverable recordings.
 * A session that is still receiving data from another tab is left alone.
 */
async function recoverSessionsUnlocked({
  olderThanMs = AUDIO.sessionRecoverAfterMs,
} = {}) {
  const db = await openDatabase();
  const sessions = await new Promise((resolve, reject) => {
    const tx = db.transaction(DB.sessions, 'readonly');
    const req = tx.objectStore(DB.sessions).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  let recovered = 0;
  const now = Date.now();
  for (const session of sessions) {
    const chunks = await readSessionChunks(db, session.id);
    const latest = chunks.reduce(
      (max, c) => Math.max(max, c.timestamp || 0),
      Math.max(session.startedAt || 0, session.updatedAt || 0)
    );
    if (now - latest < olderThanMs) continue;
    if (chunks.length) {
      const segments = Array.isArray(session.segments) ? session.segments : [];
      const transcript =
        session.transcript || segments.map((segment) => segment.text || '').join(' ').trim();
      if (chunks.length || transcript) {
        const blob = chunks.length
          ? new Blob(chunks.map((c) => c.blob), {
              type: session.mimeType || 'audio/webm',
            })
          : null;
        const duration = segments.reduce(
          (max, segment) => Math.max(max, Number(segment.end) || 0),
          0
        );
        await addRecording({
          audioBlob: blob,
          transcript,
          language: session.language || 'zh-CN',
          source: session.source || 'mic',
          segments,
          model: session.model || 'whisper-base',
          duration,
          interrupted: true,
        });
        recovered += 1;
      }
    }
    await deleteRecordingSession(session.id);
  }
  return recovered;
}

/** Skips recovery while another tab holds the recording lock. */
export async function recoverInterruptedSessions(options = {}) {
  if (!navigator.locks || !navigator.locks.request) {
    return recoverSessionsUnlocked(options);
  }
  let recovered = 0;
  try {
    await navigator.locks.request('vtw-recording-session', { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      recovered = await recoverSessionsUnlocked(options);
    });
  } catch {
    recovered = 0;
  }
  return recovered;
}

/**
 * Asks the browser to make this origin's storage persistent. Without this,
 * large downloaded models can be evicted under storage pressure, which is the
 * main reason a previously downloaded model appeared to "disappear".
 */
export async function requestPersistentStorage() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return false;
    if (navigator.storage.persisted && (await navigator.storage.persisted())) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/** One-time migration of legacy data; safe to call on every boot. */
export async function initStorage() {
  const db = await openDatabase();
  await requestPersistentStorage();
  await migrateLegacyData(db);
  return db;
}
