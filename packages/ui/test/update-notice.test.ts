import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APP_VERSION } from '@easyplay/core';
import {
  DISMISSED_UPDATE_KEY,
  UPDATE_RELEASE_URL,
  clearDismissedUpdate,
  dismissUpdateVersion,
  mergeUpdateNotices,
  normalizeUpdateNotice,
  readDismissedUpdateVersion,
  shouldShowHomeUpdateBanner,
  stripVersionPrefix,
  subscribeDismissedUpdate
} from '../src/update-notice';
import {
  checkStandaloneUpdate,
  parseReleaseTagFromHtml,
  resetStandaloneUpdateBackoff
} from '../src/standalone/personal';
import { K, memTextCache } from '../src/standalone/store';

function setGlobal(key: string, value: unknown): () => void {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return () => {
    if (prevDesc) Object.defineProperty(globalThis, key, prevDesc);
    else delete (globalThis as Record<string, unknown>)[key];
  };
}

function createStorage() {
  const map = new Map<string, string>();
  const api = {
    get length() {
      return map.size;
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    }
  };
  return { map, api };
}

async function withStandaloneEnv(
  fetchImpl: typeof fetch,
  fn: (ctx: { store: ReturnType<typeof createStorage>['map'] }) => Promise<void> | void
): Promise<void> {
  const storage = createStorage();
  const winStub = {
    localStorage: storage.api,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  const restoreWin = setGlobal('window', winStub);
  const restoreLs = setGlobal('localStorage', storage.api);
  const restoreFetch = setGlobal('fetch', fetchImpl);
  memTextCache.clear();
  resetStandaloneUpdateBackoff();
  try {
    await fn({ store: storage.map });
  } finally {
    memTextCache.clear();
    resetStandaloneUpdateBackoff();
    restoreFetch();
    restoreLs();
    restoreWin();
  }
}

test('normalizeUpdateNotice compares versions across client/server and sanitizes URLs & progress', () => {
  assert.equal(normalizeUpdateNotice(null), null);
  assert.equal(stripVersionPrefix('  v3.7.1 '), '3.7.1');

  const newer = normalizeUpdateNotice({
    current: 'v3.7.0',
    latest: 'v9.9.9',
    available: true,
    url: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9',
    downloaded: true,
    downloadedVersion: 'v9.9.9',
    downloadPercent: 140
  }, '3.7.0');
  assert.ok(newer);
  assert.equal(newer!.available, true);
  assert.equal(newer!.current, '3.7.0');
  assert.equal(newer!.latest, '9.9.9');
  assert.equal(newer!.downloaded, true);
  assert.equal(newer!.downloadedVersion, '9.9.9');
  assert.equal(newer!.downloadPercent, 100);

  const same = normalizeUpdateNotice({ current: APP_VERSION, latest: APP_VERSION, available: false });
  assert.equal(same!.available, false);

  const older = normalizeUpdateNotice({ current: APP_VERSION, latest: '1.0.0', available: true });
  assert.equal(older!.available, false);

  // Older TV/PWA client connected to an already-updated server still sees an update notice
  const clientBehindServer = normalizeUpdateNotice({
    current: '3.7.0',
    latest: '3.7.0',
    available: false
  }, '3.6.1');
  assert.equal(clientBehindServer!.available, true);
  assert.equal(clientBehindServer!.current, '3.6.1');
  assert.equal(clientBehindServer!.latest, '3.7.0');

  // Unsafe URLs fall back cleanly to UPDATE_RELEASE_URL
  const badUrl = normalizeUpdateNotice({
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    url: 'javascript:alert(1)'
  }, '3.7.0');
  assert.equal(badUrl!.url, UPDATE_RELEASE_URL);
});

test('dismissed update version persists in localStorage, emits sync events, and re-surfaces on newer releases', async () => {
  await withStandaloneEnv(async () => new Response('{}'), () => {
    let syncEvents = 0;
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const win = (globalThis as { window?: Record<string, unknown> }).window!;
    win.addEventListener = (type: string, fn: (ev: unknown) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    };
    win.removeEventListener = (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    };
    win.dispatchEvent = (ev: unknown) => {
      const type = (ev as { type?: string })?.type ?? '';
      if (type === 'easyplay:update-dismiss-sync') syncEvents += 1;
      for (const fn of listeners.get(type) ?? []) fn(ev);
      return true;
    };

    const observed: string[] = [];
    const unsub = subscribeDismissedUpdate((v) => observed.push(v));

    const notice371 = normalizeUpdateNotice({ current: '3.7.0', latest: '3.7.1', available: true }, '3.7.0');
    const notice380 = normalizeUpdateNotice({ current: '3.7.0', latest: '3.8.0', available: true }, '3.7.0');

    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), true);
    dismissUpdateVersion('v3.7.1');
    assert.equal(syncEvents, 1);
    assert.deepEqual(observed, ['3.7.1']);
    assert.equal(lsKeyRead(DISMISSED_UPDATE_KEY), '3.7.1');
    assert.equal(readDismissedUpdateVersion(), '3.7.1');
    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), false);

    // Newer version clears dismissal match automatically
    assert.equal(shouldShowHomeUpdateBanner(notice380, readDismissedUpdateVersion()), true);

    clearDismissedUpdate();
    assert.equal(syncEvents, 2);
    assert.deepEqual(observed, ['3.7.1', '']);
    assert.equal(readDismissedUpdateVersion(), '');
    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), true);

    // Cross-tab storage event triggers sync too; unsubscribe stops updates
    win.dispatchEvent({ type: 'storage', key: DISMISSED_UPDATE_KEY });
    assert.deepEqual(observed, ['3.7.1', '', '']);
    unsub();
    dismissUpdateVersion('3.7.2');
    assert.deepEqual(observed, ['3.7.1', '', '']);
  });
});

function lsKeyRead(key: string): string | null {
  return (globalThis as { localStorage?: Storage }).localStorage?.getItem(key) ?? null;
}

test('checkStandaloneUpdate queries GitHub releases, caches response, skips drafts/prereleases, and respects force', async () => {
  let fetches = 0;
  let tagName = 'v9.9.9';
  let draft = false;
  let prerelease = false;
  await withStandaloneEnv(async () => {
    fetches += 1;
    return new Response(JSON.stringify({
      tag_name: tagName,
      html_url: `https://github.com/mjyoke1111/EasyPlay/releases/tag/${tagName}`,
      draft,
      prerelease
    }), { status: 200 });
  }, async ({ store }) => {
    const first = await checkStandaloneUpdate(false, null);
    assert.equal(fetches, 1);
    assert.equal(first.available, true);
    assert.equal(first.current, APP_VERSION);
    assert.equal(first.latest, '9.9.9');
    assert.match(first.url ?? '', /releases\/tag\/v9\.9\.9$/);
    assert.ok(store.has(K.updateCache), 'Expected standalone update result cached in localStorage');

    // Non-forced call uses 1-hour cache without hitting GitHub again
    const second = await checkStandaloneUpdate(false, null);
    assert.equal(fetches, 1);
    assert.equal(second.latest, '9.9.9');

    // Forced call bypasses cache and ignores draft releases
    tagName = 'v9.9.10-draft';
    draft = true;
    const forcedDraft = await checkStandaloneUpdate(true, null);
    assert.equal(fetches, 2);
    assert.equal(forcedDraft.available, false);

    // Prereleases are also ignored
    draft = false;
    prerelease = true;
    const forcedPre = await checkStandaloneUpdate(true, null);
    assert.equal(fetches, 3);
    assert.equal(forcedPre.available, false);
  });
});

test('checkStandaloneUpdate integrates Android native bridge passively vs forced and handles errors gracefully', async () => {
  let nativeCheckCalls = 0;
  let nativeStatusCalls = 0;
  let networkCalls = 0;

  const nat = {
    getUpdateStatus: () => {
      nativeStatusCalls += 1;
      return JSON.stringify({
        current: APP_VERSION,
        latest: '9.8.0',
        available: true,
        downloaded: true,
        downloadedVersion: '9.8.0',
        releaseUrl: 'https://github.com/mjyoke1111/EasyPlay/releases/latest'
      });
    },
    checkForUpdate: () => {
      nativeCheckCalls += 1;
      return JSON.stringify({
        current: APP_VERSION,
        latest: '9.9.0',
        available: true,
        downloaded: false,
        releaseUrl: 'https://github.com/mjyoke1111/EasyPlay/releases/latest'
      });
    }
  };

  await withStandaloneEnv(async () => {
    networkCalls += 1;
    return new Response('rate limited', { status: 403 });
  }, async () => {
    const passive = await checkStandaloneUpdate(false, nat);
    assert.equal(nativeStatusCalls, 1);
    assert.equal(nativeCheckCalls, 0);
    assert.equal(networkCalls, 0);
    assert.equal(passive.available, true);
    assert.equal(passive.downloaded, true);
    assert.equal(passive.downloadedVersion, '9.8.0');

    // Forced check invokes checkForUpdate and handles HTTP 403 error without throwing
    const forced = await checkStandaloneUpdate(true, nat);
    assert.equal(nativeCheckCalls, 1);
    assert.equal(forced.available, true);
    assert.equal(forced.latest, '9.9.0');

    // Pure standalone error returns safe non-throwing result
    const errPassive = await checkStandaloneUpdate(false, null);
    assert.equal(errPassive.available, false);
    assert.equal(errPassive.error, undefined);

    const errForced = await checkStandaloneUpdate(true, null);
    assert.equal(errForced.available, false);
    assert.match(errForced.error ?? '', /GitHub/i);
  });
});

test('Home starting page, App startup check, and TV-safe CSS invariants are wired', () => {
  const uiRoot = resolve(process.cwd());
  const homeSrc = readFileSync(resolve(uiRoot, 'src/screens/home.tsx'), 'utf8');
  const homeSectionsSrc = readFileSync(resolve(uiRoot, 'src/screens/home-sections.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(uiRoot, 'src/App.tsx'), 'utf8');
  const chromeSrc = readFileSync(resolve(uiRoot, 'src/components/AppChrome.tsx'), 'utf8');
  const noticeSrc = readFileSync(resolve(uiRoot, 'src/update-notice.ts'), 'utf8');
  const layoutCss = readFileSync(resolve(uiRoot, 'src/styles/layout.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');

  assert.match(homeSrc, /HomeUpdateBanner/);
  assert.match(homeSrc, /shouldShowHomeUpdateBanner/);
  assert.match(homeSrc, /subscribeDismissedUpdate/);
  assert.ok(homeSrc.indexOf('<HomeUpdateBanner') < homeSrc.indexOf('className="empty-state"'));
  assert.match(noticeSrc, /easyplay:update-dismiss-sync/);
  assert.match(noticeSrc, /addEventListener\(['"]storage['"]/);
  assert.match(homeSectionsSrc, /export function HomeUpdateBanner/);
  assert.match(appSrc, /api\.update\.check\(/);
  assert.match(appSrc, /res\.available\s*\|\|\s*res\.latest/);
  assert.match(appSrc, /UPDATE_RECHECK_MS\s*=\s*5\s*\*\s*60_000/);
  assert.match(appSrc, /mainRef/);
  assert.match(appSrc, /scrollTo\(0,\s*0\)/);
  assert.match(appSrc, /addEventListener\(['"]focus['"]/);
  assert.match(appSrc, /onUpdateDownloaded/);
  assert.match(appSrc, /onUpdateProgress/);
  assert.match(chromeSrc, /easyplay:home-banner/);
  assert.match(chromeSrc, /subscribeDismissedUpdate/);
  assert.match(chromeSrc, /has-top-banner/);
  assert.match(layoutCss, /\.mobile-top\.has-top-banner/);

  const cssFiles = [
    'tokens.css',
    'layout.css',
    'cards.css',
    'mobile.css',
    'tv.css',
    'overlays.css',
    'screens.css',
    'title.css',
    'player.css'
  ];
  for (const name of cssFiles) {
    const raw = readFileSync(resolve(uiRoot, 'src/styles', name), 'utf8');
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/(^|[;\s{])inset\s*:/.test(css), false, `${name} must not use inset shorthand`);
    assert.equal(/#[0-9a-fA-F]{8}\b/.test(css), false, `${name} must not use 8-digit #rrggbbaa colors`);

    const blocks = css.match(/[^{}]+\{[^{}]*\}/g) ?? [];
    for (const block of blocks) {
      const braceIdx = block.indexOf('{');
      const sel = block.slice(0, braceIdx).trim();
      const body = block.slice(braceIdx + 1, -1).trim();
      if (sel.includes(':focus-visible')) {
        assert.equal(sel.includes(','), false, `${name} must not comma-group :focus-visible selector: ${sel}`);
        assert.equal(
          /(?:^|[^a-zA-Z0-9_-]):focus(?![-a-zA-Z0-9_])/.test(sel),
          false,
          `${name} must not group :focus and :focus-visible in same block: ${sel}`
        );
      }
      const parts = sel.split(',').map((s) => s.trim());
      if (parts.includes('[data-nav]:focus')) {
        assert.ok(
          name === 'tokens.css' || name === 'layout.css',
          `${name} must not contain bare [data-nav]:focus selector`
        );
        assert.equal(body.includes('var(--focus)'), false, `${name} bare [data-nav]:focus must not apply focus ring`);
        for (const decl of body.split(';').map((d) => d.trim()).filter(Boolean)) {
          const [prop, val = ''] = decl.split(':').map((s) => s.trim());
          if (prop === 'outline' || prop === 'box-shadow') {
            assert.equal(val, 'none', `${name} bare [data-nav]:focus ${prop} must be none, got ${val}`);
          }
        }
      }
    }
  }

  const tokensCss = readFileSync(resolve(uiRoot, 'src/styles/tokens.css'), 'utf8');
  const themeBg = (theme: string): string => {
    const m = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`).exec(tokensCss);
    assert.ok(m, `tokens.css missing [data-theme="${theme}"] block`);
    const bgMatch = /--bg\s*:\s*([^;]+);/.exec(m![1]);
    assert.ok(bgMatch, `tokens.css [data-theme="${theme}"] missing --bg`);
    return bgMatch![1].trim().toUpperCase();
  };
  assert.equal(themeBg('midnight'), '#0E0C13');
  assert.equal(themeBg('amoled'), '#000000');
  assert.equal(themeBg('daylight'), '#F5F6FA');

  const mobileCss = readFileSync(resolve(uiRoot, 'src/styles/mobile.css'), 'utf8');
  assert.doesNotMatch(mobileCss, /@media\s*\(max-width:\s*380px\)[\s\S]*?\.brand-inline\s+\.brand-name/);
  assert.match(mobileCss, /@media\s*\(max-width:\s*310px\)[\s\S]*?\.brand-inline\s+\.brand-name/);
  assert.match(mobileCss, /\.menu-sheet\b/);
  assert.match(mobileCss, /\.hero\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;/);
  assert.match(mobileCss, /\.hero-dots\s*\{[^}]*position:\s*relative;/);

  assert.match(tokensCss, /@media\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*?:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;/);
  assert.match(layoutCss, /@media\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*?:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;/);

  assert.match(tokensCss, /html\.input-kbd\s+\[data-nav\]:focus\s*\{[^}]*box-shadow:\s*var\(--focus\)/);
  assert.match(layoutCss, /html\.input-kbd\s+\[data-nav\]:focus\s*\{[^}]*box-shadow:\s*var\(--focus\)/);
  assert.match(tvCss, /html\.is-tv\s+\[data-nav\]:focus[\s\S]*?\{[^}]*outline:/);
  assert.match(tvCss, /html\.is-tv\s+\[data-nav\]:focus-visible\s*\{[^}]*outline:/);
  assert.match(tvCss, /\.no-flex-gap\s+\.update-banner\s*>/);
  assert.match(tvCss, /\.no-flex-gap\s+\.update-banner-actions\s*>/);
});

test('mergeUpdateNotices preserves downloaded flags and monotonic progress, and resets on superseding version', () => {
  assert.equal(mergeUpdateNotices(null, null, '3.7.0'), null);

  const initial = mergeUpdateNotices(null, {
    current: '3.7.0',
    latest: 'v9.9.9',
    available: true,
    downloadPercent: 35
  }, '3.7.0');
  assert.ok(initial);
  assert.equal(initial!.latest, '9.9.9');
  assert.equal(initial!.downloaded, false);
  assert.equal(initial!.downloadPercent, 35);
  assert.equal(mergeUpdateNotices(initial, null, '3.7.0'), initial);

  // Lower or omitted progress does not regress downloadPercent for the same version
  const lower = mergeUpdateNotices(initial, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    downloadPercent: 15
  }, '3.7.0');
  assert.equal(lower!.downloadPercent, 35);

  const omittedPct = mergeUpdateNotices(lower, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true
  }, '3.7.0');
  assert.equal(omittedPct!.downloadPercent, 35);

  // Higher progress advances monotonically
  const higher = mergeUpdateNotices(omittedPct, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    downloadPercent: 72
  }, '3.7.0');
  assert.equal(higher!.downloadPercent, 72);

  // Downloaded state & downloadedVersion default/preserve across subsequent refreshes for same version
  const downloadedDefaultVer = mergeUpdateNotices(higher, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    downloaded: true
  }, '3.7.0');
  assert.equal(downloadedDefaultVer!.downloaded, true);
  assert.equal(downloadedDefaultVer!.downloadedVersion, '9.9.9');
  assert.equal(downloadedDefaultVer!.downloadPercent, 100);

  const downloadedExplicit = mergeUpdateNotices(higher, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    downloaded: true,
    downloadedVersion: 'v9.9.9'
  }, '3.7.0');
  assert.equal(downloadedExplicit!.downloaded, true);
  assert.equal(downloadedExplicit!.downloadedVersion, '9.9.9');
  assert.equal(downloadedExplicit!.downloadPercent, 100);

  const afterDownloadStalePoll = mergeUpdateNotices(downloadedExplicit, {
    current: '3.7.0',
    latest: '9.9.9',
    available: true,
    downloadPercent: 10
  }, '3.7.0');
  assert.equal(afterDownloadStalePoll!.downloaded, true);
  assert.equal(afterDownloadStalePoll!.downloadedVersion, '9.9.9');
  assert.equal(afterDownloadStalePoll!.downloadPercent, 100);

  // Newer superseding release resets downloaded state and progress
  const superseded = mergeUpdateNotices(downloadedExplicit, {
    current: '3.7.0',
    latest: 'v10.0.0',
    available: true,
    downloadPercent: 5
  }, '3.7.0');
  assert.equal(superseded!.latest, '10.0.0');
  assert.equal(superseded!.downloaded, false);
  assert.equal(superseded!.downloadedVersion, undefined);
  assert.equal(superseded!.downloadPercent, 5);
});

test('checkStandaloneUpdate falls back to HTML page on 403 rate limit, avoids caching failures with 60s backoff, and isolates BYO URLs', async () => {
  // 1. parseReleaseTagFromHtml & BYO URL isolation checks
  assert.equal(parseReleaseTagFromHtml(''), '');
  assert.equal(parseReleaseTagFromHtml('<html>nope</html>'), '');
  assert.equal(parseReleaseTagFromHtml('<a href="/mjyoke1111/EasyPlay/releases/tag/v9.9.9">9.9.9</a>'), '9.9.9');
  assert.equal(
    parseReleaseTagFromHtml('https://github.com/mjyoke1111/EasyPlay-Tizen/releases/tag/v3.8.2-rc.1'),
    '3.8.2-rc.1'
  );
  assert.equal(parseReleaseTagFromHtml('/releases/tag/3.8.5'), '3.8.5');

  const uiRoot = resolve(process.cwd());
  const personalSrc = readFileSync(resolve(uiRoot, 'src/standalone/personal.ts'), 'utf8');
  const noticeSrc = readFileSync(resolve(uiRoot, 'src/update-notice.ts'), 'utf8');
  assert.equal(UPDATE_RELEASE_URL, 'https://github.com/mjyoke1111/EasyPlay/releases/latest');
  assert.equal(UPDATE_RELEASE_URL.includes('EasyPlay-Tizen'), false);
  assert.match(personalSrc, /VITE_BYO_SOURCES === '1'[\s\S]*?EasyPlay-Tizen\/releases\/latest[\s\S]*?EasyPlay\/releases\/latest/);
  assert.match(noticeSrc, /VITE_BYO_SOURCES === '1'[\s\S]*?EasyPlay-Tizen\/releases\/latest[\s\S]*?EasyPlay\/releases\/latest/);

  // 2. HTTP 403 rate limit on api.github.com falls back to SA_UPDATE_PAGE HTML
  const requestedUrls: string[] = [];
  await withStandaloneEnv(async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    assert.equal(url.includes('EasyPlay-Tizen'), false, 'Non-BYO standalone check must not hit EasyPlay-Tizen');
    if (url.includes('api.github.com')) {
      return new Response('rate limited', { status: 403 });
    }
    return new Response('<link rel="canonical" href="https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9">', {
      status: 200
    });
  }, async ({ store }) => {
    const res = await checkStandaloneUpdate(false, null);
    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[0], /api\.github\.com\/repos\/mjyoke1111\/EasyPlay\/releases\/latest$/);
    assert.match(requestedUrls[1], /github\.com\/mjyoke1111\/EasyPlay\/releases\/latest$/);
    assert.equal(res.available, true);
    assert.equal(res.current, APP_VERSION);
    assert.equal(res.latest, '9.9.9');
    assert.match(res.url ?? '', /github\.com\/mjyoke1111\/EasyPlay\/releases\/tag\/v9\.9\.9$/);
    assert.ok(store.has(K.updateCache), 'Expected successful HTML fallback update check to be cached');
  });

  // 3. Failed responses are not cached in localStorage and enforce 60s backoff
  const realNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  let fetchCalls = 0;
  let apiShouldSucceed = false;
  try {
    await withStandaloneEnv(async (input) => {
      const url = String(input);
      fetchCalls += 1;
      if (apiShouldSucceed && url.includes('api.github.com')) {
        return new Response(JSON.stringify({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9'
        }), { status: 200 });
      }
      if (url.includes('api.github.com')) return new Response('rate limited', { status: 403 });
      return new Response('unavailable', { status: 503 });
    }, async ({ store }) => {
      const firstFail = await checkStandaloneUpdate(false, null);
      assert.equal(fetchCalls, 2);
      assert.equal(firstFail.available, false);
      assert.equal(firstFail.error, undefined);
      assert.equal(store.has(K.updateCache), false, 'Failed update checks must not write K.updateCache');

      // Within 60s backoff: non-forced call skips network without writing cache
      fakeNow += 30_000;
      const backedOff = await checkStandaloneUpdate(false, null);
      assert.equal(fetchCalls, 2);
      assert.equal(backedOff.available, false);
      assert.equal(store.has(K.updateCache), false);

      // Forced call bypasses backoff and still refuses to write cache on failure
      const forcedFail = await checkStandaloneUpdate(true, null);
      assert.equal(fetchCalls, 4);
      assert.equal(forcedFail.available, false);
      assert.match(forcedFail.error ?? '', /GitHub/i);
      assert.equal(store.has(K.updateCache), false);

      // Past 60s backoff: non-forced call retries and caches recovery
      fakeNow += 61_000;
      apiShouldSucceed = true;
      const recovered = await checkStandaloneUpdate(false, null);
      assert.equal(fetchCalls, 5);
      assert.equal(recovered.available, true);
      assert.equal(recovered.latest, '9.9.9');
      assert.equal(store.has(K.updateCache), true);
    });
  } finally {
    Date.now = realNow;
  }
});

test('checkStandaloneUpdate re-verifies negative cache >60s on cold boot, uses 5m TTL, and bypasses 24h SWR stale cache', async () => {
  const realNow = Date.now;
  let fakeNow = 5_000_000;
  Date.now = () => fakeNow;
  const apiUrl = 'https://api.github.com/repos/mjyoke1111/EasyPlay/releases/latest';
  const swrKey = `easyplay.sa.swr.v1:${apiUrl}`;
  try {
    // 1. Cold boot with cached available=false older than 60s immediately re-verifies and bypasses stale SWR
    let fetches = 0;
    await withStandaloneEnv(async () => {
      fetches += 1;
      return new Response(JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9'
      }), { status: 200 });
    }, async ({ store }) => {
      store.set(K.updateCache, JSON.stringify({
        at: fakeNow - 90_000,
        info: { current: APP_VERSION, available: false }
      }));
      store.set(swrKey, JSON.stringify({
        at: fakeNow - 10 * 60_000,
        text: JSON.stringify({ tag_name: `v${APP_VERSION}` })
      }));

      const res = await checkStandaloneUpdate(false, null);
      assert.equal(fetches, 1);
      assert.equal(res.available, true);
      assert.equal(res.latest, '9.9.9');
    });

    // 2. Cold boot with negative cache <= 60s returns cached without hitting network, then re-checks after 5m
    fetches = 0;
    let latestTag = `v${APP_VERSION}`;
    await withStandaloneEnv(async () => {
      fetches += 1;
      return new Response(JSON.stringify({
        tag_name: latestTag,
        html_url: `https://github.com/mjyoke1111/EasyPlay/releases/tag/${latestTag}`
      }), { status: 200 });
    }, async ({ store }) => {
      store.set(K.updateCache, JSON.stringify({
        at: fakeNow - 30_000,
        info: { current: APP_VERSION, latest: APP_VERSION, available: false }
      }));
      store.set(swrKey, JSON.stringify({
        at: fakeNow - 6 * 60_000,
        text: JSON.stringify({ tag_name: `v${APP_VERSION}` })
      }));

      const freshCold = await checkStandaloneUpdate(false, null);
      assert.equal(fetches, 0);
      assert.equal(freshCold.available, false);

      // Advance past 5m TTL while stale SWR still exists; must fetch live release instead of re-stamping SWR
      fakeNow += 5 * 60_000;
      latestTag = 'v9.9.9';
      const after5m = await checkStandaloneUpdate(false, null);
      assert.equal(fetches, 1);
      assert.equal(after5m.available, true);
      assert.equal(after5m.latest, '9.9.9');
    });
  } finally {
    Date.now = realNow;
  }
});
