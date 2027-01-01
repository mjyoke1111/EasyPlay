import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { catalogFeedExtra, isCatalogSectionItem } from '../src/screens/catalog';

const readSrc = (rel: string): string => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

test('unified catalog feed extras follow server listing/filter semantics', () => {
  // Anime: listing key alone, or animegenre + sort=<listing>.
  assert.equal(catalogFeedExtra('anime', 'popular', '', ''), 'popular');
  assert.equal(catalogFeedExtra('anime', 'new', '', ''), 'new');
  assert.equal(catalogFeedExtra('anime', 'rated', '', 'Action'), 'animegenre=Action&sort=rated');
  assert.equal(catalogFeedExtra('anime', 'classics', '', ''), 'classics');
  assert.equal(catalogFeedExtra('anime', 'new', 'Hindi', ''), 'new', 'anime has no language filter');

  // Movies/TV: popular is the bare row, others are server sort flags.
  assert.equal(catalogFeedExtra('movie', 'popular', '', ''), '');
  assert.equal(catalogFeedExtra('movie', 'new', '', ''), 'new');
  assert.equal(catalogFeedExtra('series', 'rated', '', ''), 'rated');
  assert.equal(catalogFeedExtra('series', 'classics', '', ''), 'classics');

  // Language (optionally + genre) carries the server sort flag.
  assert.equal(catalogFeedExtra('movie', 'popular', 'Hindi', ''), 'lang:Hindi');
  assert.equal(catalogFeedExtra('movie', 'new', 'Hindi', ''), 'lang:Hindi&sort=new');
  assert.equal(catalogFeedExtra('series', 'classics', 'English', 'Sci-Fi & Fantasy'), 'lang:English&genre=Sci-Fi%20%26%20Fantasy&sort=classics');

  // Genre-only rows carry the server sort flag so listing order/filtering is global.
  assert.equal(catalogFeedExtra('movie', 'rated', '', 'Action'), 'genre=Action&sort=rated');
  assert.equal(catalogFeedExtra('series', 'new', '', 'Drama'), 'genre=Drama&sort=new');
  assert.equal(catalogFeedExtra('movie', 'classics', '', 'Comedy'), 'genre=Comedy&sort=classics');
  assert.equal(catalogFeedExtra('movie', 'popular', '', 'Action'), 'genre=Action');
});

test('unified catalog section guard keeps Movies / TV / Anime items apart', () => {
  const movie = { type: 'movie', id: 'm1', name: 'M' } as never;
  const series = { type: 'series', id: 's1', name: 'S' } as never;
  const animeSeries = { type: 'series', id: 'a1', name: 'A', anime: true } as never;
  assert.equal(isCatalogSectionItem('movie', movie), true);
  assert.equal(isCatalogSectionItem('movie', series), false);
  assert.equal(isCatalogSectionItem('movie', animeSeries), false);
  assert.equal(isCatalogSectionItem('series', series), true);
  assert.equal(isCatalogSectionItem('series', animeSeries), false);
  assert.equal(isCatalogSectionItem('anime', animeSeries), true);
  assert.equal(isCatalogSectionItem('anime', series), false);
});

test('catalog screen uses one shared Aniyomi-style layout for all three sections', () => {
  const src = readSrc('src/screens/catalog.tsx');
  assert.doesNotMatch(src, /SeriesRail platform="filmseries"/);
  assert.doesNotMatch(src, /SeriesRail platform="matureseries"/);
  assert.doesNotMatch(src, /Watch on/);
  assert.doesNotMatch(src, /FilterSortBar/);
  assert.match(src, /const LISTINGS = \[[\s\S]*Popular[\s\S]*Latest[\s\S]*Top rated[\s\S]*Classics/);
  assert.match(src, /const \[filtersOpen, setFiltersOpen\] = useState\(false\)/);
  assert.match(src, /className="catalog-filters"/);
  assert.match(src, /useCatalogFeed<CatalogTitle>/);
  assert.match(src, /useInfiniteSentinel\(sentinelRef/);
  // Sports tab sentinels re-arm per batch via the watch key.
  assert.match(src, /useInfiniteSentinel\(sportsSentinelRef,[^\n]*, '500px', sportsLimit\)/);
  assert.match(src, /useInfiniteSentinel\(liveSentinelRef,[^\n]*, '500px', liveLimit\)/);
});

test('filter panel CSS exists for dark theme and phone layout', () => {
  const css = readSrc('src/styles.css');
  assert.match(css, /\.catalog-filters \{/);
  assert.match(css, /\.catalog-filter-genres \{/);
  assert.match(css, /\.catalog-filter-foot/);
});
