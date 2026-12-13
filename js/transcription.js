/**
 * Facade around the local inference worker and the cloud clients.
 *
 * Callers work with promises; progress and status updates are delivered
 * through a small typed event emitter instead of global DOM events.
 */
import { transcribeCloud } from './cloud.js';

let worker = null;
let workerReady = false;
let readyModelId = null;
let messageId = 0;
let loadFailed = false;

/** Pending local transcriptions, so they can be rejected on abort. */
const pendingLocal = new Map();
const pendingStatus = new Map();
const pendingClear = new Map();

let loadPromise = null;
let loadRequestId = 0;
let loadResolve = null;
let loadReject = null;
let cloudController = null;

const listeners = new Map();

function emit(event, detail) {
  const handlers = listeners.get(event);
  if (!handlers) return;
  handlers.forEach((fn) => {
    try {
      fn(detail);
    } catch (err) {
      console.error(`listener for "${event}" failed:`, err);
    }
  });
}

/** Subscribes to a worker event. Returns an unsubscribe function. */
export function on(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return () => listeners.get(event).delete(handler);
}

function makeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function settleLoad(err) {
  const reject = loadReject;
  const resolve = loadResolve;
  loadPromise = null;
  loadResolve = null;
  loadReject = null;
  if (err && reject) reject(err);
  else if (!err && resolve) resolve();
}

function ensureWorker() {
  if (worker) return worker;

  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch (err) {
    console.error('Worker creation failed:', err);
    worker = null;
    return null;
  }

  worker.addEventListener('message', (event) => {
    const msg = event.data || {};
    switch (msg.type) {
      case 'model-loading':
        emit('model:loading', { modelId: msg.modelId });
        break;
      case 'model-progress':
        emit('model:progress', { loaded: msg.loaded, total: msg.total });
        break;
      case 'model-ready':
        emit('model:ready', {});
        break;
      case 'model-file':
        emit('model:file', { file: msg.file });
        break;
      case 'loaded':
        if (msg.requestId && msg.requestId !== loadRequestId) break;
        workerReady = true;
        readyModelId = msg.modelId;
        loadFailed = false;
        settleLoad(null);
        emit('model:loaded', { modelId: msg.modelId });
        break;
      case 'unloaded':
        workerReady = false;
        readyModelId = null;
        loadFailed = false;
        emit('model:unloaded', {});
        break;
      case 'download-progress':
        emit('model:download-progress', { url: msg.url, loaded: msg.loaded, total: msg.total });
        break;
      case 'model-status': {
        const pending = pendingStatus.get(msg.requestId);
        if (pending) {
          pendingStatus.delete(msg.requestId);
          pending.resolve(msg);
        }
        emit('model:status', msg);
        break;
      }
      case 'model-cache-cleared': {
        const pending = pendingClear.get(msg.requestId);
        if (pending) {
          pendingClear.delete(msg.requestId);
          pending.resolve(msg);
        }
        emit('model:cache-cleared', { modelId: msg.modelId, all: msg.all });
        break;
      }
      case 'result':
        emit('transcribe:result', { text: msg.text, chunks: msg.chunks, id: msg.id });
        break;
      case 'error':
        if (msg.id) {
          emit('transcribe:error', { message: msg.message, id: msg.id });
        } else {
          if (msg.requestId && msg.requestId !== loadRequestId) break;
          loadFailed = true;
          workerReady = false;
          readyModelId = null;
          const code = msg.code || 'load-failed';
          settleLoad(makeError(msg.message || code, code));
          emit('model:error', { message: msg.message, code });
        }
        break;
      default:
        break;
    }
  });

  worker.addEventListener('error', (event) => {
    console.error('Worker error:', event);
    workerReady = false;
    readyModelId = null;
    loadFailed = true;
    const err = makeError(event.message || 'worker-crash', 'worker-crash');
    settleLoad(err);
    for (const reject of Array.from(pendingLocal.values())) reject(err);
    pendingLocal.clear();
    for (const [id, pending] of pendingStatus) {
      pendingStatus.delete(id);
      pending.resolve(null);
    }
    for (const [id, pending] of pendingClear) {
      pendingClear.delete(id);
      pending.reject(err);
    }
    emit('model:error', { message: err.message, code: err.code });
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
    worker = null;
  });

  return worker;
}

/**
 * Loads a local model. Resolves once inference is ready and rejects with a
 * coded error (`aborted`, `superseded`, `load-failed`, `worker-crash`).
 */
export function loadModel(modelId) {
  const w = ensureWorker();
  if (!w) {
    loadFailed = true;
    return Promise.reject(makeError('worker-crash', 'worker-crash'));
  }
  workerReady = false;
  readyModelId = null;
  loadFailed = false;

  if (loadReject) {
    const reject = loadReject;
    loadPromise = null;
    loadResolve = null;
    loadReject = null;
    reject(makeError('superseded', 'superseded'));
  }

  const promise = new Promise((resolve, reject) => {
    loadResolve = resolve;
    loadReject = reject;
  });
  loadPromise = promise;
  const requestId = ++loadRequestId;
  try {
    w.postMessage({ type: 'load', modelId, requestId });
  } catch (err) {
    settleLoad(makeError(err?.message || 'worker-crash', 'worker-crash'));
  }
  return promise;
}

export function isReady() {
  return workerReady;
}

export function isLoadFailed() {
  return loadFailed;
}

export function getReadyModel() {
  return readyModelId;
}

/**
 * Transcribes a Float32 PCM buffer.
 *
 * @param {Float32Array} audioData 16 kHz mono PCM
 * @param {string} language 'auto' | 'zh-CN' | 'en-US'
 * @param {object} [options]
 * @param {number} [options.timeout] milliseconds
 */
export function transcribe(audioData, language, options = {}) {
  if (options.cloudMode) {
    if (cloudController) cloudController.abort();
    const controller = new AbortController();
    cloudController = controller;
    return transcribeCloud(audioData, language, { ...options, signal: controller.signal }).finally(
      () => {
        if (cloudController === controller) cloudController = null;
      }
    );
  }

  const w = ensureWorker();
  if (!w) return Promise.reject(makeError('worker-crash', 'worker-crash'));
  if (!workerReady) {
    return Promise.reject(makeError('model-not-ready', 'model-not-ready'));
  }

  const id = ++messageId;
  const timeout = options.timeout || 60000;

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      pendingLocal.delete(id);
      offResult();
      offError();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      try {
        w.postMessage({ type: 'cancel', ids: [id] });
      } catch {
        /* worker is gone */
      }
      reject(makeError('timeout', 'timeout'));
    }, timeout);

    pendingLocal.set(id, (err) => {
      if (settled) return;
      cleanup();
      reject(err);
    });

    const offResult = on('transcribe:result', (detail) => {
      if (settled || detail.id !== id) return;
      cleanup();
      resolve({ text: detail.text, chunks: detail.chunks });
    });

    const offError = on('transcribe:error', (detail) => {
      if (settled || detail.id !== id) return;
      cleanup();
      reject(makeError(detail.message, 'transcribe-failed'));
    });

    // Copy into a fresh buffer so the transferable can be detached safely.
    const copy = audioData.slice();
    try {
      w.postMessage({ type: 'transcribe', audioData: copy, language, id }, [copy.buffer]);
    } catch (err) {
      cleanup();
      reject(makeError(err?.message || 'worker-crash', 'worker-crash'));
    }
  });
}

/** Aborts any in-flight transcription; pending promises reject. */
export function abortTranscription() {
  if (cloudController) {
    cloudController.abort();
    cloudController = null;
  }
  const ids = Array.from(pendingLocal.keys());
  const err = makeError('aborted', 'aborted');
  for (const reject of Array.from(pendingLocal.values())) reject(err);
  pendingLocal.clear();
  if (worker && ids.length) {
    try {
      worker.postMessage({ type: 'cancel', ids });
    } catch {
      /* ignore */
    }
  }
}

/** Cancels an in-flight model download/load. */
export function abortModelLoad() {
  if (!loadPromise) return;
  loadRequestId += 1;
  if (worker) {
    try {
      worker.postMessage({ type: 'abort-load' });
    } catch {
      /* ignore */
    }
  }
  workerReady = false;
  readyModelId = null;
  const err = makeError('aborted', 'aborted');
  settleLoad(err);
}

/** Queries the persistent model cache; resolves to `null` if unavailable. */
export function checkModelCache(modelId) {
  const w = ensureWorker();
  if (!w) return Promise.resolve(null);
  const requestId = ++messageId;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingStatus.delete(requestId);
      resolve(null);
    }, 5000);
    pendingStatus.set(requestId, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
    });
    try {
      w.postMessage({ type: 'get-model-status', modelId, requestId });
    } catch {
      clearTimeout(timer);
      pendingStatus.delete(requestId);
      resolve(null);
    }
  });
}

/**
 * Clears cached model files. With `all: true` every cached remote model is
 * removed; otherwise only the given model (or the currently loaded one).
 */
export function clearModelCache(modelId, { all = false } = {}) {
  const w = ensureWorker();
  if (!w) return Promise.reject(makeError('worker-crash', 'worker-crash'));
  const requestId = ++messageId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingClear.delete(requestId);
      reject(makeError('timeout', 'timeout'));
    }, 60000);
    pendingClear.set(requestId, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    try {
      w.postMessage({
        type: 'clear-model-cache',
        modelId: all ? null : modelId,
        all,
        requestId,
      });
    } catch (err) {
      clearTimeout(timer);
      pendingClear.delete(requestId);
      reject(makeError(err?.message || 'worker-crash', 'worker-crash'));
    }
  });
}

/** Terminates the worker (used when the app shuts down or reloads). */
export function disposeWorker() {
  if (worker) {
    worker.terminate();
    worker = null;
    workerReady = false;
    readyModelId = null;
  }
  settleLoad(makeError('aborted', 'aborted'));
  for (const reject of Array.from(pendingLocal.values())) reject(makeError('aborted', 'aborted'));
  pendingLocal.clear();
}
