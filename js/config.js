/**
 * Central configuration: storage keys, model catalog, cloud provider catalog
 * and runtime constants. Single source of truth for the whole app.
 */

export const APP_VERSION = '2.2.0';

/** localStorage keys (namespaced, stable across releases). */
export const STORAGE_KEYS = {
  /** Legacy shared UI/content language key, read during migration only. */
  lang: 'vtw-lang',
  uiLang: 'vtw-ui-lang',
  contentLang: 'vtw-content-lang',
  theme: 'vtw-theme',
  mode: 'vtw-mode',
  provider: 'vtw-provider',
  model: 'vtw-model',
  apiKey: (provider) => `vtw-key-${provider}`,
  apiBase: (provider) => `vtw-base-${provider}`,
  apiModel: (provider) => `vtw-modelname-${provider}`,
  apiType: (provider) => `vtw-type-${provider}`,
  cloudMode: 'vtw-cloud-mode',
};

/** IndexedDB layout. Metadata and audio blobs live in separate stores so the
 *  history list can be rendered without loading megabytes of audio. */
export const DB = {
  name: 'vtow-db',
  version: 4,
  meta: 'recordings',   // transcript metadata + segments
  blobs: 'audioBlobs',  // Blob audio payloads, keyed by recording id
  sessions: 'recordingSessions',
  chunks: 'sessionChunks',
  app: 'appMeta',
};

/** Audio pipeline constants. */
export const AUDIO = {
  /** Sample rate Whisper expects. */
  sampleRate: 16000,
  /** Longest live window. Shorter windows are cut at natural pauses. */
  liveChunkSec: 15,
  /** Shortest live window considered for a pause-based cut. */
  liveMinChunkSec: 3,
  /** Trailing audio inspected for a pause, in seconds. */
  livePauseSec: 0.5,
  /** RMS below which a whole live window is treated as silence. */
  silenceRms: 0.004,
  /** RMS below which the trailing window counts as a pause. */
  liveSilenceRms: 0.004,
  /** File upload chunk length (seconds). Whisper's receptive field is 30s. */
  fileChunkSec: 30,
  /** Max accepted upload size. */
  maxUploadBytes: 200 * 1024 * 1024,
  /** Cloud providers cap a single request body at 10 MB. */
  maxCloudBytes: 10 * 1024 * 1024,
  /** Refuse to decode absurdly long files (seconds). 2h mono 16k is ~460 MB. */
  maxDurationSec: 2 * 60 * 60,
  /** Max audio waiting for live transcription; older audio is dropped. */
  maxPendingSec: 45,
  /** Compressed recording bitrate (Opus). */
  recordingBitsPerSecond: 32000,
  /** Treat an unfinished session as crashed after this idle time. */
  sessionRecoverAfterMs: 15000,
};

/** Local Whisper models. `local: true` means the weights ship with the app and
 *  are served from /models; otherwise they are downloaded on demand. */
export const MODELS = [
  {
    id: 'Xenova/whisper-tiny',
    label: 'Tiny',
    hint: 'Fastest, lowest accuracy',
    size: '~40 MB',
    local: true,
    downloadable: false,
  },
  {
    id: 'Xenova/whisper-base',
    label: 'Base',
    hint: 'Balanced (recommended)',
    size: '~75 MB',
    local: true,
    downloadable: false,
  },
  {
    id: 'Xenova/whisper-small',
    label: 'Small',
    hint: 'High accuracy',
    size: '~250 MB',
    local: false,
    downloadable: true,
  },
  {
    id: 'Xenova/whisper-large-v3-turbo',
    label: 'Turbo',
    hint: 'Best accuracy',
    size: '~800 MB',
    local: false,
    downloadable: true,
  },
];

export const DEFAULT_LOCAL_MODEL = 'Xenova/whisper-base';

/** Cloud ASR providers. */
export const PROVIDERS = [
  {
    id: 'mimo',
    name: 'MiMo',
    apiBase: 'https://api.xiaomimimo.com/v1',
    defaultModel: 'mimo-v2.5-asr',
    apiType: 'chat',
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    apiBase: 'https://api.siliconflow.cn/v1',
    defaultModel: 'FunAudioLLM/SenseVoiceSmall',
    apiType: 'transcriptions',
  },
  {
    id: 'custom',
    name: 'Custom',
    apiBase: '',
    defaultModel: '',
    apiType: 'transcriptions',
  },
];

export const DEFAULT_PROVIDER = 'mimo';

export function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[0];
}

export function getModel(id) {
  return MODELS.find((m) => m.id === id) || MODELS[0];
}

/** Maps a cloud model id to the provider that serves it. */
export const CLOUD_MODEL_TO_PROVIDER = {
  'mimo-v2.5-asr': 'mimo',
  'FunAudioLLM/SenseVoiceSmall': 'siliconflow',
  custom: 'custom',
};

export const LANGUAGES = [
  { id: 'auto', label: 'Auto' },
  { id: 'zh-CN', label: '中文' },
  { id: 'en-US', label: 'English' },
];

/** Export formats offered by the history toolbar. */
export const EXPORT_FORMATS = ['txt', 'srt', 'vtt', 'json'];
