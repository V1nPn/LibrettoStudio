const CACHE = 'libretto-studio-v55';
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

const SCOPE_URL = new URL('./', self.location.href);
const INDEX_URL = new URL('index.html', SCOPE_URL).href;
const ROOT_PATH = SCOPE_URL.pathname;
const INDEX_PATH = new URL(INDEX_URL).pathname;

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

// Навігація та оболонка застосунку завжди беруться з мережі, якщо вона доступна:
// так перше завантаження після деплою одразу показує нову версію. Кеш — лише офлайн-фолбек.
function isAppShellRequest(request, url) {
  return request.mode === 'navigate' || url.pathname === ROOT_PATH || url.pathname === INDEX_PATH;
}

// Код застосунку завжди з мережі, коли вона доступна: інакше після оновлення
// один браузер може змішати свіжі та закешовані модулі й отримати порожній екран.
function isCodeAsset(url) {
  return /\.(?:js|css)$/i.test(url.pathname);
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response && response.ok) {
      cache.put(request, response.clone()).catch(() => {});
      return response;
    }
    const cached = await cache.match(request);
    return cached || response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match(SCOPE_URL.href) || await cache.match(INDEX_URL);
      if (shell) return shell;
    }
    throw error;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request).then((response) => {
    if (response && response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  }).catch(() => cached);
  return cached || network;
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  if (isAppShellRequest(event.request, url) || isCodeAsset(url)) {
    event.respondWith(networkFirst(event.request));
    return;
  }
  event.respondWith(staleWhileRevalidate(event.request));
});
