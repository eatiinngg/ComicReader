/* ==========================================================================
   Offline Comic Reader PWA - Service Worker
   Cache-first app shell + JSZip CDN caching for full offline iOS PWA usage
   ========================================================================== */

const CACHE_NAME = 'comic-reader-shell-v2';

const LOCAL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './vendor/libarchive/libarchive.js',
  './vendor/libarchive/worker-bundle.js',
  './vendor/libarchive/libarchive.wasm'
];

const EXTERNAL_ASSETS = [
  'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Cache local app shell assets
    await cache.addAll(LOCAL_ASSETS);

    // Pre-cache external CDN library (JSZip) with CORS so it works offline
    await Promise.allSettled(
      EXTERNAL_ASSETS.map(async (url) => {
        try {
          const req = new Request(url, { mode: 'cors', credentials: 'omit' });
          const res = await fetch(req);
          if (res && res.ok) {
            await cache.put(req, res);
          }
        } catch (err) {
          // Non-fatal during install; runtime fetch will retry and cache
          console.warn('[SW] Pre-cache skipped for external asset:', url, err);
        }
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key !== CACHE_NAME)
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only handle GET requests for http(s)
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedExternal = EXTERNAL_ASSETS.some((ext) => request.url.startsWith(ext));

  if (!isSameOrigin && !isAllowedExternal) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: isSameOrigin });
    if (cached) {
      return cached;
    }

    try {
      const fetchReq = isAllowedExternal
        ? new Request(request.url, { mode: 'cors', credentials: 'omit' })
        : request;
      const networkRes = await fetch(fetchReq);
      if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
        cache.put(request, networkRes.clone()).catch(() => {});
      }
      return networkRes;
    } catch (err) {
      // Offline navigation fallback to cached index.html
      if (request.mode === 'navigate') {
        const fallback = await cache.match('./index.html') || await cache.match('./');
        if (fallback) return fallback;
      }
      throw err;
    }
  })());
});

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data.type === 'RESET_SHELL_CACHE') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(LOCAL_ASSETS).catch(() => {});
      await Promise.allSettled(
        EXTERNAL_ASSETS.map(async (url) => {
          const req = new Request(url, { mode: 'cors', credentials: 'omit' });
          const res = await fetch(req);
          if (res && res.ok) await cache.put(req, res);
        })
      );
    })());
  }
});
