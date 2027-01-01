import test from 'node:test';
import assert from 'node:assert/strict';
import { KIDS_STUDIOS, kidsBrandTitles, resolveKidsStudios } from '../src/screens/kids-curated';
import type { Brand, CatalogTitle } from '@easyplay/core';

const title = (id: string, type: 'movie' | 'series', name: string, year: string, rating: string, votes: number): CatalogTitle => ({
  id, tmdb: '', type, name, year, released: '', rating, poster: '', background: '', overview: '', runtime: '',
  genres: '', trailer: '', anime: false, episodes: [], votes
});

const brand: Brand = {
  id: 'kidstitles', name: 'Kids', color: '#FFF', groups: [],
  titles: [
    title('tt1', 'movie', 'Old Film', '1999', '9.0', 900),
    title('tt2', 'movie', 'New Film', '2026', '7.0', 50),
    title('tt3', 'movie', 'Popular Film', '2020', '8.0', 800),
    title('tt4', 'series', 'New Show', '2026', '8.0', 400),
    title('tt5', 'series', 'Low Vote Show', '2024', '9.5', 20),
    title('tt6', 'series', 'Popular Show', '2022', '7.5', 1000),
    title('tt7', 'movie', 'Low Vote Film', '2025', '9.8', 5)
  ]
};

test('Kids rows stay type-separated and match the curated ordering', () => {
  assert.deepEqual(kidsBrandTitles(brand, 'movie', 'new').map((t) => t.id), ['tt2', 'tt7', 'tt3', 'tt1']);
  assert.deepEqual(kidsBrandTitles(brand, 'movie', 'popular').map((t) => t.id), ['tt1', 'tt3', 'tt2', 'tt7']);
  assert.deepEqual(kidsBrandTitles(brand, 'movie', 'rated').map((t) => t.id), ['tt1', 'tt3']);
  assert.deepEqual(kidsBrandTitles(brand, 'series', 'new').map((t) => t.id), ['tt4', 'tt5', 'tt6']);
  assert.deepEqual(kidsBrandTitles(brand, 'series', 'popular').map((t) => t.id), ['tt6', 'tt4', 'tt5']);
  assert.deepEqual(kidsBrandTitles(brand, 'series', 'rated').map((t) => t.id), ['tt4', 'tt6']);
});

test('Kids studio row resolves the known studio list from the collections', () => {
  assert.equal(KIDS_STUDIOS.length, 10);
  const dnp = [{ ...brand, id: 'disney', name: 'Disney' }, { ...brand, id: 'not-in-list', name: 'Nope' }] as Brand[];
  const kids = [{ ...brand, id: 'aardman', name: 'Aardman' }] as Brand[];
  const rows = resolveKidsStudios({ dnp, studios: [], kids });
  assert.deepEqual(rows.map((r) => `${r.platform}:${r.brand.id}`), ['dnp:disney', 'kids:aardman']);
});
