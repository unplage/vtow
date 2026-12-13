/**
 * Cloud ASR clients (OpenAI-compatible and chat-completions audio APIs).
 */
import { AUDIO } from './config.js';
import { bytesToBase64, encodeWav } from './util.js';

const DEFAULT_TIMEOUT = 120000;

function codeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function buildResult(text, duration) {
  const trimmed = (text || '').trim();
  return {
    text: trimmed,
    chunks: trimmed ? [{ start: 0, end: duration, text: trimmed }] : [],
  };
}

/** Maps the UI language codes onto ISO-639-1, which cloud APIs expect. */
function languageCode(language) {
  if (!language || language === 'auto') return '';
  if (language === 'zh-CN' || language === 'zh') return 'zh';
  if (language === 'en-US' || language === 'en') return 'en';
  return language;
}

function normaliseBase(apiBase) {
  const trimmed = String(apiBase || '').trim().replace(/\/+$/, '');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw codeError('invalid-api-base', 'invalid-api-base');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw codeError('invalid-api-base', 'invalid-api-base');
  }
  return trimmed;
}

async function readErrorBody(response) {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const json = JSON.parse(text);
      return json?.error?.message || json?.message || text;
    } catch {
      return text.slice(0, 300);
    }
  } catch {
    return '';
  }
}

async function raiseHttpError(response, label) {
  const detail = await readErrorBody(response);
  let code = 'http-error';
  if (response.status === 401 || response.status === 403) code = 'unauthorized';
  else if (response.status === 429) code = 'rate-limited';

  const base = `${label}: ${response.status}`;
  const err = codeError(detail ? `${base} ${detail}` : base, code);
  err.status = response.status;
  err.detail = detail;
  throw err;
}

/**
 * Combines the caller's abort signal with the request timeout.
 */
function makeRequestController(timeout, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);

  const onAbort = () => {
    if (!timedOut) controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    externallyAborted: () => !!(externalSignal && externalSignal.aborted),
    cleanup() {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    },
  };
}

function mapFetchError(err, request) {
  if (err.name === 'AbortError') {
    if (request.externallyAborted()) return codeError('aborted', 'aborted');
    return codeError('timeout', 'timeout');
  }
  if (err instanceof TypeError) {
    const e = codeError('network', 'network');
    e.cause = err;
    return e;
  }
  return err;
}


function waitForRetry(ms, request) {
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      request.signal.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    request.signal.addEventListener('abort', done, { once: true });
  });
}

function retryAfterMs(response) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(10000, seconds * 1000));
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, Math.min(10000, at - Date.now())) : 0;
}

/** Retries transient network/429/5xx failures; aborts stop retries at once. */
async function fetchWithRetry(url, init, request, attempts = 2) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (request.signal.aborted) {
      throw request.externallyAborted()
        ? codeError('aborted', 'aborted')
        : codeError('timeout', 'timeout');
    }
    try {
      const response = await fetch(url, { ...init, signal: request.signal });
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === attempts) return response;
      const wait = retryAfterMs(response) || 400 * attempt;
      try { await response.body?.cancel(); } catch { /* ignore */ }
      await waitForRetry(wait, request);
    } catch (err) {
      lastError = err;
      if (err.name === 'AbortError' || attempt === attempts) throw err;
      await waitForRetry(400 * attempt, request);
    }
  }
  throw lastError || codeError('network', 'network');
}
/** Sends the audio to a chat-completions style endpoint. */
async function transcribeChat(audioData, cfg, timeout, signal) {
  const wav = encodeWav(audioData, AUDIO.sampleRate);
  const base64 = bytesToBase64(new Uint8Array(await wav.arrayBuffer()));

  if (base64.length * 0.75 > AUDIO.maxCloudBytes) {
    throw codeError('audio-too-large', 'audio-too-large');
  }

  const body = {
    model: cfg.model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            // OpenAI's spec expects raw base64 plus an explicit format; a
            // `data:` URL is rejected by strict implementations.
            input_audio: { data: base64, format: 'wav' },
          },
        ],
      },
    ],
  };

  const request = makeRequestController(timeout, signal);
  try {
    const response = await fetchWithRetry(`${cfg.apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
    }, request);

    if (!response.ok) await raiseHttpError(response, 'cloud');

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => part?.text || '').join('')
        : '';
    return buildResult(text, audioData.length / AUDIO.sampleRate);
  } catch (err) {
    throw mapFetchError(err, request);
  } finally {
    request.cleanup();
  }
}

/** Sends the audio to an OpenAI-compatible /audio/transcriptions endpoint. */
async function transcribeTranscriptions(audioData, cfg, timeout, signal, language) {
  const wav = encodeWav(audioData, AUDIO.sampleRate);
  if (wav.size > AUDIO.maxCloudBytes) {
    throw codeError('audio-too-large', 'audio-too-large');
  }

  const form = new FormData();
  form.append('file', wav, 'audio.wav');
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  const lang = languageCode(language);
  if (lang) form.append('language', lang);

  const request = makeRequestController(timeout, signal);
  try {
    const response = await fetchWithRetry(`${cfg.apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
    }, request);

    if (!response.ok) await raiseHttpError(response, 'cloud');

    const data = await response.json();
    const text = data?.text || data?.choices?.[0]?.message?.content || '';
    return buildResult(text, audioData.length / AUDIO.sampleRate);
  } catch (err) {
    throw mapFetchError(err, request);
  } finally {
    request.cleanup();
  }
}

/**
 * Transcribes via a cloud provider.
 *
 * @param {Float32Array} audioData 16 kHz mono PCM
 * @param {string} language
 * @param {object} options {apiKey, apiBase, model, apiType, timeout, signal}
 */
export async function transcribeCloud(audioData, language, options = {}) {
  const { apiKey, apiBase, model } = options;
  const apiType = options.apiType || 'chat';
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const signal = options.signal;

  if (!apiKey) throw codeError('missing-api-key', 'missing-api-key');
  if (!apiBase) throw codeError('missing-api-base', 'missing-api-base');
  if (!model) throw codeError('missing-api-model', 'missing-api-model');

  const cfg = { apiKey, apiBase: normaliseBase(apiBase), model };

  return apiType === 'transcriptions'
    ? transcribeTranscriptions(audioData, cfg, timeout, signal, language)
    : transcribeChat(audioData, cfg, timeout, signal);
}
