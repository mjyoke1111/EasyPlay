import test from 'node:test';
import assert from 'node:assert/strict';
import type { CatalogTitle } from '@easyplay/core';
import {
  KIDS_CATALOG_GRIDS,
  isKidsGridTitle,
  kidsCatalogExtra,
  kidsCatalogGrid
} from '../src/screens/kids-feed';

function title(over: Partial<CatalogTitle>): CatalogTitle {
  return {
    id: 'tt1', tmdb: '', type: 'movie', name: 'T', year: '2020', released: '2020-01-01',
    rating: '', poster: '', background: '', overview: '', runtime: '', genres: '', trailer: '',
    anime: false, episodes: [], ...over
  } as CatalogTitle;
}

test('kids catalog grids use dedicated unbounded streams for All Movies and All TV', () => {
  assert.deepEqual(KIDS_CATALOG_GRIDS.map((g) => g.title), ['All Movies', 'All TV']);
  assert.equal(kidsCatalogExtra('movie'), 'kids=movie');
  assert.equal(kidsCatalogExtra('series'), 'kids=series');
  assert.equal(kidsCatalogGrid('movie').type, 'movie');
  assert.equal(kidsCatalogGrid('series').type, 'series');
  for (const grid of KIDS_CATALOG_GRIDS) {
    assert.ok(grid.extra.startsWith('kids='), 'no single-source brand/genre switch extra');
    assert.ok(!grid.extra.includes('brand='));
    assert.ok(!grid.extra.includes('genre='));
  }
});

test('kids grid accepts the already-safety-filtered stream and only rejects type mismatches', () => {
  const anim = title({ type: 'movie', genres: 'Animation' });
  assert.equal(isKidsGridTitle('movie', anim), true, 'trusted curated animation-only prefix rows are not dropped client-side');
  assert.equal(isKidsGridTitle('series', title({ type: 'series', genres: 'Animation' })), true);
  assert.equal(isKidsGridTitle('movie', title({ type: 'movie', genres: 'Family' })), true);
  assert.equal(isKidsGridTitle('series', title({ type: 'series', genres: 'Family', ageRating: 'TV-Y' })), true);
  assert.equal(isKidsGridTitle('movie', title({ type: 'series', genres: 'Family' })), false, 'type mismatch filtered');
  const spec = kidsCatalogGrid('series');
  assert.equal(spec.allowAnimation, true);
});
