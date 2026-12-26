// Collects microphone samples on the audio thread and posts them in blocks.
const BLOCK = 4096;
class Recorder extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.ch = o.processorOptions.channels;
    this.on = true;
    this.fresh();
    this.port.onmessage = () => { this.flush(); this.on = false; this.port.postMessage({ done: true }); };
  }
  fresh() { this.n = 0; this.data = Array.from({ length: this.ch }, () => new Float32Array(BLOCK)); }
  flush() {
    if (!this.n) return;
    const data = this.data.map((d) => d.slice(0, this.n));
    this.port.postMessage({ frame: this.first, data }, data.map((d) => d.buffer));
    this.fresh();
  }
  process([input]) {
    if (!this.on) return false;
    const len = input[0] ? input[0].length : 128;   // no signal yet: silence keeps the timing right
    if (this.n + len > BLOCK) this.flush();
    if (!this.n) this.first = currentFrame;
    for (let c = 0; c < this.ch; c++) { const src = input[c] || input[0]; if (src) this.data[c].set(src, this.n); }
    this.n += len;
    return true;
  }
}
registerProcessor('recorder', Recorder);
