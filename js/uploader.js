/**
 * Audio file decoding, resampling and chunking.
 */
import { AUDIO } from './config.js';

let sharedContext = null;

export function getSharedAudioContext() {
  if (!sharedContext || sharedContext.state === 'closed') {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    try {
      sharedContext = new Ctx({ sampleRate: AUDIO.sampleRate });
    } catch {
      sharedContext = new Ctx();
    }
  }
  return sharedContext;
}

/** Reads metadata duration without decoding the whole file into memory. */
export function probeAudioDuration(blob) {
  if (!blob) return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = document.createElement('audio');
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.removeAttribute('src');
      try { audio.load(); } catch { /* ignore */ }
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 4000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const duration = Number(audio.duration);
      done(Number.isFinite(duration) && duration > 0 ? duration : null);
    };
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/** Decodes any browser-supported audio file into 16 kHz mono PCM. */
export async function decodeAudioFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  const context = getSharedAudioContext();
  const audioBuffer = await context.decodeAudioData(arrayBuffer);
  return resampleToMono16k(audioBuffer);
}

/** Decodes a recorded blob into 16 kHz mono PCM. */
export async function decodeAudioBlob(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const context = getSharedAudioContext();
  const audioBuffer = await context.decodeAudioData(arrayBuffer);
  return resampleToMono16k(audioBuffer);
}

function resampleToMono16k(audioBuffer) {
  const duration = audioBuffer.duration;
  if (duration > AUDIO.maxDurationSec) {
    const err = new Error('audio-too-long');
    err.code = 'audio-too-long';
    throw err;
  }

  const inputRate = audioBuffer.sampleRate;
  const channels = audioBuffer.numberOfChannels;
  const frames = Math.max(1, Math.ceil(duration * AUDIO.sampleRate));
  const inputs = [];
  for (let c = 0; c < channels; c++) inputs.push(audioBuffer.getChannelData(c));

  if (channels === 1 && inputRate === AUDIO.sampleRate) {
    return { audioData: inputs[0], duration };
  }

  // One pass: downmix and resample directly to the target rate. Downsampling
  // averages the source interval between output samples to suppress aliasing.
  const out = new Float32Array(frames);
  const ratio = inputRate / AUDIO.sampleRate;
  let prev = 0;
  for (let i = 0; i < frames; i++) {
    const position = Math.min(inputs[0].length - 1, i * ratio);
    const from = Math.floor(prev);
    const to = Math.max(from, Math.floor(position));
    let sum = 0;
    let count = 0;
    for (let s = from; s <= to; s++) {
      for (let c = 0; c < channels; c++) sum += inputs[c][s] || 0;
      count += channels;
    }
    if (count === 0) {
      const idx = Math.min(inputs[0].length - 1, Math.round(position));
      for (let c = 0; c < channels; c++) sum += inputs[c][idx] || 0;
      count = channels;
    }
    out[i] = count ? sum / count : 0;
    prev = position;
  }
  return { audioData: out, duration };
}

/**
 * Finds a low-energy cut near the end of the target window so words are not
 * split in half. Falls back to the hard boundary when no pause is found.
 */
function findNaturalCut(audioData, offset, targetEnd, minEnd) {
  const searchStart = Math.max(minEnd, targetEnd - Math.round(1.5 * AUDIO.sampleRate));
  const frame = Math.max(1, Math.round(0.05 * AUDIO.sampleRate));
  let best = targetEnd;
  let bestRms = Infinity;
  for (let start = searchStart; start < targetEnd; start += frame) {
    const end = Math.min(start + frame, targetEnd);
    let sum = 0;
    for (let i = start; i < end; i++) sum += audioData[i] * audioData[i];
    const rms = end > start ? Math.sqrt(sum / (end - start)) : 0;
    if (rms < bestRms) {
      bestRms = rms;
      best = start;
    }
  }
  return bestRms <= AUDIO.liveSilenceRms ? best : targetEnd;
}

/**
 * Splits PCM into chunks, preferring a quiet point near each boundary.
 * Chunks do not overlap: overlapping windows duplicate speech at the seams.
 */
export function splitAudioChunks(audioData, chunkDurationSec = AUDIO.fileChunkSec) {
  const chunkSize = Math.max(1, Math.round(chunkDurationSec * AUDIO.sampleRate));
  const minSize = Math.round(Math.min(20, chunkDurationSec * 0.66) * AUDIO.sampleRate);
  const chunks = [];
  let offset = 0;
  while (offset < audioData.length) {
    const hardEnd = Math.min(offset + chunkSize, audioData.length);
    const end =
      hardEnd >= audioData.length
        ? hardEnd
        : findNaturalCut(audioData, offset, hardEnd, offset + minSize);
    chunks.push({
      data: audioData.subarray(offset, end),
      start: offset / AUDIO.sampleRate,
      duration: (end - offset) / AUDIO.sampleRate,
    });
    offset = end;
  }
  return chunks;
}

/** Validates an uploaded file before decoding it. */
export function validateAudioFile(file) {
  if (!file) return { valid: false, error: 'no-file' };
  if (file.size > AUDIO.maxUploadBytes) {
    return { valid: false, error: 'too-large', size: file.size };
  }
  if (file.size === 0) return { valid: false, error: 'empty' };
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  const allowed = ACCEPTED_EXTENSIONS.split(',').map((value) => value.slice(1));
  const looksAudio = type.startsWith('audio/') || type === 'video/mp4' || type === 'video/webm';
  const generic = !type || type === 'application/octet-stream';
  if (!allowed.includes(ext) && !looksAudio && !generic) {
    return { valid: false, error: 'unsupported' };
  }
  return { valid: true };
}

/** Human-readable list of accepted extensions, used by the picker and hint. */
export const ACCEPTED_EXTENSIONS =
  '.mp3,.wav,.m4a,.webm,.ogg,.flac,.opus,.aac,.mp4,.3gp,.amr,.wma';
