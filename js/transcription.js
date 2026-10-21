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

function ensureWorker() {
  if (worker) return worker;

  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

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
        workerReady = true;
        readyModelId = msg.modelId;
        loadFailed = false;
        emit('model:loaded', { modelId: msg.modelId });
        break;
      case 'download-progress':
        emit('model:download-progress', { url: msg.url, loaded: msg.loaded, total: msg.total });
        break;
      case 'model-status':
        emit('model:status', msg);
        break;
      case 'model-cache-cleared':
        emit('model:cache-cleared', { modelId: msg.modelId });
        break;
      case 'result':
        emit('transcribe:result', { text: msg.text, chunks: msg.chunks, id: msg.id });
        break;
      case 'error':
        if (msg.id) {
          emit('transcribe:error', { message: msg.message, id: msg.id });
        } else {
          loadFailed = true;
          workerReady = false;
          emit('model:error', { message: msg.message });
        }
        break;
      default:
        break;
    }
  });

  worker.addEventListener('error', (err) => {
    console.error('Worker error:', err);
    workerReady = false;
    emit('transcribe:error', { message: err.message || 'worker-crash' });
    emit('model:error', { message: err.message || 'worker-crash' });
  });

  return worker;
}

export function loadModel(modelId) {
  const w = ensureWorker();
  workerReady = false;
  readyModelId = null;
  loadFailed = false;
  w.postMessage({ type: 'load', modelId });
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
    return transcribeCloud(audioData, language, options);
  }

  const w = ensureWorker();
  if (!workerReady) {
    return Promise.reject(new Error('model-not-ready'));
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
      reject(new Error('timeout'));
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
      reject(new Error(detail.message));
    });

    // Copy into a fresh buffer so the transferable can be detached safely.
    const copy = audioData.slice();
    w.postMessage({ type: 'transcribe', audioData: copy, language, id }, [copy.buffer]);
  });
}

/** Aborts any in-flight transcription; pending promises reject. */
export function abortTranscription() {
  const err = new Error('aborted');
  err.code = 'aborted';
  for (const reject of Array.from(pendingLocal.values())) reject(err);
  pendingLocal.clear();
  if (worker) worker.postMessage({ type: 'cancel' });
}

export function checkModelCache(modelId) {
  ensureWorker().postMessage({ type: 'get-model-status', modelId });
}

export function clearModelCache(modelId) {
  ensureWorker().postMessage({ type: 'clear-model-cache', modelId });
}

/** Terminates the worker (used when the app shuts down or reloads). */
export function disposeWorker() {
  if (worker) {
    worker.terminate();
    worker = null;
    workerReady = false;
  }
}
