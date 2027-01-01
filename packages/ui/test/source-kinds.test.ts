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
