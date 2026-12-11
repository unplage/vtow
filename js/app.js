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
import { t, setLang, onLangChange, applyTranslations, getContentLang } from './i18n.js';
import { escapeHtml, computeRms, formatDuration, formatBytes, icon } from './util.js';
import { Recorder } from './recorder.js';
import { decodeAudioFile, splitAudioChunks, validateAudioFile, ACCEPTED_EXTENSIONS } from './uploader.js';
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
import { addRecording, initStorage, getStorageEstimate } from './storage.js';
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
  const id = localStorage.getItem(STORAGE_KEYS.model);
  return MODELS.some((m) => m.id === id) ? id : DEFAULT_LOCAL_MODEL;
}

function storedProviderId() {
  const id = localStorage.getItem(STORAGE_KEYS.provider);
  return PROVIDERS.some((p) => p.id === id) ? id : DEFAULT_PROVIDER;
}

const state = {
  mode: localStorage.getItem(STORAGE_KEYS.mode) === 'cloud' ? 'cloud' : 'local',
  provider: storedProviderId(),
  localModel: storedModelId(),
  contentLang: getContentLang(),
  recording: false,
  paused: false,
  segments: [],
  renderedSegments: 0,
  /** Seconds of audio already accounted for in the timeline. */
  timeline: 0,
  /** Pending (not yet transcribed) microphone samples. */
  pending: [],
  pendingSamples: 0,
  transcribing: false,
  timerHandle: null,
  flushHandle: null,
  saving: false,
  starting: false,
  uploading: false,
  modelLoading: false,
  modelFailed: false,
  modelLoadPromise: null,
};

/* ------------------------------------------------------------------ */
/* Cloud configuration                                                 */
/* ------------------------------------------------------------------ */

function cloudKey(providerId) {
  return localStorage.getItem(STORAGE_KEYS.apiKey(providerId)) || '';
}

function setCloudKey(providerId, value) {
  if (value) localStorage.setItem(STORAGE_KEYS.apiKey(providerId), value);
  else localStorage.removeItem(STORAGE_KEYS.apiKey(providerId));
}

function cloudBase(providerId) {
  return localStorage.getItem(STORAGE_KEYS.apiBase(providerId)) || getProvider(providerId).apiBase;
}

function setCloudBase(providerId, value) {
  if (value) localStorage.setItem(STORAGE_KEYS.apiBase(providerId), value);
  else localStorage.removeItem(STORAGE_KEYS.apiBase(providerId));
}

function cloudModel(providerId) {
  return localStorage.getItem(STORAGE_KEYS.apiModel(providerId)) || getProvider(providerId).defaultModel;
}

function setCloudModel(providerId, value) {
  if (value) localStorage.setItem(STORAGE_KEYS.apiModel(providerId), value);
  else localStorage.removeItem(STORAGE_KEYS.apiModel(providerId));
}

function cloudApiType(providerId) {
  return (
    localStorage.getItem(STORAGE_KEYS.apiType(providerId)) || getProvider(providerId).apiType
  );
}

function isCloudConfigured() {
  return !!(cloudKey(state.provider) && cloudBase(state.provider) && cloudModel(state.provider));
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
  const icons = {
    idle: icon('i-dot'),
    recording: icon('i-dot', 'recording'),
    paused: icon('i-dot'),
    transcribing: icon('i-dot', 'recording'),
  };
  const labels = {
    idle: t('statusIdle'),
    recording: t('statusRecording'),
    paused: t('statusPaused'),
    transcribing: t('statusTranscribing'),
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
      state.recording || state.starting || state.saving || state.uploading;
  }
  if (stopBtn) stopBtn.disabled = !state.recording;
  if (pauseBtn) pauseBtn.disabled = !state.recording;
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

function takePending(maxSamples) {
  if (!state.pending.length) return new Float32Array(0);
  const take = Math.min(maxSamples, state.pendingSamples);
  const out = new Float32Array(take);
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
  return out;
}

function pushPending(chunk) {
  state.pending.push(chunk);
  state.pendingSamples += chunk.length;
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
      const buffer = takePending(windowSamples);
      if (!buffer.length) return;

      const duration = buffer.length / AUDIO.sampleRate;
      const offset = state.timeline;

      if (computeRms(buffer) < AUDIO.silenceRms) {
        state.timeline = offset + duration;
        return;
      }

      state.transcribing = true;
      setStatusBadge('transcribing');
      try {
        const result = await transcribe(buffer, state.contentLang, {
          ...(state.mode === 'cloud' ? cloudOptions() : { timeout: 60000 }),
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
      } catch (err) {
        console.warn('实时转写失败:', err);
        if (err.code !== 'aborted') {
          showErrorToast(t('transcribeFailed', { message: describeError(err) }));
        }
      } finally {
        state.transcribing = false;
        state.timeline = offset + duration;
        if (state.recording) setStatusBadge(state.paused ? 'paused' : 'recording');
      }
    })
    .catch((err) => console.error(err))
    .finally(() => {
      windowQueued = false;
    });

  return transcribeChain;
}

async function startRecording() {
  if (state.recording || state.starting) return;
  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }

  if (state.mode === 'local' && !(isReady() && getReadyModel() === state.localModel)) {
    showToast(t('modelLoading'));
    const ok = await ensureModelReady();
    if (!ok || state.recording) return;
  }
  if (state.mode === 'cloud' && !isCloudConfigured()) {
    showToast(t('cloudConfigRequired'));
    return;
  }
  if (!recorder.supported) {
    showErrorToast(t('micUnsupported'));
    return;
  }

  if (state.starting || state.recording) return;
  state.starting = true;
  updateControlState();

  state.segments = [];
  state.renderedSegments = 0;
  state.timeline = 0;
  state.pending = [];
  state.pendingSamples = 0;
  state.transcribing = false;
  transcribeChain = Promise.resolve();
  windowQueued = false;
  renderSegments();

  recorder.onAudio = (chunk) => {
    pushPending(chunk);
  };
  recorder.onAnalyser = (data) => updateAudioMeter(data);
  recorder.onStop = (blob) => {
    saveSession(blob);
  };

  try {
    await recorder.start();
    state.recording = true;
    state.paused = false;
    updateControlState();
    setStatusBadge('recording');

    state.timerHandle = setInterval(() => {
      if (state.paused) return;
      scheduleWindow(false);
    }, 1000);
  } catch (err) {
    console.error(err);
    const message =
      err.message === 'permission-denied'
        ? t('micDenied', { message: 'permission denied' })
        : err.message === 'audio-worklet-failed'
          ? t('genericError', { message: 'AudioWorklet unavailable' })
          : t('genericError', { message: err.message });
    showErrorToast(message);
    setStatusBadge('idle');
  } finally {
    state.starting = false;
    updateControlState();
  }
}

async function stopRecording() {
  if (!state.recording) return;

  if (state.timerHandle) {
    clearInterval(state.timerHandle);
    state.timerHandle = null;
  }

  // Flush everything still buffered before tearing the recorder down.
  state.recording = false;
  while (state.pendingSamples > 0) {
    await scheduleWindow(true);
    await transcribeChain;
  }

  abortTranscription();
  recorder.stop();
  state.paused = false;
  updateControlState();
  setStatusBadge('idle');
}

function pauseRecording() {
  if (!state.recording) return;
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

async function saveSession(blob) {
  if (state.saving) return;
  state.saving = true;
  try {
    const text = state.segments.map((s) => s.text).join(' ').trim();
    const duration = recorder.getCapturedDuration();
    await addRecording({
      audioBlob: blob,
      transcript: text || t('noSpeech'),
      language: state.contentLang,
      source: 'mic',
      segments: state.segments,
      model: effectiveModelName(),
      duration,
    });
    showToast(t('liveSaved'));
    refreshHistory();
    updateStorageUsage();
  } catch (err) {
    console.error('保存失败:', err);
    showErrorToast(t('liveSaveFailed', { message: err.message }));
  } finally {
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
  if (state.recording) {
    showToast(t('stopBeforeSwitch'));
    return;
  }
  if (state.uploading) {
    showToast(t('uploadInProgress'));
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

  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }
  state.uploading = true;
  updateControlState();

  const statusEl = $('modelStatus');
  const progress = $('uploadProgress');
  const fill = $('uploadProgressFill');
  const setProgress = (pct) => {
    if (fill) fill.style.width = `${pct}%`;
  };

  try {
    if (statusEl) statusEl.textContent = `📁 ${file.name}`;
    if (progress) progress.classList.add('visible');
    setProgress(5);

    const { audioData, duration } = await decodeAudioFile(file);
    setProgress(25);

    const chunks = splitAudioChunks(audioData, AUDIO.fileChunkSec);
    const allSegments = [];
    let fullText = '';

    for (let i = 0; i < chunks.length; i++) {
      if (statusEl) statusEl.textContent = t('uploadProgress', { current: i + 1, total: chunks.length });
      setProgress(25 + ((i / chunks.length) * 70));

      const result = await transcribe(chunks[i].data, state.contentLang, {
        ...(state.mode === 'cloud' ? cloudOptions() : { timeout: 600000 }),
      });

      if (result.chunks && result.chunks.length) {
        result.chunks.forEach((c) => {
          const text = (c.text || '').trim();
          if (!text) return;
          allSegments.push({
            start: chunks[i].start + (c.start || 0),
            end: chunks[i].start + (c.end || c.start || chunks[i].duration),
            text,
          });
        });
      } else if (result.text && result.text.trim()) {
        allSegments.push({
          start: chunks[i].start,
          end: chunks[i].start + chunks[i].duration,
          text: result.text.trim(),
        });
      }
      fullText += `${result.text || ''} `;
    }

    // A File is already a Blob: storing it directly avoids a third in-memory
    // copy of the audio.
    const blob = file instanceof Blob
      ? file
      : new Blob([file], { type: file.type || 'application/octet-stream' });
    await addRecording({
      audioBlob: blob,
      transcript: fullText.trim() || t('noSpeech'),
      language: state.contentLang,
      source: 'upload',
      segments: allSegments,
      model: effectiveModelName(),
      duration,
    });

    state.segments = allSegments;
    state.renderedSegments = 0;
    renderSegments();

    setProgress(100);
    if (statusEl) statusEl.textContent = `✅ ${t('uploadDone')}`;
    showToast(t('uploadDone'));
    refreshHistory();
  } catch (err) {
    console.error('识别失败:', err);
    if (statusEl) statusEl.textContent = `❌ ${t('uploadFailed', { message: describeError(err) })}`;
    showErrorToast(t('uploadFailed', { message: describeError(err) }));
    setProgress(0);
  } finally {
    state.uploading = false;
    updateControlState();
    setTimeout(() => {
      if (progress) progress.classList.remove('visible');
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
      return t('apiBaseInvalid');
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
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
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
  if (state.recording) {
    showToast(t('stopBeforeSwitch'));
    return;
  }
  if (state.uploading) {
    showToast(t('uploadInProgress'));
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
  localStorage.setItem(STORAGE_KEYS.model, modelId);
  state.mode = 'local';
  localStorage.setItem(STORAGE_KEYS.mode, 'local');
  updateLocalModelUI();
  updateModeUI();
  requestModelLoad();
}

function selectProvider(providerId) {
  if (state.recording) {
    showToast(t('stopBeforeSwitch'));
    return;
  }
  if (state.uploading) {
    showToast(t('uploadInProgress'));
    return;
  }
  state.provider = providerId;
  localStorage.setItem(STORAGE_KEYS.provider, providerId);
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
      if (state.recording) {
        showToast(t('stopBeforeSwitch'));
        return;
      }
      if (state.uploading) {
        showToast(t('uploadInProgress'));
        return;
      }
      state.mode = mode;
      localStorage.setItem(STORAGE_KEYS.mode, mode);
      updateModeUI();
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

  $('providerSelect')?.addEventListener('change', (e) => selectProvider(e.target.value));

  const saveBtn = $('saveApiKeyBtn');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      setCloudKey(state.provider, ($('apiKeyInput')?.value || '').trim());
      setCloudBase(state.provider, ($('apiBaseInput')?.value || '').trim());
      setCloudModel(state.provider, ($('apiModelInput')?.value || '').trim());
      const type = $('apiTypeSelect')?.value;
      if (type) localStorage.setItem(STORAGE_KEYS.apiType(state.provider), type);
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
      state.contentLang = btn.dataset.lang;
      setLang(btn.dataset.lang);
    });
  });

  const uploadArea = $('uploadArea');
  const fileInput = $('fileInput');
  if (uploadArea) {
    uploadArea.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      fileInput?.click();
    });
    uploadArea.addEventListener('keydown', (e) => {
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
    if (state.uploading) {
      showToast(t('uploadInProgress'));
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
    if (state.recording) {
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
}

async function init() {
  initTheme();
  applyTranslations();

  renderModelOptions();
  renderProviderOptions();
  initAudioMeter();

  // Keep the file picker in sync with the accepted format list.
  const fileInput = $('fileInput');
  if (fileInput) fileInput.setAttribute('accept', `audio/*,${ACCEPTED_EXTENSIONS}`);

  // Migrate any data left behind by earlier releases.
  try {
    await initStorage();
  } catch (err) {
    console.error('存储初始化失败:', err);
  }

  updateLanguageUI();
  updateLocalModelUI();
  updateModeUI();
  updateControlState();
  updateOnlineStatus();
  setStatusBadge('idle');

  bindEvents();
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
  watchInstallPrompt();
  onPwaEvent('install-available', () => {
    const btn = $('installBtn');
    if (btn) {
      btn.hidden = false;
      btn.classList.add('visible');
    }
  });
  onPwaEvent('update-available', ({ registration }) => {
    const banner = $('updateBanner');
    if (!banner) return;
    banner.hidden = false;
    banner.querySelector('[data-action="update"]')?.addEventListener('click', () => {
      applyUpdate(registration);
    });
  });
  registerServiceWorker();

  const action = handleLaunchParams();
  if (action === 'record') {
    // The model may still be loading; startRecording waits for it.
    await startRecording();
  } else if (action === 'upload') {
    // Keep this inside the launch gesture instead of deferring it.
    $('fileInput')?.click();
  }

  // A file shared from another app, or opened through the file handler.
  watchLaunchQueue(async (file, targetURL) => {
    if (file) {
      await handleSharedFile(file);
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
      showToast(t('shareTextUnsupported'));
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
  const pref = localStorage.getItem(STORAGE_KEYS.theme) || 'system';
  btn.textContent = pref === 'system' ? '🖥️' : pref === 'dark' ? '☀️' : '🌙';
  btn.setAttribute('aria-label', t('themeToggle'));
  btn.title = t('themeToggle');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
