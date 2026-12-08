// Offline support: the app shell is cached on install; everything same-origin is
// served cache-first and refreshed in the background. API calls to voice
// providers are cross-origin and never touched.

const VERSION = 'v5';
const CACHE = `voice-reader-${VERSION}`;
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'js/app.js',
  'js/articles.js',
  'js/sync.js',
  'js/segments.js',
  'js/download.js',
  'js/backup.js',
  'js/books.js',
  'js/ocr.js',
  'js/db.js',
  'js/display.js',
  'js/engines.js',
  'js/importers.js',
  'js/player.js',
  'js/settings.js',
  'js/stats.js',
  'js/text.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'vendor/pdf.min.mjs',
  'vendor/pdf.worker.min.mjs',
  'vendor/jszip.min.js',
  'vendor/mammoth.browser.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('voice-reader-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = url.pathname.endsWith('/') ? new Request(url.origin + url.pathname) : e.request;
      const cached = await cache.match(key, { ignoreSearch: true });
      const network = fetch(e.request)
        .then((res) => {
          if (res.ok) cache.put(key, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
