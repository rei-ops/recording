// オフラインでも開けるようにアプリ本体をキャッシュする
const CACHE = 'karaoke-rec-v9';
const FILES = ['./', 'index.html', 'style.css', 'app.js',
  'encoder-worker.js', 'vendor/WasmMediaEncoder.min.js', 'vendor/mp3.wasm', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/grain.png', 'fonts/doto.woff2', 'fonts/dotgothic16-subset.woff2', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// 新しい版を優先するが、電波が弱くて2秒待っても来なければ保存済みの版で開く
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(e.request).then((res) => {
      if (res.ok) e.waitUntil(cache.put(e.request, res.clone()));
      return res;
    });
    const cached = await cache.match(e.request, { ignoreSearch: true });
    if (!cached) return net;
    e.waitUntil(net.catch(() => {}));
    const slow = new Promise((r) => setTimeout(r, 2000, cached));
    return Promise.race([net.then((res) => (res.ok ? res : cached), () => cached), slow]);
  })());
});
