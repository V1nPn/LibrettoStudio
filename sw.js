const CACHE = 'libretto-studio-v38';
const CORE = [
  './',
  './index.html',
  './css/home.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './js/app.js',
  './js/main.js',
  './js/state.js',
  './js/config.js',
  './js/nav-history.js',
  './js/phrase-cards.js',
  './js/module-parser.js',
  './js/module-diff.js',
  './js/local-store.js',
  './js/home.js',
  './js/vendor/tailwind-3.4.17.js'
];
self.addEventListener('install', (event) => {
  // cache: 'reload' — обхід HTTP-кешу браузера, інакше нова версія може закешувати старі файли.
  const fresh = (url) => new Request(url, { cache: 'reload' });
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE.map(fresh))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
