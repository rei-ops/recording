// マイクの生データ(Float32)をまとめてメインスレッドへ送るだけの処理
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 4096;
    this.buffers = null;
    this.pos = 0;
    this.port.onmessage = (e) => { if (e.data === 'flush') this.flush(); };
  }
  flush() {
    if (!this.buffers || this.pos === 0) return;
    this.port.postMessage(this.buffers.map((b) => b.slice(0, this.pos)));
    this.pos = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    if (!this.buffers || this.buffers.length !== input.length) {
      this.buffers = input.map(() => new Float32Array(this.bufSize));
      this.pos = 0;
    }
    const n = input[0].length;
    for (let c = 0; c < input.length; c++) this.buffers[c].set(input[c], this.pos);
    this.pos += n;
    if (this.pos + 128 > this.bufSize) {
      this.port.postMessage(this.buffers.map((b) => b.slice(0, this.pos)));
      this.pos = 0;
    }
    return true;
  }
}
registerProcessor('recorder-processor', RecorderProcessor);
