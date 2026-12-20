// Service worker: keeps a copy of the app on the phone so it works offline.
// Bump VERSION whenever any app file changes, so phones pick up the new version.
const VERSION = 'v1.31.1';
const CACHE = `speed-reader-${VERSION}`;
const FILES = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/db.js',
  './js/text.js',
  './js/zip.js',
  './js/importers.js',
  './js/rsvp.js',
  './js/reader.js',
  './js/quiz.js',
  './js/stats.js',
  './js/backup.js',
  './js/ui.js',
  './js/shortcut-script.js',
  './js/inbox.js',
  './js/catalog.js',
  './js/ai.js',
  './js/scans.js',
  './worker/inbox-worker.js',
  './vendor/pdfjs/pdf.min.mjs',
  './vendor/pdfjs/pdf.worker.min.mjs',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the browser's own short-term cache, so a new version never
  // stores an old copy of a file (GitHub Pages lets browsers keep files for 10 minutes).
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('speed-reader-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

// App files: answer from the cache first (fast, works offline).
// Anything else (e.g. loading an article by URL): go to the network.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (e) {
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      throw e;
    }
  })());
});
