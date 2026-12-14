/* ==========================================================================
   Offline Comic Reader PWA - Service Worker (v2.1)
   - Network-First for core app files (index.html, style.css, app.js, manifest)
     so GitHub Pages updates appear automatically while staying 100% offline-ready.
   - Cache-First for heavy static assets (icons, libarchive WASM, JSZip CDN).
   ========================================================================== */

const APP_VERSION = 'v2.1';
const CACHE_NAME = `comic-reader-shell-${APP_VERSION}`;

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

function isNetworkFirstPath(pathname) {
  return (
    pathname.endsWith('/') ||
    pathname.endsWith('/index.html') ||
    pathname.endsWith('/app.js') ||
    pathname.endsWith('/style.css') ||
    pathname.endsWith('/manifest.json')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(LOCAL_ASSETS);

    await Promise.allSettled(
      EXTERNAL_ASSETS.map(async (url) => {
        try {
          const req = new Request(url, { mode: 'cors', credentials: 'omit' });
          const res = await fetch(req);
          if (res && res.ok) {
            await cache.put(req, res);
          }
        } catch (err) {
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

  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const isSameOrigin = url.origin === self.location.origin;
  const isAllowedExternal = EXTERNAL_ASSETS.some((ext) => request.url.startsWith(ext));

  if (!isSameOrigin && !isAllowedExternal) return;

  // Network-First for core app shell & HTML navigations (auto-updates when online, instant offline fallback)
  if (isSameOrigin && (request.mode === 'navigate' || isNetworkFirstPath(url.pathname))) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const networkRes = await fetch(request, { cache: 'no-cache' });
        if (networkRes && networkRes.ok) {
          cache.put(request, networkRes.clone()).catch(() => {});
          return networkRes;
        }
      } catch {
        // Offline or network error -> fall back to cache below
      }

      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;

      if (request.mode === 'navigate') {
        const fallback = await cache.match('./index.html') || await cache.match('./');
        if (fallback) return fallback;
      }

      return fetch(request);
    })());
    return;
  }

  // Cache-First for heavy static assets (WASM, icons, pinned JSZip CDN)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: isSameOrigin });
    if (cached) {
      return cached;
    }

    const fetchReq = isAllowedExternal
      ? new Request(request.url, { mode: 'cors', credentials: 'omit' })
      : request;
    const networkRes = await fetch(fetchReq);
    if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
      cache.put(request, networkRes.clone()).catch(() => {});
    }
    return networkRes;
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
