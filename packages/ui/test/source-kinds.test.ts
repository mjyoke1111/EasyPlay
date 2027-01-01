import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceChips, sourceGroupLabel, SITES_SHOWN, nextShowLimit, visibleSourceCount, type TitleSourceEntry } from '../src/screens/source-kinds';

const entry = (key: string, group: string | undefined, direct = false, favorited = false): TitleSourceEntry => ({
  key, host: key, url: `https://${key}.example/`, group, direct, favorited
});

test('Best holds direct links + favourites; every other provider appears under exactly one group', () => {
  const entries = [
    entry('a', 'Stream Aggregators', true, false),
    entry('b', 'Stream Aggregators', false, true),
    entry('c', 'Stream Aggregators'),
    entry('d', 'Multi-Server'),
    entry('e', 'Dedicated-Server'),
    entry('f', 'Multi-Server')
  ];
  const chips = buildSourceChips(entries, ['Stream Aggregators', 'Dedicated-Server', 'Multi-Server']);
  assert.deepEqual(chips.map((c) => [c.id, c.label, c.items.length]), [
    ['best', 'Best', 2],
    ['Stream Aggregators', 'All-in-one', 1],
    ['Dedicated-Server', 'One server', 1],
    ['Multi-Server', 'Many servers', 2]
  ]);
  const allKeys = chips.reduce<string[]>((a, c) => a.concat(c.items.map((x) => x.key)), []);
  assert.equal(new Set(allKeys).size, allKeys.length);
  assert.equal(allKeys.length, entries.length);
});

test('group labels map to screenshot names and unknown sections drop Streaming', () => {
  assert.equal(sourceGroupLabel('Stream Aggregators'), 'All-in-one');
  assert.equal(sourceGroupLabel('Dedicated-Server'), 'One server');
  assert.equal(sourceGroupLabel('Multi-Server'), 'Many servers');
  assert.equal(sourceGroupLabel('Free w/ Ads'), 'Free with ads');
  assert.equal(sourceGroupLabel('Cartoon Streaming'), 'Cartoons');
  assert.equal(sourceGroupLabel('Drama Streaming'), 'Drama');
  assert.equal(sourceGroupLabel('Live Sports'), 'Live Sports');
});

test('ten shown initially then More adds ten in place per chip', () => {
  assert.equal(SITES_SHOWN, 10);
  const entries = Array.from({ length: 36 }, (_, i) => entry(`s${i}`, 'Multi-Server'));
  const chips = buildSourceChips(entries);
  const chip = chips[0];
  assert.equal(chip.items.length, 36);
  let limit = visibleSourceCount(chip.items.length, SITES_SHOWN);
  assert.equal(limit, 10);
  limit = nextShowLimit(chip.items.length, limit);
  assert.equal(limit, 20);
  limit = nextShowLimit(chip.items.length, limit);
  assert.equal(limit, 30);
  limit = nextShowLimit(chip.items.length, limit);
  assert.equal(limit, 36);
  limit = nextShowLimit(chip.items.length, limit);
  assert.equal(limit, 36);
});

test('chip with fewer than ten items shows all and has no More', () => {
  const chips = buildSourceChips([entry('a', 'Dedicated-Server'), entry('b', 'Dedicated-Server')]);
  assert.equal(chips[0].items.length, 2);
  assert.equal(visibleSourceCount(2, SITES_SHOWN), 2);
  assert.equal(nextShowLimit(2, 10), 2);
});

test('entry with no group falls under Other instead of disappearing', () => {
  const chips = buildSourceChips([entry('x', undefined)]);
  assert.deepEqual(chips.map((c) => [c.id, c.items.length]), [['Other', 1]]);
});

test('manual provider tap: chosen link is first, remaining ranked links follow, search-only last, no duplicates', () => {
  const { manualChainOrder } = require('../src/screens/source-kinds') as typeof import('../src/screens/source-kinds');
  const direct = [
    { url: 'https://a.example/1', host: 'A' },
    { url: 'https://b.example/2', host: 'B' },
    { url: 'https://c.example/3', host: 'C' }
  ];
  // Tap on the 3rd provider (e.g. after expanding More past the first ten).
  const chain = manualChainOrder({
    chosen: direct[2],
    direct,
    searchOnly: [{ url: 'https://s.example/', host: 'Search Site', name: 'Search Site' }],
    titleName: 'Some Title'
  });
  assert.deepEqual(chain.map((c) => c.host), ['C', 'A', 'B', 'Search Site']);
  assert.equal(chain[0].url, 'https://c.example/3');
  assert.equal(chain[3].search, true);
  assert.equal(chain[3].query, 'Some Title');
  // No duplicate when the chosen link is also present in `direct`.
  assert.equal(new Set(chain.map((c) => c.url)).size, chain.length);
});

test('manual provider tap for a search-only provider keeps its URL first (no index drift)', () => {
  const { manualChainOrder } = require('../src/screens/source-kinds') as typeof import('../src/screens/source-kinds');
  const chain = manualChainOrder({
    chosen: { url: 'https://search.example/', host: 'Search Site', search: true },
    direct: [{ url: 'https://a.example/1', host: 'A' }],
    searchOnly: [{ url: 'https://other.example/', host: 'Other', name: 'Other' }],
    titleName: 'T'
  });
  assert.deepEqual(chain.map((c) => c.url), ['https://search.example/', 'https://a.example/1', 'https://other.example/']);
  assert.equal(chain[0].search, true);
});

test('mirror tap: chosen mirror URL first, remaining direct links follow, no duplicate fallback', () => {
  const { manualChainOrder } = require('../src/screens/source-kinds') as typeof import('../src/screens/source-kinds');
  const direct = [
    { url: 'https://a.example/1', host: 'A' },
    { url: 'https://b.example/2', host: 'B' },
    { url: 'https://c.example/3', host: 'C' }
  ];
  const mirrorUrl = 'https://mirror-b.example/2';
  const chain = manualChainOrder({
    chosen: { url: mirrorUrl, host: 'B' },
    direct: direct.filter((d) => d.url !== 'https://b.example/2' && d.url !== mirrorUrl),
    searchOnly: [{ url: 'https://s.example/', host: 'Search Site', name: 'Search Site' }],
    titleName: 'Some Title'
  });
  assert.equal(chain[0].url, mirrorUrl);
  assert.deepEqual(chain.map((c) => c.host), ['B', 'A', 'C', 'Search Site']);
  assert.equal(chain[3].search, true);
  assert.equal(chain[3].query, 'Some Title');
  // A mirror URL that is also present in the ranked direct list never repeats.
  const dup = manualChainOrder({
    chosen: { url: 'https://a.example/1', host: 'A' },
    direct,
    searchOnly: [],
    titleName: 'Some Title'
  });
  assert.deepEqual(dup.map((c) => c.url), ['https://a.example/1', 'https://b.example/2', 'https://c.example/3']);
});
