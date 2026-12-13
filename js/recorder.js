/**
 * Microphone capture.
 *
 * Two consumers run off the same MediaStream:
 *   - an AudioWorklet that produces 16 kHz mono PCM for transcription
 *     (incremental, O(n) over the length of the recording);
 *   - a MediaRecorder that produces a compact WebM/Opus file for storage and
 *     playback. Compressed chunks are handed to `onChunk` immediately so the
 *     caller can persist them while recording.
 */
import { AUDIO } from './config.js';

/** Best supported compressed MIME type for the recording archive. */
export function preferredRecordingMimeType() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

export class Recorder {
  constructor() {
    this.stream = null;
    this.mediaRecorder = null;
    this.audioContext = null;
    this.source = null;
    this.workletNode = null;
    this.analyser = null;

    this.isRecording = false;
    this.isPaused = false;
    this.startedAt = 0;
    this.pausedMs = 0;
    this.pausedAt = 0;

    /** Total 16 kHz samples captured (excluding paused time). */
    this.sampleCount = 0;

    this.onAudio = null;
    this.onChunk = null;
    this.onStop = null;
    this.onError = null;
    this.onAnalyser = null;

    this._chunks = [];
    this._stopHandled = false;
    this._stopPromise = null;
    this._stopResolve = null;
    this._stopTimer = null;
    this._flushResolve = null;
    this._flushId = 0;
    this._error = null;
    this._result = null;
    this._analyserTimer = null;
  }

  get supported() {
    return !!(
      navigator.mediaDevices &&
      navigator.mediaDevices.getUserMedia &&
      window.AudioContext &&
      window.MediaRecorder
    );
  }

  async start() {
    if (!this.supported) throw new Error('unsupported');

    this._stopHandled = false;
    this._stopPromise = null;
    this._stopResolve = null;
    this._stopTimer = null;
    this._flushResolve = null;
    this._error = null;
    this._result = null;
    this._chunks = [];
    this.sampleCount = 0;
    this.pausedMs = 0;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      throw new Error(err && err.name === 'NotAllowedError' ? 'permission-denied' : err.message);
    }

    this.startedAt = performance.now();

    // Ask for 16 kHz directly; browsers that cannot honour it are resampled
    // by the worklet.
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    try {
      this.audioContext = new AudioCtx({ sampleRate: AUDIO.sampleRate, latencyHint: 'interactive' });
    } catch {
      this.audioContext = new AudioCtx();
    }
    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume().catch(() => {});
    }

    this.source = this.audioContext.createMediaStreamSource(this.stream);

    // Level meter (cheap, independent of the capture path).
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 64;
    this.source.connect(this.analyser);
    this._startAnalyserLoop();

    // PCM capture for transcription.
    try {
      await this.audioContext.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
      this.workletNode = new AudioWorkletNode(this.audioContext, 'vtow-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: { targetRate: AUDIO.sampleRate },
      });
      this.workletNode.port.onmessage = (e) => {
        const data = e.data;
        if (data && data.type === 'flushed') {
          if (this._flushResolve) this._flushResolve();
          return;
        }
        if (!data || !data.length) return;
        this.sampleCount += data.length;
        if (this.onAudio) this.onAudio(data);
      };
      this.source.connect(this.workletNode);
      // The worklet produces no audible output; keep it alive in the graph.
      const mute = this.audioContext.createGain();
      mute.gain.value = 0;
      this.workletNode.connect(mute);
      mute.connect(this.audioContext.destination);
    } catch (err) {
      console.error('AudioWorklet capture failed:', err);
      this._cleanup();
      throw new Error('audio-worklet-failed');
    }

    // Compressed copy for storage / playback.
    try {
      this._startMediaRecorder();
    } catch (err) {
      console.error('MediaRecorder failed:', err);
      this._cleanup();
      throw new Error('recorder-failed');
    }

    this.isRecording = true;
    this.isPaused = false;
  }

  _startMediaRecorder() {
    const mimeType = preferredRecordingMimeType();
    const options = {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: AUDIO.recordingBitsPerSecond,
    };
    try {
      this.mediaRecorder = new MediaRecorder(this.stream, options);
    } catch {
      this.mediaRecorder = new MediaRecorder(this.stream);
    }
    this.mediaRecorder.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return;
      this._chunks.push(e.data);
      if (!this.onChunk) return;
      try {
        const pending = this.onChunk(e.data);
        if (pending && typeof pending.catch === 'function') {
          pending.catch((err) => console.warn('保存录音分块失败:', err));
        }
      } catch (err) {
        console.warn('保存录音分块失败:', err);
      }
    };
    this.mediaRecorder.onstart = () => {
      this._error = null;
    };
    this.mediaRecorder.onstop = () => {
      this._resolveStopWait();
      this._handleStop();
    };
    this.mediaRecorder.onerror = (event) => {
      this._error = (event && event.error) || new Error('recorder-failed');
      this._resolveStopWait();
      if (this.onError) this.onError(this._error);
      this._handleStop();
    };
    this.mediaRecorder.start(1000);
  }

  _startAnalyserLoop() {
    this._analyserTimer = setInterval(() => {
      if (!this.analyser || !this.onAnalyser) return;
      const data = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(data);
      this.onAnalyser(data);
    }, 100);
  }

  pause() {
    if (!this.mediaRecorder || this.mediaRecorder.state !== 'recording') return;
    this.mediaRecorder.pause();
    if (this.audioContext && this.audioContext.state === 'running') {
      this.audioContext.suspend().catch(() => {});
    }
    this.pausedAt = performance.now();
    this.isPaused = true;
  }

  resume() {
    if (!this.mediaRecorder || this.mediaRecorder.state !== 'paused') return;
    this.mediaRecorder.resume();
    if (this.audioContext && this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    this.pausedMs += performance.now() - this.pausedAt;
    this.isPaused = false;
  }

  /** Stops capture, flushes the worklet and resolves the final audio blob. */
  stop() {
    if (this._stopHandled) return Promise.resolve(this._result);
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = this._stopInternal();
    return this._stopPromise;
  }

  async _stopInternal() {
    await this._flushWorklet();
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      await new Promise((resolve) => {
        this._stopResolve = resolve;
        this._stopTimer = setTimeout(() => this._resolveStopWait(), 3000);
        try {
          this.mediaRecorder.stop();
        } catch {
          this._resolveStopWait();
        }
      });
    }
    return this._handleStop();
  }

  _resolveStopWait() {
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
    if (!this._stopResolve) return;
    const resolve = this._stopResolve;
    this._stopResolve = null;
    resolve();
  }

  _flushWorklet() {
    if (!this.workletNode || !this.audioContext || this.audioContext.state === 'closed') {
      return Promise.resolve();
    }
    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    const id = ++this._flushId;
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (this._flushResolve !== done) return;
        this._flushResolve = null;
        if (timer) clearTimeout(timer);
        resolve();
      };
      this._flushResolve = done;
      timer = setTimeout(done, 400);
      try {
        this.workletNode.port.postMessage({ type: 'flush', id });
      } catch {
        done();
      }
    });
  }

  _handleStop() {
    if (this._stopHandled) return this._result;
    this._stopHandled = true;

    const type = this.mediaRecorder && this.mediaRecorder.mimeType
      ? this.mediaRecorder.mimeType
      : 'audio/webm';
    const blob = this._chunks.length ? new Blob(this._chunks, { type }) : null;
    const error = this._error;
    this._result = { blob, error };
    this._chunks = [];

    this._cleanup();
    if (this.onStop) this.onStop(blob, error);
    return this._result;
  }

  _cleanup() {
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
    if (this._analyserTimer) {
      clearInterval(this._analyserTimer);
      this._analyserTimer = null;
    }
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try { this.workletNode.disconnect(); } catch { /* ignore */ }
      this.workletNode = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch { /* ignore */ }
      this.source = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    if (this.mediaRecorder) {
      const recorder = this.mediaRecorder;
      recorder.ondataavailable = null;
      recorder.onstart = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* ignore */
      }
      this.mediaRecorder = null;
    }
    this.analyser = null;
    this.isRecording = false;
    this.isPaused = false;
  }

  /** Drops the retained final blob once the caller has persisted it. */
  releaseResult() {
    this._result = null;
  }

  /** Tears down a partially-started recorder without producing a result. */
  cancel() {
    const recorder = this.mediaRecorder;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstart = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* ignore */
      }
    }
    this._chunks = [];
    this._result = null;
    this._stopHandled = true;
    this._stopPromise = null;
    this._resolveStopWait();
    this._cleanup();
  }

  /** Seconds of audio captured so far (excluding paused time). */
  getElapsed() {
    if (!this.startedAt) return 0;
    const now = this.isPaused ? this.pausedAt : performance.now();
    return Math.max(0, (now - this.startedAt - this.pausedMs) / 1000);
  }

  /** Duration of the captured audio in seconds, derived from the sample count. */
  getCapturedDuration() {
    return this.sampleCount / AUDIO.sampleRate;
  }
}
