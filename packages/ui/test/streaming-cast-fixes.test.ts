import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngineController } from '../src/player/engines';
import { resolveNativePlaybackHeaders, runFullscreenToggle } from '../src/player/native';
import { api } from '../src/api';
import { catalogCast, catalogPerson, handleCatalogRoutes } from '../src/standalone/catalog';
import { memTextCache } from '../src/standalone/store';

test('resolveNativePlaybackHeaders strips upstream headers for loopback/proxy URLs and keeps direct URL headers', () => {
  const upstreamHdrs = {
    origin: 'https://embed.example',
    referer: 'https://embed.example/watch',
    cookie: 'sid=123',
    'user-agent': 'CustomUA'
  };

  assert.deepEqual(
    resolveNativePlaybackHeaders('http://127.0.0.1:41234/api/proxy?url=https%3A%2F%2Fcdn.example%2Fv.m3u8', upstreamHdrs),
    {}
  );
  assert.deepEqual(
    resolveNativePlaybackHeaders('http://localhost:8085/api/downloads/1/file', upstreamHdrs),
    {}
  );
  assert.deepEqual(
    resolveNativePlaybackHeaders('/api/proxy?url=https%3A%2F%2Fcdn.example%2Fv.m3u8', upstreamHdrs),
    {}
  );
  assert.deepEqual(
    resolveNativePlaybackHeaders('https://cdn.example.com/master.m3u8', upstreamHdrs),
    upstreamHdrs
  );
});

test('createEngineController stall watchdog & onStallWatch tolerate slow buffering and switch only after prolonged zero-progress stall', () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNow = Date.now;

  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;

  const intervals: Array<{ id: number; fn: () => void }> = [];
  const timeouts: Array<{ id: number; ms: number; fn: () => void }> = [];
  let nextId = 1;

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout: (fn: () => void, ms = 0) => {
        const id = nextId++;
        timeouts.push({ id, ms, fn });
        return id;
      },
      clearTimeout: (id?: number) => {
        const idx = timeouts.findIndex((t) => t.id === id);
        if (idx >= 0) timeouts.splice(idx, 1);
      },
      setInterval: (fn: () => void) => {
        const id = nextId++;
        intervals.push({ id, fn });
        return id;
      },
      clearInterval: (id?: number) => {
        const idx = intervals.findIndex((t) => t.id === id);
        if (idx >= 0) intervals.splice(idx, 1);
      }
    }
  });

  let bufferedEnd = 0;
  let backupSwitches = 0;
  let reRaces = 0;
  let hlsRecoverCalls = 0;
  let hlsStartLoadCalls = 0;

  const fakeVideo = {
    paused: false,
    ended: false,
    seeking: false,
    duration: 1200,
    currentTime: 0,
    readyState: 1,
    buffered: {
      get length() { return bufferedEnd > 0 ? 1 : 0; },
      start: () => 0,
      end: () => bufferedEnd
    }
  } as unknown as HTMLVideoElement;

  const startedRef = { current: false };
  const netBytesRef = { current: 0 };
  const fakeHls = {
    recoverMediaError: () => { hlsRecoverCalls += 1; },
    startLoad: () => { hlsStartLoadCalls += 1; },
    destroy: () => {}
  };
  const hlsRef = { current: fakeHls as never };

  const ctrl = createEngineController({
    video: fakeVideo,
    url: 'https://cdn.example/video.m3u8',
    req: {
      url: 'https://cdn.example/video.m3u8',
      title: 'Slow 4K Stream',
      backups: [{ url: 'https://backup.example/video.m3u8', type: 'hls', host: 'backup.example' }]
    },
    live: false,
    proxied: true,
    isCancelled: () => false,
    isNativeActive: () => false,
    hlsRef,
    dashRef: { current: null },
    mpegtsRef: { current: null },
    startedRef,
    hlsNetRetriesRef: { current: 0 },
    mediaErrRef: { current: { count: 0, lastAt: 0 } },
    midNetErrRef: { current: { count: 0, lastAt: 0 } },
    proxyResumeSecRef: { current: 0 },
    initialResumeRef: { current: 0 },
    directProxyRetriedRef: { current: false },
    netBytesRef,
    prefAudioLangRef: { current: '' },
    errorRef: { current: null },
    setLevels: () => {},
    setLevelIdx: () => {},
    setAudioTracks: () => {},
    setAudioIdx: () => {},
    setTrackTick: () => {},
    setError: () => {},
    tryStartPlay: () => {},
    tryDirectProxyFallback: () => false,
    tryBackupMirror: () => { backupSwitches += 1; return true; },
    tryAutoReRace: () => { reRaces += 1; return true; },
    handleFatalPlaybackError: async () => {},
    maxQualityCap: () => 0,
    capAutoLevel: () => {},
    pickBestLevelIdx: () => 0,
    matchesAudioPref: () => false,
    lsGet: () => null
  });

  try {
    // 1. Slow initial load on HLS: even after 5s with zero bytes yet, NEVER call recoverMediaError() or switch sources!
    ctrl.startStallWatchdog();
    fakeNow = 1_001_000;
    intervals[0].fn();
    fakeNow = 1_006_000;
    intervals[0].fn();
    assert.equal(backupSwitches, 0);
    assert.equal(hlsRecoverCalls, 0);
    assert.equal(hlsStartLoadCalls, 0);

    // 2. While bytes / buffer keep growing every 4s for 28s, NEVER switch sources or abort loading
    for (let step = 1; step <= 7; step++) {
      netBytesRef.current += 250_000;
      bufferedEnd += 2.0;
      fakeNow += 4_000;
      intervals[0].fn();
    }
    assert.equal(backupSwitches, 0);
    assert.equal(hlsRecoverCalls, 0);

    // 3. Complete stall past startup timeout (16s of zero progress) escalates to backup mirror
    fakeNow += 500;
    intervals[0].fn(); // sets stallSinceMs
    fakeNow += 8_500;
    intervals[0].fn(); // gentle startLoad at 8s
    assert.equal(hlsStartLoadCalls, 1);
    assert.equal(hlsRecoverCalls, 0, 'startup stall must never call recoverMediaError()');
    assert.equal(backupSwitches, 0);

    fakeNow += 8_000; // total 16.5s stalled
    intervals[0].fn();
    assert.equal(backupSwitches, 1, 'prolonged startup stall with zero progress must fail over to backup');
    assert.equal(reRaces, 0);

    // 4. Non-HLS onStallWatch delegates failover to the unified stall watchdog and schedules backup prewarm without mutating currentTime at t=0
    ctrl.stopStallWatchdog();
    hlsRef.current = null as never;
    backupSwitches = 0;
    timeouts.length = 0;
    intervals.length = 0;
    (fakeVideo as { currentTime: number }).currentTime = 0;
    startedRef.current = false;
    ctrl.onStallWatch();
    assert.equal(timeouts.length, 1);
    assert.ok(timeouts[0].ms >= 4500, 'prewarm timer must wait >= 4.5s before prewarming backup');
    assert.equal(intervals.length, 1, 'unified stall watchdog must be armed for non-HLS stall failover');
    // Progress happened during waiting -> watchdog never switches
    netBytesRef.current += 64_000;
    intervals[0].fn();
    assert.equal(backupSwitches, 0, 'must NOT switch when bytes progressed during stall window');
    assert.equal((fakeVideo as { currentTime: number }).currentTime, 0, 'must NOT seek-nudge at t=0 during startup');
  } finally {
    ctrl.destroyAll();
    Date.now = prevNow;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('api.catalog.list never poisons memory cache with empty [] for person= queries', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  let fetchCount = 0;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', origin: 'https://easyplay.test', href: 'https://easyplay.test/', search: '', hash: '' }
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: (globalThis as { location: unknown }).location, setTimeout, clearTimeout }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([
        { id: 'tt0133093', tmdb: '603', type: 'movie', name: 'The Matrix', year: '1999', released: '1999-03-31', rating: '8.7', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: [] }
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  const actor = `NonPoison Actor ${Date.now()}`;
  try {
    const first = await api.catalog.list('movie', `person=${actor}`, 0);
    assert.deepEqual(first, []);
    const second = await api.catalog.list('movie', `person=${actor}`, 0);
    assert.equal(second.length, 1);
    assert.equal(second[0]?.name, 'The Matrix');
    assert.equal(fetchCount, 2, 'Empty [] response must NOT be cached by api.catalog.list');

    const third = await api.catalog.list('movie', `person=${actor}`, 0);
    assert.equal(third.length, 1);
    assert.equal(fetchCount, 2, 'Non-empty person response SHOULD be served from apiCache');
  } finally {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevLocDesc) Object.defineProperty(globalThis, 'location', prevLocDesc);
    else delete (globalThis as Record<string, unknown>).location;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('standalone catalogPerson works without proxy (Web/PWA/Smart TV) and with proxy P725/429 fallback', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  let wikidataHits = 0;
  let sparqlBody = '';
  let useProxyMode = false;

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      get EasyPlayNative() {
        return useProxyMode ? { getProxyBaseUrl: () => 'http://127.0.0.1:45555' } : undefined;
      }
    }
  });

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const url = String(input);
      let decoded = url;
      try { decoded = decodeURIComponent(decodeURIComponent(url)); } catch { try { decoded = decodeURIComponent(url); } catch { /* ignore */ } }
      if (decoded.includes('wikidata.org')) {
        wikidataHits += 1;
        if (decoded.includes('Proxy 429')) {
          return new Response('rate limited', { status: 429 });
        }
        if (decoded.includes('wbsearchentities')) {
          return new Response(JSON.stringify({ search: [{ id: 'Q888', description: 'voice actor' }] }), { status: 200 });
        }
        sparqlBody = decoded;
        return new Response(JSON.stringify({
          results: {
            bindings: [
              {
                imdb: { value: 'tt8880001' },
                label: { value: 'Kung Fu Panda' },
                date: { value: '2008-06-06T00:00:00Z' },
                inst: { value: 'http://www.wikidata.org/entity/Q11424' }
              }
            ]
          }
        }), { status: 200 });
      }
      if (decoded.includes('v3-cinemeta.strem.io/catalog/movie/top/search=Keanu') || decoded.includes('v3-cinemeta.strem.io/catalog/movie/top/search=Proxy')) {
        return new Response(JSON.stringify({
          metas: [
            { id: 'tt33996183', name: 'Keanu Reeves: The One and Only', releaseInfo: '2024', type: 'movie' },
            { id: 'tt0133093', name: 'The Matrix', releaseInfo: '1999', type: 'movie' },
            { id: 'tt10366206', name: 'John Wick: Chapter 4', releaseInfo: '2023', type: 'movie' }
          ]
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });

  memTextCache.clear();
  try {
    // 1. Browser / PWA / Smart TV (no native proxy): skips doomed Wikimedia 429 and resolves via Cinemeta fallback ranked properly
    useProxyMode = false;
    const webKeanu = await catalogPerson('movie', 'Keanu Reeves', 0);
    assert.equal(wikidataHits, 0, 'Web/PWA/Smart TV without native proxy must skip browser-blocked Wikidata requests');
    assert.deepEqual(webKeanu.map((t) => t.id), ['tt0133093', 'tt10366206', 'tt33996183']);

    // 2. Native Android/iOS with local proxy: Wikidata SPARQL includes P725 voice actor UNION query
    useProxyMode = true;
    const voiceRes = await catalogPerson('movie', 'Jack Black', 0);
    assert.equal(voiceRes.length, 1);
    assert.equal(voiceRes[0]?.id, 'tt8880001');
    assert.ok(sparqlBody.includes('wdt:P725'), 'Standalone Wikidata SPARQL must query wdt:P725 voice credits');

    // 3. Native proxy where Wikidata returns 429: seamlessly falls back to Cinemeta instead of returning empty []
    const fallbackRes = await catalogPerson('movie', 'Proxy 429 Actor', 0);
    assert.equal(fallbackRes.length, 3);
    assert.equal(fallbackRes[0]?.id, 'tt33996183'); // single 3-word match doesn't accidentally match documentary name
  } finally {
    memTextCache.clear();
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('runFullscreenToggle handles Android/iOS/Desktop/Web safely with 300ms debounce and zero redundant locks', async () => {
  // 1. Android native bridge: updates orientation without calling redundant screen.orientation.lock or setImmersive
  const orientCalls: string[] = [];
  let fsState = false;
  let enterFsCallbacks = 0;
  let lockCalls = 0;
  const r1 = runFullscreenToggle({
    isTvClassic: false,
    isFs: fsState,
    lastToggleAt: 0,
    now: 1000,
    android: { setOrientation: (m) => orientCalls.push(m) },
    iosAvActive: false,
    shellEl: null,
    videoEl: null,
    screenOrientation: { lock: async () => { lockCalls += 1; }, unlock: () => undefined },
    setIsFs: (next) => { fsState = next; },
    onEnterNativeFs: () => { enterFsCallbacks += 1; }
  });
  assert.equal(r1.handled, true);
  assert.equal(r1.toggledAt, 1000);
  assert.equal(fsState, true);
  assert.deepEqual(orientCalls, ['landscape']);
  assert.equal(enterFsCallbacks, 1);
  assert.equal(lockCalls, 0);

  // 2. Rapid duplicate tap within < 300ms is debounced cleanly
  const rDebounced = runFullscreenToggle({
    isTvClassic: false,
    isFs: fsState,
    lastToggleAt: r1.toggledAt,
    now: 1180,
    android: { setOrientation: (m) => orientCalls.push(m) },
    iosAvActive: false,
    shellEl: null,
    videoEl: null,
    setIsFs: (next) => { fsState = next; }
  });
  assert.equal(rDebounced.handled, false);
  assert.equal(fsState, true);
  assert.deepEqual(orientCalls, ['landscape']);

  // 3. Toggle exit after >= 300ms resets orientation to auto
  const rExit = runFullscreenToggle({
    isTvClassic: false,
    isFs: fsState,
    lastToggleAt: r1.toggledAt,
    now: 1400,
    android: { setOrientation: (m) => orientCalls.push(m) },
    iosAvActive: false,
    shellEl: null,
    videoEl: null,
    setIsFs: (next) => { fsState = next; }
  });
  assert.equal(rExit.handled, true);
  assert.equal(fsState, false);
  assert.deepEqual(orientCalls, ['landscape', 'auto']);

  // 4. Desktop IPC promise updates fsState asynchronously
  let deskFs = false;
  const rDesk = runFullscreenToggle({
    isTvClassic: false,
    isFs: false,
    lastToggleAt: 0,
    now: 2000,
    desktop: { toggleFullscreen: async () => true },
    iosAvActive: false,
    shellEl: null,
    videoEl: null,
    setIsFs: (next) => { deskFs = next; }
  });
  assert.equal(rDesk.handled, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(deskFs, true);

  // 5. iOS AVPlayer uses avSetOrientation
  const iosOrient: string[] = [];
  let iosFs = false;
  const rIos = runFullscreenToggle({
    isTvClassic: false,
    isFs: false,
    lastToggleAt: 0,
    now: 3000,
    iosAvActive: true,
    ios: { avSetOrientation: (m) => iosOrient.push(m) },
    shellEl: null,
    videoEl: null,
    setIsFs: (next) => { iosFs = next; }
  });
  assert.equal(rIos.handled, true);
  assert.equal(iosFs, true);
  assert.deepEqual(iosOrient, ['landscape']);

  // 6. Web touch fallback calls requestFullscreen + screen.orientation.lock once
  let webReqCalls = 0;
  let webLockCalls = 0;
  const rWeb = runFullscreenToggle({
    isTvClassic: false,
    isFs: false,
    lastToggleAt: 0,
    now: 4000,
    iosAvActive: false,
    shellEl: { requestFullscreen: async () => { webReqCalls += 1; } } as unknown as HTMLElement,
    videoEl: null,
    doc: { fullscreenElement: null } as unknown as Document,
    win: { matchMedia: () => ({ matches: true }) } as unknown as Window,
    screenOrientation: { lock: async () => { webLockCalls += 1; }, unlock: () => undefined },
    setIsFs: () => undefined
  });
  assert.equal(rWeb.handled, true);
  assert.equal(webReqCalls, 1);
  assert.equal(webLockCalls, 1);
});

test('standalone catalogCast enriches missing portraits cleanly and fast catalogList supports rated & classics', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:45555' }
    }
  });

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const url = String(input);
      let decoded = url;
      try { decoded = decodeURIComponent(decodeURIComponent(url)); } catch { try { decoded = decodeURIComponent(url); } catch { /* ignore */ } }
      if (decoded.includes('tmdb.elfhosted.com/meta/movie/tt1951264.json')) {
        return new Response(JSON.stringify({
          meta: {
            app_extras: {
              cast: [
                { name: 'Jennifer Lawrence', character: 'Katniss Everdeen', photo: 'https://img.example/jlaw.jpg' },
                { name: 'Josh Hutcherson', character: 'Peeta Mellark' }
              ]
            }
          }
        }), { status: 200 });
      }
      if (decoded.includes('tmdb.elfhosted.com/meta/movie/tt0000404.json')) {
        return new Response('', { status: 404 });
      }
      if (decoded.includes('en.wikipedia.org/api/rest_v1/page/summary/Josh_Hutcherson')) {
        return new Response(JSON.stringify({
          type: 'standard',
          description: 'American actor',
          thumbnail: { source: 'https://upload.wikimedia.org/josh.jpg' }
        }), { status: 200 });
      }
      if (decoded.includes('en.wikipedia.org/api/rest_v1/page/summary/Liam_Hemsworth')) {
        return new Response(JSON.stringify({
          type: 'standard',
          description: 'Australian actor',
          thumbnail: { source: 'https://upload.wikimedia.org/liam.jpg' }
        }), { status: 200 });
      }
      if (decoded.includes('/brands/disney/movie-1.json')) {
        return new Response(JSON.stringify([
          { id: 'tt0000001', name: 'Brand One', type: 'movie', year: '2001' },
          { id: 'tt0000002', name: 'Brand Two', type: 'movie', year: '2002' }
        ]), { status: 200 });
      }
      if (decoded.includes('/brands/disney/movie-2.json')) {
        return new Response(JSON.stringify([
          { id: 'tt0000101', name: 'Brand 101', type: 'movie', year: '2003' },
          { id: 'tt0000102', name: 'Brand 102', type: 'movie', year: '2004' }
        ]), { status: 200 });
      }
      if (decoded.includes('/brands/disney/movie-12.json')) {
        return new Response(JSON.stringify([
          { id: 'tt0001101', name: 'Brand 1101', type: 'movie', year: '2005' }
        ]), { status: 200 });
      }
      if (decoded.includes('v3-cinemeta.strem.io/catalog/movie/imdbRating.json')) {
        return new Response(JSON.stringify({
          metas: [
            { id: 'tt0111161', name: 'The Shawshank Redemption', releaseInfo: '1994', imdbRating: '9.3', type: 'movie' },
            { id: 'tt0068646', name: 'The Godfather', releaseInfo: '1972', imdbRating: '9.2', type: 'movie' }
          ]
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });

  memTextCache.clear();
  try {
    const merged = await catalogCast('movie', 'tt1951264', ['Jennifer Lawrence', 'Josh Hutcherson']);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.photo, 'https://img.example/jlaw.jpg');
    assert.equal(merged[1]?.photo, 'https://upload.wikimedia.org/josh.jpg');

    const fallback = await catalogCast('movie', 'tt0000404', ['Liam Hemsworth']);
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]?.name, 'Liam Hemsworth');
    assert.equal(fallback[0]?.photo, 'https://upload.wikimedia.org/liam.jpg');

    const stubDeps = { getSportsChannelsList: async () => ({ channels: [] }) };
    const rated = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=rated'), {}, stubDeps) as Array<{ id: string }>;
    assert.equal(rated.length, 2);
    assert.equal(rated[0]?.id, 'tt0111161');

    const classics = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=classics'), {}, stubDeps) as Array<{ id: string }>;
    assert.ok(classics.some((t) => t.id === 'tt0068646'), 'classics catalog should include pre-2005 classic titles');

    // Brand feed windows: brand=<id>/<kind> with skip/100 -> page N, sliced inside the window.
    const brandRes = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=brand=disney/movie'), {}, stubDeps) as Array<{ id: string }>;
    assert.equal(brandRes.length, 2);
    assert.equal(brandRes[0]?.id, 'tt0000001');

    const brandUnaligned = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=brand=disney/movie&skip=50'), {}, stubDeps) as Array<{ id: string }>;
    assert.equal(brandUnaligned.length, 0, 'unaligned skip inside a short first window is empty, not a repeat');

    const brandPage2 = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=brand=disney/movie&skip=100'), {}, stubDeps) as Array<{ id: string }>;
    assert.deepEqual(brandPage2.map((t) => t.id), ['tt0000101', 'tt0000102'], 'page 2 comes from window 2');

    const brandPage3 = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=brand=disney/movie&skip=200'), {}, stubDeps) as Array<{ id: string }>;
    assert.equal(brandPage3.length, 0, 'past the last window the list ends');
    const brandPastCap = await handleCatalogRoutes('/api/catalog/movie/list', 'GET', new URLSearchParams('extra=brand=disney/movie&skip=1100'), {}, stubDeps) as Array<{ id: string }>;
    assert.deepEqual(brandPastCap.map((t) => t.id), ['tt0001101'], 'past the old 1000-row cap, window 12 is still served');
  } finally {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('catalogPerson fastOnly skips Wikidata and >=1 fast hit returns without stalling on slow Wikidata', async () => {
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let wikidataHits = 0;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://127.0.0.1:8080', protocol: 'http:' },
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      setTimeout,
      clearTimeout,
      dispatchEvent: () => true,
      EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:19999' }
    }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (rawUrl: string) => {
      const decoded = decodeURIComponent(String(rawUrl));
      if (decoded.includes('wikidata.org')) {
        wikidataHits += 1;
        await new Promise((r) => setTimeout(r, 320));
        return new Response(JSON.stringify({ search: [] }), { status: 200 });
      }
      if (decoded.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
        return new Response(JSON.stringify({
          metas: [{ id: 'tt0133093', name: 'The Matrix', releaseInfo: '1999', type: 'movie' }]
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });
  memTextCache.clear();
  try {
    const fast = await catalogPerson('movie', 'Fast Only Actor', 0, true);
    assert.equal(fast.length, 1);
    assert.equal(wikidataHits, 0, 'fastOnly must skip Wikidata completely');

    const t0 = Date.now();
    const normal = await catalogPerson('movie', 'Slow Wiki Actor', 0);
    const elapsed = Date.now() - t0;
    assert.equal(normal.length, 1);
    assert.ok(elapsed < 280, `Expected non-blocking return on >=1 fast hit, got ${elapsed}ms`);
  } finally {
    memTextCache.clear();
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('wave2: pickBestLevelIdx and computeStreamSpecMeta handle scope 4K (3840x1600) and resolution-less bitrate 4K', async () => {
  const { pickBestLevelIdx } = await import('../src/player');
  const { computeStreamSpecMeta } = await import('../src/player/helpers');
  const levels = [
    { width: 1280, height: 720, bitrate: 2_200_000 },
    { width: 1920, height: 1080, bitrate: 5_000_000 },
    { width: 3840, height: 1600, bitrate: 14_000_000 }
  ] as unknown as Parameters<typeof pickBestLevelIdx>[0];
  assert.equal(pickBestLevelIdx(levels, 0), 2);
  assert.equal(pickBestLevelIdx(levels, 1080), 1);

  const specScope = computeStreamSpecMeta({
    req: { url: 'https://cdn/master.m3u8', title: 'Scope', type: 'hls' },
    levels,
    levelIdx: 2,
    currentHlsLevel: 2,
    videoHeight: 1600,
    measuredFps: 24,
    live: false,
    hasHdrCap: true,
    exoActive: false,
    iosAvActive: false
  });
  assert.equal(specScope.qualityBadge, '4K');
  assert.equal(specScope.activeHeight, 2160);

  const reslessLevels = [
    { width: 1920, height: 1080, bitrate: 5_000_000 },
    { width: 0, height: 0, bitrate: 12_000_000 }
  ] as unknown as Parameters<typeof pickBestLevelIdx>[0];
  assert.equal(pickBestLevelIdx(reslessLevels, 0), 1);
  assert.equal(pickBestLevelIdx(reslessLevels, 1080), 0);

  const specResless = computeStreamSpecMeta({
    req: { url: 'https://cdn/master.m3u8', title: 'Resless', type: 'hls' },
    levels: reslessLevels,
    levelIdx: 1,
    currentHlsLevel: 1,
    videoHeight: 0,
    measuredFps: 0,
    live: false,
    hasHdrCap: false,
    exoActive: false,
    iosAvActive: false
  });
  assert.equal(specResless.qualityBadge, '4K');
  assert.equal(specResless.activeHeight, 2160);
});

test('wave2: playUrl handles case-insensitive headers and attachNativePlayback avoids redundant exoSetQuality(0,-1)', async () => {
  const { playUrl } = await import('../src/api');
  const { attachNativePlayback } = await import('../src/player/native');
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const exoQualityCalls: Array<[number, number]> = [];
  let iosPlayPayload = '';
  const classSet = new Set<string>();
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { classList: { add: (c: string) => classSet.add(c), remove: (c: string) => classSet.delete(c) } } }
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://127.0.0.1:8080', protocol: 'http:' },
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      EasyPlayNative: {
        getProxyBaseUrl: () => 'http://127.0.0.1:19999',
        exoLoadWithType: () => true,
        exoSetQuality: (maxQ: number, idx: number) => exoQualityCalls.push([maxQ, idx])
      },
      EasyPlayIosNative: {
        avPlay: (json: string) => { iosPlayPayload = json; }
      }
    }
  });
  try {
    const proxied = playUrl({
      url: 'https://cdn.example/video.mp4',
      title: 'Test',
      type: 'mp4',
      headers: { Referer: 'https://site.example/', 'User-Agent': 'CustomUA/1.0' }
    });
    assert.equal(proxied.proxied, true);
    assert.ok(proxied.url.includes('ref=https%3A%2F%2Fsite.example%2F'));
    assert.ok(proxied.url.includes('ua=CustomUA%2F1.0'));

    const exoRes = attachNativePlayback({
      exoActive: true,
      iosAvActive: false,
      url: 'https://cdn.example/master.m3u8',
      req: { url: 'https://cdn.example/master.m3u8', title: 'Test', type: 'hls' },
      live: false,
      startSec: 0,
      maxQuality: 0,
      speed: 1,
      volume: 1,
      boost: 100,
      zoom: 'fit',
      frameRateMatch: false,
      dspCfg: { boost: 100, dialogueBoost: false, nightMode: false, mono: false, eqPreset: 'flat', eqGains: [0, 0, 0, 0, 0], spatial: 0 },
      videoCfg: { preset: 'default', brightness: 100, contrast: 100, saturation: 100, gamma: 100, sharpness: 0, hue: 0, vibrance: 0, deband: false },
      isCancelled: () => false,
      onExoFallback: () => undefined
    } as Parameters<typeof attachNativePlayback>[0]);
    assert.equal(exoRes.started, 'exo');
    assert.deepEqual(exoQualityCalls, []);

    const iosRes = attachNativePlayback({
      exoActive: false,
      iosAvActive: true,
      url: 'https://cdn.example/master.m3u8',
      req: { url: 'https://cdn.example/master.m3u8', title: 'Test', type: 'hls' },
      live: false,
      startSec: 0,
      maxQuality: 1080,
      speed: 1,
      volume: 1,
      boost: 100,
      zoom: 'fit',
      frameRateMatch: false,
      dspCfg: { boost: 100, dialogueBoost: false, nightMode: false, mono: false, eqPreset: 'flat', eqGains: [0, 0, 0, 0, 0], spatial: 0 },
      videoCfg: { preset: 'default', brightness: 100, contrast: 100, saturation: 100, gamma: 100, sharpness: 0, hue: 0, vibrance: 0, deband: false },
      isCancelled: () => false,
      onExoFallback: () => undefined
    } as Parameters<typeof attachNativePlayback>[0]);
    assert.equal(iosRes.started, 'ios');
    const parsedIos = JSON.parse(iosPlayPayload) as { maxQuality?: number; avoidDolbyVision?: boolean };
    assert.equal(parsedIos.maxQuality, 1080);
    assert.equal(typeof parsedIos.avoidDolbyVision, 'boolean');
  } finally {
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
    if (prevDocDesc) Object.defineProperty(globalThis, 'document', prevDocDesc);
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('native curtain lift defers until first video frame on exo and ios without stalling audio-only or legacy payloads', async () => {
  const { shouldDeferNativeCurtainLift, createNativeEventHandler } = await import('../src/player/native');
  assert.equal(shouldDeferNativeCurtainLift({ firstFrame: false, hasVideo: true }, 0), true);
  assert.equal(shouldDeferNativeCurtainLift({ firstFrame: false, hasVideo: true }, 1.99), true);
  assert.equal(shouldDeferNativeCurtainLift({ firstFrame: false, hasVideo: true }, 2.0), false);
  assert.equal(shouldDeferNativeCurtainLift({ firstFrame: true, hasVideo: true }, 0.1), false);
  assert.equal(shouldDeferNativeCurtainLift({ firstFrame: false, hasVideo: false }, 0.1), false);
  assert.equal(shouldDeferNativeCurtainLift({}, 0.1), false);

  const runCase = (platform: 'exo' | 'ios', events: Array<Record<string, unknown>>): number => {
    let onPlayingCalls = 0;
    const noop = () => undefined;
    const startedRef = { current: false };
    const handler = createNativeEventHandler({
      platform,
      req: { url: 'https://cdn.example/video.m3u8', title: 'Test', type: 'hls' },
      isCancelled: () => false,
      isActive: () => true,
      browseChain: null,
      startedRef,
      lastTimeRef: { current: 0 },
      lastDurRef: { current: 0 },
      lastUiTimeRef: { current: 0 },
      controlsVisibleRef: { current: false },
      cuesRef: { current: [] },
      secCuesRef: { current: [] },
      subTimingRef: { current: 0 },
      loopARef: { current: null },
      loopBRef: { current: null },
      punchRef: { current: noop },
      persistProgressRef: { current: noop },
      handleNativeEndedRef: { current: noop },
      findCueBinary: () => '',
      fmtSpeedBps: () => '',
      mediaSeek: noop,
      onPlaying: () => { startedRef.current = true; onPlayingCalls += 1; },
      stopNativeOnce: noop,
      onFallback: noop,
      handleFatalPlaybackError: async () => undefined,
      notify: noop,
      setPlaying: noop,
      setBuffering: noop,
      setDuration: noop,
      setTime: noop,
      setBuffered: noop,
      setSubText: noop,
      setSecSubText: noop,
      setLevels: noop,
      setLevelIdx: noop,
      setAudioTracks: noop,
      setAudioIdx: noop,
      setNativeSubTracks: noop,
      setNativeSubIdx: noop,
      setMeasuredFps: noop,
      setStats: noop,
      setDlSpeed: noop,
      setNativePip: noop,
      setInPip: noop
    });
    for (const detail of events) {
      handler({ detail: { ...(platform === 'exo' ? { kind: 'state' } : { type: 'state' }), ...detail } } as unknown as Event);
    }
    return onPlayingCalls;
  };

  // Defers while hasVideo && !firstFrame && pos < 2s, lifts immediately once firstFrame arrives
  assert.equal(runCase('exo', [
    { playing: true, ready: true, buffering: false, hasVideo: true, firstFrame: false, time: 0.2 },
    { playing: true, ready: true, buffering: false, hasVideo: true, firstFrame: true, time: 0.3 }
  ]), 1);
  assert.equal(runCase('exo', [
    { playing: true, ready: true, buffering: false, hasVideo: true, firstFrame: false, time: 0.2 }
  ]), 0);
  // Fires on exo when ready=false but playing=true once firstFrame arrives
  assert.equal(runCase('exo', [
    { playing: true, ready: false, buffering: false, hasVideo: true, firstFrame: true, time: 0.2 }
  ]), 1);
  // Audio-only and legacy payloads do not defer
  assert.equal(runCase('exo', [
    { playing: true, ready: true, buffering: false, hasVideo: false, firstFrame: false, time: 0.1 }
  ]), 1);
  assert.equal(runCase('exo', [
    { playing: true, ready: true, buffering: false, time: 0.1 }
  ]), 1);
  // Safety fallback lifts at >= 2.0s even if firstFrame stays false
  assert.equal(runCase('exo', [
    { playing: true, ready: true, buffering: false, hasVideo: true, firstFrame: false, time: 2.0 }
  ]), 1);

  // Same contract on iOS AVPlayer
  assert.equal(runCase('ios', [
    { playing: true, buffering: false, hasVideo: true, firstFrame: false, time: 0.2 }
  ]), 0);
  assert.equal(runCase('ios', [
    { playing: true, buffering: false, hasVideo: true, firstFrame: false, time: 0.2 },
    { playing: true, buffering: false, hasVideo: true, firstFrame: true, time: 0.3 }
  ]), 1);
  assert.equal(runCase('ios', [
    { playing: true, buffering: false, hasVideo: false, firstFrame: false, time: 0.1 }
  ]), 1);
  assert.equal(runCase('ios', [
    { playing: true, buffering: false, time: 0.1 }
  ]), 1);
  assert.equal(runCase('ios', [
    { playing: true, buffering: false, hasVideo: true, firstFrame: false, time: 2.0 }
  ]), 1);
});
