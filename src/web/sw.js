/* YT Audio Server service worker.
 *
 * The server replaces __SW_VERSION__ with a hash of the web shell assets, so
 * a deploy changes this file and triggers a normal service-worker update.
 * This worker only handles same-origin static files. It never intercepts
 * /api/* (including audio streams and Range requests).
 */
const CACHE_PREFIX = 'yt-audio-shell-';
const CACHE_VERSION = '__SW_VERSION__';
const APP_HASH = '__APP_HASH__';
const STYLE_HASH = '__STYLE_HASH__';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const SHELL_URL = '/';
const VERSIONED_APP_URL = `/app.js?v=${APP_HASH}`;
const VERSIONED_STYLE_URL = `/style.css?v=${STYLE_HASH}`;
const VERSIONED_URLS = new Set([VERSIONED_APP_URL, VERSIONED_STYLE_URL]);
const PRECACHE_PATHS = [
  '/',
  VERSIONED_APP_URL,
  '/player-core.js',
  '/player.js',
  '/loop-guard.js',
  '/media-session.js',
  VERSIONED_STYLE_URL,
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

function absolutePath(path) {
  return new URL(path, self.location.origin).href;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(
        PRECACHE_PATHS.map((path) => new Request(absolutePath(path), { cache: 'reload' })),
      );
      // Intentionally do not call skipWaiting() here: an installed iOS PWA can
      // be playing audio in the background. The page sends SKIP_WAITING only
      // when it is safe to activate the update without reloading.
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API calls, audio streams or partial-content requests.
  if (url.pathname.startsWith('/api/')) return;
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, SHELL_URL));
    return;
  }

  const versionedKey = `${url.pathname}${url.search}`;
  if (VERSIONED_URLS.has(versionedKey)) {
    // Only the content-hashed app/style URLs emitted by index.html are
    // immutable; arbitrary query strings stay network-first.
    event.respondWith(cacheFirst(request));
    return;
  }

  // Everything else is network-first so a refresh never leaves stale files.
  event.respondWith(networkFirst(request, url.pathname));
});

async function networkFirst(request, cachePath) {
  const cache = await caches.open(CACHE_NAME);
  const cacheUrl = absolutePath(cachePath);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      void cache.put(cacheUrl, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await cache.match(cacheUrl);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    void cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}
