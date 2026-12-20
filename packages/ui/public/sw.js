/**
 * easyPLAY service worker: keeps the app shell so a phone or a TV that lost the
 * network still opens to the UI (the API calls simply fail and the screens say so).
 * Network-first for navigations & mutable root assets, cache-first for hashed build
 * assets, and /api, /ws, /pair, /stremio, /auth, .apk are never intercepted.
 */
const SHELL = 'easyplay-shell-v3.9.10';
const IMG_CACHE = 'easyplay-img-v1';
const IMG_OPAQUE_CACHE = 'easyplay-img-opaque-v1';
const IMG_HOSTS = new Set(['images.metahub.space', 'image.tmdb.org']);
const MAX_CACHED_IMAGES = 160;
const MAX_OPAQUE_IMAGES = 128;

const openCaches = new Map();
function getCache(name) {
  let p = openCaches.get(name);
  if (!p) {
    p = caches.open(name).catch((err) => { openCaches.delete(name); throw err; });
    openCaches.set(name, p);
  }
  return p;
}
const writeCounts = new Map();

function isNoStore(res) {
  return /no-store/i.test(res.headers.get('cache-control') || '');
}

function isShellNavigation(pathname) {
  return pathname === '/' || pathname.endsWith('/index.html');
}

function isMutableAsset(pathname) {
  return (
    pathname.endsWith('/manifest.webmanifest') ||
    pathname.endsWith('/favicon.svg') ||
    pathname.endsWith('/logo.svg') ||
    pathname.endsWith('/apple-touch-icon.png') ||
    /\/icon-[^/]+\.png$/i.test(pathname) ||
    (pathname.includes('/brands/') && pathname.endsWith('.svg'))
  );
}

async function putAndTrim(cacheName, request, response, cap) {
  const cache = await getCache(cacheName);
  await cache.put(request, response);
  const n = (writeCounts.get(cacheName) || 0) + 1;
  writeCounts.set(cacheName, n);
  if (n % 12 !== 0) return;
  const keys = await cache.keys();
  if (keys.length > cap) {
    await Promise.all(keys.slice(0, keys.length - cap).map((k) => cache.delete(k)));
  }
}

function handleImageFetch(event, request) {
  let cacheWrite = Promise.resolve();
  const responsePromise = (async () => {
    const [corsCache, opaqueCache] = await Promise.all([getCache(IMG_CACHE), getCache(IMG_OPAQUE_CACHE)]);
    const [opaqueHit, corsHit] = await Promise.all([opaqueCache.match(request), corsCache.match(request)]);
    if (opaqueHit || corsHit) return opaqueHit || corsHit;
    try {
      const res = await fetch(request);
      if (res && (res.ok || res.type === 'opaque') && !isNoStore(res)) {
        const copy = res.clone();
        const isOpaque = res.type === 'opaque';
        cacheWrite = putAndTrim(
          isOpaque ? IMG_OPAQUE_CACHE : IMG_CACHE,
          request,
          copy,
          isOpaque ? MAX_OPAQUE_IMAGES : MAX_CACHED_IMAGES
        ).catch(() => undefined);
      }
      return res;
    } catch {
      return Response.error();
    }
  })();
  event.respondWith(responsePromise);
  event.waitUntil(responsePromise.then(() => cacheWrite).catch(() => undefined));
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
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL && k !== IMG_CACHE && k !== IMG_OPAQUE_CACHE)
            .map((k) => caches.delete(k))
        )
      )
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
    handleImageFetch(event, request);
    return;
  }
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;
  if (
    path === '/api' ||
    path.startsWith('/api/') ||
    path.startsWith('/ws') ||
    path === '/pair' ||
    path.startsWith('/pair/') ||
    path === '/stremio' ||
    path.startsWith('/stremio/') ||
    path === '/auth' ||
    path.startsWith('/auth/') ||
    path.endsWith('.apk')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    // The SPA shell: network-first with 2.5s timeout fallback so captive portals/spotty Wi-Fi open instantly;
    // never overwrite './' with non-HTML, error, no-store, or non-shell routes.
    let cacheWrite = Promise.resolve();
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = ac ? setTimeout(() => ac.abort(), 2500) : null;
    const responsePromise = fetch(request, ac ? { signal: ac.signal } : undefined)
      .then((res) => {
        if (timeoutId) clearTimeout(timeoutId);
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('text/html') && !isNoStore(res) && isShellNavigation(path)) {
          const copy = res.clone();
          cacheWrite = caches.open(SHELL).then((cache) => cache.put('./', copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(() => {
        if (timeoutId) clearTimeout(timeoutId);
        return caches.match('./').then((hit) => hit ?? Response.error());
      });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => cacheWrite).catch(() => undefined));
    return;
  }

  if (isMutableAsset(path)) {
    // Unhashed brand SVGs & icons: stale-while-revalidate so Home never blocks on 38 SVG round trips.
    let revalidate = Promise.resolve();
    const responsePromise = getCache(SHELL).then((cache) =>
      cache.match(request).then((hit) => {
        const net = fetch(request)
          .then((res) => {
            if (res.ok && !isNoStore(res)) {
              const copy = res.clone();
              void cache.put(request, copy).catch(() => undefined);
            }
            return res;
          })
          .catch(() => hit ?? Response.error());
        if (hit) {
          revalidate = net.then(() => undefined, () => undefined);
          return hit;
        }
        return net;
      })
    );
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => revalidate).catch(() => undefined));
    return;
  }

  let cacheWrite = Promise.resolve();
  const responsePromise = caches.match(request).then(
    (hit) =>
      hit ??
      fetch(request)
        .then((res) => {
          if (res.ok && !isNoStore(res)) {
            const copy = res.clone();
            cacheWrite = caches.open(SHELL).then((cache) => cache.put(request, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => Response.error())
  );
  event.respondWith(responsePromise);
  event.waitUntil(responsePromise.then(() => cacheWrite).catch(() => undefined));
});
