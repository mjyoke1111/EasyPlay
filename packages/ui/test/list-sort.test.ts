import test from 'node:test';
import assert from 'node:assert/strict';
import { filterSortItems } from '../src/screens/shared';
import type { CatalogTitle } from '@easyplay/core';

const mk = (name: string, rating: string, released: string, year: string): CatalogTitle => ({
  id: name, tmdb: '', type: 'movie', name, year, released, rating, poster: '', background: '',
  overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
});

test('filterSortItems: rating, newest-released and A–Z tabs reorder cast results', () => {
  const items = [
    mk('Alpha', '7.1', '2015-05-01', '2015'),
    mk('Beta', '9.3', '1994-09-23', '1994'),
    mk('Gamma', '', '2020-01-01', '2020')
  ];
  assert.deepEqual(filterSortItems(items, '', 'rating').map((x) => x.name), ['Beta', 'Alpha', 'Gamma']);
  assert.deepEqual(filterSortItems(items, '', 'year').map((x) => x.name), ['Gamma', 'Alpha', 'Beta']);
  assert.deepEqual(filterSortItems(items, '', 'title').map((x) => x.name), ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(filterSortItems(items, '', 'default').map((x) => x.name), ['Alpha', 'Beta', 'Gamma']);
});
