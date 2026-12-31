'use strict';

const VERSION = 'v10'; // 公開するたびに sw.js の CACHE と一緒に番号を上げる

const $ = (id) => document.getElementById(id);
const recBtn = $('recBtn'), recText = $('recText'), statusEl = $('status'), timeEl = $('time');
const meterCanvas = $('meter'), clipLabel = $('clipLabel'), lamp = $('lamp');
const stateEl = $('state'), panelMode = $('panelMode');
const normalizeEl = $('normalize'), gainEl = $('gain'), gainVal = $('gainVal');
const bitrateEl = $('bitrate'), stereoEl = $('stereo'), autoTrimEl = $('autoTrim');
const listEl = $('list'), emptyEl = $('empty'), liveCanvas = $('live'), countEl = $('count');
const overlay = $('overlay'), overlayText = $('overlayText'), progressFill = $('progressFill');

const RED = '#e4251b', LED_OFF = '#241d1c', LED_ON = '#f1ede6', INK = '#111111', MUTE = '#b3ada3';

const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');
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
    if ('autoTrim' in s) autoTrimEl.checked = s.autoTrim;
  } catch {}
  updateSettingsUI();
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    normalize: normalizeEl.checked, gain: gainEl.value,
    bitrate: bitrateEl.value, stereo: stereoEl.checked, autoTrim: autoTrimEl.checked,
  }));
}
function updateSettingsUI() {
  gainVal.textContent = gainEl.value + '%';
  gainEl.closest('.row').style.display = normalizeEl.checked ? 'none' : '';
  $('stFmt').textContent = 'MP3/' + bitrateEl.value;
}
[normalizeEl, gainEl, bitrateEl, stereoEl, autoTrimEl].forEach((el) =>
  el.addEventListener('input', () => { updateSettingsUI(); saveSettings(); }));

/* ---------- IndexedDB(録音をスマホ内に保持) ---------- */
function openStore(dbName, store, options) {
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(dbName, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(store, options);
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  return async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result);
      t.onerror = t.onabort = () => rej(t.error || new Error('保存領域のエラー'));
    });
  };
}
const tx = openStore('karaoke-rec', 'recs', { keyPath: 'id' });
// 録音中のデータの一時置き場(MP3 の保存が終わったら消す)
const partsTx = openStore('karaoke-parts', 'parts', { keyPath: 'key', autoIncrement: true });
const clearParts = (session) => partsTx('readwrite', (st) => {
  st.openCursor().onsuccess = (e) => {
    const c = e.target.result;
    if (!c) return;
    if (c.value.session === session) c.delete();
    c.continue();
  };
});
const putRec = (r) => tx('readwrite', (s) => s.put(r));
const delRec = (id) => tx('readwrite', (s) => s.delete(id));
const allRecs = () => tx('readonly', (s) => s.getAll());

// 「保存済み」の印。曲のデータを書き直さずに済むよう、番号だけを別に覚える
const SAVED_KEY = 'karaoke-saved';
const savedIds = () => { try { return new Set(JSON.parse(localStorage.getItem(SAVED_KEY))); } catch { return new Set(); } };
const isSaved = (r, ids = savedIds()) => r.exported === true || ids.has(r.id);
function setSaved(recs, on) {
  const ids = savedIds();
  for (const r of recs) if (on) ids.add(r.id); else ids.delete(r.id);
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify([...ids]));
  } catch (e) {
    console.error(e);
    setStatus('「保存済み」の印を記録できませんでした。スマホの空き容量を確認してください', true);
  }
}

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
const SAMPLE_RATE = 48000; // MP3 が対応する値に固定(96kHz などの機器でも変換できるように)
const LONG_REC_SEC = 15 * 60;
let ctx, stream, source, analyser, mediaRec, session, startTime, timerId, rafId, wakeLock, releaseLock, lockDone;
let recording = false, busy = false, peakHold = 0, clipUntil = 0, maxSeen = 0;
let silenceWarned = false, longWarned = false, clipCols = 0, totalCols = 0;
let livePeaks = [], timeBuf, colAcc = 0, colPeak = 0, lastFrame = 0;

function setStatus(msg, warn = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('warn', warn);
}

function pickMime() {
  const c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return c.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}

function setMode(rec) {
  document.body.classList.toggle('is-recording', rec);
  recBtn.classList.toggle('recording', rec);
  recBtn.setAttribute('aria-label', rec ? '録音停止' : '録音開始');
  recText.textContent = rec ? 'STOP' : 'REC';
  lamp.classList.toggle('on', rec);
  timeEl.classList.toggle('rec', rec);
  stateEl.textContent = rec ? '● ON AIR' : 'STBY';
  stateEl.classList.toggle('on', rec);
  panelMode.textContent = rec ? 'RECORDING' : 'READY';
}

async function keepScreenOn() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  if (!recording) letScreenOff();
}
function letScreenOff() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

// 別のタブが、録音中のデータを「途中で終わった録音」と間違えないための目印
function holdLock() {
  lockDone = navigator.locks?.request('karaoke-recording', () => new Promise((r) => { releaseLock = r; })).catch(() => {});
}

function cleanupAudio() {
  clearInterval(timerId);
  cancelAnimationFrame(rafId);
  stream?.getTracks().forEach((t) => t.stop());
  try { source?.disconnect(); } catch {}
  ctx?.close().catch(() => {});
  stream = source = ctx = null;
  letScreenOff();
}

async function startRecording() {
  if (busy || recording) return;
  busy = true;
  recBtn.disabled = true;
  currentAudio?.pause(); // 再生中の音が録音に入らないように
  setStatus('マイクを準備中…');
  try {
    // ボタンを押した瞬間に作らないと、Android では音の処理が止まったままになることがある
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume().catch(() => {});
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
    const track = stream.getAudioTracks()[0];
    showTrackInfo(track);
    track.addEventListener('mute', () => {
      if (recording) setStatus('⚠ マイクが一時的に止められています。電話や他のアプリを確認してください', true);
    });
    track.addEventListener('unmute', () => {
      if (recording) setStatus('録音中…アプリを開いたままにしてください');
    });

    // 表示用(メーター・波形)
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    timeBuf = new Float32Array(analyser.fftSize);

    // 録音本体。1秒ごとにスマホ内へ書き込むので、途中でアプリが落ちても復元できる
    const mime = pickMime();
    try {
      mediaRec = new MediaRecorder(stream, { ...(mime && { mimeType: mime }), audioBitsPerSecond: 256000 });
    } catch {
      mediaRec = new MediaRecorder(stream);
    }
    const s = session = { id: Date.now(), type: mediaRec.mimeType || mime, stereo: stereoEl.checked, chunks: [], writes: [] };
    mediaRec.ondataavailable = (e) => {
      if (!e.data?.size) return;
      s.chunks.push(e.data);
      s.writes.push(partsTx('readwrite', (st) => st.add({ session: s.id, type: s.type, stereo: s.stereo, blob: e.data })).catch(() => {}));
    };
    // 停止ボタンでも、着信などでマイクが切れたときでも、必ずここで保存に進む
    mediaRec.onstop = () => finishRecording(s);
    mediaRec.start(1000);
  } catch (err) {
    console.error(err);
    cleanupAudio();
    busy = false;
    recBtn.disabled = false;
    setStatus(err.name === 'NotAllowedError'
      ? 'マイクが許可されていません。ブラウザのサイト設定で「マイク」を「許可」にして再読み込みしてください（画面に重なるバブル等があると許可画面が使えません）'
      : err.name === 'NotFoundError' ? 'マイクが見つかりませんでした'
      : `マイクを使えませんでした（${err.name}）。他のアプリでマイクを使っていたら閉じてください`, true);
    return;
  }

  recording = true;
  startTime = performance.now();
  maxSeen = 0; peakHold = 0; clipUntil = 0; clipCols = 0; totalCols = 0; silenceWarned = false; longWarned = false;
  livePeaks = []; colAcc = 0; colPeak = 0; lastFrame = startTime;
  holdLock();
  keepScreenOn();
  setMode(true);
  setStatus('録音中…アプリを開いたままにしてください');
  timerId = setInterval(updateTime, 250);
  drawLive();
  busy = false;
  recBtn.disabled = false;
}

function showTrackInfo(track) {
  const s = track.getSettings ? track.getSettings() : {};
  const put = (id, v) => {
    const el = $(id);
    el.textContent = v === false ? 'OFF' : v === true ? 'ON' : '—';
    el.className = 'dot ' + (v === true ? 'ng' : '');
  };
  put('stAgc', s.autoGainControl);
  put('stNs', s.noiseSuppression);
  put('stEc', s.echoCancellation);
  $('panelSpec').textContent = stereoEl.checked && (s.channelCount || 1) >= 2 ? 'STEREO' : 'MONO';
  const all = [s.autoGainControl, s.noiseSuppression, s.echoCancellation];
  $('trackInfo').textContent = all.includes(true)
    ? 'このスマホでは一部の補正をオフにできませんでした（赤い項目）'
    : all.every((v) => v === false) ? 'スマホの補正はすべてオフになっています'
    : '「—」の項目は、オフになったかをこのブラウザでは確認できません';
}

function updateTime() {
  const s = Math.floor((performance.now() - startTime) / 1000);
  timeEl.textContent = fmtTime(s);
  if (!longWarned && s >= LONG_REC_SEC) {
    longWarned = true;
    setStatus('録音が長くなっています。長すぎるとMP3に変換できないことがあるので、1曲ごとに区切るのがおすすめです', true);
  }
}
function fmtTime(s) {
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

function drawLive() {
  if (!recording) return;
  rafId = requestAnimationFrame(drawLive);
  analyser.getFloatTimeDomainData(timeBuf);
  let pk = 0;
  for (let i = 0; i < timeBuf.length; i++) { const a = Math.abs(timeBuf[i]); if (a > pk) pk = a; }
  maxSeen = Math.max(maxSeen, pk);

  const now = performance.now();
  const dt = Math.min(200, now - lastFrame);
  lastFrame = now;
  peakHold = Math.max(peakHold * Math.pow(0.16, dt / 1000), pk);
  drawMeter(pk, peakHold);
  if (pk >= 0.99) clipUntil = now + 1500;
  clipLabel.classList.toggle('on', now < clipUntil);

  // 約1/15秒で1列ぶん進める(120Hz画面でも同じ速さ)
  colPeak = Math.max(colPeak, pk);
  colAcc += dt;
  if (colAcc >= 66) {
    livePeaks.push(colPeak);
    totalCols++;
    if (colPeak >= 0.99) clipCols++;
    colAcc = 0; colPeak = 0;
    if (livePeaks.length > 400) livePeaks.shift();
    drawLedWave(liveCanvas, livePeaks);
  }

  // しばらくたっても音がまったく来ていなければ知らせる
  if (!silenceWarned && now - startTime > 2500 && maxSeen < 0.0005) {
    silenceWarned = true;
    setStatus('⚠ マイクの音が届いていません。通話中（電話・LINE通話など）は録音できません。通話や他の録音アプリを終了してください', true);
  } else if (silenceWarned && maxSeen >= 0.0005) {
    silenceWarned = false;
    setStatus('録音中…アプリを開いたままにしてください');
  }
}

function stopRecording() {
  if (!recording || busy) return;
  busy = true;
  recBtn.disabled = true;
  stoppedByUser = true;
  if (mediaRec.state !== 'inactive') mediaRec.stop(); // 続きは onstop → finishRecording
}
let stoppedByUser = false;

async function finishRecording(s) {
  const interrupted = !stoppedByUser;
  stoppedByUser = false;
  busy = true;
  recBtn.disabled = true;
  recording = false;
  cleanupAudio();
  setMode(false);
  drawMeter(0, 0);
  clipLabel.classList.remove('on');
  const clippy = totalCols > 30 && clipCols / totalCols > 0.05;

  const note = interrupted ? '⚠ 着信などでマイクが切れました。そこまでの録音です'
    : clippy ? '音割れが多めです。次はスマホをスピーカーから離してみてください' : '';

  try {
    await Promise.all(s.writes);
    const id = await processSession(s, note);
    if (!id) return;
    await renderList();
    listEl.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ behavior: calmMotion.matches ? 'auto' : 'smooth', block: 'nearest' });
  } catch (err) {
    console.error(err);
    if (err.tooShort) {
      await clearParts(s.id).catch(() => {});
      setStatus(maxSeen < 0.0005 && performance.now() - startTime > 2000
        ? '⚠ マイクの音が届いていなかったため、保存できませんでした。通話中でないか確認してください'
        : '録音が短すぎました。もう一度お試しください', true);
    } else {
      setStatus('保存できませんでした: ' + errorText(err), true);
    }
  } finally {
    releaseLock?.();
    releaseLock = null;
    await lockDone;
    overlay.hidden = true;
    busy = false;
    recBtn.disabled = false;
    timeEl.textContent = '00:00';
    livePeaks = [];
    drawLedWave(liveCanvas, livePeaks);
    showRecovery().catch(console.error);
  }
}

function errorText(err) {
  return err.name === 'QuotaExceededError'
    ? 'スマホの空き容量が足りません。不要な録音を削除してください' : err.message;
}

// 録音データを読み直し、仕上げ画面をはさんで MP3 としてアプリ内に保存する。
// 保存できたら id、「あとで」「破棄」なら null を返す
async function processSession({ id, chunks, type, stereo }, note) {
  const tooShort = () => Object.assign(new Error('録音が短すぎました'), { tooShort: true });
  if (!chunks.length) throw tooShort();
  overlay.hidden = false;
  overlayText.textContent = '読み込み中…';
  progressFill.style.width = '0%';
  const raw = new Blob(chunks, { type: type || 'audio/webm' });
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const audio = await new Offline(1, 1, SAMPLE_RATE).decodeAudioData(await raw.arrayBuffer());
  if (audio.duration < 0.5) throw tooShort();

  // 曲名を入れたり聴いたりしている間に、裏で変換を進めておく。範囲が変わったらやり直す
  let early = null;
  const edit = await openEditor(audio, note, (start, end) => {
    if (audio.duration < LONG_REC_SEC) early = { start, end, job: startEncode(cutChannels(audio, stereo, start, end)) };
  });
  const reuse = early && edit.start === early.start && edit.end === early.end;
  if (early && !reuse) early.job.cancel();
  if (edit === 'later') { setStatus('録音はまだ残っています。「続きを開く」から仕上げてください'); return null; }
  if (edit === 'discard') { await clearParts(id); setStatus('録音を破棄しました'); return null; }

  overlayText.textContent = 'MP3に変換中…';
  overlay.hidden = false;
  const job = reuse ? early.job : startEncode(cutChannels(audio, stereo, edit.start, edit.end));
  job.onProgress((p) => { progressFill.style.width = p * 100 + '%'; });
  const { blob, peaks, duration } = await job.result;

  const date = new Date(id), bitrate = Number(bitrateEl.value);
  const name = await uniqueName(edit.title ? edit.title + '_' + dayStamp(date) : defaultName(date));
  await putRec({ id, name, date: date.toISOString(), duration, size: blob.size, bitrate, peaks, blob, exported: false });
  if (edit.title) rememberTitle(edit.title);
  await clearParts(id);
  setStatus('録音できました。下の「保存」でスマホに書き出せます');
  return id;
}

// 残す範囲だけを取り出す
function cutChannels(audio, stereo, start, end) {
  const from = Math.round(start * SAMPLE_RATE), to = Math.min(audio.length, Math.round(end * SAMPLE_RATE));
  const L = audio.getChannelData(0).slice(from, to);
  const channels = [L];
  if (audio.numberOfChannels >= 2) {
    const R = audio.getChannelData(1).subarray(from, to);
    if (stereo) channels.push(R.slice());
    else for (let i = 0; i < L.length; i++) L[i] = (L[i] + R[i]) / 2; // 左右を混ぜてモノラルに
  }
  // 切った端がブツッと鳴らないように、ごく短くなめらかにする
  const fade = (ch, len, at) => { for (let i = 0; i < len; i++) ch[at(i)] *= i / len; };
  for (const ch of channels) {
    if (from > 0) fade(ch, Math.min(960, ch.length), (i) => i);
    if (to < audio.length) fade(ch, Math.min(14400, ch.length), (i) => ch.length - 1 - i);
  }
  return channels;
}

// 同じ日に同じ曲を録ったら _2、_3 を付ける
async function uniqueName(base) {
  const used = new Set((await allRecs()).map((r) => r.name));
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
  return name;
}

// 別スレッドで MP3 に変換する
function startEncode(channels) {
  const w = new Worker('encoder-worker.js');
  const duration = channels[0].length / SAMPLE_RATE;
  let progress = 0, listener = null;
  const result = new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => {
      if (data.progress != null) { progress = data.progress; listener?.(progress); return; }
      w.terminate();
      if (data.error) reject(new Error(data.error)); else resolve({ ...data, duration });
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || '変換処理を開始できませんでした')); };
  });
  result.catch(() => {}); // 仕上げ画面を開いている間の失敗は、結果を使うときに知らせる
  w.postMessage({
    channels, sampleRate: SAMPLE_RATE,
    bitrate: Number(bitrateEl.value),
    normalize: normalizeEl.checked,
    manualGain: Number(gainEl.value) / 100,
  }, channels.map((c) => c.buffer));
  return { result, cancel: () => w.terminate(), onProgress: (f) => { listener = f; f(progress); } };
}

const dayStamp = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
function defaultName(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `karaoke_${dayStamp(d)}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

recBtn.addEventListener('click', () => (recording ? stopRecording() : startRecording()));

// 別アプリから戻ったら、画面の点灯とメーターを再開
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !recording) return;
  ctx?.resume().catch(() => {});
  keepScreenOn();
});
// 録音中・変換中にうっかり閉じるのを防ぐ
window.addEventListener('beforeunload', (e) => { if (recording || !overlay.hidden) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- 仕上げ画面(曲名・前後のカット) ---------- */
const ENV_STEP = 0.1; // 音量を調べる間隔(秒)
const MIN_KEEP = 1;   // 残す長さの最短(秒)
const editor = $('editor'), edWave = $('edWave'), titleEl = $('songTitle');
const TITLES_KEY = 'karaoke-titles';

// 0.1秒ごとの最大値と平均パワー
function envelope(audio) {
  const d = audio.getChannelData(0), per = Math.round(audio.sampleRate * ENV_STEP);
  const n = Math.ceil(d.length / per), peak = new Float32Array(n), power = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const a = k * per, b = Math.min(d.length, a + per);
    let m = 0, sum = 0;
    for (let i = a; i < b; i++) { const v = Math.abs(d[i]); if (v > m) m = v; sum += v * v; }
    peak[k] = m; power[k] = sum / (b - a);
  }
  return { peak, power };
}

// 曲らしい「大きな音が続く区間」を探す。自信がなければ null(カットしない)
function detectSong(power, duration) {
  if (duration < 15) return null;
  const n = power.length, W = 5, db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - W), b = Math.min(n, i + W + 1);
    let s = 0;
    for (let j = a; j < b; j++) s += power[j];
    db[i] = 10 * Math.log10(s / (b - a) + 1e-10);
  }
  const loud = Float32Array.from(db).sort()[Math.floor(n * 0.8)];
  if (loud < -65) return null;
  const GAP = 10 / ENV_STEP; // 10秒以内の静かな部分(間奏・ブレイク)は曲の途中とみなす
  let best = null, cur = null;
  for (let i = 0; i < n; i++) {
    if (db[i] < loud - 18) continue;
    if (cur && i - cur[1] <= GAP) cur[1] = i; else cur = [i, i];
    if (!best || cur[1] - cur[0] >= best[1] - best[0]) best = cur;
  }
  if ((best[1] - best[0]) * ENV_STEP < duration * 0.4) return null;
  // 歌い出しや余韻を切らないように余裕を残す
  let start = Math.max(0, best[0] * ENV_STEP - 1), end = Math.min(duration, best[1] * ENV_STEP + 2);
  if (start < 1.5) start = 0;
  if (duration - end < 1.5) end = duration;
  return start === 0 && end === duration ? null : { start, end };
}

const loadTitles = () => { try { return JSON.parse(localStorage.getItem(TITLES_KEY)) || []; } catch { return []; } };
function rememberTitle(t) {
  localStorage.setItem(TITLES_KEY, JSON.stringify([t, ...loadTitles().filter((x) => x !== t)].slice(0, 50)));
}
const cleanName = (s) => s.replace(/\.mp3\s*$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
const fmtSec = (s) => { const t = Math.round(s * 10); return fmtTime(Math.floor(t / 10)) + '.' + (t % 10); };

// 結果: { start, end, title } / 'later'(あとで) / 'discard'(破棄)
function openEditor(audio, note, onOpen) {
  return new Promise((resolve) => {
    const dur = audio.duration, { peak, power } = envelope(audio);
    const auto = detectSong(power, dur);
    const FOUND = '音の大きさから曲の範囲を提案しています。聴いて確かめ、ずれていたら赤いつまみを動かしてください';
    let { start, end } = (autoTrimEl.checked && auto) || { start: 0, end: dur };
    let pctx = null, node = null, playFrom = 0, playAt = 0, raf = 0, pos = -1, mode = '';
    const top = peak.reduce((a, b) => Math.max(a, b), 1e-4);

    const draw = () => {
      const { g, w, h } = prep(edWave);
      const cols = Math.floor(w / 3);
      for (let c = 0; c < cols; c++) {
        const a = Math.floor(c / cols * peak.length), b = Math.max(a + 1, Math.floor((c + 1) / cols * peak.length));
        let m = 0;
        for (let i = a; i < b; i++) m = Math.max(m, peak[i] || 0);
        const t = (c + 0.5) / cols * dur, bh = Math.max(1, Math.sqrt(m / top) * (h - 8));
        g.fillStyle = t >= start && t <= end ? LED_ON : '#4a4240';
        g.fillRect(c * 3, (h - bh) / 2, 2, bh);
      }
      if (pos >= 0) { g.fillStyle = RED; g.fillRect(Math.min(w - 2, pos / dur * w), 0, 2, h); }
    };
    const update = () => {
      for (const [id, v, lo, hi] of [['hStart', start, 0, end - MIN_KEEP], ['hEnd', end, start + MIN_KEEP, dur]]) {
        const el = $(id);
        el.style.left = v / dur * 100 + '%';
        el.setAttribute('aria-valuemin', lo.toFixed(1));
        el.setAttribute('aria-valuemax', hi.toFixed(1));
        el.setAttribute('aria-valuenow', v.toFixed(1));
        el.setAttribute('aria-valuetext', fmtSec(v));
      }
      $('tStart').textContent = fmtSec(start);
      $('tEnd').textContent = fmtSec(end);
      $('tKeep').textContent = fmtSec(end - start);
      $('noCut').disabled = start === 0 && end === dur;
      $('autoCut').disabled = !!auto && start === auto.start && end === auto.end;
      draw();
    };
    const setEdge = (which, v) => {
      if (which === 'hStart') start = Math.max(0, Math.min(end - MIN_KEEP, v));
      else end = Math.min(dur, Math.max(start + MIN_KEEP, v));
      update();
    };

    const stop = () => {
      cancelAnimationFrame(raf);
      if (node) { node.onended = null; try { node.stop(); } catch {} node = null; }
      pos = -1; mode = '';
      $('playHead').textContent = '▶ 始まりを聴く';
      $('playTail').textContent = '▶ 終わりを聴く';
      draw();
    };
    const play = (from, m) => {
      stop();
      pctx ||= new (window.AudioContext || window.webkitAudioContext)();
      pctx.resume().catch(() => {});
      node = pctx.createBufferSource();
      node.buffer = audio;
      // 小さく録れた音でも確認しやすい大きさで鳴らす
      const vol = pctx.createGain();
      vol.gain.value = Math.min(30, 0.8 / top);
      node.connect(vol).connect(pctx.destination);
      node.onended = stop;
      playFrom = from; playAt = pctx.currentTime; mode = m;
      node.start(0, from, Math.max(0.05, end - from));
      if (m === 'head') $('playHead').textContent = '■ 止める';
      if (m === 'tail') $('playTail').textContent = '■ 止める';
      const tick = () => { pos = playFrom + pctx.currentTime - playAt; draw(); raf = requestAnimationFrame(tick); };
      tick();
    };
    const headPlay = () => play(start, 'head');
    const tailPlay = () => play(Math.max(start, end - 4), 'tail');
    // 動かした側をすぐ聴き直す
    const nudge = (which, by) => {
      setEdge(which, (which === 'hStart' ? start : end) + by);
      if (mode) (which === 'hStart' ? headPlay : tailPlay)();
    };

    const finish = (result) => {
      stop();
      pctx?.close().catch(() => {});
      window.removeEventListener('resize', draw);
      editor.close();
      resolve(result);
    };

    for (const id of ['hStart', 'hEnd']) {
      const el = $(id);
      let grab = null;
      el.onpointerdown = (e) => {
        stop();
        el.setPointerCapture(e.pointerId);
        grab = e.clientX - (edWave.getBoundingClientRect().left + (id === 'hStart' ? start : end) / dur * edWave.clientWidth);
      };
      el.onpointermove = (e) => {
        if (grab === null) return;
        const r = edWave.getBoundingClientRect();
        setEdge(id, (e.clientX - grab - r.left) / r.width * dur);
      };
      el.onpointerup = el.onpointercancel = () => { grab = null; };
      el.onkeydown = (e) => {
        const by = { ArrowLeft: -0.5, ArrowDown: -0.5, ArrowRight: 0.5, ArrowUp: 0.5 }[e.key];
        if (by) { e.preventDefault(); nudge(id, by); }
      };
    }
    editor.querySelectorAll('[data-nudge]').forEach((b) => {
      b.onclick = () => nudge(b.dataset.nudge, Number(b.dataset.by));
    });
    edWave.onclick = (e) => {
      const r = edWave.getBoundingClientRect(), t = (e.clientX - r.left) / r.width * dur;
      if (t >= start && t < end) play(t, 'wave');
    };
    $('playHead').onclick = () => (mode === 'head' ? stop() : headPlay());
    $('playTail').onclick = () => (mode === 'tail' ? stop() : tailPlay());
    $('autoCut').onclick = () => {
      stop();
      if (auto) { ({ start, end } = auto); update(); }
      $('edInfo').textContent = auto ? FOUND : 'カットする所が見つかりませんでした。必要なら赤いつまみを動かしてください';
    };
    $('noCut').onclick = () => { stop(); start = 0; end = dur; update(); $('edInfo').textContent = '前後をカットせず、全部残します'; };
    $('edForm').onsubmit = (e) => { e.preventDefault(); finish({ start, end, title: cleanName(titleEl.value) }); };
    $('edLater').onclick = () => finish('later');
    $('edDiscard').onclick = () => { if (confirm('この録音を破棄しますか？元に戻せません。')) finish('discard'); };
    editor.oncancel = (e) => { e.preventDefault(); finish('later'); }; // 戻るボタンでも録音は消さない
    // 端末によっては cancel を経ずに閉じられるため、その場合も「あとで」扱いにする
    editor.onclose = () => finish('later');

    // キーボードの「完了」では入力を閉じるだけ(カット位置を確かめる前に変換しない)
    titleEl.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!e.isComposing) titleEl.blur(); } };
    titleEl.value = '';
    $('titleList').replaceChildren(...loadTitles().map((t) => Object.assign(document.createElement('option'), { value: t })));
    $('edNote').textContent = note || (top < 0.001 ? '⚠ ほぼ無音です。通話中ではなかったか、マイクの穴をふさいでいないか確認してください' : '');
    $('edNote').hidden = !$('edNote').textContent;
    $('edInfo').textContent = autoTrimEl.checked && auto ? FOUND
      : 'このままなら全部残ります。カットしたいときは、両端の赤いつまみを動かしてください';
    overlay.hidden = true;
    editor.showModal();
    editor.scrollTop = 0;
    window.addEventListener('resize', draw);
    update();
    onOpen(start, end);
  });
}

/* ---------- 途中で終わった録音の復元 ---------- */
let recoverable = [];
async function showRecovery() {
  // 別のタブで録音中なら、そのデータには触らない
  const held = (await navigator.locks?.query())?.held?.some((l) => l.name === 'karaoke-recording');
  recoverable = recording || held ? [] : await partsTx('readonly', (st) => st.getAll());
  $('recover').hidden = !recoverable.length;
}
$('recoverBtn').addEventListener('click', async () => {
  if (busy || recording || !recoverable.length) return;
  busy = true;
  recBtn.disabled = true;
  const first = recoverable[0];
  const chunks = recoverable.filter((p) => p.session === first.session).map((p) => p.blob);
  try {
    holdLock();
    await processSession({ id: first.session, chunks, type: first.type, stereo: first.stereo });
    await renderList();
  } catch (err) {
    console.error(err);
    setStatus('開けませんでした: ' + errorText(err), true);
  } finally {
    releaseLock?.();
    releaseLock = null;
    await lockDone;
    overlay.hidden = true;
    busy = false;
    recBtn.disabled = false;
    showRecovery().catch(console.error);
  }
});
$('discardBtn').addEventListener('click', async () => {
  if (!recoverable.length || !confirm('仕上げていない録音を破棄しますか？元に戻せません。')) return;
  await clearParts(recoverable[0].session);
  showRecovery();
});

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
  updateBulk(recs);
  countEl.textContent = String(recs.length).padStart(2, '0');
  recs.forEach((r, idx) => {
    const url = URL.createObjectURL(r.blob);
    urls.push(url);
    const d = new Date(r.date);
    const li = document.createElement('li');
    li.dataset.id = r.id;
    li.innerHTML = `
      <div class="item-head">
        <span class="item-idx dot">${String(recs.length - idx).padStart(2, '0')}</span>
        <span class="item-name"></span>
        <span class="item-meta">${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}
          ／ ${fmtTime(r.duration)} ／ ${(r.size / 1048576).toFixed(1)}MB${r.bitrate ? ' ／ ' + r.bitrate + 'kbps' : ''}<span class="flag"></span></span>
      </div>
      <div class="player">
        <button class="play" aria-label="再生"></button>
        ${r.peaks ? '<canvas class="wave" aria-label="波形（タップで再生位置を移動）"></canvas>' : '<div></div>'}
        <div class="ptime dot"><span class="cur">00:00</span><span>${fmtTime(r.duration)}</span></div>
      </div>
      <div class="actions">
        <button class="primary" data-act="save">保存</button>
        ${canShare ? '<button data-act="share">共有</button>' : ''}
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
      if (recording || busy) return; // 録音に再生音が入らないように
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

    li.querySelector('[data-act=save]').onclick = () => saveFile(r, li);
    const shareBtn = li.querySelector('[data-act=share]');
    if (shareBtn) shareBtn.onclick = () => shareFile(r, li);
    li.querySelector('[data-act=rename]').onclick = async () => {
      const n = cleanName(prompt('ファイル名（曲名など）', r.name) || '');
      if (n) {
        r.name = n;
        await putRec(r);
        renderList();
      }
    };
    li.querySelector('[data-act=del]').onclick = async () => {
      if (confirm(`「${r.name}」を削除しますか？元に戻せません。`)) { await delRec(r.id); setSaved([r], false); renderList(); }
    };
    listEl.appendChild(li);
    showFlag(r);
  });
  requestAnimationFrame(() => redraws.forEach((f) => f()));
}

const canShare = (() => {
  try { return !!navigator.canShare?.({ files: [new File(['x'], 'x.mp3', { type: 'audio/mpeg' })] }); } catch { return false; }
})();

function showFlag(r) {
  const el = listEl.querySelector(`[data-id="${r.id}"] .flag`);
  if (!el) return;
  if (isSaved(r)) { el.innerHTML = '<b class="saved">保存済み</b>'; return; }
  if (r.exported !== false) return; // 印がなかった頃の録音
  el.innerHTML = '<button class="unsaved" aria-label="未保存。タップで保存済みにする">未保存</button>';
  el.firstChild.onclick = () => {
    if (confirm(`「${r.name}」を「保存済み」にしますか？\n\nスマホに保存できているのを確認した曲だけにしてください。`)) markExported(r);
  };
}

async function markExported(r) {
  setSaved([r], true);
  showFlag(r);
  updateBulk(await allRecs());
}

// 共有シートを開く。開けなかったときだけ false
async function shareFile(r, li) {
  const file = new File([r.blob], r.name + '.mp3', { type: 'audio/mpeg' });
  try {
    await navigator.share({ files: [file] });
    await markExported(r);
    return true;
  } catch (e) {
    if (e.name === 'AbortError') return true;
    console.error(e);
    setStatus('共有できませんでした。「保存」をお試しください', true);
    return false;
  }
}

function download(r) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(r.blob);
  a.download = r.name + '.mp3';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
}

async function saveFile(r, li) {
  // iPhoneは共有シートの「"ファイル"に保存」が確実
  if (isIOS && canShare && await shareFile(r, li)) return;
  download(r);
  setStatus(`「${r.name}.mp3」を書き出しました。スマホの「ダウンロード」を確認してください`);
  await markExported(r);
}

/* ---------- まとめて保存 ---------- */
let bulkAll = [], bulkUnsaved = [], bulkSent = [], bulkSaved = [];
function updateBulk(recs) {
  bulkAll = [...recs].sort((a, b) => a.id - b.id);
  const saved = savedIds();
  bulkSaved = bulkAll.filter((r) => isSaved(r, saved));
  bulkUnsaved = bulkAll.filter((r) => r.exported === false && !isSaved(r, saved));
  $('bulkDel').hidden = !bulkSaved.length;
  $('bulkDel').textContent = `保存済みの${bulkSaved.length}曲を削除`;
  const ids = new Set(bulkAll.map((r) => r.id));
  bulkSent = bulkSent.filter((r) => ids.has(r.id));
  $('bulkMark').hidden = !bulkUnsaved.length;
  $('bulkMark').textContent = `未保存の${bulkUnsaved.length}曲を「保存済み」に変える`;
  const partial = bulkUnsaved.length > 0 && bulkUnsaved.length < bulkAll.length;
  $('bulk').hidden = bulkAll.length < 2;
  $('bulkUnsaved').hidden = !partial;
  $('bulkUnsaved').textContent = `未保存の${bulkUnsaved.length}曲を保存`;
  $('bulkAll').textContent = `全${bulkAll.length}曲を保存`;
  $('bulkAll').classList.toggle('primary', !partial);
  $('bulkCheck').hidden = !bulkSent.length;
  $('bulkMsg').textContent = `${bulkSent.length}曲を書き出しました。スマホの「ダウンロード」に足りない曲があれば「足りない」を押してください`;
}

async function bulkSave(recs) {
  if (busy || recording || !recs.length) return;
  busy = true;
  $('bulkUnsaved').disabled = $('bulkAll').disabled = recBtn.disabled = true;
  try {
    const files = isIOS && canShare ? recs.map((r) => new File([r.blob], r.name + '.mp3', { type: 'audio/mpeg' })) : null;
    if (files && navigator.canShare({ files })) {
      // iPhoneは共有シートの「"ファイル"に保存」で一度に保存できる
      try {
        await navigator.share({ files });
        setSaved(recs, true);
        setStatus(`${recs.length}曲を書き出しました`);
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
      }
    } else {
      for (let i = 0; i < recs.length; i++) {
        $('bulkAll').textContent = `書き出し中… ${i + 1}/${recs.length}`;
        download(recs[i]);
        await new Promise((r) => setTimeout(r, 700)); // 続けて出すと取りこぼすブラウザがある
      }
      // 本当に届いたかはアプリから分からないので、足りなければ今回の分を「未保存」に戻せるようにする
      bulkSent = recs.filter((r) => !isSaved(r));
      setSaved(recs, true);
      setStatus(`${recs.length}曲を書き出しました。スマホの「ダウンロード」を確認してください`);
    }
  } catch (e) {
    console.error(e);
    setStatus('まとめて保存できませんでした。1曲ずつ「保存」をお試しください', true);
  } finally {
    busy = false;
    $('bulkUnsaved').disabled = $('bulkAll').disabled = recBtn.disabled = false;
    await renderList();
  }
}
$('bulkUnsaved').onclick = () => bulkSave(bulkUnsaved);
$('bulkAll').onclick = () => bulkSave(bulkAll);
$('bulkDel').onclick = async () => {
  if (busy || recording || !bulkSaved.length) return;
  const targets = bulkSaved;
  const names = targets.slice(0, 8).map((r) => '・' + r.name).join('\n') + (targets.length > 8 ? `\n…ほか${targets.length - 8}曲` : '');
  if (!confirm(`保存済みの${targets.length}曲を、アプリから削除しますか？\n\n${names}\n\nスマホの「ダウンロード」などにあるか、先に確認してください。アプリからは元に戻せません。`)) return;
  try {
    await tx('readwrite', (st) => { targets.forEach((r) => st.delete(r.id)); });
    setSaved(targets, false);
    setStatus(`保存済みの${targets.length}曲をアプリから削除しました。スマホに保存したファイルはそのままです`);
  } catch (e) {
    console.error(e);
    setStatus('削除できませんでした: ' + errorText(e), true);
  }
  await renderList();
};
$('bulkMark').onclick = async () => {
  const targets = bulkUnsaved;
  if (!targets.length || !confirm(`未保存の${targets.length}曲を「保存済み」にしますか？\n\n印を変えるだけで、書き出しはしません。スマホの「ダウンロード」に全部あるのを確認してから押してください。`)) return;
  setSaved(targets, true);
  setStatus(`${targets.length}曲を「保存済み」にしました`);
  await renderList();
};
$('bulkYes').onclick = () => { bulkSent = []; updateBulk(bulkAll); };
$('bulkNo').onclick = async () => {
  setSaved(bulkSent, false);
  bulkSent = [];
  setStatus('まとめて保存した曲を「未保存」に戻しました。「複数のファイルのダウンロード」の許可を求められたら「許可」を押してください。それでもそろわないときは、1曲ずつ「保存」をお試しください', true);
  await renderList();
};

/* ---------- 起動 ---------- */
{
  const d = new Date();
  $('today').textContent = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}
loadSettings();
renderList().catch((e) => { console.error(e); setStatus('録音一覧を読み込めませんでした: ' + e.message, true); });
showRecovery().catch(console.error);
const idle = () => { drawLedWave(liveCanvas, livePeaks); drawMeter(0, 0); redraws.forEach((f) => f()); };
idle();
window.addEventListener('resize', idle);
document.fonts?.ready.then(idle);
navigator.storage?.persist?.();
$('version').textContent = VERSION;

/* ---------- 新しい版への更新 ---------- */
let swReg = null, reloading = false;
const isIdle = () => !recording && !busy && !bulkSent.length && !(currentAudio && !currentAudio.paused);
function offerUpdate() {
  $('update').hidden = !swReg?.waiting;
  if (swReg?.waiting && isIdle()) swReg.waiting.postMessage('activate');
}
if ('serviceWorker' in navigator) {
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller; // 初回の登録では再読み込みしない
  sw.addEventListener('controllerchange', () => {
    if (controlled && !reloading && isIdle()) { reloading = true; location.reload(); }
    controlled = true;
  });
  sw.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    swReg = reg;
    if (sw.controller) offerUpdate();
    reg.addEventListener('updatefound', () => {
      const next = reg.installing;
      next.addEventListener('statechange', () => { if (next.state === 'installed' && sw.controller) offerUpdate(); });
    });
    // 開きっぱなしでも、アプリに戻ったときに新しい版を確認する
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      reg.update().catch(() => {});
      offerUpdate();
    });
  }).catch(console.error);
}
$('updateBtn').onclick = () => {
  if (recording || busy) return;
  currentAudio?.pause();
  bulkSent = [];
  offerUpdate();
};
if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
  setStatus('このブラウザでは録音できません。ChromeかSafariの最新版で開いてください', true);
  recBtn.disabled = true;
}
