import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_NAV_TABS,
  defaultNavTabs,
  mergeFavoriteSites,
  normalizeNavTabs,
  normalizeStartTab,
  parseMdbBatchResponse,
  parseMdbRatings,
  parseSourceIndex,
  parseWorkingSites,
  siteWorkingStatus
} from '../src/index.js';

test('parseSourceIndex extracts HTTPS workingUrl and rejects non-HTTPS working field', () => {
  const ok = parseSourceIndex(JSON.stringify({
    name: 'Test Index',
    working: 'https://example.org/working.json',
    sources: [{ id: 's1', name: 'Site 1', type: 'sites', url: 'https://example.org/sites.json' }]
  }));
  assert.equal(ok.validJson, true);
  assert.equal(ok.workingUrl, 'https://example.org/working.json');

  const bad = parseSourceIndex(JSON.stringify({
    name: 'Test Index',
    working: 'http://insecure.example.org/working.json',
    sources: [{ id: 's1', name: 'Site 1', type: 'sites', url: 'https://example.org/sites.json' }]
  }));
  assert.equal(bad.workingUrl, undefined);
});

test('parseWorkingSites enforces 7-day staleness guard and siteWorkingStatus scores 1 / 0 / -1', () => {
  const nowSec = 1_800_000_000;
  const fresh = parseWorkingSites(JSON.stringify({
    at: nowSec - 3600,
    sites: {
      goodsite: { movie: 0, episode: 1, anime: 2 },
      oldsite: { movie: 3 }
    }
  }), nowSec);
  assert.equal(siteWorkingStatus(fresh, 'https://www.goodsite.xyz/watch/1', 'movie'), 1);
  assert.equal(siteWorkingStatus(fresh, 'goodsite.xyz', 'episode'), 0);
  assert.equal(siteWorkingStatus(fresh, 'goodsite.xyz', 'anime'), -1);
  assert.equal(siteWorkingStatus(fresh, 'oldsite.com', 'movie'), -1);
  assert.equal(siteWorkingStatus(fresh, 'unknown.test', 'movie'), 0);

  const stale = parseWorkingSites(JSON.stringify({
    at: nowSec - 8 * 86_400,
    sites: { goodsite: { movie: 0 } }
  }), nowSec);
  assert.deepEqual(stale, {});
});

test('mergeFavoriteSites deduplicates moved domains by stem and preserves saved mirrors', () => {
  const favs = [
    { url: 'https://vidplay.old/watch' },
    { url: 'https://mirror.alpha.net/watch' }
  ];
  const catalog = [
    { url: 'https://vidplay.new/watch' },
    { url: 'https://alpha.net/watch', mirrors: ['https://mirror.alpha.net/watch'] },
    { url: 'https://beta.org/watch' }
  ];
  const merged = mergeFavoriteSites(favs, catalog);
  assert.deepEqual(
    merged.map((x) => x.url),
    ['https://vidplay.new/watch', 'https://mirror.alpha.net/watch', 'https://beta.org/watch']
  );
});

test('normalizeNavTabs and normalizeStartTab preserve order, append missing tabs, and keep >=1 visible', () => {
  const defaults = defaultNavTabs();
  assert.equal(defaults.length, CANONICAL_NAV_TABS.length);

  const custom = normalizeNavTabs([
    { id: 'movies', label: 'Movies', hash: '/movies', enabled: true },
    { id: 'home', label: 'Home', hash: '/home', enabled: false }
  ]);
  assert.equal(custom[0].id, 'movies');
  assert.equal(custom.find((t) => t.id === 'home')?.enabled, false);
  assert.equal(custom.length, CANONICAL_NAV_TABS.length);

  // Disabled startTab falls back to first enabled tab (with leading slash hash)
  assert.equal(normalizeStartTab('home', custom), '/movies');
  assert.equal(normalizeStartTab('movies', custom), '/movies');

  // Cannot disable every tab
  const allOff = normalizeNavTabs(CANONICAL_NAV_TABS.map((t) => ({ ...t, enabled: false })));
  assert.ok(allOff.some((t) => t.enabled));
});

test('parseMdbRatings extracts rtUrl/imdbUrl and parseMdbBatchResponse parses IMDb + RT scores', () => {
  const full = parseMdbRatings({
    imdbid: 'tt1234567',
    ratings: [
      { source: 'imdb', value: 8.4, score: 84, url: 'https://www.imdb.com/title/tt1234567/' },
      { source: 'tomatoes', value: 92, score: 92, url: 'https://www.rottentomatoes.com/m/example' }
    ]
  });
  assert.equal(full?.imdbUrl, 'https://www.imdb.com/title/tt1234567/');
  assert.equal(full?.rtUrl, 'https://www.rottentomatoes.com/m/example');

  const batch = parseMdbBatchResponse([
    {
      imdbid: 'tt1234567',
      ratings: [
        { source: 'imdb', value: 7.9, score: 79 },
        { source: 'tomatoes', value: 88, score: 88, url: 'https://www.rottentomatoes.com/m/foo' }
      ]
    },
    { imdbid: 'invalid', ratings: [] }
  ]);
  assert.equal(batch.tt1234567?.imdb, '7.9');
  assert.equal(batch.tt1234567?.rt, '88%');
  assert.equal(batch.tt1234567?.rtUrl, 'https://www.rottentomatoes.com/m/foo');
  assert.equal(batch.invalid, undefined);
});
