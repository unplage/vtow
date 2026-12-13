/**
 * Internationalisation. Every user-visible string in the app lives here so the
 * UI can be fully translated; no literals are hard-coded in components.
 */
import { STORAGE_KEYS } from './config.js';
import { safeStorage } from './util.js';

export const STRINGS = {
  'zh-CN': {
    appTitle: '语音转写·会议版',
    appTagline: '离线语音转写',

    // Language / theme chrome
    langAuto: '自动',
    langZh: '中文',
    langEn: '英文',
    themeToggle: '切换主题',
    themeLight: '浅色',
    themeDark: '深色',
    installApp: '安装应用',
    installHint: '安装到主屏幕后可离线使用',
    installed: '已安装到主屏幕',
    updateAvailable: '发现新版本',
    updateAction: '立即更新',
    updated: '已更新到最新版本',
    offline: '离线模式',
    online: '在线模式',

    // Status
    statusIdle: '空闲',
    statusRecording: '录音中',
    statusPaused: '已暂停',
    statusTranscribing: '转写中',
    statusLoading: '加载模型中',

    // Controls
    btnStart: '开始',
    btnStop: '停止',
    btnPause: '暂停',
    btnResume: '继续',
    btnSave: '保存',
    btnCancel: '取消',

    // Upload
    uploadHint: '点击或拖拽上传音频文件',
    uploadFormats: '支持 mp3 / wav / m4a / webm / ogg / flac / opus / aac / mp4 / 3gp / amr / wma',
    uploadTooLarge: '文件过大（上限 {size}）',
    uploadUnsupported: '不支持的文件格式',
    uploadDecoding: '解码音频…',
    uploadChunking: '分块处理…',
    uploadProgress: '处理 {current}/{total}…',
    uploadDone: '识别完成',
    uploadFailed: '识别失败：{message}',
    uploadCancel: '取消上传',
    uploadCancelled: '已取消上传',
    uploadRetry: '转写失败，正在重试（{attempt}/{total}）…',
    uploadEta: '预计剩余 {time}',

    // Models
    modelSelect: '模型',
    languageSelect: '识别语言',
    uiLanguage: '界面语言',
    statusFinalizing: '正在完成录音',
    modelReady: '模型已就绪',
    modelLoading: '模型加载中',
    modelIdle: '模型未加载，开始录音或上传时自动加载',
    modelLoadFailed: '模型加载失败',
    modelDownloadTitle: '下载模型',
    modelDownloadConfirm: '该模型需要联网下载 {size} 的模型文件（下载后可离线使用），是否继续？',
    modelDownloadProgress: '下载中…',
    modelDownloaded: '模型下载完成',
    modelLocalOnly: '本地模型',
    modelRemote: '需联网下载',
    modelCached: '已缓存',
    modelFallback: '{from} 加载失败，已回退到 {to}',

    // Modes / cloud
    modeLocal: '本地',
    modeCloud: '云端',
    provider: '服务商',
    apiKey: 'API Key',
    apiBase: '接口地址',
    apiModel: '模型名称',
    apiType: '接口类型',
    apiTypeTranscriptions: 'OpenAI /audio/transcriptions',
    apiTypeChat: 'chat/completions（音频）',
    apiKeySaved: '配置已保存',
    apiKeyRequired: '请先填写 API Key',
    apiBaseRequired: '请先填写接口地址',
    apiModelRequired: '请先填写模型名称',
    cloudConfigRequired: '请先完成云端配置（API Key / 接口地址 / 模型名称）',
    cloudReady: '已配置',
    cloudNeedConfig: '需要配置',
    cloudAudioTooLarge: '音频过大，云端单次请求上限 {size}',
    cloudTimeout: '云端转写超时',
    cloudUnauthorized: 'API Key 无效或已过期',
    cloudRateLimited: '请求过于频繁，请稍后重试',
    cloudError: '云端转写失败（{status}）：{message}',
    cloudNetworkError: '网络异常，无法连接云端服务',

    // Live transcription
    liveLabel: '实时记录（带时间戳）',
    livePlaceholder: '点击开始，对着麦克风说话…',
    liveEmpty: '尚未识别到语音',
    liveSaved: '已保存到历史记录',
    liveSaveFailed: '保存失败：{message}',
    audioNotSaved: '文本已保存，但音频保存失败：{message}',
    audioBacklogDropped: '转写积压过多，已跳过 {duration} 音频',
    interruptedRecording: '未完成的录音（已恢复音频）',
    recoveredRecordings: '已恢复 {count} 条未完成录音',

    // History
    historyTitle: '历史记录',
    searchPlaceholder: '搜索转写内容…',
    noRecords: '暂无转写记录',
    prevPage: '上一页',
    nextPage: '下一页',
    noResults: '未找到匹配的记录',
    exportAll: '全部导出',
    exportTxt: '导出 TXT',
    exportSrt: '导出 SRT',
    exportVtt: '导出 VTT',
    exportJson: '导出 JSON',
    exportAudio: '导出音频',
    exportAllTxt: '全部导出 TXT',
    exportAllSrt: '全部导出 SRT',
    exportAllJson: '全部导出 JSON',
    editTranscript: '编辑转写',
    play: '播放',
    pause: '暂停',
    delete: '删除',
    deleteAll: '全部删除',
    deleteSingleConfirm: '确定要删除这条记录吗？',
    deleteAllConfirm: '确定要永久删除所有记录吗？',
    sourceMic: '实时录音',
    sourceUpload: '文件上传',
    noText: '无文本',
    audioUnavailable: '音频不可用',
    recordCount: '{count} 条记录',

    // Shortcuts
    shortcutStart: 'Space 开始/停止',
    shortcutExport: 'Ctrl+E 导出',
    shortcutSearch: 'Ctrl+F 搜索',
    shortcutTheme: 'Ctrl+T 主题',

    // Storage
    clearModels: '清除模型缓存',
    clearModelsConfirm: '确定删除所有已缓存的模型文件（含随应用分发的 Tiny / Base）？历史记录和录音不会被删除。',
    modelsCleared: '模型缓存已清除',
    storageUsage: '已用 {used} / {quota}',
    storageUnavailable: '存储用量不可用',
    preparing: '准备中…',

    // Errors / misc
    micDenied: '无法访问麦克风：{message}',
    micUnsupported: '当前浏览器不支持录音',
    recordingInAnotherTab: '另一个标签页正在录音，请先在那里停止',
    noSpeech: '（未识别到语音）',
    transcribeFailed: '转写失败：{message}',
    transcribeTimeout: '转写超时',
    audioTooLong: '音频过长（上限 {hours} 小时）',
    stopBeforeSwitch: '请先停止当前录音',
    uploadInProgress: '请等待当前上传完成',
    skipToContent: '跳到主要内容',
    recordingControls: '录音控制',
    transcriptionMode: '转写模式',
    cloudConfig: '云端配置',
    localModels: '本地模型',
    apiBaseInvalid: '接口地址无效（需要完整 URL）',
    apiBaseInsecure: '接口地址必须使用 HTTPS（localhost 除外）',
    configLocked: '录音或上传期间不能修改识别设置',
    genericError: '出错了：{message}',
    copyFailed: '复制失败',
    shareUnsupported: '当前浏览器不支持分享',
    shareTextUnsupported: '暂不支持直接分享纯文本',
    shareTextSaved: '已保存分享的文本',
    shareTitle: '语音转写',
    shareText: '转写结果',
  },

  'en-US': {
    appTitle: 'Voice to Text · Conference',
    appTagline: 'Offline speech-to-text',

    langAuto: 'Auto',
    langZh: '中文',
    langEn: 'English',
    themeToggle: 'Toggle theme',
    themeLight: 'Light',
    themeDark: 'Dark',
    installApp: 'Install app',
    installHint: 'Install to your home screen for offline use',
    installed: 'Installed to your home screen',
    updateAvailable: 'A new version is available',
    updateAction: 'Update now',
    updated: 'Updated to the latest version',
    offline: 'Offline',
    online: 'Online',

    statusIdle: 'Idle',
    statusRecording: 'Recording',
    statusPaused: 'Paused',
    statusTranscribing: 'Transcribing',
    statusLoading: 'Loading model',

    btnStart: 'Start',
    btnStop: 'Stop',
    btnPause: 'Pause',
    btnResume: 'Resume',
    btnSave: 'Save',
    btnCancel: 'Cancel',

    uploadHint: 'Click or drop an audio file here',
    uploadFormats: 'Supports mp3 / wav / m4a / webm / ogg / flac / opus / aac / mp4 / 3gp / amr / wma',
    uploadTooLarge: 'File is too large (max {size})',
    uploadUnsupported: 'Unsupported file format',
    uploadDecoding: 'Decoding audio…',
    uploadChunking: 'Splitting into chunks…',
    uploadProgress: 'Processing {current}/{total}…',
    uploadDone: 'Transcription complete',
    uploadFailed: 'Transcription failed: {message}',
    uploadCancel: 'Cancel upload',
    uploadCancelled: 'Upload cancelled',
    uploadRetry: 'Transcription failed, retrying ({attempt}/{total})…',
    uploadEta: '{time} remaining',

    modelSelect: 'Model',
    languageSelect: 'Recognition language',
    uiLanguage: 'Interface language',
    statusFinalizing: 'Finishing recording',
    modelReady: 'Model ready',
    modelLoading: 'Loading model',
    modelIdle: 'Model not loaded yet — it loads when you start recording or upload a file',
    modelLoadFailed: 'Failed to load model',
    modelDownloadTitle: 'Download model',
    modelDownloadConfirm: 'This model needs a {size} download (cached for offline use afterwards). Continue?',
    modelDownloadProgress: 'Downloading…',
    modelDownloaded: 'Model downloaded',
    modelLocalOnly: 'Local model',
    modelRemote: 'Download required',
    modelCached: 'Cached',
    modelFallback: '{from} failed to load, fell back to {to}',

    modeLocal: 'Local',
    modeCloud: 'Cloud',
    provider: 'Provider',
    apiKey: 'API Key',
    apiBase: 'Base URL',
    apiModel: 'Model name',
    apiType: 'API type',
    apiTypeTranscriptions: 'OpenAI /audio/transcriptions',
    apiTypeChat: 'chat/completions (audio)',
    apiKeySaved: 'Settings saved',
    apiKeyRequired: 'Please enter an API key',
    apiBaseRequired: 'Please enter a base URL',
    apiModelRequired: 'Please enter a model name',
    cloudConfigRequired: 'Please complete the cloud configuration (API key / base URL / model)',
    cloudReady: 'Configured',
    cloudNeedConfig: 'Needs setup',
    cloudAudioTooLarge: 'Audio too large — cloud requests are limited to {size}',
    cloudTimeout: 'Cloud transcription timed out',
    cloudUnauthorized: 'Invalid or expired API key',
    cloudRateLimited: 'Too many requests — please retry later',
    cloudError: 'Cloud transcription failed ({status}): {message}',
    cloudNetworkError: 'Network error while contacting the cloud service',

    liveLabel: 'Live transcript (timestamped)',
    livePlaceholder: 'Tap start and speak into the microphone…',
    liveEmpty: 'No speech detected yet',
    liveSaved: 'Saved to history',
    liveSaveFailed: 'Could not save: {message}',
    audioNotSaved: 'Transcript saved, but audio could not be saved: {message}',
    audioBacklogDropped: 'Transcription fell behind; skipped {duration} of audio',
    interruptedRecording: 'Interrupted recording (audio recovered)',
    recoveredRecordings: 'Recovered {count} interrupted recording(s)',

    historyTitle: 'History',
    searchPlaceholder: 'Search transcripts…',
    noRecords: 'No recordings yet',
    prevPage: 'Previous page',
    nextPage: 'Next page',
    noResults: 'No matching records',
    exportAll: 'Export all',
    exportTxt: 'Export TXT',
    exportSrt: 'Export SRT',
    exportVtt: 'Export VTT',
    exportJson: 'Export JSON',
    exportAudio: 'Export audio',
    exportAllTxt: 'Export all as TXT',
    exportAllSrt: 'Export all as SRT',
    exportAllJson: 'Export all as JSON',
    editTranscript: 'Edit transcript',
    play: 'Play',
    pause: 'Pause',
    delete: 'Delete',
    deleteAll: 'Delete all',
    deleteSingleConfirm: 'Delete this record?',
    deleteAllConfirm: 'Permanently delete all records?',
    sourceMic: 'Live recording',
    sourceUpload: 'File upload',
    noText: 'No text',
    audioUnavailable: 'Audio unavailable',
    recordCount: '{count} records',

    shortcutStart: 'Space start/stop',
    shortcutExport: 'Ctrl+E export',
    shortcutSearch: 'Ctrl+F search',
    shortcutTheme: 'Ctrl+T theme',

    clearModels: 'Clear model cache',
    clearModelsConfirm: 'Delete every cached model file (including bundled Tiny / Base)? Recordings and transcripts are kept.',
    modelsCleared: 'Model cache cleared',
    storageUsage: '{used} / {quota} used',
    storageUnavailable: 'Storage usage unavailable',
    preparing: 'Preparing…',

    micDenied: 'Cannot access the microphone: {message}',
    micUnsupported: 'Recording is not supported in this browser',
    recordingInAnotherTab: 'Recording is already running in another tab',
    noSpeech: '(no speech recognised)',
    transcribeFailed: 'Transcription failed: {message}',
    transcribeTimeout: 'Transcription timed out',
    audioTooLong: 'Audio is too long (max {hours} hours)',
    stopBeforeSwitch: 'Stop the current recording first',
    uploadInProgress: 'Wait for the current upload to finish',
    skipToContent: 'Skip to main content',
    recordingControls: 'Recording controls',
    transcriptionMode: 'Transcription mode',
    cloudConfig: 'Cloud configuration',
    localModels: 'Local models',
    apiBaseInvalid: 'Invalid base URL (full URL required)',
    apiBaseInsecure: 'The base URL must use HTTPS (localhost excepted)',
    configLocked: 'Recognition settings cannot be changed while recording or uploading',
    genericError: 'Something went wrong: {message}',
    copyFailed: 'Copy failed',
    shareUnsupported: 'Sharing is not supported in this browser',
    shareTextUnsupported: 'Sharing plain text is not supported yet',
    shareTextSaved: 'Shared text saved',
    shareTitle: 'Speech to text',
    shareText: 'Transcript',
  },
};

const FALLBACK_LANG = 'zh-CN';

const legacyLang = safeStorage.getItem(STORAGE_KEYS.lang);
let currentLang = normalize(safeStorage.getItem(STORAGE_KEYS.uiLang) || legacyLang || 'auto');
let currentContentLang = normalizeContent(
  safeStorage.getItem(STORAGE_KEYS.contentLang) || legacyLang || 'auto'
);
const listeners = new Set();

if (!safeStorage.getItem(STORAGE_KEYS.uiLang) && legacyLang) {
  safeStorage.setItem(STORAGE_KEYS.uiLang, legacyLang);
}
if (!safeStorage.getItem(STORAGE_KEYS.contentLang) && legacyLang) {
  safeStorage.setItem(STORAGE_KEYS.contentLang, legacyLang);
}

function normalize(lang) {
  if (lang === 'zh-CN' || lang === 'en-US') return lang;
  // 'auto' follows the browser locale for the UI chrome.
  const browser = (navigator.language || '').toLowerCase();
  return browser.startsWith('en') ? 'en-US' : FALLBACK_LANG;
}

function normalizeContent(lang) {
  return lang === 'zh-CN' || lang === 'en-US' ? lang : 'auto';
}

export function getLang() {
  return currentLang;
}

/** The language the *content* is transcribed in (may be 'auto'). */
export function getContentLang() {
  return currentContentLang;
}

export function setLang(lang) {
  currentLang = normalize(lang);
  safeStorage.setItem(STORAGE_KEYS.uiLang, lang);
  document.documentElement.lang = currentLang === 'en-US' ? 'en' : 'zh-CN';
  listeners.forEach((fn) => fn(currentLang));
}

/** Changes only the transcription language, not the interface language. */
export function setContentLang(lang) {
  currentContentLang = normalizeContent(lang);
  safeStorage.setItem(STORAGE_KEYS.contentLang, currentContentLang);
}

export function onLangChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Translates `key`, interpolating `{placeholders}` from `params`. */
export function t(key, params) {
  const table = STRINGS[currentLang] || STRINGS[FALLBACK_LANG];
  let value = table[key];
  if (value === undefined) value = STRINGS[FALLBACK_LANG][key];
  if (value === undefined) return key;
  if (!params) return value;
  return value.replace(/\{(\w+)\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m
  );
}

/** Applies translations to every `[data-i18n]` element in the document. */
export function applyTranslations(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-attr]').forEach((el) => {
    // Format: "placeholder:key,title:key"
    el.dataset.i18nAttr.split(',').forEach((pair) => {
      const [attr, key] = pair.split(':');
      if (attr && key) el.setAttribute(attr.trim(), t(key.trim()));
    });
  });
}
