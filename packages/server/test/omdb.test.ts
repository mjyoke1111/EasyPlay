import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOmdb } from '../src/catalog.js';

/** OMDb shapes seen in the wild, without needing a key or the network. */
const FULL = JSON.stringify({
  Response: 'True',
  imdbRating: '9.3',
  Metascore: '82',
  Rated: 'R',
  Ratings: [
    { Source: 'Internet Movie Database', Value: '9.3/10' },
    { Source: 'Rotten Tomatoes', Value: '91%' },
    { Source: 'Metacritic', Value: '82/100' }
  ]
});

test('omdb: reads the Rotten Tomatoes row, the Metascore and the rating', () => {
  const out = parseOmdb(FULL);
  assert.equal(out.rt, '91%');
  assert.equal(out.metascore, '82');
  assert.equal(out.rated, 'R');
});

test('omdb: N/A values are dropped instead of shown', () => {
  const out = parseOmdb(
    JSON.stringify({ Response: 'True', Metascore: 'N/A', Rated: 'N/A', Ratings: [{ Source: 'Rotten Tomatoes', Value: 'N/A' }] })
  );
  assert.equal(out.rt, undefined);
  assert.equal(out.metascore, undefined);
  assert.equal(out.rated, undefined);
});

test('omdb: a miss and junk are both harmless', () => {
  assert.deepEqual(parseOmdb(JSON.stringify({ Response: 'False', Error: 'Movie not found!' })), {});
  assert.deepEqual(parseOmdb('<html>not json</html>'), {});
  assert.deepEqual(parseOmdb(null), {});
});
