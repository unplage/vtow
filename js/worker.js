/**
 * Local inference worker.
 *
 * Runs Transformers.js in a dedicated thread so the UI never blocks. The
 * engine and the ONNX Runtime WASM binary are served from `vendor/`, so the
 * first successful load is enough to make local transcription work offline.
 *
 * Remote model files are cached in a single IndexedDB database as fixed-size
 * chunks. Chunking keeps each write small (so a multi-hundred-MB model does
 * not require an O(n²) full-buffer copy) and makes interrupted downloads
 * resumable with an HTTP Range request. Transformers.js' own browser cache is
 * disabled, so every byte is stored exactly once.
 */

const BASE_URL = new URL('../', import.meta.url);
const VENDOR_DIR = new URL('vendor/transformers/', BASE_URL);
const MODELS_DIR = new URL('models/', BASE_URL);

// The vendored bundle reads this before initialising the ONNX backend.
globalThis.__VTW_WASM_PATHS__ = VENDOR_DIR.href;
globalThis.__VTW_WASM_THREADS__ = self.crossOriginIsolated
  ? Math.min(4, navigator.hardwareConcurrency || 2)
  : 1;

/* ------------------------------------------------------------------ */
/* Resumable model cache                                               */
/* ------------------------------------------------------------------ */

const CACHE_DB = 'vtw-model-cache';
const CACHE_VERSION = 2;
const FILES = 'files';
const CHUNKS = 'chunks';
const CHUNK_SIZE = 4 * 1024 * 1024;

let cacheDbPromise = null;

function openCacheDb() {
  if (cacheDbPromise) return cacheDbPromise;
  cacheDbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(CACHE_DB, CACHE_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      // v1 stored each whole file in a single record; drop it once.
      if (req.oldVersion < 2 && db.objectStoreNames.contains(FILES)) {
        db.deleteObjectStore(FILES);
      }
      if (!db.objectStoreNames.contains(FILES)) {
        db.createObjectStore(FILES, { keyPath: 'url' });
      }
      if (!db.objectStoreNames.contains(CHUNKS)) {
        db.createObjectStore(CHUNKS, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } finally {
          cacheDbPromise = null;
        }
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('model-cache-open-failed'));
    req.onblocked = () => reject(new Error('model-cache-blocked'));
  }).catch((err) => {
    cacheDbPromise = null;
    throw err;
  });
  return cacheDbPromise;
}

function chunkKey(url, index) {
  return `${url}\u0000${String(index).padStart(8, '0')}`;
}

async function getFileMeta(url) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const req = db.transaction(FILES, 'readonly').objectStore(FILES).get(url);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function getChunk(key) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const req = db.transaction(CHUNKS, 'readonly').objectStore(CHUNKS).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function writeMeta(meta) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(FILES, 'readwrite');
      tx.objectStore(FILES).put(meta);
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

async function writeChunk(url, index, data) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(CHUNKS, 'readwrite');
      tx.objectStore(CHUNKS).put({ key: chunkKey(url, index), url, index, data });
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

async function deleteFile(url) {
  try {
    const db = await openCacheDb();
    const keys = await new Promise((resolve) => {
      const tx = db.transaction(CHUNKS, 'readonly');
      const req = tx
        .objectStore(CHUNKS)
        .getAllKeys(IDBKeyRange.bound(`${url}\u0000`, `${url}\u0001`));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    await new Promise((resolve) => {
      const tx = db.transaction([FILES, CHUNKS], 'readwrite');
      tx.objectStore(FILES).delete(url);
      const chunks = tx.objectStore(CHUNKS);
      keys.forEach((key) => chunks.delete(key));
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    });
  } catch {
    /* cache is best-effort */
  }
}

async function cacheEntries(modelId) {
  try {
    const db = await openCacheDb();
    const files = await new Promise((resolve) => {
      const req = db.transaction(FILES, 'readonly').objectStore(FILES).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    return modelId ? files.filter((f) => f.url.includes(modelId)) : files;
  } catch {
    return [];
  }
}

async function clearAllModelCache() {
  try {
    const db = await openCacheDb();
    await new Promise((resolve) => {
      const tx = db.transaction([FILES, CHUNKS], 'readwrite');
      tx.objectStore(FILES).clear();
      tx.objectStore(CHUNKS).clear();
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    });
  } catch {
    /* ignore */
  }
}

async function clearModelCache(modelId) {
  if (!modelId) {
    await clearAllModelCache();
    return;
  }
  const entries = await cacheEntries(modelId);
  await Promise.all(entries.map((entry) => deleteFile(entry.url)));
}

function mimeFromUrl(url) {
  const clean = url.split(/[?#]/)[0];
  if (clean.endsWith('.json')) return 'application/json';
  if (clean.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.code === 20 || err.code === 'aborted');
}

function makeAbortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  err.code = 'aborted';
  return err;
}

/**
 * Model requests we cache: remote Hugging Face files and the same-origin
 * `/models/` files that ship with the app. Caching the bundled files here (and
 * not in the Service Worker) keeps exactly one persistent copy and makes local
 * models usable offline even before the Service Worker takes control.
 */
function isModelUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.origin === self.location.origin) {
      return parsed.pathname.includes('/models/');
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'huggingface.co' ||
      host === 'hf.co' ||
      host.endsWith('.huggingface.co') ||
      host.endsWith('.hf.co')
    );
  } catch {
    return false;
  }
}

/** Replays a fully cached file as a stream so the caller never loads it all
 *  into memory at once. */
function responseFromCache(meta) {
  const totalChunks =
    meta.chunks || Math.ceil((meta.loaded || 0) / CHUNK_SIZE) || 0;
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (index >= totalChunks) {
        controller.close();
        return;
      }
      const record = await getChunk(chunkKey(meta.url, index));
      if (!record || !record.data) {
        controller.error(new Error('model-cache-incomplete'));
        return;
      }
      controller.enqueue(new Uint8Array(record.data));
      index += 1;
      if (index >= totalChunks) controller.close();
    },
  });
  const headers = {
    'Content-Type': mimeFromUrl(meta.url),
    'Content-Length': String(meta.loaded || 0),
  };
  return new Response(stream, { status: 200, headers });
}

/**
 * Streams a network response to the caller while persisting whole chunks.
 * The caller receives bytes immediately; backpressure is applied by awaiting
 * each chunk write between reads.
 */
function streamToCache(url, response, { start, index, totalSize, signal }) {
  const reader = response.body.getReader();
  let loaded = start;
  let persisted = start;
  let chunkIndex = index;
  let cacheOk = true;
  let buffered = new Uint8Array(CHUNK_SIZE);
  let bufferedLen = 0;
  let lastPost = 0;

  const contentType = mimeFromUrl(url);
  const postProgress = (force = false) => {
    if (!force && loaded - lastPost < 262144 && !(totalSize && loaded >= totalSize)) return;
    lastPost = loaded;
    self.postMessage({
      type: 'download-progress',
      url,
      loaded,
      total: totalSize || 0,
    });
  };

  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (bufferedLen > 0 && cacheOk) {
            const slice = buffered.slice(0, bufferedLen);
            const ok = await writeChunk(url, chunkIndex, slice.buffer);
            if (ok) {
              persisted += bufferedLen;
              chunkIndex += 1;
            } else {
              cacheOk = false;
            }
            bufferedLen = 0;
          }

          const truncated = !!totalSize && loaded < totalSize;
          const complete = cacheOk && !truncated && (!totalSize || persisted >= totalSize);
          if (cacheOk || persisted > start) {
            await writeMeta({
              url,
              loaded: persisted,
              totalSize: totalSize || persisted,
              chunks: chunkIndex,
              complete,
              updatedAt: Date.now(),
            });
          }
          postProgress(true);

          if (truncated) {
            controller.error(new Error('model-download-incomplete'));
            return;
          }
          controller.close();
          return;
        }

        if (signal && signal.aborted) {
          controller.error(makeAbortError());
          return;
        }

        controller.enqueue(value);
        loaded += value.byteLength;
        postProgress();

        if (!cacheOk) return;

        let offset = 0;
        while (offset < value.byteLength) {
          const space = CHUNK_SIZE - bufferedLen;
          const take = Math.min(space, value.byteLength - offset);
          buffered.set(value.subarray(offset, offset + take), bufferedLen);
          bufferedLen += take;
          offset += take;

          if (bufferedLen === CHUNK_SIZE) {
            const slice = buffered.slice(0, CHUNK_SIZE);
            const ok = await writeChunk(url, chunkIndex, slice.buffer);
            if (ok) {
              persisted += CHUNK_SIZE;
              chunkIndex += 1;
              bufferedLen = 0;
              await writeMeta({
                url,
                loaded: persisted,
                totalSize: totalSize || 0,
                chunks: chunkIndex,
                complete: false,
                updatedAt: Date.now(),
              });
            } else {
              cacheOk = false;
              bufferedLen = 0;
            }
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      try {
        reader.cancel(reason);
      } catch {
        /* ignore */
      }
    },
  });

  const headers = { 'Content-Type': contentType };
  if (totalSize) headers['Content-Length'] = String(totalSize);
  return new Response(body, { status: 200, headers });
}

/**
 * Downloads a model file, resuming with a Range request when a partial copy is
 * already cached. Handles servers that ignore Range and hosts that redirect
 * to a CDN (the Range header can be dropped across a cross-origin redirect).
 */
async function fetchModelFile(cacheUrl, init, signal, originalFetch) {
  const meta = await getFileMeta(cacheUrl);
  let start = 0;
  let index = 0;
  let totalSize = 0;

  if (meta && meta.chunks > 0 && meta.loaded > 0) {
    start = meta.loaded;
    index = meta.chunks;
    totalSize = meta.totalSize || 0;
    if (meta.complete) {
      self.postMessage({
        type: 'download-progress',
        url: cacheUrl,
        loaded: start,
        total: start,
      });
      return responseFromCache(meta);
    }
    // Only whole chunks are persisted for incomplete downloads. A partial
    // tail means the previous attempt was truncated; restart cleanly.
    if (start % CHUNK_SIZE !== 0) {
      await deleteFile(cacheUrl);
      start = 0;
      index = 0;
      totalSize = 0;
    }
  }

  let requestUrl = cacheUrl;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const headers = new Headers((init && init.headers) || {});
    if (start > 0) headers.set('Range', `bytes=${start}-`);

    const response = await originalFetch(requestUrl, {
      ...(init || {}),
      headers,
      signal,
      redirect: 'follow',
    });

    if (response.status === 416) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      await deleteFile(cacheUrl);
      start = 0;
      index = 0;
      totalSize = 0;
      requestUrl = cacheUrl;
      continue;
    }

    if (!response.ok) return response;
    if (!response.body) return response;

    if (response.status === 206) {
      const contentRange = response.headers.get('Content-Range') || '';
      const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(contentRange);
      let rangeStart = start;
      if (match) {
        rangeStart = Number(match[1]);
        if (match[3] !== '*') totalSize = Number(match[3]);
      }
      if (rangeStart !== start) {
        try {
          await response.body.cancel();
        } catch {
          /* ignore */
        }
        await deleteFile(cacheUrl);
        start = 0;
        index = 0;
        totalSize = 0;
        requestUrl = cacheUrl;
        continue;
      }
      const length = Number(response.headers.get('Content-Length') || 0);
      if (!totalSize && length) totalSize = start + length;
    } else if (response.status === 200) {
      if (start > 0) {
        const finalUrl = response.url || requestUrl;
        if (finalUrl && finalUrl !== requestUrl) {
          // The redirect target may honour Range even though the first hop
          // dropped it. Retry against the final URL without losing chunks.
          try {
            await response.body.cancel();
          } catch {
            /* ignore */
          }
          requestUrl = finalUrl;
          continue;
        }
        // The server really ignored Range; restart from zero.
        try {
          await response.body.cancel();
        } catch {
          /* ignore */
        }
        await deleteFile(cacheUrl);
        start = 0;
        index = 0;
        totalSize = 0;
        requestUrl = cacheUrl;
        continue;
      }
      const length = Number(response.headers.get('Content-Length') || 0);
      if (length) totalSize = length;
    } else {
      return response;
    }

    return streamToCache(cacheUrl, response, { start, index, totalSize, signal });
  }

  throw new Error('model-download-failed');
}

let loadAbort = null;

/**
 * Wraps fetch so remote model files are streamed to disk and can resume after
 * an interruption. There is deliberately no silent fallback on abort or
 * network errors: retrying behind the caller's back used to duplicate the
 * download and hide cancellation.
 */
function installResumableFetch() {
  if (globalThis.__vtwFetchPatched) return;
  globalThis.__vtwFetchPatched = true;

  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof Request ? input.url : '';
    if (!rawUrl) return originalFetch(input, init);

    let url;
    try {
      url = new URL(rawUrl, self.location.href).href;
    } catch {
      return originalFetch(input, init);
    }
    if (!isModelUrl(url)) return originalFetch(input, init);

    const signal = (init && init.signal) || (loadAbort && loadAbort.signal) || undefined;
    try {
      return await fetchModelFile(url, init, signal, originalFetch);
    } catch (err) {
      if (isAbortError(err)) throw err;
      // If IndexedDB itself is unavailable (private mode, quota errors), let
      // the plain request through so the model can still be used this session.
      if (/model-cache-(open-failed|blocked)/.test(String(err && err.message))) {
        return originalFetch(input, init);
      }
      console.warn('[model-cache] download failed:', err);
      throw err;
    }
  };
}

/* ------------------------------------------------------------------ */
/* Engine                                                             */
/* ------------------------------------------------------------------ */

let enginePromise = null;
let asrPipeline = null;
let currentModelId = null;
let loadToken = 0;
let openccConverter = null;

const OPENCC_URL = new URL('vendor/opencc/opencc.esm.js', BASE_URL).href;

async function loadEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      installResumableFetch();
      const mod = await import(new URL('vendor/transformers/transformers.bundle.js', BASE_URL).href);
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = true;
      // We own model persistence; disable Transformers.js' Cache API layer so
      // files are not stored twice.
      mod.env.useBrowserCache = false;
      mod.env.useFSCache = false;
      return mod;
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

/** Traditional -> Simplified Chinese conversion, when the helper is available. */
async function loadOpenCC() {
  if (openccConverter !== null) return openccConverter;
  try {
    const mod = await import(OPENCC_URL);
    openccConverter = mod.Converter({ from: 'tw', to: 'cn' });
  } catch (err) {
    console.warn('OpenCC unavailable, skipping traditional->simplified conversion:', err);
    openccConverter = false;
  }
  return openccConverter;
}

function toSimplified(text) {
  if (!text || !openccConverter) return text;
  try {
    return openccConverter(text);
  } catch {
    return text;
  }
}

/** Collapses only unambiguous repeated-token hallucinations. */
function filterHallucinations(text) {
  if (!text) return text;
  return text
    .replace(/([\u4e00-\u9fff])\1{3,}/g, '$1')
    .replace(/\b([\w]{1,8})(?:\s+\1\b){2,}/gi, '$1');
}

/** Adds a terminal punctuation mark when the model omitted one. */
function restorePunctuation(text, lang) {
  if (!text || !text.trim()) return text;
  let out = text.trim();
  if (lang === 'zh-CN' || lang === 'zh') {
    if (!/[。！？，、；：…]$/.test(out)) out += '。';
  } else if (lang === 'en-US' || lang === 'en') {
    if (!/[.!?,;:…]$/.test(out)) out += '.';
  }
  return out;
}

function isDownloadableModel(id) {
  return !!id && (id.includes('whisper-small') || id.includes('large-v3-turbo'));
}

// The engine's model path/allow flags are global. Serialise pipeline loads so
// an aborted switch cannot mutate them while another model is still loading.
let pipelineLoadChain = Promise.resolve();

async function loadModel(modelId, controller) {
  const { pipeline, env } = await loadEngine();
  await loadOpenCC();

  const run = async () => {
    if (controller && controller.signal.aborted) throw makeAbortError();
    const downloadable = isDownloadableModel(modelId);
    env.allowLocalModels = !downloadable;
    env.allowRemoteModels = downloadable;
    if (!downloadable) {
      env.localModelPath = MODELS_DIR.href;
    }

    const files = new Map();
    return pipeline('automatic-speech-recognition', modelId, {
      // Pin the data type and device so the shipped `_quantized` weights are
      // always the ones that get loaded, regardless of WebGPU availability.
      dtype: 'q8',
      device: 'wasm',
      quantized: true,
      local_files_only: !downloadable,
      progress_callback: (info) => {
        if (info.status === 'progress' && info.total) {
          files.set(info.file, { loaded: info.loaded, total: info.total });
          let loaded = 0;
          let total = 0;
          files.forEach((f) => {
            loaded += f.loaded;
            total += f.total;
          });
          self.postMessage({ type: 'model-progress', loaded, total });
        } else if (info.status === 'done') {
          self.postMessage({ type: 'model-ready' });
        } else if (info.status === 'initiate' && info.file) {
          self.postMessage({ type: 'model-file', file: info.file });
        }
      },
    });
  };

  const next = pipelineLoadChain.then(run, run);
  pipelineLoadChain = next.catch(() => {});
  return next;
}

function normaliseLanguage(language) {
  if (language === 'zh-CN' || language === 'zh') return 'zh';
  if (language === 'en-US' || language === 'en') return 'en';
  return null; // auto-detect
}

async function transcribeAudio(audioData, language) {
  const result = await asrPipeline(audioData, {
    language: normaliseLanguage(language),
    task: 'transcribe',
    return_timestamps: true,
    // 0 disables the internal long-form chunker: callers already feed the
    // model windows of at most 30 s, and chunking would duplicate speech at
    // the seams.
    chunk_length_s: 0,
  });

  const text = toSimplified(filterHallucinations(restorePunctuation(result.text || '', language)));
  const chunks = (result.chunks || [])
    .filter((c) => c.text && c.text.trim())
    .map((c) => {
      const stamp = c.timestamp || [0, 0];
      return {
        start: stamp[0] ?? 0,
        end: stamp[1] ?? stamp[0] ?? 0,
        text: toSimplified(filterHallucinations(restorePunctuation(c.text, language))),
      };
    });

  return { text, chunks };
}

/* ------------------------------------------------------------------ */
/* Message loop                                                       */
/* ------------------------------------------------------------------ */

let transcribeQueue = Promise.resolve();
const cancelledTranscriptions = new Set();

async function disposePipeline(pipe) {
  if (!pipe || typeof pipe.dispose !== 'function') return;
  try {
    await pipe.dispose();
  } catch (err) {
    console.warn('Disposing ASR pipeline failed:', err);
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data || {};

  switch (msg.type) {
    case 'load': {
      const token = ++loadToken;
      const requestId = msg.requestId || token;
      if (loadAbort) {
        try {
          loadAbort.abort();
        } catch {
          /* ignore */
        }
      }
      const controller = new AbortController();
      loadAbort = controller;
      const modelId = msg.modelId;
      try {
        self.postMessage({ type: 'model-loading', modelId, requestId });
        const pipe = await loadModel(modelId, controller);
        if (token !== loadToken || controller.signal.aborted) {
          await disposePipeline(pipe);
          return;
        }
        const previous = asrPipeline;
        asrPipeline = pipe;
        currentModelId = modelId;
        self.postMessage({ type: 'loaded', modelId, requestId });
        if (previous && previous !== pipe) disposePipeline(previous);
      } catch (err) {
        if (token !== loadToken) return;
        const previous = asrPipeline;
        asrPipeline = null;
        currentModelId = null;
        await disposePipeline(previous);
        const aborted = controller.signal.aborted || isAbortError(err);
        self.postMessage({
          type: 'error',
          requestId,
          code: aborted ? 'aborted' : 'load-failed',
          message: aborted ? 'aborted' : err?.message || String(err),
        });
      } finally {
        if (token === loadToken) loadAbort = null;
      }
      break;
    }

    case 'abort-load': {
      loadToken += 1;
      if (loadAbort) {
        try {
          loadAbort.abort();
        } catch {
          /* ignore */
        }
        loadAbort = null;
      }
      // Do not post an error here: the main thread already settled this load
      // locally, and a late error could reject a newer model load.
      break;
    }

    case 'transcribe': {
      const id = msg.id;
      transcribeQueue = transcribeQueue
        .then(async () => {
          if (cancelledTranscriptions.delete(id)) {
            self.postMessage({ type: 'cancelled', id });
            return;
          }
          if (!asrPipeline) {
            self.postMessage({ type: 'error', message: 'model-not-ready', id });
            return;
          }
          try {
            const result = await transcribeAudio(msg.audioData, msg.language);
            if (cancelledTranscriptions.delete(id)) {
              self.postMessage({ type: 'cancelled', id });
              return;
            }
            self.postMessage({ type: 'result', ...result, id });
          } catch (err) {
            if (cancelledTranscriptions.delete(id)) {
              self.postMessage({ type: 'cancelled', id });
              return;
            }
            self.postMessage({ type: 'error', message: err?.message || String(err), id });
          }
        })
        .catch((err) => console.error('Transcription queue failed:', err));
      break;
    }

    case 'cancel': {
      const ids = Array.isArray(msg.ids) ? msg.ids : msg.id ? [msg.id] : [];
      ids.forEach((id) => cancelledTranscriptions.add(id));
      if (ids.length) {
        setTimeout(() => ids.forEach((id) => cancelledTranscriptions.delete(id)), 120000);
      }
      self.postMessage({ type: 'cancelled', ids });
      break;
    }

    case 'get-model-status': {
      const entries = await cacheEntries(msg.modelId);
      const total = entries.reduce((sum, entry) => sum + (entry.loaded || 0), 0);
      const required = [
        'config.json',
        'preprocessor_config.json',
        'tokenizer.json',
        'tokenizer_config.json',
        'onnx/encoder_model_quantized.onnx',
        'onnx/decoder_model_merged_quantized.onnx',
      ];
      const complete = entries.length > 0 && required.every((name) =>
        entries.some((entry) => {
          const url = String(entry.url || '').split(/[?#]/)[0];
          return url.endsWith(`/${name}`) && entry.complete;
        })
      );
      self.postMessage({
        type: 'model-status',
        requestId: msg.requestId,
        modelId: msg.modelId,
        cached: entries.length > 0,
        complete,
        totalBytes: total,
        files: entries.length,
      });
      break;
    }

    case 'clear-model-cache': {
      // Let an aborted/in-flight pipeline finish tearing down before deleting
      // files, otherwise it could write new cache entries after the clear.
      await pipelineLoadChain.catch(() => {});
      const modelId = msg.all ? null : msg.modelId || currentModelId;
      await clearModelCache(modelId);
      if (!modelId || modelId === currentModelId) {
        const old = asrPipeline;
        asrPipeline = null;
        currentModelId = null;
        await disposePipeline(old);
        self.postMessage({ type: 'unloaded' });
      }
      self.postMessage({
        type: 'model-cache-cleared',
        requestId: msg.requestId,
        modelId: modelId || null,
        all: !!msg.all,
      });
      break;
    }

    default:
      break;
  }
});
