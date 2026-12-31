/* 録音データ(Float32)を音量調整してMP3にするワーカー */
importScripts('vendor/WasmMediaEncoder.min.js');

const TARGET = 0.89; // 約 -1dBFS
const MAX_AUTO_GAIN = 30;

// ほぼ最大の値(上位0.02%を除いた値)を基準にする。拍手などの一瞬の大きな音に引っ張られないため
function referencePeak(channels) {
  const BINS = 4096;
  const hist = new Uint32Array(BINS);
  let total = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      let v = Math.abs(ch[i]);
      if (v > 1) v = 1;
      hist[Math.min(BINS - 1, (v * BINS) | 0)]++;
    }
    total += ch.length;
  }
  const skip = Math.floor(total * 0.0002);
  let acc = 0;
  for (let b = BINS - 1; b >= 0; b--) {
    acc += hist[b];
    if (acc > skip) return (b + 1) / BINS;
  }
  return 1;
}

// 0.89を超えた部分は滑らかに丸める(音割れ防止のソフトリミッター)
function softLimit(x) {
  const a = Math.abs(x);
  if (a <= TARGET) return x;
  const head = 1 - TARGET;
  const y = TARGET + head * Math.tanh((a - TARGET) / head);
  return x < 0 ? -y : y;
}

self.onmessage = (e) => {
  convert(e.data).catch((err) => self.postMessage({ error: err.message || String(err) }));
};

async function convert({ channels, sampleRate, bitrate, normalize, manualGain }) {
  let gain = manualGain;
  if (normalize) {
    const ref = referencePeak(channels);
    gain = ref > 0 ? Math.min(MAX_AUTO_GAIN, TARGET / ref) : 1;
  }

  const numCh = channels.length;
  const len = channels[0].length;
  // LAME を WebAssembly で動かす(JavaScript 版より約4倍速い)
  const res = await fetch('vendor/mp3.wasm');
  if (!res.ok) throw new Error('変換用の部品を読み込めませんでした');
  const enc = await WasmMediaEncoder.createEncoder('audio/mpeg', await res.arrayBuffer());
  enc.configure({ sampleRate, channels: numCh, bitrate });
  const BLOCK = 1152 * 40;
  const parts = [];
  let lastReport = 0;

  for (let i = 0; i < len; i += BLOCK) {
    const block = channels.map((ch) => {
      const b = ch.slice(i, i + BLOCK);
      for (let j = 0; j < b.length; j++) b[j] = softLimit(b[j] * gain);
      return b;
    });
    const out = enc.encode(block);
    if (out.length) parts.push(out.slice()); // 部品側のメモリは使い回されるのでコピーする
    const p = i / len;
    if (p - lastReport > 0.02) { lastReport = p; self.postMessage({ progress: p }); }
  }
  const end = enc.finalize();
  if (end.length) parts.push(end.slice());

  // 一覧に表示する波形(調整後の音量で300本)
  const N = 300, per = Math.max(1, Math.floor(len / N));
  const peaks = new Float32Array(Math.min(N, Math.ceil(len / per)));
  let rawMax = 0;
  for (let k = 0; k < peaks.length; k++) {
    let m = 0;
    const s0 = k * per, s1 = Math.min(len, s0 + per);
    for (const ch of channels) for (let i = s0; i < s1; i++) { const a = Math.abs(ch[i]); if (a > m) m = a; }
    rawMax = Math.max(rawMax, m);
    peaks[k] = Math.abs(softLimit(m * gain));
  }

  const blob = new Blob(parts, { type: 'audio/mpeg' });
  self.postMessage({ done: true, blob, gain, peaks, silent: rawMax < 0.001 });
}
