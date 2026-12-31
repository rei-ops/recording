// オフラインでも開けるようにアプリ本体をキャッシュする
// 公開するたびに app.js の VERSION と一緒に番号を上げる
const CACHE = 'karaoke-rec-v10';
const OLD = /^karaoke-rec-v[1-9]$/;
const FILES = ['./', 'index.html', 'style.css', 'app.js',
  'encoder-worker.js', 'vendor/WasmMediaEncoder.min.js', 'vendor/mp3.wasm', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/grain.png', 'fonts/doto.woff2', 'fonts/dotgothic16-subset.woff2', 'icons/icon-192.png', 'icons/icon-512.png'];

// 新しい版は全ファイルがそろってから、アプリ側の合図(手が空いているとき)で一度に切り替える
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    // v9 までのアプリは合図を送れないので、すぐに切り替える
    if ((await caches.keys()).some((k) => OLD.test(k))) await self.skipWaiting();
  })());
});
self.addEventListener('message', (e) => { if (e.data === 'activate') self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const olds = (await caches.keys()).filter((k) => k !== CACHE);
    await Promise.all(olds.map((k) => caches.delete(k)));
    await self.clients.claim();
    // v9 までの画面は自分で開き直せないので、ここで新しい版に開き直す
    if (olds.some((k) => OLD.test(k))) {
      for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => {});
    }
  })());
});
// 保存済みの版で開く(電波がなくてもすぐ開き、新旧のファイルが混ざらない)
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE)
    .then((c) => c.match(e.request, { ignoreSearch: true }))
    .then((hit) => hit || fetch(e.request)));
});
