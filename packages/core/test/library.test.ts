import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { continueTitle, episodeInTitle, stripEpisode, titleKey, sameTitle, episodeLabel, isAudioLabel, nextEpisodeAfter } from '../src/library.js';

/**
 * "One card per title": the card is keyed on the title, so
 * the name a page shows must reduce to the same words on every site and for
 * every episode of the same show.
 */

test('the episode a page title says is read back', () => {
  assert.equal(episodeInTitle('Verity S1:E2 | Site'), 'S1 E2');
  assert.equal(episodeInTitle('Verity S01E02'), 'S1 E2');
  assert.equal(episodeInTitle('Verity S1 x E2'), 'S1 E2');
  assert.equal(episodeInTitle('Verity Season 3 Episode 12'), 'S3 E12');
  assert.equal(episodeInTitle('Verity Episode 5'), 'E5');
  assert.equal(episodeInTitle('Verity Ep. 5'), 'E5');
  assert.equal(episodeInTitle('Verity (2026)'), '');
});

test('the episode is removed from the card name, not just trimmed', () => {
  assert.equal(stripEpisode('Verity S1:E2'), 'Verity');
  assert.equal(stripEpisode('Verity S1 E2'), 'Verity');
  assert.equal(stripEpisode('Verity Season 1 Episode 2'), 'Verity');
  assert.equal(stripEpisode('Verity Episode 5'), 'Verity');
  assert.equal(stripEpisode('Verity'), 'Verity');
});

test('a site\'s search-engine words are dropped from the card name', () => {
  assert.equal(continueTitle('Watch Verity Online Free | FixtureSite', 'FixtureSite'), 'Verity');
  assert.equal(continueTitle('Stream Verity HD | FixtureSite', 'FixtureSite'), 'Verity');
  assert.equal(continueTitle('Verity | FixtureSite', 'FixtureSite'), 'Verity');
  // a year the watch page added is not part of the title
  assert.equal(continueTitle('Verity (2026)', 'FixtureSite'), 'Verity');
});

test('a page that only carries a site tagline names no title', () => {
  assert.equal(continueTitle('Movies, TV Shows & Anime', 'FixtureSite'), '');
  assert.equal(continueTitle('FixtureSite', 'FixtureSite'), '');
  assert.equal(continueTitle('', 'FixtureSite'), '');
});

test('the same show is the same card across sites, case, accents and years', () => {
  assert.ok(sameTitle('Verity', 'Verity (2026)'));
  assert.ok(sameTitle('Amélie', 'amelie'));
  assert.ok(sameTitle('Breaking  Bad', 'breaking bad'));
  assert.ok(!sameTitle('Verity', 'Verity II'));
  assert.equal(titleKey('Verity (2026)'), 'verity');
  assert.equal(titleKey('Amélie'), 'amelie');
});

test('the card subtitle is the episode, or "Movie"', () => {
  assert.equal(episodeLabel(2, 3), 'S2E3');
  assert.equal(episodeLabel(undefined, 3), 'E3');
  assert.equal(episodeLabel(undefined, undefined), 'Movie');
});

test('audioLabel distinguishes real languages from server/quality names', () => {
  for (const ok of [
    'Sub',
    'Dub',
    'English',
    'Hindi BigBang',
    'English, Japanese, French',
    'Latin American Spanish',
    'Japanese (Original)',
    'हिन्दी'
  ]) {
    assert.equal(isAudioLabel(ok), true, `expected audioLabel=true for "${ok}"`);
  }
  for (const bad of ['Tsuki', 'Check more', 'Check more #2', '1080p', 'Auto', '4K', 'HD', 'Vidora', 'Server 1']) {
    assert.equal(isAudioLabel(bad), false, `expected audioLabel=false for "${bad}"`);
  }
});

test('nextEpisodeAfter advances within a season and across season boundaries', () => {
  const eps = [
    { season: 1, number: 1 },
    { season: 1, number: 2 },
    { season: 2, number: 1 }
  ];
  assert.deepEqual(nextEpisodeAfter(eps, 1, 1), { season: 1, number: 2 });
  assert.deepEqual(nextEpisodeAfter(eps, 1, 2), { season: 2, number: 1 });
  assert.equal(nextEpisodeAfter(eps, 2, 1), null);
});

test('nextEpisodeAfter skips duplicate episode entries instead of looping', () => {
  const dupes = [
    { season: 1, number: 1 },
    { season: 1, number: 1 },
    { season: 1, number: 2 }
  ];
  assert.deepEqual(nextEpisodeAfter(dupes, 1, 1), { season: 1, number: 2 });
});

test('titleKey preserves non-Latin vowel marks while stripping Latin diacritics', () => {
  assert.equal(titleKey('Amélie'), 'amelie');
  assert.equal(titleKey('दंगल'), 'दंगल');
  assert.notEqual(titleKey('काला'), titleKey('किल'));
  assert.equal(titleKey('進撃の巨人'), '進撃の巨人');
});

test('packages/core/src contains zero forbidden ES2018+ runtime APIs or regex escapes (Tizen 5.0 / Chrome 63 compat)', () => {
  const srcDir = path.resolve(__dirname, '..', '..', 'src');
  const forbidden: Array<[string, RegExp]> = [
    ['.matchAll(', /\.matchAll\s*\(/],
    ['.flatMap(', /\.flatMap\s*\(/],
    ['.flat(', /\.flat\s*\(/],
    ['.replaceAll(', /\.replaceAll\s*\(/],
    ['.at(', /\.at\s*\(/],
    ['Object.fromEntries', /\bObject\.fromEntries\b/],
    ['Object.hasOwn', /\bObject\.hasOwn\b/],
    ['Promise.allSettled', /\bPromise\.allSettled\b/],
    ['structuredClone', /\bstructuredClone\b/],
    ['.trimStart(', /\.trimStart\s*\(/],
    ['.trimEnd(', /\.trimEnd\s*\(/],
    ['globalThis', /\bglobalThis\b/],
    ['ES2018 \\p{ / \\P{ regex escapes', /\\[pP]\{/],
    ['ES2018 lookbehind regex', /\(\?<[=!]/]
  ];
  const tsFiles = fs.readdirSync(srcDir).filter((name) => name.endsWith('.ts'));
  assert.ok(tsFiles.length >= 9, `expected core src .ts files, found ${tsFiles.length}`);
  for (const name of tsFiles) {
    const text = fs.readFileSync(path.join(srcDir, name), 'utf8');
    for (const [label, re] of forbidden) {
      assert.equal(re.test(text), false, `${name} contains Chrome-63-incompatible ${label}`);
    }
  }
});
