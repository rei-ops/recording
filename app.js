'use strict';

const $ = (id) => document.getElementById(id);
const recBtn = $('recBtn'), recText = $('recText'), statusEl = $('status'), timeEl = $('time');
const meterCanvas = $('meter'), clipLabel = $('clipLabel'), lamp = $('lamp');
const stateEl = $('state'), panelMode = $('panelMode');
const normalizeEl = $('normalize'), gainEl = $('gain'), gainVal = $('gainVal');
const bitrateEl = $('bitrate'), stereoEl = $('stereo');
const listEl = $('list'), emptyEl = $('empty'), liveCanvas = $('live'), countEl = $('count');
const overlay = $('overlay'), overlayText = $('overlayText'), progressFill = $('progressFill');

const RED = '#e4251b', LED_OFF = '#241d1c', LED_ON = '#f1ede6', INK = '#111111', MUTE = '#b3ada3';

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
  updateSettingsUI();
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    normalize: normalizeEl.checked, gain: gainEl.value,
    bitrate: bitrateEl.value, stereo: stereoEl.checked,
  }));
}
function updateSettingsUI() {
  gainVal.textContent = gainEl.value + '%';
  gainEl.closest('.row').style.display = normalizeEl.checked ? 'none' : '';
  $('stFmt').textContent = 'MP3/' + bitrateEl.value;
}
[normalizeEl, gainEl, bitrateEl, stereoEl].forEach((el) =>
  el.addEventListener('input', () => { updateSettingsUI(); saveSettings(); }));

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

/* ---------- キャンバス共通 ---------- */
function prep(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

// 録音中：LEDの点で描く波形(中央から上下に点灯)
const DOT = 5; // 点の間隔(px)
function drawLedWave(canvas, peaks) {
  const { g, w, h } = prep(canvas);
  const cols = Math.floor(w / DOT), rows = Math.floor(h / DOT) | 1; // 奇数段
  const half = (rows - 1) / 2, ox = (w - cols * DOT) / 2 + DOT / 2, oy = (h - rows * DOT) / 2 + DOT / 2;
  const data = peaks.slice(-cols);
  const start = cols - data.length;
  for (let c = 0; c < cols; c++) {
    const p = c >= start ? data[c - start] : 0;
    const lit = Math.round(Math.sqrt(Math.min(1, p)) * half); // 小さい音も見えるように
    for (let r = 0; r < rows; r++) {
      const d = Math.abs(r - half);
      const on = c >= start && d <= lit;
      g.fillStyle = !on ? LED_OFF : (p >= 0.99 || d >= half - 0.5 ? RED : LED_ON);
      g.beginPath();
      g.arc(ox + c * DOT, oy + r * DOT, on ? 1.6 : 1.1, 0, Math.PI * 2);
      g.fill();
    }
  }
}

// レベルメーター：-60〜0dB を 40個のLEDで
function drawMeter(level, peakLevel) {
  const { g, w, h } = prep(meterCanvas);
  const N = 40, gap = 2, sw = (w - gap * (N - 1)) / N;
  const toN = (v) => Math.round(Math.max(0, Math.min(1, (20 * Math.log10(v || 1e-6) + 60) / 60)) * N);
  const on = toN(level), pk = toN(peakLevel);
  for (let i = 0; i < N; i++) {
    const hot = i >= N * 0.9;
    g.fillStyle = i < on ? (hot ? RED : LED_ON) : i === pk - 1 ? RED : LED_OFF;
    g.fillRect(i * (sw + gap), 0, sw, h);
  }
}

// 一覧：細い線の波形(再生済みは赤)
function drawLineWave(canvas, peaks, progress) {
  const { g, w, h } = prep(canvas);
  const mid = h / 2, n = peaks.length, step = w / n;
  g.fillStyle = INK; g.fillRect(0, mid - 0.5, w, 1);
  for (let i = 0; i < n; i++) {
    const bh = Math.max(1, Math.sqrt(Math.min(1, peaks[i])) * (h - 2));
    g.fillStyle = i / n < progress ? RED : (progress > 0 ? MUTE : INK);
    g.fillRect(i * step, mid - bh / 2, Math.max(1, step * 0.5), bh);
  }
  if (progress > 0) { g.fillStyle = RED; g.fillRect(Math.min(w - 2, progress * w), 0, 2, h); }
}

/* ---------- 録音 ---------- */
// しくみ：マイクの音そのものは MediaRecorder(スマホ標準の録音機能)で記録し、
// メーターと波形は AnalyserNode で表示だけする。停止後に音を読み直して MP3 に変換。
let ctx, stream, source, analyser, mediaRec, recChunks, startTime, timerId, rafId, wakeLock;
let recording = false, peakHold = 0, clipUntil = 0, maxSeen = 0, silenceWarned = false;
let livePeaks = [], timeBuf, colAcc = 0, colPeak = 0;

function pickMime() {
  const c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return c.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}

function setMode(rec) {
  recBtn.classList.toggle('recording', rec);
  recBtn.setAttribute('aria-label', rec ? '録音停止' : '録音開始');
  recText.textContent = rec ? 'STOP' : 'REC';
  lamp.classList.toggle('on', rec);
  timeEl.classList.toggle('rec', rec);
  stateEl.textContent = rec ? '● ON AIR' : 'STBY';
  stateEl.classList.toggle('on', rec);
  panelMode.textContent = rec ? 'RECORDING' : 'READY';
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
  maxSeen = 0; silenceWarned = false; livePeaks = []; colAcc = 0; colPeak = 0;
  startTime = performance.now();
  setMode(true);
  recBtn.disabled = false;
  statusEl.textContent = '録音中…画面を消さずにそのままで';
  timerId = setInterval(updateTime, 250);
  drawLive();
}

function showTrackInfo(track) {
  const s = track.getSettings ? track.getSettings() : {};
  const put = (id, v) => {
    const el = $(id);
    el.textContent = v === false ? 'OFF' : v === true ? 'ON' : '—';
    el.className = 'dot ' + (v === false ? 'ok' : v === true ? 'ng' : '');
  };
  put('stAgc', s.autoGainControl);
  put('stNs', s.noiseSuppression);
  put('stEc', s.echoCancellation);
  $('panelSpec').textContent = (s.sampleRate ? Math.round(s.sampleRate / 1000) + 'K / ' : '') + ((s.channelCount || 1) >= 2 && stereoEl.checked ? 'STEREO' : 'MONO');
  const anyOn = [s.autoGainControl, s.noiseSuppression, s.echoCancellation].includes(true);
  $('trackInfo').textContent = anyOn
    ? 'このスマホでは一部の補正をオフにできませんでした（赤い項目）'
    : 'スマホの補正はオフになっています' + (s.sampleRate ? `（${s.sampleRate}Hz / ${s.channelCount || 1}ch）` : '');
}

function updateTime() {
  const s = Math.floor((performance.now() - startTime) / 1000);
  timeEl.textContent = fmtTime(s);
}
function fmtTime(s) {
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

function drawLive() {
  analyser.getFloatTimeDomainData(timeBuf);
  let sum = 0, pk = 0;
  for (let i = 0; i < timeBuf.length; i++) { const a = Math.abs(timeBuf[i]); sum += a * a; if (a > pk) pk = a; }
  const rms = Math.sqrt(sum / timeBuf.length);
  maxSeen = Math.max(maxSeen, pk);

  peakHold = Math.max(peakHold * 0.97, pk);
  drawMeter(rms * 2.5, peakHold);
  if (pk >= 0.99) clipUntil = performance.now() + 1500;
  clipLabel.classList.toggle('on', performance.now() < clipUntil);

  // 4フレームで1列ぶん進める(点が流れる速さ)
  colPeak = Math.max(colPeak, pk);
  if (++colAcc >= 4) { livePeaks.push(colPeak); colAcc = 0; colPeak = 0; if (livePeaks.length > 400) livePeaks.shift(); }
  drawLedWave(liveCanvas, livePeaks);

  // 2秒たっても音がまったく来ていなければ知らせる
  if (!silenceWarned && performance.now() - startTime > 2500 && maxSeen < 0.0005) {
    silenceWarned = true;
    statusEl.textContent = '⚠ マイクの音が届いていません。通話中（電話・LINE通話など）は録音できません。通話や他の録音アプリを終了してください';
  }
  if (recording) rafId = requestAnimationFrame(drawLive);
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
  setMode(false);
  drawMeter(0, 0);
  clipLabel.classList.remove('on');

  try {
    const raw = new Blob(recChunks, { type: mediaRec.mimeType || 'audio/webm' });
    recChunks = null;
    if (raw.size < 1000) throw new Error('録音データが空でした');
    overlay.hidden = false;
    overlayText.textContent = 'LOADING…';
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
      bitrate: Number(bitrateEl.value),
      peaks,
      blob,
    };
    await putRec(rec);
    statusEl.textContent = silent
      ? '⚠ 保存しましたが、ほぼ無音でした。通話中ではなかったか、マイクの穴をふさいでいないか確認してください'
      : '保存しました。下のアーカイブの「保存」でスマホに書き出せます';
    await renderList();
  } catch (err) {
    console.error(err);
    overlay.hidden = true;
    statusEl.textContent = '保存できませんでした: ' + err.message;
  } finally {
    recBtn.disabled = false;
    timeEl.textContent = '00:00';
    livePeaks = [];
    drawLedWave(liveCanvas, livePeaks);
  }
}

function encode(channels, sampleRate) {
  return new Promise((resolve, reject) => {
    overlay.hidden = false;
    overlayText.textContent = 'ENCODING MP3…';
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

/* ---------- アーカイブ ---------- */
const urls = [];
let redraws = [];
let currentAudio = null;

async function renderList() {
  urls.splice(0).forEach(URL.revokeObjectURL);
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  redraws = [];
  const recs = (await allRecs()).sort((a, b) => b.id - a.id);
  listEl.innerHTML = '';
  emptyEl.hidden = recs.length > 0;
  countEl.textContent = String(recs.length).padStart(2, '0');
  recs.forEach((r, idx) => {
    const url = URL.createObjectURL(r.blob);
    urls.push(url);
    const d = new Date(r.date);
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="item-head">
        <span class="item-idx dot">${String(recs.length - idx).padStart(2, '0')}</span>
        <span class="item-name"></span>
        <span class="item-meta">${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}
          ／ ${fmtTime(r.duration)} ／ ${(r.size / 1048576).toFixed(1)}MB${r.bitrate ? ' ／ ' + r.bitrate + 'kbps' : ''}</span>
      </div>
      <div class="player">
        <button class="play" aria-label="再生"></button>
        ${r.peaks ? '<canvas class="wave" aria-label="波形（タップで再生位置を移動）"></canvas>' : '<div></div>'}
        <div class="ptime dot"><span class="cur">00:00</span><span>${fmtTime(r.duration)}</span></div>
      </div>
      <div class="actions">
        <button class="primary" data-act="save">保存</button>
        <button data-act="rename">名前変更</button>
        <button class="danger" data-act="del">削除</button>
      </div>`;
    li.querySelector('.item-name').textContent = r.name + '.mp3';

    const au = new Audio();
    au.preload = 'metadata';
    au.src = url;
    const playBtn = li.querySelector('.play');
    const cur = li.querySelector('.cur');
    const cv = li.querySelector('canvas.wave');
    const peaks = r.peaks ? Array.from(r.peaks) : null;
    const dur = () => (isFinite(au.duration) && au.duration) || r.duration;
    const draw = () => {
      cur.textContent = fmtTime(au.currentTime);
      if (cv) drawLineWave(cv, peaks, au.currentTime / dur());
    };
    redraws.push(draw);
    au.addEventListener('timeupdate', draw);
    au.addEventListener('play', () => { playBtn.classList.add('on'); playBtn.setAttribute('aria-label', '一時停止'); });
    au.addEventListener('pause', () => { playBtn.classList.remove('on'); playBtn.setAttribute('aria-label', '再生'); });
    au.addEventListener('ended', () => { au.currentTime = 0; draw(); });
    const play = () => {
      if (currentAudio && currentAudio !== au) currentAudio.pause();
      currentAudio = au;
      au.play().catch(() => {});
    };
    playBtn.onclick = () => (au.paused ? play() : au.pause());
    if (cv) cv.addEventListener('click', (e) => {
      const rect = cv.getBoundingClientRect();
      au.currentTime = Math.max(0, ((e.clientX - rect.left) / rect.width) * dur());
      draw();
      if (au.paused) play();
    });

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
  });
  requestAnimationFrame(() => redraws.forEach((f) => f()));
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
{
  const d = new Date();
  $('today').textContent = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}
loadSettings();
renderList();
const idle = () => { drawLedWave(liveCanvas, livePeaks); drawMeter(0, 0); redraws.forEach((f) => f()); };
idle();
window.addEventListener('resize', idle);
document.fonts?.ready.then(idle);
navigator.storage?.persist?.();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!navigator.mediaDevices?.getUserMedia) {
  statusEl.textContent = 'このブラウザでは録音できません（https で開いているか確認してください）';
  recBtn.disabled = true;
}
