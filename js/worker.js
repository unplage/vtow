/**
 * Local inference worker.
 *
 * Runs Transformers.js in a dedicated thread so the UI never blocks. The
 * engine and the ONNX Runtime WASM binary are served from `vendor/`, so the
 * first successful load is enough to make local transcription work offline.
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
const CACHE_STORE = 'files';

let cacheDbPromise = null;

function openCacheDb() {
  if (cacheDbPromise) return cacheDbPromise;
  cacheDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'url' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('无法打开模型缓存'));
  }).catch((err) => {
    cacheDbPromise = null;
    throw err;
  });
  return cacheDbPromise;
}

async function cacheGet(url) {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const req = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).get(url);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function cachePut(url, data, totalSize, complete) {
  try {
    const db = await openCacheDb();
    await new Promise((resolve) => {
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      tx.objectStore(CACHE_STORE).put({
        url,
        data,
        size: data.byteLength,
        totalSize: totalSize || data.byteLength,
        complete: !!complete,
        downloadedAt: Date.now(),
      });
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
  } catch { /* cache is best-effort */ }
}

async function cacheDelete(modelId) {
  try {
    const db = await openCacheDb();
    const files = await new Promise((resolve) => {
      const req = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    await new Promise((resolve) => {
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      const store = tx.objectStore(CACHE_STORE);
      files.filter((f) => f.url.includes(modelId)).forEach((f) => store.delete(f.url));
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch { /* ignore */ }
}

function mimeFromUrl(url) {
  if (url.endsWith('.json')) return 'application/json';
  if (url.endsWith('.txt')) return 'text/plain';
  if (url.endsWith('.onnx')) return 'application/octet-stream';
  return 'application/octet-stream';
}

/**
 * Wraps fetch so that remote model files are streamed to disk and can resume
 * after an interrupted download. Only remote Hugging Face URLs are touched --
 * same-origin local model files must not be duplicated into this cache.
 */
function installResumableFetch() {
  if (globalThis.__vtwFetchPatched) return;
  globalThis.__vtwFetchPatched = true;

  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : '';
    const isRemoteModel = /^https:\/\/(huggingface\.co|cdn-lfs\.|cas-bridge\.xethub\.hf\.co)/.test(url);
    if (!isRemoteModel) return originalFetch(input, init);

    try {
      const cached = await cacheGet(url);
      if (cached && cached.complete && cached.data && cached.data.byteLength > 0) {
        self.postMessage({
          type: 'download-progress',
          url,
          loaded: cached.data.byteLength,
          total: cached.data.byteLength,
        });
        return new Response(cached.data, {
          status: 200,
          headers: {
            'Content-Type': mimeFromUrl(url),
            'Content-Length': String(cached.data.byteLength),
          },
        });
      }

      const startByte = cached && cached.data ? cached.data.byteLength : 0;
      const options = { ...(init || {}) };
      if (startByte > 0) {
        options.headers = { ...(options.headers || {}), Range: `bytes=${startByte}-` };
      }

      const response = await originalFetch(input, options);
      if (response.status === 404) return response;

      const contentLength = parseInt(response.headers.get('Content-Length') || '0', 10);
      const totalSize = (cached && cached.totalSize) || startByte + contentLength || 0;

      if (startByte > 0 && response.status === 206) {
        const newData = await response.arrayBuffer();
        const combined = new Uint8Array(startByte + newData.byteLength);
        combined.set(new Uint8Array(cached.data), 0);
        combined.set(new Uint8Array(newData), startByte);
        const full = combined.buffer;
        await cachePut(url, full, totalSize, true);
        self.postMessage({ type: 'download-progress', url, loaded: full.byteLength, total: full.byteLength });
        return new Response(full, {
          status: 200,
          headers: { 'Content-Type': mimeFromUrl(url), 'Content-Length': String(full.byteLength) },
        });
      }

      if (!response.body) return response;

      const reader = response.body.getReader();
      const parts = [];
      let loaded = 0;
      let lastSave = 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        loaded += value.byteLength;
        self.postMessage({
          type: 'download-progress',
          url,
          loaded: startByte + loaded,
          total: totalSize,
        });

        // Checkpoint every 8 MB so an interrupted download can resume.
        if (loaded - lastSave > 8 * 1024 * 1024) {
          const partial = await new Blob(parts).arrayBuffer();
          await cachePut(url, partial, totalSize, false);
          lastSave = loaded;
        }
      }

      const full = await new Blob(parts).arrayBuffer();
      await cachePut(url, full, totalSize, true);
      self.postMessage({ type: 'download-progress', url, loaded: full.byteLength, total: full.byteLength });

      return new Response(full, {
        status: 200,
        headers: { 'Content-Type': mimeFromUrl(url), 'Content-Length': String(full.byteLength) },
      });
    } catch (err) {
      console.warn('model download failed, falling back to plain fetch:', err);
      return originalFetch(input, init);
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
      mod.env.useBrowserCache = true;
      return mod;
    })();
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

/** Collapses the repeated-token hallucination Whisper sometimes emits. */
function filterHallucinations(text) {
  if (!text) return text;
  return text.replace(/(.{2,}?)\1{2,}/g, '$1');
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

async function loadModel(modelId) {
  const { pipeline, env } = await loadEngine();
  await loadOpenCC();

  const downloadable = isDownloadableModel(modelId);
  env.allowLocalModels = !downloadable;
  env.allowRemoteModels = downloadable;
  if (!downloadable) {
    env.localModelPath = MODELS_DIR.href;
  }

  const files = new Map();
  const pipelineInstance = await pipeline('automatic-speech-recognition', modelId, {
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

  return pipelineInstance;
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

  const lang = normaliseLanguage(language);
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

  return { text, chunks, lang };
}

/* ------------------------------------------------------------------ */
/* Message loop                                                       */
/* ------------------------------------------------------------------ */

self.addEventListener('message', async (event) => {
  const msg = event.data || {};

  switch (msg.type) {
    case 'load': {
      const token = ++loadToken;
      const modelId = msg.modelId;
      try {
        self.postMessage({ type: 'model-loading', modelId });
        const pipe = await loadModel(modelId);
        if (token !== loadToken) return; // superseded by a newer request
        asrPipeline = pipe;
        currentModelId = modelId;
        self.postMessage({ type: 'loaded', modelId });
      } catch (err) {
        if (token !== loadToken) return;
        self.postMessage({ type: 'error', message: err?.message || String(err) });
      }
      break;
    }

    case 'transcribe': {
      if (!asrPipeline) {
        self.postMessage({ type: 'error', message: 'model-not-ready', id: msg.id });
        return;
      }
      try {
        const result = await transcribeAudio(msg.audioData, msg.language);
        self.postMessage({ type: 'result', ...result, id: msg.id });
      } catch (err) {
        self.postMessage({ type: 'error', message: err?.message || String(err), id: msg.id });
      }
      break;
    }

    case 'cancel': {
      self.postMessage({ type: 'cancelled', id: msg.id });
      break;
    }

    case 'get-model-status': {
      const entries = await cacheGetEntries(msg.modelId);
      const total = entries.reduce((sum, e) => sum + (e.size || 0), 0);
      const complete = entries.length > 0 && entries.every((e) => e.complete);
      self.postMessage({
        type: 'model-status',
        modelId: msg.modelId,
        cached: entries.length > 0,
        complete,
        totalBytes: total,
      });
      break;
    }

    case 'clear-model-cache': {
      await cacheDelete(msg.modelId || currentModelId);
      self.postMessage({ type: 'model-cache-cleared', modelId: msg.modelId || currentModelId });
      break;
    }
  }
});

async function cacheGetEntries(modelId) {
  try {
    const db = await openCacheDb();
    const files = await new Promise((resolve) => {
      const req = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    return files
      .filter((f) => !modelId || f.url.includes(modelId))
      .map((f) => ({ url: f.url, size: f.size, complete: f.complete }));
  } catch {
    return [];
  }
}
