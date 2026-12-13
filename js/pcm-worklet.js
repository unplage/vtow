/**
 * AudioWorklet processor that captures microphone PCM and resamples it to
 * the 16 kHz mono format Whisper expects.
 *
 * Running the capture in the audio thread means the main thread never has to
 * decode a growing WebM blob, which is what made the previous live
 * transcription scale quadratically with recording length.
 *
 * Resampling is linear interpolation preceded by a second-order low-pass, so
 * downsampling from 48 kHz does not alias speech energy back into the band
 * Whisper cares about.
 */

class VtoWPcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.ratio = sampleRate / this.targetRate;
    // Absolute input/output positions: process() is called with small blocks,
    // so the phase must survive across calls instead of restarting at i = 0.
    this.inIndex = 0;
    this.nextOut = 0;
    this.prev = 0;

    // Biquad low-pass state
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
    this.b0 = 0;
    this.b1 = 0;
    this.b2 = 0;
    this.a1 = 0;
    this.a2 = 0;
    this.setupFilter();

    this.out = new Float32Array(2048);
    this.outLen = 0;

    // The main thread asks for a flush before tearing down the graph so the
    // final few milliseconds are not lost.
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.type === 'flush') {
        this.flush();
        this.port.postMessage({ type: 'flushed', id: data.id });
      }
    };
  }

  setupFilter() {
    const q = 0.707; // Butterworth
    const cutoff = Math.min(0.45 * this.targetRate, 0.45 * sampleRate);
    const w0 = (2 * Math.PI * cutoff) / sampleRate;
    const cosw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const b0 = (1 - cosw) / 2;
    const b1 = 1 - cosw;
    const b2 = (1 - cosw) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cosw;
    const a2 = 1 - alpha;
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
  }

  filter(x) {
    const y =
      this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch = input[0];
    if (!ch || ch.length === 0) return true;

    for (let i = 0; i < ch.length; i++) {
      const x = this.filter(ch[i]);
      const position = this.inIndex + i;

      while (this.nextOut <= position) {
        const t = Math.max(0, Math.min(1, this.nextOut - (position - 1)));
        const s = this.prev * (1 - t) + x * t;
        if (this.outLen >= this.out.length) {
          this.flush();
        }
        this.out[this.outLen++] = s;
        this.nextOut += this.ratio;
      }

      this.prev = x;
    }

    this.inIndex += ch.length;
    if (this.outLen >= this.out.length) this.flush();
    return true;
  }

  flush() {
    if (this.outLen === 0) return;
    const chunk = this.out.slice(0, this.outLen);
    this.port.postMessage(chunk, [chunk.buffer]);
    this.outLen = 0;
  }
}

registerProcessor('vtow-pcm-capture', VtoWPcmCapture);
