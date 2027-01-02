import test from 'node:test';
import assert from 'node:assert/strict';
import { rankEntries } from '../src/screens/title-helpers';

test('rankEntries orders custom order > challenged last > working > stem favorites > origIdx (preserving 4K-first over raw plays)', () => {
  type Entry = { host: string; url: string; challenged?: boolean; working?: 1 | 0 | -1 };
  const list: Entry[] = [
    { host: 'offline.example', url: 'https://offline.example/1', working: -1 },
    { host: 'first-4k.example', url: 'https://first-4k.example/1', working: 0 },
    { host: 'played.example', url: 'https://played.example/1', working: 0 },
    { host: 'favsite.new', url: 'https://favsite.new/1', working: 0 },
    { host: 'working.example', url: 'https://working.example/1', working: 1 },
    { host: 'challenged.example', url: 'https://challenged.example/1', challenged: true, working: 1 }
  ];
  const favHosts = new Map<string, string>([
    ['favsite.old', 'fav-1'],
    ['~favsite', 'fav-1']
  ]);
  const plays: Record<string, number> = {
    'played.example': 99
  };
  const ranked = rankEntries(
    list,
    (x) => x.host,
    (x) => x.url,
    (x) => Boolean(x.challenged),
    [],
    favHosts,
    plays,
    (x) => x.working ?? 0
  );
  assert.deepEqual(
    ranked.map((x) => x.host),
    [
      'working.example',
      'favsite.new',
      'first-4k.example',
      'played.example',
      'offline.example',
      'challenged.example'
    ]
  );

  // Custom order still overrides working/favorite/plays ordering.
  const custom = rankEntries(
    list,
    (x) => x.host,
    (x) => x.url,
    (x) => Boolean(x.challenged),
    ['offline'],
    favHosts,
    plays,
    (x) => x.working ?? 0
  );
  assert.equal(custom[0].host, 'offline.example');
});
