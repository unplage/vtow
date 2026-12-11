/**
 * Microphone capture.
 *
 * Two consumers run off the same MediaStream:
 *   - an AudioWorklet that produces 16 kHz mono PCM for transcription
 *     (incremental, O(n) over the length of the recording);
 *   - a MediaRecorder that produces a compact WebM/Opus file for storage and
 *     playback.
 */
import { AUDIO } from './config.js';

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
    this.onStop = null;
    this.onAnalyser = null;

    this._chunks = [];
    this._stopHandled = false;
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
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';
    try {
      this.mediaRecorder = mimeType
        ? new MediaRecorder(this.stream, { mimeType })
        : new MediaRecorder(this.stream);
    } catch {
      this.mediaRecorder = new MediaRecorder(this.stream);
    }
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this._chunks.push(e.data);
    };
    this.mediaRecorder.onstop = () => this._handleStop();
    this.mediaRecorder.onerror = () => this._handleStop();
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

  stop() {
    if (this._stopHandled) return;
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        this.mediaRecorder.stop();
        return;
      } catch {
        /* fall through */
      }
    }
    this._handleStop();
  }

  _handleStop() {
    if (this._stopHandled) return;
    this._stopHandled = true;

    const type = this.mediaRecorder && this.mediaRecorder.mimeType
      ? this.mediaRecorder.mimeType
      : 'audio/webm';
    const blob = this._chunks.length ? new Blob(this._chunks, { type }) : null;

    this._cleanup();
    if (this.onStop) this.onStop(blob);
  }

  _cleanup() {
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
    this.analyser = null;
    this.mediaRecorder = null;
    this.isRecording = false;
    this.isPaused = false;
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
