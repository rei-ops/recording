'use strict';

const $ = (id) => document.getElementById(id);
const recBtn = $('recBtn'), statusEl = $('status'), timeEl = $('time');
const meterFill = $('meterFill'), meterPeak = $('meterPeak'), clipLabel = $('clipLabel');
const normalizeEl = $('normalize'), gainEl = $('gain'), gainVal = $('gainVal');
const bitrateEl = $('bitrate'), stereoEl = $('stereo');
const listEl = $('list'), emptyEl = $('empty');
const overlay = $('overlay'), overlayText = $('overlayText'), progressFill = $('progressFill');

const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ---------- 設定の保存 ---------- */
const SETTINGS_KEY = 'karaoke-settings';
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if ('normalize' in s) normalizeEl.checked = s.normalize;
    if ('gain' in s) gainEl.value = s.gain;
    if ('bitrate' in s) bitrateEl.value = s.bitrate;
    if ('stereo' in s) stereoEl.checked = s.stereo;
  } catch {}
  updateGainUI();
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    normalize: normalizeEl.checked, gain: gainEl.value,
    bitrate: bitrateEl.value, stereo: stereoEl.checked,
  }));
}
function updateGainUI() {
  gainVal.textContent = gainEl.value + '%';
  gainEl.closest('.row').style.display = normalizeEl.checked ? 'none' : '';
}
[normalizeEl, gainEl, bitrateEl, stereoEl].forEach((el) =>
  el.addEventListener('input', () => { updateGainUI(); saveSettings(); }));

/* ---------- IndexedDB(録音をスマホ内に保持) ---------- */
let dbp;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('karaoke-rec', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('recs', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('recs', mode);
    const req = fn(t.objectStore('recs'));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
  });
}
const putRec = (r) => tx('readwrite', (s) => s.put(r));
const delRec = (id) => tx('readwrite', (s) => s.delete(id));
const allRecs = () => tx('readonly', (s) => s.getAll());

/* ---------- 録音 ---------- */
let ctx, stream, source, node, chunks, numChannels, startTime, timerId, rafId, wakeLock;
let recording = false, peakHold = 0, clipUntil = 0;
const levelState = { rms: 0, peak: 0 };

async function startRecording() {
  recBtn.disabled = true;
  statusEl.textContent = 'マイクを準備中…';
  try {
    // ★ここがポイント：スマホの自動補正をすべてオフにする
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: stereoEl.checked ? { ideal: 2 } : 1,
        // Chrome 旧仕様向け
        googEchoCancellation: false, googAutoGainControl: false,
        googNoiseSuppression: false, googHighpassFilter: false,
      },
      video: false,
    });
  } catch (err) {
    recBtn.disabled = false;
    statusEl.textContent = err && err.name === 'NotAllowedError'
      ? 'マイクが許可されていません。Chromeのアドレスバー左のアイコン →「権限」→「マイク」を「許可」にして再読み込みしてください（画面に重なるバブル等があると許可画面が使えません）'
      : 'マイクを使えませんでした（' + (err && err.name) + '）。他のアプリでマイクを使っていたら閉じてください';
    console.error(err);
    return;
  }

  ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') await ctx.resume();
  source = ctx.createMediaStreamSource(stream);
  const trackCh = stream.getAudioTracks()[0].getSettings().channelCount || 1;
  numChannels = stereoEl.checked && trackCh >= 2 ? 2 : 1;
  chunks = Array.from({ length: numChannels }, () => []);

  const onData = (bufs) => {
    if (!recording) return;
    for (let c = 0; c < numChannels; c++) chunks[c].push(bufs[Math.min(c, bufs.length - 1)]);
    // レベルメーター用
    const b = bufs[0];
    let sum = 0, pk = 0;
    for (let i = 0; i < b.length; i++) { const a = Math.abs(b[i]); sum += a * a; if (a > pk) pk = a; }
    levelState.rms = Math.sqrt(sum / b.length);
    levelState.peak = Math.max(levelState.peak, pk);
  };

  if (ctx.audioWorklet) {
    await ctx.audioWorklet.addModule('recorder-worklet.js');
    node = new AudioWorkletNode(ctx, 'recorder-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: numChannels, channelCountMode: 'explicit', channelInterpretation: 'discrete',
    });
    node.port.onmessage = (e) => onData(e.data);
  } else {
    node = ctx.createScriptProcessor(4096, numChannels, 1);
    node.onaudioprocess = (e) => {
      const bufs = [];
      for (let c = 0; c < e.inputBuffer.numberOfChannels; c++) bufs.push(e.inputBuffer.getChannelData(c).slice());
      onData(bufs);
    };
  }
  // 出力はミュートしてつなぐ(スピーカーから音を出さない)
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute).connect(ctx.destination);

  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}

  recording = true;
  startTime = performance.now();
  recBtn.classList.add('recording');
  recBtn.setAttribute('aria-label', '録音停止');
  recBtn.disabled = false;
  statusEl.textContent = '録音中…（画面を消さずにそのままで）';
  timerId = setInterval(updateTime, 250);
  drawMeter();
}

function updateTime() {
  const s = Math.floor((performance.now() - startTime) / 1000);
  timeEl.textContent = fmtTime(s);
}
function fmtTime(s) {
  const m = Math.floor(s / 60), r = s % 60;
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

function drawMeter() {
  // dB表示(-60dB〜0dB)
  const toPct = (v) => Math.max(0, Math.min(100, (20 * Math.log10(v || 1e-6) + 60) / 60 * 100));
  meterFill.style.clipPath = `inset(0 ${100 - toPct(levelState.rms * 2.5)}% 0 0)`;
  peakHold = Math.max(peakHold * 0.97, levelState.peak);
  meterPeak.style.left = toPct(peakHold) + '%';
  if (levelState.peak >= 0.99) clipUntil = performance.now() + 1500;
  clipLabel.classList.toggle('on', performance.now() < clipUntil);
  levelState.peak = 0;
  if (recording) rafId = requestAnimationFrame(drawMeter);
}

async function stopRecording() {
  recBtn.disabled = true;
  if (node.port) {
    // ワークレットに残っているデータを回収
    node.port.postMessage('flush');
    await new Promise((r) => setTimeout(r, 150));
  }
  recording = false;
  clearInterval(timerId);
  cancelAnimationFrame(rafId);
  stream.getTracks().forEach((t) => t.stop());
  try { source.disconnect(); node.disconnect(); } catch {}
  const sampleRate = ctx.sampleRate;
  ctx.close();
  try { await wakeLock?.release(); } catch {}
  wakeLock = null;
  recBtn.classList.remove('recording');
  recBtn.setAttribute('aria-label', '録音開始');
  meterFill.style.clipPath = 'inset(0 100% 0 0)';
  meterPeak.style.left = '0%';
  clipLabel.classList.remove('on');

  const channels = chunks.map(concat);
  chunks = null;
  const len = channels[0].length;
  if (len < sampleRate * 0.5) {
    statusEl.textContent = '録音が短すぎました';
    recBtn.disabled = false;
    timeEl.textContent = '00:00';
    return;
  }

  try {
    const blob = await encode(channels, sampleRate);
    const now = new Date();
    const rec = {
      id: now.getTime(),
      name: defaultName(now),
      date: now.toISOString(),
      duration: len / sampleRate,
      size: blob.size,
      blob,
    };
    await putRec(rec);
    statusEl.textContent = '保存しました！下の一覧から「保存」でスマホに書き出せます';
    await renderList();
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'MP3への変換に失敗しました: ' + err.message;
  } finally {
    recBtn.disabled = false;
    timeEl.textContent = '00:00';
  }
}

function concat(list) {
  const total = list.reduce((n, a) => n + a.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const a of list) { out.set(a, o); o += a.length; }
  return out;
}

function encode(channels, sampleRate) {
  return new Promise((resolve, reject) => {
    overlay.hidden = false;
    overlayText.textContent = 'MP3に変換中…';
    progressFill.style.width = '0%';
    const w = new Worker('encoder-worker.js');
    w.onmessage = (e) => {
      if (e.data.progress != null) progressFill.style.width = (e.data.progress * 100) + '%';
      if (e.data.done) { overlay.hidden = true; w.terminate(); resolve(e.data.blob); }
    };
    w.onerror = (e) => { overlay.hidden = true; w.terminate(); reject(new Error(e.message)); };
    w.postMessage({
      channels, sampleRate,
      bitrate: Number(bitrateEl.value),
      normalize: normalizeEl.checked,
      manualGain: Number(gainEl.value) / 100,
    }, channels.map((c) => c.buffer));
  });
}

function defaultName(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `karaoke_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

recBtn.addEventListener('click', () => (recording ? stopRecording() : startRecording()));

/* ---------- 一覧 ---------- */
const urls = [];
async function renderList() {
  urls.splice(0).forEach(URL.revokeObjectURL);
  const recs = (await allRecs()).sort((a, b) => b.id - a.id);
  listEl.innerHTML = '';
  emptyEl.hidden = recs.length > 0;
  for (const r of recs) {
    const url = URL.createObjectURL(r.blob);
    urls.push(url);
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="item-head">
        <span class="item-name"></span>
        <span class="item-meta">${fmtTime(Math.round(r.duration))} ・ ${(r.size / 1048576).toFixed(1)}MB</span>
      </div>
      <audio controls preload="metadata" src="${url}"></audio>
      <div class="actions">
        <button class="primary" data-act="save">保存</button>
        <button data-act="rename">名前変更</button>
        <button class="danger" data-act="del" aria-label="削除">削除</button>
      </div>`;
    li.querySelector('.item-name').textContent = r.name + '.mp3';
    li.querySelector('[data-act=save]').onclick = () => saveFile(r);
    li.querySelector('[data-act=rename]').onclick = async () => {
      const n = prompt('ファイル名（曲名など）', r.name);
      if (n && n.trim()) {
        r.name = n.trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\.mp3$/i, '');
        await putRec(r);
        renderList();
      }
    };
    li.querySelector('[data-act=del]').onclick = async () => {
      if (confirm(`「${r.name}」を削除しますか？`)) { await delRec(r.id); renderList(); }
    };
    listEl.appendChild(li);
  }
}

async function saveFile(r) {
  const filename = r.name + '.mp3';
  const file = new File([r.blob], filename, { type: 'audio/mpeg' });
  // iPhoneは共有シートの「"ファイル"に保存」が確実
  if (isIOS && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(r.blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ---------- 起動 ---------- */
loadSettings();
renderList();
navigator.storage?.persist?.();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!navigator.mediaDevices?.getUserMedia) {
  statusEl.textContent = 'このブラウザでは録音できません（https で開いているか確認してください）';
  recBtn.disabled = true;
}
