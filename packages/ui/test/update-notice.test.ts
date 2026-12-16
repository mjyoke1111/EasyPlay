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
  normalizeUpdateNotice,
  readDismissedUpdateVersion,
  shouldShowHomeUpdateBanner,
  stripVersionPrefix
} from '../src/update-notice';
import { checkStandaloneUpdate, resetStandaloneUpdateBackoff } from '../src/standalone/personal';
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

test('dismissed update version persists in localStorage and re-surfaces on newer releases', async () => {
  await withStandaloneEnv(async () => new Response('{}'), () => {
    const notice371 = normalizeUpdateNotice({ current: '3.7.0', latest: '3.7.1', available: true }, '3.7.0');
    const notice380 = normalizeUpdateNotice({ current: '3.7.0', latest: '3.8.0', available: true }, '3.7.0');

    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), true);
    dismissUpdateVersion('v3.7.1');
    assert.equal(lsKeyRead(DISMISSED_UPDATE_KEY), '3.7.1');
    assert.equal(readDismissedUpdateVersion(), '3.7.1');
    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), false);

    // Newer version clears dismissal match automatically
    assert.equal(shouldShowHomeUpdateBanner(notice380, readDismissedUpdateVersion()), true);

    clearDismissedUpdate();
    assert.equal(readDismissedUpdateVersion(), '');
    assert.equal(shouldShowHomeUpdateBanner(notice371, readDismissedUpdateVersion()), true);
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
  const layoutCss = readFileSync(resolve(uiRoot, 'src/styles/layout.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');

  assert.match(homeSrc, /HomeUpdateBanner/);
  assert.match(homeSrc, /shouldShowHomeUpdateBanner/);
  assert.match(homeSectionsSrc, /export function HomeUpdateBanner/);
  assert.match(appSrc, /api\.update\.check\(/);
  assert.match(appSrc, /onUpdateDownloaded/);
  assert.match(appSrc, /onUpdateProgress/);

  assert.equal(/(^|[;\s{])inset\s*:/.test(layoutCss), false);
  assert.equal(/#[0-9a-fA-F]{8}\b/.test(layoutCss), false);
  assert.match(tvCss, /\.no-flex-gap\s+\.update-banner\s*>/);
  assert.match(tvCss, /\.no-flex-gap\s+\.update-banner-actions\s*>/);
});
