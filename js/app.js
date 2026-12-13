/**
 * Application orchestrator: wires the UI to the recorder, the transcription
 * engines and the history store.
 */
import {
  MODELS,
  PROVIDERS,
  DEFAULT_LOCAL_MODEL,
  DEFAULT_PROVIDER,
  STORAGE_KEYS,
  AUDIO,
  getProvider,
  getModel,
} from './config.js';
import {
  t,
  setLang,
  setContentLang,
  onLangChange,
  applyTranslations,
  getContentLang,
  getLang,
} from './i18n.js';
import {
  escapeHtml,
  computeRms,
  formatDuration,
  formatBytes,
  icon,
  safeStorage,
  sleep,
} from './util.js';
import { Recorder, preferredRecordingMimeType } from './recorder.js';
import {
  decodeAudioFile,
  splitAudioChunks,
  validateAudioFile,
  probeAudioDuration,
  ACCEPTED_EXTENSIONS,
} from './uploader.js';
import {
  loadModel,
  transcribe,
  isReady,
  getReadyModel,
  abortTranscription,
  abortModelLoad,
  on,
  checkModelCache,
  clearModelCache,
} from './transcription.js';
import {
  addRecording,
  initStorage,
  getStorageEstimate,
  createRecordingSession,
  appendSessionChunk,
  saveRecordingSessionProgress,
  touchRecordingSession,
  deleteRecordingSession,
  recoverInterruptedSessions,
} from './storage.js';
import { initHistory, refreshHistory, exportAll, stopAllAudio } from './history.js';
import {
  initTheme,
  cycleTheme,
  onThemeChange,
  showToast,
  showErrorToast,
  showDialog,
  showDownloadProgress,
  hideDownloadProgress,
} from './ui.js';
import {
  registerServiceWorker,
  watchInstallPrompt,
  onPwaEvent,
  canInstall,
  promptInstall,
  applyUpdate,
  handleLaunchParams,
  consumeSharedPayload,
  watchLaunchQueue,
  isStandalone,
} from './pwa.js';

const $ = (id) => document.getElementById(id);

const recorder = new Recorder();

function storedModelId() {
  const id = safeStorage.getItem(STORAGE_KEYS.model);
  return MODELS.some((m) => m.id === id) ? id : DEFAULT_LOCAL_MODEL;
}

function storedProviderId() {
  const id = safeStorage.getItem(STORAGE_KEYS.provider);
  return PROVIDERS.some((p) => p.id === id) ? id : DEFAULT_PROVIDER;
}

const state = {
  mode: safeStorage.getItem(STORAGE_KEYS.mode) === 'cloud' ? 'cloud' : 'local',
  provider: storedProviderId(),
  localModel: storedModelId(),
  contentLang: getContentLang(),
  recording: false,
  paused: false,
  segments: [],
  renderedSegments: 0,
  /** Absolute start time of the first pending sample. */
  pendingStart: 0,
  /** Pending (not yet transcribed) microphone samples. */
  pending: [],
  pendingSamples: 0,
  transcribing: false,
  timerHandle: null,
  flushHandle: null,
  saving: false,
  starting: false,
  stopping: false,
  uploading: false,
  uploadCancelled: false,
  ready: false,
  modelLoading: false,
  modelFailed: false,
  modelLoadPromise: null,
  /** Snapshot of language/mode/cloud config for the active session. */
  sessionConfig: null,
  sessionId: null,
  chunkIndex: 0,
  chunkWriteChain: Promise.resolve(),
  sessionHeartbeat: null,
  releaseRecordingLock: null,
  droppedSamples: 0,
};

/* ------------------------------------------------------------------ */
/* Cloud configuration                                                 */
/* ------------------------------------------------------------------ */

function cloudKey(providerId) {
  return safeStorage.getItem(STORAGE_KEYS.apiKey(providerId)) || '';
}

function setCloudKey(providerId, value) {
  if (value) safeStorage.setItem(STORAGE_KEYS.apiKey(providerId), value);
  else safeStorage.removeItem(STORAGE_KEYS.apiKey(providerId));
}

function cloudBase(providerId) {
  return safeStorage.getItem(STORAGE_KEYS.apiBase(providerId)) || getProvider(providerId).apiBase;
}

function setCloudBase(providerId, value) {
  if (value) safeStorage.setItem(STORAGE_KEYS.apiBase(providerId), value);
  else safeStorage.removeItem(STORAGE_KEYS.apiBase(providerId));
}

function cloudModel(providerId) {
  return safeStorage.getItem(STORAGE_KEYS.apiModel(providerId)) || getProvider(providerId).defaultModel;
}

function setCloudModel(providerId, value) {
  if (value) safeStorage.setItem(STORAGE_KEYS.apiModel(providerId), value);
  else safeStorage.removeItem(STORAGE_KEYS.apiModel(providerId));
}

function cloudApiType(providerId) {
  return (
    safeStorage.getItem(STORAGE_KEYS.apiType(providerId)) || getProvider(providerId).apiType
  );
}

function isValidApiBase(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    const host = url.hostname.toLowerCase();
    return url.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1' || host === '[::1]');
  } catch {
    return false;
  }
}

function isCloudConfigured() {
  return !!(
    cloudKey(state.provider) &&
    isValidApiBase(cloudBase(state.provider)) &&
    cloudModel(state.provider)
  );
}

function isBusy() {
  return (
    state.recording || state.starting || state.stopping || state.saving || state.uploading
  );
}

/** Prevents two tabs from recording (and recovering each other's session). */
function tryAcquireRecordingLock() {
  if (!navigator.locks || !navigator.locks.request) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      navigator.locks
        .request('vtw-recording-session', { ifAvailable: true }, async (lock) => {
          if (!lock) {
            finish(false);
            return;
          }
          finish(true);
          await new Promise((release) => {
            state.releaseRecordingLock = release;
          });
        })
        .catch(() => finish(false));
    } catch {
      finish(false);
    }
  });
}

async function acquireRecordingLock() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await tryAcquireRecordingLock()) return true;
    if (attempt < 2) await sleep(150);
  }
  return false;
}

function releaseRecordingLock() {
  if (!state.releaseRecordingLock) return;
  const release = state.releaseRecordingLock;
  state.releaseRecordingLock = null;
  release();
}

function cloudOptions() {
  return {
    cloudMode: true,
    apiKey: cloudKey(state.provider),
    apiBase: cloudBase(state.provider),
    model: cloudModel(state.provider),
    apiType: cloudApiType(state.provider),
  };
}

function effectiveModelName() {
  return state.mode === 'cloud' ? cloudModel(state.provider) : state.localModel;
}

/* ------------------------------------------------------------------ */
/* Status helpers                                                      */
/* ------------------------------------------------------------------ */

function setModelStatus(kind, detail) {
  const el = $('modelStatus');
  if (!el) return;
  // The upload flow owns this line while it is running.
  if (state.uploading) return;

  if (state.mode === 'cloud') {
    const provider = getProvider(state.provider);
    const ready = isCloudConfigured();
    el.textContent = ready
      ? `☁️ ${provider.name} · ✅ ${t('cloudReady')}`
      : `☁️ ${provider.name} · ❌ ${t('cloudNeedConfig')}`;
    el.className = 'model-status ' + (ready ? 'model-ready' : 'model-warning');
    return;
  }

  const model = getModel(state.localModel);
  const note = model.local ? '' : ` (${t('modelRemote')} ${model.size})`;
  const ready = isReady() && getReadyModel() === state.localModel;
  const loading = kind === 'loading' || state.modelLoading;
  const failed = kind === 'error' || state.modelFailed;

  if (loading) {
    const pct = typeof detail === 'number' ? ` ${detail}%` : '';
    el.textContent = `⏳ ${t('modelLoading')}${pct}...${note}`;
    el.className = 'model-status model-loading';
  } else if (failed) {
    el.textContent = `❌ ${t('modelLoadFailed')}${detail ? `: ${detail}` : ''}`;
    el.className = 'model-status model-error';
  } else if (ready || kind === 'ready') {
    el.textContent = `✅ ${t('modelReady')}${note}`;
    el.className = 'model-status model-ready';
  } else {
    el.textContent = `⚡ ${t('modelIdle')}${note}`;
    el.className = 'model-status model-loading';
  }
}

function setStatusBadge(stateName) {
  const badge = $('statusBadge');
  if (!badge) return;
  const timerHtml = state.recording ? ` <span class="rec-timer" id="recTimer">${formatDuration(recorder.getElapsed())}</span>` : '';
  const activeDot = icon('i-dot', 'recording');
  const icons = {
    idle: icon('i-dot'),
    recording: activeDot,
    paused: icon('i-dot'),
    transcribing: activeDot,
    finalizing: activeDot,
  };
  const labels = {
    idle: t('statusIdle'),
    recording: t('statusRecording'),
    paused: t('statusPaused'),
    transcribing: t('statusTranscribing'),
    finalizing: t('statusFinalizing'),
  };
  badge.innerHTML = `${icons[stateName] || icons.idle} ${labels[stateName] || labels.idle}${timerHtml}`;
  badge.className = `status-badge ${stateName === 'idle' ? '' : stateName}`.trim();
}

function updateControlState() {
  const startBtn = $('startBtn');
  const stopBtn = $('stopBtn');
  const pauseBtn = $('pauseBtn');
  const meter = $('audioMeter');

  if (startBtn) {
    startBtn.disabled =
      !state.ready ||
      state.recording ||
      state.starting ||
      state.stopping ||
      state.saving ||
      state.uploading;
  }
  if (stopBtn) stopBtn.disabled = !state.recording || state.stopping;
  if (pauseBtn) pauseBtn.disabled = !state.recording || state.stopping;
  if (pauseBtn) {
    pauseBtn.innerHTML = state.paused ? icon('i-play') : icon('i-pause');
    pauseBtn.setAttribute('aria-label', state.paused ? t('btnResume') : t('btnPause'));
  }
  if (meter) meter.style.opacity = state.recording ? '1' : '0';
  if (state.recording) startTimer();
  else stopTimer();
}

function updateOnlineStatus() {
  const el = $('onlineStatus');
  if (!el) return;
  const online = navigator.onLine;
  el.textContent = online ? t('online') : t('offline');
  el.className = `online-indicator${online ? '' : ' offline'}`;
  if (state.mode === 'cloud') setModelStatus();
}

/* ------------------------------------------------------------------ */
/* Live transcript rendering                                           */
/* ------------------------------------------------------------------ */

function renderSegments() {
  const list = $('segmentList');
  if (!list) return;

  if (!state.segments.length) {
    list.innerHTML = `<div class="live-placeholder">${escapeHtml(t('livePlaceholder'))}</div>`;
    state.renderedSegments = 0;
    return;
  }

  const placeholder = list.querySelector('.live-placeholder');
  if (placeholder) placeholder.remove();

  const fresh = state.segments.slice(state.renderedSegments);
  if (!fresh.length) return;

  const frag = document.createDocumentFragment();
  fresh.forEach((seg) => {
    const div = document.createElement('div');
    div.className = 'segment-item';
    div.innerHTML = `<span class="segment-time">${formatDuration(seg.start)}–${formatDuration(seg.end)}</span><span class="segment-text">${escapeHtml(seg.text)}</span>`;
    frag.appendChild(div);
  });
  list.appendChild(frag);
  state.renderedSegments = state.segments.length;
  list.scrollTop = list.scrollHeight;
}

function updateAudioMeter(data) {
  const meter = $('audioMeter');
  if (!meter) return;
  const bars = meter.querySelectorAll('.audio-bar');
  if (!bars.length) return;
  const step = Math.max(1, Math.floor(data.length / bars.length));
  bars.forEach((bar, i) => {
    const value = data[i * step] || 0;
    bar.style.height = `${Math.max(3, (value / 255) * 24)}px`;
  });
}

/* ------------------------------------------------------------------ */
/* Recording                                                           */
/* ------------------------------------------------------------------ */

function dropPending(samples) {
  let remaining = Math.min(samples, state.pendingSamples);
  const dropped = remaining;
  while (remaining > 0 && state.pending.length) {
    const chunk = state.pending[0];
    if (chunk.length <= remaining) {
      state.pending.shift();
      remaining -= chunk.length;
    } else {
      state.pending[0] = chunk.subarray(remaining);
      remaining = 0;
    }
  }
  // Recompute from the source of truth to avoid subarray accounting drift.
  state.pendingSamples = state.pending.reduce((sum, c) => sum + c.length, 0);
  state.pendingStart += dropped / AUDIO.sampleRate;
  state.droppedSamples += dropped;
  return dropped;
}

function takePending(maxSamples) {
  if (!state.pending.length) return { data: new Float32Array(0), start: state.pendingStart };
  const take = Math.min(maxSamples, state.pendingSamples);
  const out = new Float32Array(take);
  const start = state.pendingStart;
  let filled = 0;

  while (filled < take && state.pending.length) {
    const chunk = state.pending[0];
    const need = take - filled;
    if (chunk.length <= need) {
      out.set(chunk, filled);
      filled += chunk.length;
      state.pending.shift();
    } else {
      out.set(chunk.subarray(0, need), filled);
      state.pending[0] = chunk.subarray(need);
      filled += need;
    }
  }

  state.pendingSamples -= take;
  state.pendingStart += take / AUDIO.sampleRate;
  return { data: out, start };
}

function pushPending(chunk) {
  state.pending.push(chunk);
  state.pendingSamples += chunk.length;

  const maxSamples = Math.round(AUDIO.maxPendingSec * AUDIO.sampleRate);
  if (state.pendingSamples > maxSamples) {
    dropPending(state.pendingSamples - maxSamples);
  }
}

/** True when the trailing part of the pending buffer is quiet. */
function trailingSilence(seconds) {
  const needed = Math.round(seconds * AUDIO.sampleRate);
  if (needed <= 0 || !state.pendingSamples) return false;
  let sum = 0;
  let count = 0;
  for (let i = state.pending.length - 1; i >= 0 && count < needed; i -= 1) {
    const chunk = state.pending[i];
    const take = Math.min(chunk.length, needed - count);
    for (let j = chunk.length - take; j < chunk.length; j += 1) {
      sum += chunk[j] * chunk[j];
      count += 1;
    }
  }
  return count > 0 && Math.sqrt(sum / count) < AUDIO.liveSilenceRms;
}

/**
 * Chooses the next window size. Windows end at a natural pause when one is
 * detected, otherwise at the maximum length; this avoids both cutting words in
 * half and waiting a fixed eight seconds for silent pauses.
 */
function nextWindowSize(final) {
  const maxSamples = Math.round(AUDIO.liveChunkSec * AUDIO.sampleRate);
  const minSamples = Math.round(AUDIO.liveMinChunkSec * AUDIO.sampleRate);
  if (!state.pendingSamples) return 0;
  if (state.pendingSamples >= maxSamples) return maxSamples;
  if (
    state.pendingSamples >= minSamples &&
    trailingSilence(AUDIO.livePauseSec)
  ) {
    return Math.min(state.pendingSamples, maxSamples);
  }
  if (final) return Math.min(state.pendingSamples, maxSamples);
  return 0;
}

/**
 * Transcribes one window of pending audio and appends the result to the
 * transcript. Serialised through a promise chain so windows stay ordered.
 */
let transcribeChain = Promise.resolve();
let windowQueued = false;

function scheduleWindow(final = false) {
  if (windowQueued) return transcribeChain;
  const minSamples = Math.round(AUDIO.liveMinChunkSec * AUDIO.sampleRate);
  if (!final && state.pendingSamples < minSamples) return transcribeChain;
  const windowSamples = nextWindowSize(final);
  if (!windowSamples) return transcribeChain;

  windowQueued = true;
  transcribeChain = transcribeChain
    .then(async () => {
      const { data: buffer, start: offset } = takePending(windowSamples);
      if (!buffer.length) return;

      const duration = buffer.length / AUDIO.sampleRate;
      const config = state.sessionConfig || {
        contentLang: state.contentLang,
        mode: state.mode,
        cloud: state.mode === 'cloud' ? cloudOptions() : null,
      };

      if (computeRms(buffer) < AUDIO.silenceRms) return;

      state.transcribing = true;
      if (!state.stopping) setStatusBadge('transcribing');
      try {
        const result = await transcribe(buffer, config.contentLang, {
          ...(config.mode === 'cloud' ? config.cloud : { timeout: 60000 }),
        });

        if (result.chunks && result.chunks.length) {
          result.chunks.forEach((c) => {
            const text = (c.text || '').trim();
            if (!text) return;
            const start = offset + (c.start || 0);
            const end = offset + (c.end || c.start || duration);
            if (end <= start) return;
            state.segments.push({ start, end, text });
          });
        } else if (result.text && result.text.trim()) {
          state.segments.push({ start: offset, end: offset + duration, text: result.text.trim() });
        }
        renderSegments();
        if (state.sessionId && state.segments.length) {
          const id = state.sessionId;
          const snapshot = state.segments.map((segment) => ({ ...segment }));
          saveRecordingSessionProgress(id, {
            segments: snapshot,
            transcript: snapshot.map((segment) => segment.text).join(' ').trim(),
          }).catch((err) => console.warn('保存转写进度失败:', err));
        }
      } catch (err) {
        console.warn('实时转写失败:', err);
        if (err.code !== 'aborted') {
          showErrorToast(t('transcribeFailed', { message: describeError(err) }));
        }
      } finally {
        state.transcribing = false;
        if (state.recording) setStatusBadge(state.paused ? 'paused' : 'recording');
        else if (state.stopping) setStatusBadge('finalizing');
      }
    })
    .catch((err) => console.error(err))
    .finally(() => {
      windowQueued = false;
    });

  return transcribeChain;
}

async function startRecording() {
  if (!state.ready) return;
  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }
  if (state.recording || state.starting || state.stopping || state.saving) return;

  state.starting = true;
  updateControlState();
  if (state.mode === 'local' && !(isReady() && getReadyModel() === state.localModel)) {
    showToast(t('modelLoading'));
    const ok = await ensureModelReady();
    if (!ok || state.recording || state.uploading) {
      state.starting = false;
      updateControlState();
      if (state.uploading) showToast(t('uploadInProgress'));
      return;
    }
  }
  if (state.mode === 'cloud' && !isCloudConfigured()) {
    state.starting = false;
    updateControlState();
    showToast(t('cloudConfigRequired'));
    return;
  }
  if (!recorder.supported) {
    state.starting = false;
    updateControlState();
    showErrorToast(t('micUnsupported'));
    return;
  }
  if (!(await acquireRecordingLock())) {
    state.starting = false;
    updateControlState();
    showToast(t('recordingInAnotherTab'));
    return;
  }
  updateControlState();

  state.segments = [];
  state.renderedSegments = 0;
  state.pendingStart = 0;
  state.pending = [];
  state.pendingSamples = 0;
  state.transcribing = false;
  state.droppedSamples = 0;
  state.sessionConfig = {
    contentLang: state.contentLang,
    mode: state.mode,
    model: effectiveModelName(),
    cloud: state.mode === 'cloud' ? cloudOptions() : null,
  };
  transcribeChain = Promise.resolve();
  windowQueued = false;
  renderSegments();

  recorder.onAudio = (chunk) => {
    pushPending(chunk);
  };
  recorder.onAnalyser = (data) => updateAudioMeter(data);
  recorder.onChunk = (blob) => {
    if (!state.sessionId) return;
    const id = state.sessionId;
    const index = state.chunkIndex++;
    state.chunkWriteChain = state.chunkWriteChain
      .then(() => appendSessionChunk(id, blob, index))
      .catch((err) => console.warn('保存录音分块失败:', err));
    return state.chunkWriteChain;
  };
  recorder.onError = (err) => {
    if (state.recording && !state.stopping) {
      showErrorToast(t('genericError', { message: err.message || 'recorder-failed' }));
      stopRecording();
    }
  };

  try {
    state.chunkIndex = 0;
    state.chunkWriteChain = Promise.resolve();
    try {
      state.sessionId = await createRecordingSession({
        mimeType: preferredRecordingMimeType() || 'audio/webm',
        source: 'mic',
        language: state.sessionConfig.contentLang,
        model: state.sessionConfig.model,
      });
    } catch (err) {
      // Losing crash recovery must not prevent the actual recording.
      state.sessionId = null;
      console.warn('创建录音会话失败:', err);
    }

    await recorder.start();
    state.recording = true;
    state.paused = false;
    if (state.sessionId) {
      const id = state.sessionId;
      state.sessionHeartbeat = setInterval(() => {
        touchRecordingSession(id).catch(() => {});
      }, 5000);
    }
    updateControlState();
    setStatusBadge('recording');

    state.timerHandle = setInterval(() => {
      if (state.paused) return;
      scheduleWindow(false);
    }, 1000);
  } catch (err) {
    console.error(err);
    state.recording = false;
    state.paused = false;
    state.stopping = false;
    if (state.timerHandle) {
      clearInterval(state.timerHandle);
      state.timerHandle = null;
    }
    recorder.cancel();
    const message =
      err.message === 'permission-denied'
        ? t('micDenied', { message: 'permission denied' })
        : err.message === 'audio-worklet-failed'
          ? t('genericError', { message: 'AudioWorklet unavailable' })
          : t('genericError', { message: err.message });
    showErrorToast(message);
    setStatusBadge('idle');
    if (state.sessionHeartbeat) {
      clearInterval(state.sessionHeartbeat);
      state.sessionHeartbeat = null;
    }
    if (state.sessionId) {
      const id = state.sessionId;
      state.sessionId = null;
      deleteRecordingSession(id).catch(() => {});
    }
  } finally {
    if (!state.recording) releaseRecordingLock();
    state.starting = false;
    updateControlState();
  }
}

async function stopRecording() {
  if (!state.recording || state.stopping) return;

  state.stopping = true;
  state.recording = false;
  if (state.timerHandle) {
    clearInterval(state.timerHandle);
    state.timerHandle = null;
  }
  if (state.sessionHeartbeat) {
    clearInterval(state.sessionHeartbeat);
    state.sessionHeartbeat = null;
  }
  updateControlState();
  setStatusBadge('finalizing');

  let result = null;
  let stopError = null;
  try {
    // Stop capture first. Once this settles no new PCM can enter `pending`,
    // so the drain loop below is guaranteed to make progress.
    result = await recorder.stop();
  } catch (err) {
    stopError = err;
    console.warn('停止录音失败:', err);
  }
  state.paused = false;

  try {
    await state.chunkWriteChain.catch(() => {});
    // A window may already own the pending audio when the user stops, so do
    // not assume an empty queue means there is nothing left to wait for.
    await transcribeChain.catch(() => {});
    while (state.pendingSamples > 0) {
      const before = state.pendingSamples;
      await scheduleWindow(true);
      await transcribeChain;
      if (state.pendingSamples >= before) {
        console.warn('转写队列未能继续消费，停止 finalize 以避免死循环');
        break;
      }
    }
  } catch (err) {
    console.warn('完成录音转写失败:', err);
  }

  if (state.droppedSamples > 0) {
    showToast(
      t('audioBacklogDropped', {
        duration: formatDuration(state.droppedSamples / AUDIO.sampleRate),
      })
    );
  }

  await saveSession(result && result.blob, (result && result.error) || stopError);
  releaseRecordingLock();
  state.stopping = false;
  state.paused = false;
  updateControlState();
  setStatusBadge('idle');
}

function pauseRecording() {
  if (!state.recording || state.stopping) return;
  if (state.paused) {
    recorder.resume();
    state.paused = false;
  } else {
    recorder.pause();
    state.paused = true;
  }
  updateControlState();
  setStatusBadge(state.paused ? 'paused' : 'recording');
}

async function saveSession(blob, recorderError) {
  if (state.saving) return;
  const config = state.sessionConfig || {
    contentLang: state.contentLang,
    model: effectiveModelName(),
  };
  const sessionId = state.sessionId;
  state.saving = true;
  updateControlState();
  let saved = false;
  try {
    const text = state.segments.map((s) => s.text).join(' ').trim();
    const duration = recorder.getCapturedDuration();
    const result = await addRecording({
      audioBlob: blob,
      transcript: text || t('noSpeech'),
      language: config.contentLang,
      source: 'mic',
      segments: state.segments,
      model: config.model,
      duration,
    });
    saved = true;
    if (blob && !result.audioSaved && result.audioError) {
      showErrorToast(t('audioNotSaved', { message: result.audioError.message || 'quota' }));
    } else if (recorderError) {
      showErrorToast(t('liveSaveFailed', { message: recorderError.message || 'recorder-failed' }));
    } else {
      showToast(t('liveSaved'));
    }
    refreshHistory();
    updateStorageUsage();
  } catch (err) {
    console.error('保存失败:', err);
    showErrorToast(t('liveSaveFailed', { message: err.message }));
  } finally {
    if (saved && sessionId) {
      await deleteRecordingSession(sessionId).catch((err) => {
        console.warn('清理录音会话失败:', err);
      });
      state.sessionId = null;
    }
    recorder.releaseResult();
    state.saving = false;
    updateControlState();
  }
}

/* ------------------------------------------------------------------ */
/* Timer                                                               */
/* ------------------------------------------------------------------ */

function startTimer() {
  stopTimer();
  state.flushHandle = setInterval(() => {
    const el = $('recTimer');
    if (el) el.textContent = formatDuration(recorder.getElapsed());
  }, 500);
}

function stopTimer() {
  if (state.flushHandle) {
    clearInterval(state.flushHandle);
    state.flushHandle = null;
  }
}

/* ------------------------------------------------------------------ */
/* File upload                                                         */
/* ------------------------------------------------------------------ */

async function handleFileUpload(file) {
  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }
  if (state.starting || state.recording || state.stopping || state.saving) {
    showToast(t(state.starting ? 'configLocked' : 'stopBeforeSwitch'));
    return;
  }
  const validation = validateAudioFile(file);
  if (!validation.valid) {
    if (validation.error === 'too-large') {
      showErrorToast(t('uploadTooLarge', { size: formatBytes(AUDIO.maxUploadBytes) }));
    } else {
      showErrorToast(t('uploadUnsupported'));
    }
    return;
  }

  if (state.mode === 'local' && !(isReady() && getReadyModel() === state.localModel)) {
    showToast(t('modelLoading'));
    const ok = await ensureModelReady();
    if (!ok) return;
  }
  if (state.mode === 'cloud' && !isCloudConfigured()) {
    showToast(t('cloudConfigRequired'));
    return;
  }
  if (state.starting || state.recording || state.stopping || state.saving) {
    showToast(t(state.starting ? 'configLocked' : 'stopBeforeSwitch'));
    return;
  }

  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }
  state.uploading = true;
  state.uploadCancelled = false;
  updateControlState();

  const config = {
    contentLang: state.contentLang,
    mode: state.mode,
    model: effectiveModelName(),
    cloud: state.mode === 'cloud' ? cloudOptions() : null,
  };
  const statusEl = $('modelStatus');
  const progress = $('uploadProgress');
  const fill = $('uploadProgressFill');
  const cancelBtn = $('uploadCancelBtn');
  const setProgress = (pct) => {
    const value = Math.max(0, Math.min(100, Math.round(pct)));
    if (fill) fill.style.width = `${value}%`;
    if (progress) progress.setAttribute('aria-valuenow', String(value));
  };
  const setStatus = (text) => {
    if (statusEl) statusEl.textContent = text;
  };

  try {
    if (cancelBtn) {
      cancelBtn.hidden = false;
      cancelBtn.classList.remove('hidden');
    }
    setStatus(`📁 ${file.name}`);
    if (progress) progress.classList.add('visible');
    setProgress(3);

    const probed = await probeAudioDuration(file);
    if (probed && probed > AUDIO.maxDurationSec) {
      const err = new Error('audio-too-long');
      err.code = 'audio-too-long';
      throw err;
    }
    if (state.uploadCancelled) {
      throw Object.assign(new Error('aborted'), { code: 'aborted' });
    }

    setStatus(`📁 ${t('uploadDecoding')}`);
    const { audioData, duration } = await decodeAudioFile(file);
    if (state.uploadCancelled) throw Object.assign(new Error('aborted'), { code: 'aborted' });
    setProgress(22);

    setStatus(`📁 ${t('uploadChunking')}`);
    const chunks = splitAudioChunks(audioData, AUDIO.fileChunkSec);
    const allSegments = [];
    const startedAt = performance.now();
    let processedSeconds = 0;
    let failed = null;

    for (let i = 0; i < chunks.length; i++) {
      if (state.uploadCancelled) break;

      const chunk = chunks[i];
      const processed = processedSeconds / AUDIO.sampleRate;
      const elapsed = (performance.now() - startedAt) / 1000;
      const eta = processed > 0 && elapsed > 0
        ? Math.max(0, (duration - processed) * (elapsed / processed))
        : null;
      const etaText = eta != null && eta < 24 * 3600
        ? ` · ${t('uploadEta', { time: formatDuration(eta) })}`
        : '';
      setStatus(`${t('uploadProgress', { current: i + 1, total: chunks.length })}${etaText}`);
      setProgress(22 + (i / chunks.length) * 72);

      processedSeconds += chunk.data.length;
      if (computeRms(chunk.data) < AUDIO.silenceRms) continue;

      let result = null;
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (state.uploadCancelled) break;
        try {
          result = await transcribe(chunk.data, config.contentLang, {
            ...(config.mode === 'cloud' ? config.cloud : { timeout: 600000 }),
          });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          if (err.code === 'aborted' || state.uploadCancelled) break;
          if (attempt < 3) {
            setStatus(t('uploadRetry', { attempt, total: 3 }));
            await sleep(500 * attempt);
          }
        }
      }

      if (state.uploadCancelled || (lastError && lastError.code === 'aborted')) break;
      if (lastError) {
        failed = lastError;
        break;
      }

      if (result && result.chunks && result.chunks.length) {
        result.chunks.forEach((c) => {
          const text = (c.text || '').trim();
          if (!text) return;
          allSegments.push({
            start: chunk.start + (c.start || 0),
            end: chunk.start + (c.end || c.start || chunk.duration),
            text,
          });
        });
      } else if (result && result.text && result.text.trim()) {
        allSegments.push({
          start: chunk.start,
          end: chunk.start + chunk.duration,
          text: result.text.trim(),
        });
      }
    }

    const partial = state.uploadCancelled || !!failed;
    if (partial && !allSegments.length && !failed) {
      setProgress(0);
      showToast(t('uploadCancelled'));
      return;
    }
    // Cancellation is meaningless once the result is being committed.
    if (cancelBtn) {
      cancelBtn.hidden = true;
      cancelBtn.classList.add('hidden');
    }

    // A File is already a Blob: storing it directly avoids a third in-memory
    // copy of the audio.
    const blob = file instanceof Blob
      ? file
      : new Blob([file], { type: file.type || 'application/octet-stream' });
    const fullText = allSegments.map((s) => s.text).join(' ');
    const saveResult = await addRecording({
      audioBlob: blob,
      transcript: fullText || t('noSpeech'),
      language: config.contentLang,
      source: 'upload',
      segments: allSegments,
      model: config.model,
      duration,
      interrupted: partial,
    });

    // Replace any transcript left over from a previous live recording rather
    // than appending the uploaded result to it.
    state.segments = [];
    state.renderedSegments = 0;
    renderSegments();
    state.segments = allSegments;
    state.renderedSegments = 0;
    renderSegments();
    setProgress(100);

    if (saveResult && !saveResult.audioSaved) {
      showErrorToast(t('audioNotSaved', { message: saveResult.audioError?.message || 'quota' }));
    } else if (partial && failed) {
      showErrorToast(t('uploadFailed', { message: describeError(failed) }));
    } else if (partial) {
      showToast(t('uploadCancelled'));
    } else {
      setStatus(`✅ ${t('uploadDone')}`);
      showToast(t('uploadDone'));
    }
    refreshHistory();
    updateStorageUsage();
  } catch (err) {
    console.error('识别失败:', err);
    if (err.code === 'aborted' || state.uploadCancelled) {
      showToast(t('uploadCancelled'));
      setProgress(0);
    } else {
      setStatus(`❌ ${t('uploadFailed', { message: describeError(err) })}`);
      showErrorToast(t('uploadFailed', { message: describeError(err) }));
      setProgress(0);
    }
  } finally {
    state.uploading = false;
    state.uploadCancelled = false;
    if (cancelBtn) {
      cancelBtn.hidden = true;
      cancelBtn.classList.add('hidden');
    }
    updateControlState();
    setTimeout(() => {
      if (state.uploading) return;
      if (progress) progress.classList.remove('visible');
      if (statusEl) setModelStatus();
    }, 1500);
  }
}

/**
 * Maps an engine error onto a user-facing message.
 */
function describeError(err) {
  switch (err && err.code) {
    case 'unauthorized':
      return t('cloudUnauthorized');
    case 'rate-limited':
      return t('cloudRateLimited');
    case 'timeout':
      return t('transcribeTimeout');
    case 'audio-too-large':
      return t('cloudAudioTooLarge', { size: formatBytes(AUDIO.maxCloudBytes) });
    case 'audio-too-long':
      return t('audioTooLong', { hours: Math.round(AUDIO.maxDurationSec / 3600) });
    case 'invalid-api-base':
      return t('apiBaseInsecure');
    case 'http-error':
      return t('cloudError', {
        status: err.status || '?',
        message: err.detail || err.message,
      });
    case 'network':
      return t('cloudNetworkError');
    case 'missing-api-key':
      return t('apiKeyRequired');
    case 'missing-api-base':
      return t('apiBaseRequired');
    case 'missing-api-model':
      return t('apiModelRequired');
    case 'model-not-ready':
      return t('modelLoading');
    default:
      return (err && err.message) || t('genericError', { message: 'unknown' });
  }
}

/**
 * Transcribes a file that arrived from outside the app (share target, file
 * handler or launch queue).
 */
async function handleSharedFile(blob) {
  if (!blob) return;
  const name = blob.name || 'shared-audio';
  const file = new File([blob], name, { type: blob.type || 'audio/webm' });
  await handleFileUpload(file);
}

async function handleSharedText(text) {
  const value = String(text || '').trim();
  if (!value) return;
  try {
    await addRecording({
      transcript: value,
      language: state.contentLang,
      source: 'upload',
      segments: [],
      model: effectiveModelName(),
      duration: 0,
    });
    refreshHistory();
    updateStorageUsage();
    showToast(t('shareTextSaved'));
  } catch (err) {
    showErrorToast(t('genericError', { message: err.message }));
  }
}

/* ------------------------------------------------------------------ */
/* UI construction                                                     */
/* ------------------------------------------------------------------ */

function renderModelOptions() {
  const container = $('modelSelector');
  if (!container) return;
  container.innerHTML = MODELS.map(
    (m) => `<button class="model-option" type="button" data-model="${escapeHtml(m.id)}">
      ${escapeHtml(m.label)}${m.local ? '' : ' <span aria-hidden="true">☁️</span>'}
    </button>`
  ).join('');
}

function renderProviderOptions() {
  const select = $('providerSelect');
  if (!select) return;
  select.innerHTML = PROVIDERS.map(
    (p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`
  ).join('');
}

function updateModeUI() {
  document.querySelectorAll('.mode-option').forEach((btn) => {
    const active = btn.dataset.mode === state.mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const section = $('apiKeySection');
  if (section) section.classList.toggle('hidden', state.mode !== 'cloud');
  const localSection = $('localModelSection');
  if (localSection) localSection.classList.toggle('hidden', state.mode !== 'local');
  updateCloudConfigUI();
  setModelStatus();
}

function updateCloudConfigUI() {
  const select = $('providerSelect');
  if (select) select.value = state.provider;
  const key = $('apiKeyInput');
  if (key) key.value = cloudKey(state.provider);
  const base = $('apiBaseInput');
  if (base) base.value = cloudBase(state.provider);
  const model = $('apiModelInput');
  if (model) model.value = cloudModel(state.provider);
  const typeSelect = $('apiTypeSelect');
  if (typeSelect) typeSelect.value = cloudApiType(state.provider);
  const typeRow = $('apiTypeRow');
  if (typeRow) typeRow.classList.toggle('hidden', state.provider !== 'custom');
}

function updateLocalModelUI() {
  document.querySelectorAll('.model-option').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.model === state.localModel);
  });
}

async function updateStorageUsage() {
  const el = $('storageUsage');
  if (!el) return;
  const estimate = await getStorageEstimate();
  if (!estimate || !estimate.quota) {
    el.textContent = t('storageUnavailable');
    return;
  }
  el.textContent = t('storageUsage', {
    used: formatBytes(estimate.usage),
    quota: formatBytes(estimate.quota),
  });
}

/* ------------------------------------------------------------------ */
/* Model switching                                                     */
/* ------------------------------------------------------------------ */

/** Loads the selected model, deduplicating concurrent requests. */
function requestModelLoad() {
  if (state.mode !== 'local') return Promise.resolve(false);
  if (state.modelLoadPromise) return state.modelLoadPromise;

  state.modelLoading = true;
  state.modelFailed = false;
  setModelStatus('loading');

  const promise = loadModel(state.localModel)
    .then(() => {
      state.modelLoading = false;
      state.modelFailed = false;
      setModelStatus('ready');
      hideDownloadProgress();
      return true;
    })
    .catch((err) => {
      state.modelLoading = false;
      if (err && (err.code === 'aborted' || err.code === 'superseded')) {
        hideDownloadProgress();
        setModelStatus();
        return false;
      }
      state.modelFailed = true;
      setModelStatus('error', describeError(err));
      hideDownloadProgress();
      showErrorToast(t('modelLoadFailed'));
      return false;
    })
    .finally(() => {
      if (state.modelLoadPromise === promise) state.modelLoadPromise = null;
    });

  state.modelLoadPromise = promise;
  return promise;
}

/** Ensures the selected local model is ready, asking before a big download. */
async function ensureModelReady() {
  if (state.mode !== 'local') return true;
  if (isReady() && getReadyModel() === state.localModel && !state.modelFailed) return true;

  if (state.modelLoadPromise) {
    await state.modelLoadPromise;
    return isReady() && getReadyModel() === state.localModel && !state.modelFailed;
  }

  const model = getModel(state.localModel);
  if (model.downloadable) {
    const cached = await checkModelCache(model.id).catch(() => null);
    if (!cached || !cached.complete) {
      const proceed = await showDialog({
        title: t('modelDownloadTitle'),
        body: t('modelDownloadConfirm', { size: model.size }),
        confirmLabel: t('modelDownloadTitle'),
        cancelLabel: t('btnCancel'),
      });
      if (!proceed) return false;
    }
  }

  return requestModelLoad();
}

async function selectLocalModel(modelId) {
  if (isBusy()) {
    showToast(t(state.uploading ? 'uploadInProgress' : state.starting ? 'configLocked' : 'stopBeforeSwitch'));
    return;
  }

  const model = getModel(modelId);
  const sameModel = state.mode === 'local' && modelId === state.localModel;
  const alreadyReady =
    sameModel && isReady() && getReadyModel() === modelId && !state.modelFailed;

  if (alreadyReady) {
    updateLocalModelUI();
    setModelStatus('ready');
    return;
  }

  if (!sameModel && model.downloadable) {
    const cached = await checkModelCache(modelId).catch(() => null);
    if (!cached || !cached.complete) {
      const proceed = await showDialog({
        title: t('modelDownloadTitle'),
        body: t('modelDownloadConfirm', { size: model.size }),
        confirmLabel: t('modelDownloadTitle'),
        cancelLabel: t('btnCancel'),
      });
      if (!proceed) return;
    }
  }

  // Abort an in-flight load of a different model before switching.
  if (state.modelLoadPromise && modelId !== state.localModel) {
    abortModelLoad();
    try {
      await state.modelLoadPromise;
    } catch {
      /* the old load was cancelled */
    }
  }

  state.localModel = modelId;
  safeStorage.setItem(STORAGE_KEYS.model, modelId);
  state.mode = 'local';
  safeStorage.setItem(STORAGE_KEYS.mode, 'local');
  updateLocalModelUI();
  updateModeUI();
  requestModelLoad();
}

function selectProvider(providerId) {
  if (isBusy()) {
    showToast(t(state.uploading ? 'uploadInProgress' : state.starting ? 'configLocked' : 'stopBeforeSwitch'));
    return;
  }
  state.provider = providerId;
  safeStorage.setItem(STORAGE_KEYS.provider, providerId);
  updateCloudConfigUI();
  setModelStatus();
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function bindEvents() {
  $('startBtn')?.addEventListener('click', startRecording);
  $('stopBtn')?.addEventListener('click', stopRecording);
  $('pauseBtn')?.addEventListener('click', pauseRecording);

  $('themeToggle')?.addEventListener('click', () => {
    const pref = cycleTheme();
    showToast(pref === 'system' ? t('themeToggle') : pref === 'dark' ? t('themeDark') : t('themeLight'));
  });

  $('installBtn')?.addEventListener('click', async () => {
    const ok = await promptInstall();
    if (!ok) showToast(t('installHint'));
  });

  document.querySelectorAll('.mode-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (mode === state.mode) return;
      if (isBusy()) {
        showToast(t(state.uploading ? 'uploadInProgress' : state.starting ? 'configLocked' : 'stopBeforeSwitch'));
        return;
      }
      state.mode = mode;
      safeStorage.setItem(STORAGE_KEYS.mode, mode);
      updateModeUI();
      if (mode === 'cloud' && state.modelLoadPromise) abortModelLoad();
      if (mode === 'local' && !(isReady() && getReadyModel() === state.localModel)) {
        const model = getModel(state.localModel);
        if (model.local) {
          requestModelLoad();
        } else {
          // Do not start a large download just from switching modes; remember
          // that the model is ready if it is already cached.
          setModelStatus();
          checkModelCache(model.id)
            .then((status) => {
              if (status && status.complete) requestModelLoad();
            })
            .catch(() => {});
        }
      }
      if (mode === 'cloud' && !isCloudConfigured()) {
        showToast(t('cloudConfigRequired'));
      }
    });
  });

  document.querySelectorAll('.model-option').forEach((btn) => {
    btn.addEventListener('click', () => {
        selectLocalModel(btn.dataset.model);
    });
  });

  $('providerSelect')?.addEventListener('change', (e) => {
    if (isBusy()) {
      e.target.value = state.provider;
      showToast(t('configLocked'));
      return;
    }
    selectProvider(e.target.value);
  });

  const saveBtn = $('saveApiKeyBtn');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      if (isBusy()) {
        showToast(t('configLocked'));
        return;
      }
      const base = ($('apiBaseInput')?.value || '').trim();
      if (base && !isValidApiBase(base)) {
        showErrorToast(t('apiBaseInsecure'));
        return;
      }
      setCloudKey(state.provider, ($('apiKeyInput')?.value || '').trim());
      setCloudBase(state.provider, base);
      setCloudModel(state.provider, ($('apiModelInput')?.value || '').trim());
      const type = $('apiTypeSelect')?.value;
      if (type) safeStorage.setItem(STORAGE_KEYS.apiType(state.provider), type);
      showToast(t('apiKeySaved'));
      updateCloudConfigUI();
      setModelStatus();
    });
  }

  $('apiKeyInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('saveApiKeyBtn')?.click();
  });

  document.querySelectorAll('.lang-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isBusy()) {
        showToast(t('configLocked'));
        return;
      }
      state.contentLang = btn.dataset.lang;
      setContentLang(btn.dataset.lang);
      updateLanguageUI();
    });
  });

  $('uiLangToggle')?.addEventListener('click', () => {
    setLang(getLang() === 'en-US' ? 'zh-CN' : 'en-US');
  });

  $('uploadCancelBtn')?.addEventListener('click', () => {
    if (!state.uploading) return;
    state.uploadCancelled = true;
    abortTranscription();
  });

  const uploadArea = $('uploadArea');
  const fileInput = $('fileInput');
  if (uploadArea) {
    uploadArea.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      fileInput?.click();
    });
    uploadArea.addEventListener('keydown', (e) => {
      if (e.target.closest('a, button')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput?.click();
      }
    });
    uploadArea.addEventListener('dragover', (e) => {
      e.preventDefault();
      uploadArea.classList.add('drag-over');
    });
    uploadArea.addEventListener('dragleave', () => uploadArea.classList.remove('drag-over'));
    uploadArea.addEventListener('drop', (e) => {
      e.preventDefault();
      uploadArea.classList.remove('drag-over');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleFileUpload(file);
    });
  }
  if (fileInput) {
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleFileUpload(file);
      e.target.value = '';
    });
  }

  $('clearModelsBtn')?.addEventListener('click', async () => {
    if (isBusy()) {
      showToast(t(state.uploading ? 'uploadInProgress' : state.starting ? 'configLocked' : 'stopBeforeSwitch'));
      return;
    }
    const ok = await showDialog({
      title: t('clearModels'),
      body: t('clearModelsConfirm'),
      confirmLabel: t('clearModels'),
      cancelLabel: t('btnCancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      if (state.modelLoadPromise) {
        abortModelLoad();
        try {
          await state.modelLoadPromise;
        } catch {
          /* stopping the in-flight download first */
        }
      }
      await clearModelCache(null, { all: true });
      if ('caches' in window) {
        try {
          await caches.delete('transformers-cache');
        } catch {
          /* ignore */
        }
      }
      showToast(t('modelsCleared'));
      setModelStatus();
    } catch (err) {
      showErrorToast(t('genericError', { message: err.message }));
    }
  });

  $('downloadCancelBtn')?.addEventListener('click', () => {
    abortModelLoad();
    state.modelLoading = false;
    state.modelFailed = false;
    hideDownloadProgress();
    setModelStatus();
  });

  document.addEventListener('keydown', handleKeyboard);

  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
  window.addEventListener('beforeunload', (event) => {
    stopAllAudio();
    if (isBusy()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}

function handleKeyboard(event) {
  if (event.defaultPrevented || event.repeat) return;
  const target = event.target;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
    return;
  }
  // Never hijack Space while a dialog is open or a button/link has focus.
  if (document.body.classList.contains('modal-open')) return;
  if (target && target.closest && target.closest('button, a, [role="button"]')) return;

  if (event.code === 'Space' && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    if (state.recording) stopRecording();
    else startRecording();
    return;
  }
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase();
    if (key === 'e') {
      event.preventDefault();
      exportAll('txt');
    } else if (key === 'f') {
      event.preventDefault();
      $('searchInput')?.focus();
    } else if (key === 't') {
      event.preventDefault();
      cycleTheme();
    }
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function initAudioMeter() {
  const meter = $('audioMeter');
  if (!meter) return;
  meter.innerHTML = '';
  for (let i = 0; i < 16; i++) {
    const bar = document.createElement('div');
    bar.className = 'audio-bar';
    bar.style.height = '3px';
    meter.appendChild(bar);
  }
}

function updateLanguageUI() {
  document.querySelectorAll('.lang-option').forEach((btn) => {
    const active = btn.dataset.lang === state.contentLang;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const toggle = $('uiLangToggle');
  if (toggle) {
    const englishUi = getLang() === 'en-US';
    toggle.textContent = englishUi ? '中' : 'EN';
    toggle.title = t('uiLanguage');
    toggle.setAttribute('aria-label', t('uiLanguage'));
  }
}

async function init() {
  const launchAction = handleLaunchParams();
  initTheme();
  applyTranslations();
  document.documentElement.lang = getLang() === 'en-US' ? 'en' : 'zh-CN';

  renderModelOptions();
  renderProviderOptions();
  initAudioMeter();

  // Keep the file picker in sync with the accepted format list.
  const fileInput = $('fileInput');
  if (fileInput) fileInput.setAttribute('accept', `audio/*,${ACCEPTED_EXTENSIONS}`);

  // Bind before the first await so the "upload" shortcut can open the picker
  // while the launch gesture is still valid.
  bindEvents();
  updateControlState();
  watchInstallPrompt();
  onPwaEvent('install-available', () => {
    const btn = $('installBtn');
    if (btn) {
      btn.hidden = false;
      btn.classList.add('visible');
    }
  });
  if (launchAction === 'upload') fileInput?.click();

  // Migrate any data left behind by earlier releases.
  try {
    await initStorage();
    const recovered = await recoverInterruptedSessions();
    if (recovered > 0) {
      showToast(t('recoveredRecordings', { count: recovered }));
    }
    setTimeout(async () => {
      try {
        if (isBusy()) return;
        const late = await recoverInterruptedSessions();
        if (late > 0) {
          showToast(t('recoveredRecordings', { count: late }));
          refreshHistory();
        }
      } catch {
        /* recovery is best-effort */
      }
    }, AUDIO.sessionRecoverAfterMs + 5000);
  } catch (err) {
    console.error('存储初始化失败:', err);
  }

  state.ready = true;
  updateLanguageUI();
  updateLocalModelUI();
  updateModeUI();
  updateControlState();
  updateOnlineStatus();
  setStatusBadge('idle');

  initHistory();
  updateStorageUsage();

  onLangChange(() => {
    applyTranslations();
    updateLanguageUI();
    setModelStatus();
    updateOnlineStatus();
    updateThemeButton();
    document.title = t('appTitle');
    refreshHistory();
  });
  document.title = t('appTitle');

  updateThemeButton();
  onThemeChange(updateThemeButton);

  // Worker events. The load promise owns success/failure handling; these
  // listeners only surface progress.
  on('model:loading', () => {
    if (state.modelLoading) setModelStatus('loading');
  });
  on('model:progress', ({ loaded, total }) => {
    if (!state.modelLoading) return;
    const pct = total > 0 ? Math.round((loaded / total) * 100) : 0;
    setModelStatus('loading', pct);
  });
  on('model:download-progress', ({ loaded, total }) => {
    if (!state.modelLoading) return;
    // A cached file reports loaded === total straight away; no need to flash a
    // download dialog for it.
    if (total > 0 && loaded >= total) return;
    const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    showDownloadProgress(pct, loaded, total);
  });
  on('model:loaded', () => {
    if (state.modelLoading) hideDownloadProgress();
  });
  on('model:unloaded', () => {
    state.modelLoading = false;
    state.modelFailed = false;
    hideDownloadProgress();
    setModelStatus();
  });
  on('model:error', ({ message, code }) => {
    console.error('Model load error:', message);
    if (code === 'aborted') return;
    hideDownloadProgress();
    if (state.mode === 'local' && (code === 'worker-crash' || code === 'load-failed')) {
      state.modelLoading = false;
      state.modelFailed = true;
      setModelStatus('error', message);
    }
  });

  // Local model. Small models load eagerly; downloadable models only when a
  // complete cache already exists, so opening the app never starts a huge
  // download without consent.
  if (state.mode === 'local') {
    const model = getModel(state.localModel);
    if (model.local) {
      requestModelLoad();
    } else {
      setModelStatus();
      checkModelCache(model.id)
        .then((status) => {
          if (status && status.complete) requestModelLoad();
        })
        .catch(() => {});
    }
  } else {
    setModelStatus();
  }

  // PWA integration.
  onPwaEvent('update-available', ({ registration }) => {
    const banner = $('updateBanner');
    if (!banner) return;
    banner.hidden = false;
    const button = banner.querySelector('[data-action="update"]');
    if (button) {
      button.onclick = () => {
        if (isBusy()) {
          showToast(t('configLocked'));
          return;
        }
        applyUpdate(registration);
      };
    }
  });
  registerServiceWorker();

  if (launchAction === 'record') {
    // The model may still be loading; startRecording waits for it.
    await startRecording();
  }

  // A file shared from another app, or opened through the file handler.
  watchLaunchQueue(async (files, targetURL) => {
    if (files && files.length) {
      for (const file of files) await handleSharedFile(file);
      return;
    }
    if (targetURL) {
      try {
        const url = new URL(targetURL, window.location.href);
        const targetAction = url.searchParams.get('action');
        if (targetAction === 'record') await startRecording();
        else if (targetAction === 'upload') $('fileInput')?.click();
      } catch {
        /* ignore malformed launch URLs */
      }
    }
  });
  if (new URLSearchParams(window.location.search).get('share')) {
    const shared = await consumeSharedPayload();
    if (shared && shared.blob) {
      await handleSharedFile(shared.blob);
    } else if (shared && shared.text) {
      await handleSharedText(shared.text);
    } else {
      showErrorToast(t('uploadUnsupported'));
    }
  }

  if (!isStandalone()) {
    const btn = $('installBtn');
    if (btn && canInstall()) btn.hidden = false;
  }
}

/** Maps the theme preference onto the toggle button label. */
function updateThemeButton() {
  const btn = $('themeToggle');
  if (!btn) return;
  const pref = safeStorage.getItem(STORAGE_KEYS.theme) || 'system';
  btn.textContent = pref === 'system' ? '🖥️' : pref === 'dark' ? '☀️' : '🌙';
  btn.setAttribute('aria-label', t('themeToggle'));
  btn.title = t('themeToggle');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
