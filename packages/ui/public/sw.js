/**
 * Easy Play service worker: keeps the app shell so a phone or a TV that lost the
 * network still opens to the UI (the API calls simply fail and the screens say so).
 * Network-first for navigations, cache-first for the built assets, and /api is
 * never cached — a stale answer from the API would be worse than no answer.
 */
const SHELL = 'easyplay-shell-v2.6.3';
const IMG_CACHE = 'easyplay-img-v1';
const IMG_HOSTS = new Set(['images.metahub.space', 'image.tmdb.org']);
const MAX_CACHED_IMAGES = 160;
const MAX_OPAQUE_IMAGES = 64;

async function cacheImage(request) {
  const cache = await caches.open(IMG_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const res = await fetch(request);
    if (res && (res.ok || res.type === 'opaque')) {
      const cap = res.type === 'opaque' ? MAX_OPAQUE_IMAGES : MAX_CACHED_IMAGES;
      const copy = res.clone();
      void (async () => {
        await cache.put(request, copy);
        const keys = await cache.keys();
        if (keys.length > cap) {
          for (let i = 0; i < keys.length - cap; i++) {
            await cache.delete(keys[i]);
          }
        }
      })().catch(() => undefined);
    }
    return res;
  } catch {
    return Response.error();
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) => cache.addAll(['./', './manifest.webmanifest', './favicon.svg']).catch(() => undefined))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== IMG_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (IMG_HOSTS.has(url.hostname)) {
    event.respondWith(cacheImage(request));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname.endsWith('.apk')) return;

  if (request.mode === 'navigate') {
    // the shell, network first so a new build is picked up immediately
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL).then((cache) => cache.put('./', copy)).catch(() => undefined);
          return res;
        })
        .catch(() => caches.match('./').then((hit) => hit ?? Response.error()))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ??
        fetch(request)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(SHELL).then((cache) => cache.put(request, copy)).catch(() => undefined);
            }
            return res;
          })
          .catch(() => Response.error())
    )
  );
});
