/**
 * Cloud ASR clients (OpenAI-compatible and chat-completions audio APIs).
 */
import { AUDIO } from './config.js';
import { bytesToBase64, encodeWav } from './util.js';

const DEFAULT_TIMEOUT = 120000;

function buildResult(text, duration) {
  const trimmed = (text || '').trim();
  return {
    text: trimmed,
    chunks: trimmed ? [{ start: 0, end: duration, text: trimmed }] : [],
  };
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

function throwForStatus(response, label) {
  if (response.ok) return;
  if (response.status === 401 || response.status === 403) {
    const err = new Error('unauthorized');
    err.code = 'unauthorized';
    throw err;
  }
  if (response.status === 429) {
    const err = new Error('rate-limited');
    err.code = 'rate-limited';
    throw err;
  }
  const err = new Error(`${label}: ${response.status}`);
  err.code = 'http-error';
  err.status = response.status;
  return err;
}

/** Sends the audio to a chat-completions style endpoint. */
async function transcribeChat(audioData, cfg, timeout) {
  const wav = encodeWav(audioData, AUDIO.sampleRate);
  const base64 = bytesToBase64(new Uint8Array(await wav.arrayBuffer()));

  if (base64.length * 0.75 > AUDIO.maxCloudBytes) {
    const err = new Error('audio-too-large');
    err.code = 'audio-too-large';
    throw err;
  }

  const body = {
    model: cfg.model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: { data: `data:audio/wav;base64,${base64}` },
          },
        ],
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${cfg.apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await readErrorBody(response);
      const err = throwForStatus(response, 'cloud');
      err.message = detail ? `${err.message}: ${detail}` : err.message;
      throw err;
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((p) => p?.text || '').join('')
        : '';
    return buildResult(text, audioData.length / AUDIO.sampleRate);
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error('timeout');
      e.code = 'timeout';
      throw e;
    }
    if (err instanceof TypeError) {
      const e = new Error('network');
      e.code = 'network';
      e.cause = err;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Sends the audio to an OpenAI-compatible /audio/transcriptions endpoint. */
async function transcribeTranscriptions(audioData, cfg, timeout) {
  const wav = encodeWav(audioData, AUDIO.sampleRate);
  if (wav.size > AUDIO.maxCloudBytes) {
    const err = new Error('audio-too-large');
    err.code = 'audio-too-large';
    throw err;
  }

  const form = new FormData();
  form.append('file', wav, 'audio.wav');
  form.append('model', cfg.model);
  form.append('response_format', 'json');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${cfg.apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await readErrorBody(response);
      const err = throwForStatus(response, 'cloud');
      err.message = detail ? `${err.message}: ${detail}` : err.message;
      throw err;
    }

    const data = await response.json();
    const text = data?.text || data?.choices?.[0]?.message?.content || '';
    return buildResult(text, audioData.length / AUDIO.sampleRate);
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error('timeout');
      e.code = 'timeout';
      throw e;
    }
    if (err instanceof TypeError) {
      const e = new Error('network');
      e.code = 'network';
      e.cause = err;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Transcribes via a cloud provider.
 *
 * @param {Float32Array} audioData 16 kHz mono PCM
 * @param {string} language
 * @param {object} options {apiKey, apiBase, model, apiType, timeout}
 */
export async function transcribeCloud(audioData, language, options = {}) {
  const { apiKey, apiBase, model } = options;
  const apiType = options.apiType || 'chat';
  const timeout = options.timeout || DEFAULT_TIMEOUT;

  if (!apiKey) throw new Error('missing-api-key');
  if (!apiBase) throw new Error('missing-api-base');
  if (!model) throw new Error('missing-api-model');

  const cfg = { apiKey, apiBase: apiBase.replace(/\/+$/, ''), model };

  return apiType === 'transcriptions'
    ? transcribeTranscriptions(audioData, cfg, timeout)
    : transcribeChat(audioData, cfg, timeout);
}
