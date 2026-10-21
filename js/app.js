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
  abortTranscription,
  on,
  checkModelCache,
  clearModelCache,
} from './transcription.js';
import { addRecording, initStorage, getStorageEstimate, clearAllData } from './storage.js';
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
  consumeSharedFile,
  watchLaunchQueue,
  isStandalone,
} from './pwa.js';

const $ = (id) => document.getElementById(id);

const recorder = new Recorder();

const state = {
  mode: localStorage.getItem(STORAGE_KEYS.mode) === 'cloud' ? 'cloud' : 'local',
  provider: localStorage.getItem(STORAGE_KEYS.provider) || DEFAULT_PROVIDER,
  localModel: localStorage.getItem(STORAGE_KEYS.model) || DEFAULT_LOCAL_MODEL,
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

  if (kind === 'loading') {
    const pct = typeof detail === 'number' ? ` ${detail}%` : '';
    el.textContent = `⏳ ${t('modelLoading')}${pct}...${note}`;
    el.className = 'model-status model-loading';
  } else if (kind === 'ready') {
    el.textContent = `✅ ${t('modelReady')}${note}`;
    el.className = 'model-status model-ready';
  } else if (kind === 'error') {
    el.textContent = `❌ ${t('modelLoadFailed')}${detail ? `: ${detail}` : ''}`;
    el.className = 'model-status model-error';
  } else {
    el.textContent = `⚡ ${t('statusLoading')}...${note}`;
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

  if (startBtn) startBtn.disabled = state.recording;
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

function pendingBuffer() {
  if (!state.pending.length) return new Float32Array(0);
  const out = new Float32Array(state.pendingSamples);
  let offset = 0;
  state.pending.forEach((chunk) => {
    out.set(chunk, offset);
    offset += chunk.length;
  });
  return out;
}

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

/**
 * Transcribes one window of pending audio and appends the result to the
 * transcript. Serialised through a promise chain so windows stay ordered.
 */
let transcribeChain = Promise.resolve();

function scheduleWindow(final = false) {
  const windowSamples = Math.round(AUDIO.liveChunkSec * AUDIO.sampleRate);
  if (!final && state.pendingSamples < windowSamples) return transcribeChain;
  if (!state.pendingSamples) return transcribeChain;

  transcribeChain = transcribeChain
    .then(async () => {
      if (state.transcribing) return;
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
    .catch((err) => console.error(err));

  return transcribeChain;
}

async function startRecording() {
  if (state.recording) return;

  if (state.mode === 'local' && !isReady()) {
    showToast(t('modelLoading'));
    return;
  }
  if (state.mode === 'cloud' && !isCloudConfigured()) {
    showToast(t('cloudConfigRequired'));
    return;
  }
  if (!recorder.supported) {
    showErrorToast(t('micUnsupported'));
    return;
  }

  state.segments = [];
  state.renderedSegments = 0;
  state.timeline = 0;
  state.pending = [];
  state.pendingSamples = 0;
  state.transcribing = false;
  transcribeChain = Promise.resolve();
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
    updateControlState();
    setStatusBadge('idle');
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
  let guard = 0;
  while (state.pendingSamples > 0 && guard++ < 120) {
    await scheduleWindow(true);
    await transcribeChain;
  }

  abortTranscription();
  recorder.stop();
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
  const validation = validateAudioFile(file);
  if (!validation.valid) {
    if (validation.error === 'too-large') {
      showErrorToast(t('uploadTooLarge', { size: formatBytes(AUDIO.maxUploadBytes) }));
    } else {
      showErrorToast(t('uploadUnsupported'));
    }
    return;
  }

  if (state.mode === 'local' && !isReady()) {
    showToast(t('modelLoading'));
    return;
  }
  if (state.mode === 'cloud' && !isCloudConfigured()) {
    showToast(t('cloudConfigRequired'));
    return;
  }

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

    const blob = new Blob([await file.arrayBuffer()], { type: file.type || 'application/octet-stream' });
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

async function selectLocalModel(modelId) {
  if (modelId === state.localModel) return;

  const model = getModel(modelId);
  if (model.downloadable) {
    const proceed = await showDialog({
      title: t('modelDownloadTitle'),
      body: t('modelDownloadConfirm', { size: model.size }),
      confirmLabel: t('modelDownloadTitle'),
      cancelLabel: t('statusIdle'),
    });
    if (!proceed) return;
    showDownloadProgress(0, 0, 0);
  }

  state.localModel = modelId;
  localStorage.setItem(STORAGE_KEYS.model, modelId);
  state.mode = 'local';
  localStorage.setItem(STORAGE_KEYS.mode, 'local');
  updateLocalModelUI();
  updateModeUI();
  setModelStatus('loading');
  loadModel(modelId);
}

function selectProvider(providerId) {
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
      state.mode = mode;
      localStorage.setItem(STORAGE_KEYS.mode, mode);
      updateModeUI();
      if (mode === 'local' && !isReady()) {
        setModelStatus('loading');
        loadModel(state.localModel);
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

  $('searchInput')?.addEventListener('input', () => {
    // The history module owns the debounced search.
  });

  $('clearCacheBtn')?.addEventListener('click', async () => {
    const ok = await showDialog({
      title: t('clearCache'),
      body: t('clearCacheConfirm'),
      confirmLabel: t('clearCache'),
      cancelLabel: t('statusIdle'),
      danger: true,
    });
    if (!ok) return;
    try {
      clearModelCache(state.localModel);
      await clearAllData();
    } catch (err) {
      console.warn('清除缓存时出错:', err);
    }
    window.location.reload();
  });

  $('exportAllBtn')?.addEventListener('click', () => exportAll('txt'));

  document.addEventListener('keydown', handleKeyboard);

  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
  window.addEventListener('beforeunload', () => stopAllAudio());
}

function handleKeyboard(event) {
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) {
    return;
  }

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
    document.title = t('appTitle');
    refreshHistory();
  });
  document.title = t('appTitle');

  updateThemeButton();
  onThemeChange(updateThemeButton);

  // Worker events.
  on('model:loading', () => setModelStatus('loading'));
  on('model:progress', ({ loaded, total }) => {
    const pct = total > 0 ? Math.round((loaded / total) * 100) : 0;
    setModelStatus('loading', pct);
  });
  on('model:download-progress', ({ loaded, total }) => {
    const pct = total > 0 ? Math.round((loaded / total) * 100) : 0;
    showDownloadProgress(pct, loaded, total);
  });
  on('model:loaded', () => {
    hideDownloadProgress();
    setModelStatus('ready');
  });
  on('model:error', ({ message }) => {
    hideDownloadProgress();
    console.error('Model load error:', message);
    setModelStatus('error', describeError({ message }));
    showErrorToast(t('modelLoadFailed'));
  });

  // Local model.
  if (state.mode === 'local') {
    setModelStatus('loading');
    loadModel(state.localModel);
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
    setTimeout(() => startRecording(), 300);
  } else if (action === 'upload') {
    setTimeout(() => $('fileInput')?.click(), 300);
  }

  // A file shared from another app, or opened through the file handler.
  watchLaunchQueue(async (file) => {
    if (file) await handleSharedFile(file);
  });
  if (new URLSearchParams(window.location.search).get('share')) {
    const shared = await consumeSharedFile();
    if (shared) {
      await handleSharedFile(shared);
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
