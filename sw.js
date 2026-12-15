// オフラインでも開けるようにアプリ本体をキャッシュする
const CACHE = 'karaoke-rec-v3';
const FILES = ['./', 'index.html', 'style.css', 'app.js',
  'encoder-worker.js', 'vendor/lame.min.js', 'manifest.webmanifest',
  'icons/icon.svg', 'fonts/doto.woff2', 'fonts/dotgothic16-subset.woff2', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// ネット優先・つながらなければキャッシュ
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match(e.request)));
});
