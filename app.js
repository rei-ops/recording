'use strict';

const $ = (id) => document.getElementById(id);
const recBtn = $('recBtn'), statusEl = $('status'), timeEl = $('time');
const meterFill = $('meterFill'), meterPeak = $('meterPeak'), clipLabel = $('clipLabel');
const normalizeEl = $('normalize'), gainEl = $('gain'), gainVal = $('gainVal');
const bitrateEl = $('bitrate'), stereoEl = $('stereo');
const listEl = $('list'), emptyEl = $('empty'), liveCanvas = $('live');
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
// しくみ：マイクの音そのものは MediaRecorder(スマホ標準の録音機能)で記録し、
// メーターと波形は AnalyserNode で表示だけする。停止後に音を読み直して MP3 に変換。
let ctx, stream, source, analyser, mediaRec, recChunks, startTime, timerId, rafId, wakeLock;
let recording = false, peakHold = 0, clipUntil = 0, maxSeen = 0, silenceWarned = false;
const livePeaks = [];
let timeBuf;

function pickMime() {
  const c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return c.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}

async function startRecording() {
  recBtn.disabled = true;
  statusEl.textContent = 'マイクを準備中…';
  // ボタンを押した瞬間に作らないと、Android では音の処理が止まったままになることがある
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume().catch(() => {});
  try {
    // ★ここがポイント：スマホの自動補正をすべてオフにする
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: stereoEl.checked ? { ideal: 2 } : { ideal: 1 },
      },
      video: false,
    });
  } catch (err) {
    ctx.close().catch(() => {});
    recBtn.disabled = false;
    statusEl.textContent = err && err.name === 'NotAllowedError'
      ? 'マイクが許可されていません。Chromeのアドレスバー左のアイコン →「権限」→「マイク」を「許可」にして再読み込みしてください（画面に重なるバブル等があると許可画面が使えません）'
      : 'マイクを使えませんでした（' + (err && err.name) + '）。他のアプリでマイクを使っていたら閉じてください';
    console.error(err);
    return;
  }

  showTrackInfo(stream.getAudioTracks()[0]);

  // 表示用(メーター・波形)
  source = ctx.createMediaStreamSource(stream);
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  timeBuf = new Float32Array(analyser.fftSize);

  // 録音本体
  const mime = pickMime();
  recChunks = [];
  try {
    mediaRec = new MediaRecorder(stream, { ...(mime && { mimeType: mime }), audioBitsPerSecond: 256000 });
  } catch {
    mediaRec = new MediaRecorder(stream);
  }
  mediaRec.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
  mediaRec.start(1000);

  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}

  recording = true;
  maxSeen = 0; silenceWarned = false; livePeaks.length = 0;
  startTime = performance.now();
  recBtn.classList.add('recording');
  recBtn.setAttribute('aria-label', '録音停止');
  recBtn.disabled = false;
  statusEl.textContent = '録音中…（画面を消さずにそのままで）';
  timerId = setInterval(updateTime, 250);
  drawLive();
}

function showTrackInfo(track) {
  const s = track.getSettings ? track.getSettings() : {};
  const f = (v) => (v === false ? 'オフ✓' : v === true ? 'オン✗' : '不明');
  $('trackInfo').textContent =
    `実際の状態：自動音量調整 ${f(s.autoGainControl)} ／ ノイズ除去 ${f(s.noiseSuppression)} ／ エコー除去 ${f(s.echoCancellation)}` +
    (s.sampleRate ? ` ／ ${s.sampleRate}Hz` : '') + (s.channelCount ? ` ／ ${s.channelCount}ch` : '');
}

function updateTime() {
  const s = Math.floor((performance.now() - startTime) / 1000);
  timeEl.textContent = fmtTime(s);
}
function fmtTime(s) {
  const m = Math.floor(s / 60), r = s % 60;
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

const toPct = (v) => Math.max(0, Math.min(100, (20 * Math.log10(v || 1e-6) + 60) / 60 * 100));

function drawLive() {
  analyser.getFloatTimeDomainData(timeBuf);
  let sum = 0, pk = 0;
  for (let i = 0; i < timeBuf.length; i++) { const a = Math.abs(timeBuf[i]); sum += a * a; if (a > pk) pk = a; }
  const rms = Math.sqrt(sum / timeBuf.length);
  maxSeen = Math.max(maxSeen, pk);

  // メーター(-60dB〜0dB)
  meterFill.style.clipPath = `inset(0 ${100 - toPct(rms * 2.5)}% 0 0)`;
  peakHold = Math.max(peakHold * 0.97, pk);
  meterPeak.style.left = toPct(peakHold) + '%';
  if (pk >= 0.99) clipUntil = performance.now() + 1500;
  clipLabel.classList.toggle('on', performance.now() < clipUntil);

  // 流れる波形
  livePeaks.push(pk);
  drawWave(liveCanvas, livePeaks.slice(-Math.floor(liveCanvas.clientWidth / 3)), { scrolling: true });

  // 2秒たっても音がまったく来ていなければ知らせる
  if (!silenceWarned && performance.now() - startTime > 2500 && maxSeen < 0.0005) {
    silenceWarned = true;
    statusEl.textContent = '⚠ マイクの音が届いていません。通話中（電話・LINE通話など）は録音できません。通話や他の録音アプリを終了してください';
  }
  if (recording) rafId = requestAnimationFrame(drawLive);
}

// 波形を描く(peaks は 0〜1 の配列)
function drawWave(canvas, peaks, { scrolling = false, progress = -1 } = {}) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const mid = h / 2;
  g.fillStyle = '#2e2a3a';
  g.fillRect(0, mid - 0.5, w, 1);
  if (!peaks.length) return;
  const step = scrolling ? 3 : w / peaks.length;
  const bar = Math.max(1, step * 0.65);
  const x0 = scrolling ? w - peaks.length * step : 0;
  for (let i = 0; i < peaks.length; i++) {
    const v = Math.sqrt(Math.min(1, peaks[i])); // 小さい音も見えるように
    const bh = Math.max(1, v * (h - 4));
    const x = x0 + i * step;
    g.fillStyle = peaks[i] >= 0.99 ? '#ff3d6e'
      : progress >= 0 ? (i / peaks.length <= progress ? '#ff3d6e' : '#6b6480')
      : '#3ddc97';
    g.fillRect(x, mid - bh / 2, bar, bh);
  }
}

async function stopRecording() {
  recBtn.disabled = true;
  recording = false;
  clearInterval(timerId);
  cancelAnimationFrame(rafId);

  const stopped = new Promise((r) => { mediaRec.onstop = r; });
  try { mediaRec.stop(); } catch {}
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  try { source.disconnect(); } catch {}
  try { await wakeLock?.release(); } catch {}
  wakeLock = null;
  recBtn.classList.remove('recording');
  recBtn.setAttribute('aria-label', '録音開始');
  meterFill.style.clipPath = 'inset(0 100% 0 0)';
  meterPeak.style.left = '0%';
  clipLabel.classList.remove('on');

  try {
    const raw = new Blob(recChunks, { type: mediaRec.mimeType || 'audio/webm' });
    recChunks = null;
    if (raw.size < 1000) throw new Error('録音データが空でした');
    overlay.hidden = false;
    overlayText.textContent = '録音を読み込み中…';
    progressFill.style.width = '0%';
    const audio = await ctx.decodeAudioData(await raw.arrayBuffer());
    ctx.close().catch(() => {});
    if (audio.duration < 0.5) throw new Error('録音が短すぎました');
    const nCh = stereoEl.checked && audio.numberOfChannels >= 2 ? 2 : 1;
    const channels = [];
    for (let c = 0; c < nCh; c++) channels.push(audio.getChannelData(c).slice());

    const { blob, peaks, silent } = await encode(channels, audio.sampleRate);
    const now = new Date();
    const rec = {
      id: now.getTime(),
      name: defaultName(now),
      date: now.toISOString(),
      duration: audio.duration,
      size: blob.size,
      peaks,
      blob,
    };
    await putRec(rec);
    statusEl.textContent = silent
      ? '⚠ 保存しましたが、ほぼ無音でした。通話中ではなかったか、マイクの穴をふさいでいないか確認してください'
      : '保存しました！下の一覧から「保存」でスマホに書き出せます';
    await renderList();
  } catch (err) {
    console.error(err);
    overlay.hidden = true;
    statusEl.textContent = '保存できませんでした: ' + err.message;
  } finally {
    recBtn.disabled = false;
    timeEl.textContent = '00:00';
    livePeaks.length = 0;
    drawWave(liveCanvas, []);
  }
}

function encode(channels, sampleRate) {
  return new Promise((resolve, reject) => {
    overlay.hidden = false;
    overlayText.textContent = 'MP3に変換中…';
    progressFill.style.width = '0%';
    const w = new Worker('encoder-worker.js');
    w.onmessage = (e) => {
      if (e.data.progress != null) progressFill.style.width = (e.data.progress * 100) + '%';
      if (e.data.done) { overlay.hidden = true; w.terminate(); resolve(e.data); }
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
      ${r.peaks ? '<canvas class="wave" aria-label="波形（タップで再生位置を移動）"></canvas>' : ''}
      <audio controls preload="metadata" src="${url}"></audio>
      <div class="actions">
        <button class="primary" data-act="save">保存</button>
        <button data-act="rename">名前変更</button>
        <button class="danger" data-act="del" aria-label="削除">削除</button>
      </div>`;
    li.querySelector('.item-name').textContent = r.name + '.mp3';
    const cv = li.querySelector('canvas.wave');
    if (cv) {
      const au = li.querySelector('audio');
      const peaks = Array.from(r.peaks);
      const draw = () => drawWave(cv, peaks, { progress: au.duration ? au.currentTime / au.duration : 0 });
      au.addEventListener('timeupdate', draw);
      au.addEventListener('seeked', draw);
      cv.addEventListener('click', (e) => {
        const rect = cv.getBoundingClientRect();
        const t = ((e.clientX - rect.left) / rect.width) * (au.duration || r.duration);
        au.currentTime = Math.max(0, t);
        if (au.paused) au.play().catch(() => {});
      });
      requestAnimationFrame(draw);
      window.addEventListener('resize', draw);
    }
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
