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

async function resampleToMono16k(audioBuffer) {
  const duration = audioBuffer.duration;
  if (duration > AUDIO.maxDurationSec) {
    const err = new Error('audio-too-long');
    err.code = 'audio-too-long';
    throw err;
  }
  const frames = Math.max(1, Math.ceil(duration * AUDIO.sampleRate));
  const offline = new OfflineAudioContext(1, frames, AUDIO.sampleRate);
  const source = offline.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return { audioData: rendered.getChannelData(0), duration };
}

/**
 * Splits PCM into fixed-length chunks.
 *
 * Chunks do not overlap: overlapping windows duplicate speech at the seams,
 * which showed up as repeated words in exported transcripts.
 */
export function splitAudioChunks(audioData, chunkDurationSec = AUDIO.fileChunkSec) {
  const chunkSize = Math.max(1, Math.round(chunkDurationSec * AUDIO.sampleRate));
  const chunks = [];
  for (let offset = 0; offset < audioData.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, audioData.length);
    chunks.push({
      data: audioData.subarray(offset, end),
      start: offset / AUDIO.sampleRate,
      duration: (end - offset) / AUDIO.sampleRate,
    });
    if (end >= audioData.length) break;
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
  const allowed = ['mp3', 'wav', 'm4a', 'webm', 'ogg', 'flac', 'opus', 'aac', 'mp4', '3gp', 'amr', 'wma'];
  if (!allowed.includes(ext) && !file.type.startsWith('audio/')) {
    return { valid: false, error: 'unsupported' };
  }
  return { valid: true };
}

/** Human-readable list of accepted extensions, for the upload hint. */
export const ACCEPTED_EXTENSIONS = '.mp3,.wav,.m4a,.webm,.ogg,.flac,.opus,.aac';
