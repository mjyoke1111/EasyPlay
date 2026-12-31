import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const readSrc = (rel: string): string => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

test('Kids hub is wired into navigation, home and a safe catalog rail', () => {
  const app = readSrc('src/App.tsx');
  const nav = readSrc('src/components/AppChrome.tsx');
  const home = readSrc('src/screens/home.tsx');
  const row = readSrc('src/screens/home-sections.tsx');
  const kids = readSrc('src/screens/kids.tsx');
  const rail = readSrc('src/screens/kids-rail.tsx');

  assert.match(app, /screens\/kids/);
  assert.match(app, /route\.startsWith\('\/kids'\)/);
  assert.match(nav, /hash: '\/kids', key: 'nav\.kids'/);
  assert.match(home, /navigate\('\/kids'\)/);
  assert.match(row, /row\.id === 'kids'/);
  assert.match(kids, /api\.catalog\.brands\('kids'\)/);
  assert.match(kids, /api\.iptv\.playlists\(\)/);
  assert.match(rail, /isKidSafeTitle\(entry, allowAnimation\)/);
});

test('End-of-episode prompt offers Play next episode and respects the autoplay setting', () => {
  const player = readSrc('src/player.tsx');
  const controls = readSrc('src/player/controls.tsx');
  const settings = readSrc('src/screens/settings-sections.tsx');

  assert.match(controls, /Play next episode/);
  assert.match(controls, /Up next in \$\{p\.upNextSec\}s/);
  assert.match(controls, /p\.nextEp\.thumb/);
  assert.match(player, /autoplayNextEpisode/);
  assert.match(player, /autoNextEpisodeRef\.current \? 8 : -1/);
  assert.match(player, /upNextSec < 0/);
  assert.match(settings, /autoplayNextEpisode/);
});
