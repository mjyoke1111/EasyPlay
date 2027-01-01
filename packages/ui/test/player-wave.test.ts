import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PartyMeshCall } from '../src/party-call';
import { derivePageServerOptions } from '../src/player/helpers';
import { findCueBinary } from '../src/player';

test('derivePageServerOptions: single pass matches legacy filter semantics', () => {
  const servers = [
    { k: 's1', label: 'Server 1', kind: 's', on: false },
    { k: 's2', label: 'Filemoon', kind: 's', on: true },
    { k: 's3', label: 'Backup', kind: 's', on: true },
    { k: 'q1', label: '1080p', kind: 'q', on: true },
    { k: 'a1', label: '1. English', kind: 'a', on: false },
    { k: 'a2', label: '2. Hindi', kind: 'a', on: true },
    { k: 'a3', label: '3. Hindi', kind: 'a', on: true },
    { k: 'a4', label: 'cdn.example.com', kind: 'a', on: true },
    { k: 'a5', label: 'Commentary', kind: 'a', on: false }
  ];
  const out = derivePageServerOptions(servers);
  assert.deepEqual(out.qualities.map((s) => s.k), ['q1']);
  assert.deepEqual(out.dubs.map((s) => s.k), ['a1', 'a2', 'a3']);
  assert.equal(out.currentDub?.k, 'a2');
  assert.equal(out.activeServerCount, 3);
  assert.equal(out.activeServerLabel, 'Filemoon');
  assert.deepEqual(derivePageServerOptions([]), {
    qualities: [], dubs: [], currentDub: undefined, activeServerCount: 0, activeServerLabel: ''
  });
});

test('findCueBinary keeps overlapping subtitle cue join semantics', () => {
  const cues = [
    { start: 0, end: 4, text: 'A' },
    { start: 2, end: 6, text: 'B' },
    { start: 10, end: 12, text: 'C' }
  ];
  assert.equal(findCueBinary(cues, 1), 'A');
  assert.equal(findCueBinary(cues, 3), 'A\nB');
  assert.equal(findCueBinary(cues, 11), 'C');
  assert.equal(findCueBinary(cues, 99), '');
  assert.equal(findCueBinary([], 1), '');
});

test('PartyMeshCall.subscribeLevel: per-id fanout, initial value, throttle threshold and unsubscribe', () => {
  const call = new PartyMeshCall('wave', { send: () => {} });
  const self: number[] = [];
  const peer: number[] = [];
  const offSelf = call.subscribeLevel('self', (v) => self.push(v));
  const offPeer = call.subscribeLevel('peer-1', (v) => peer.push(v));
  assert.deepEqual(self, [0]);
  assert.deepEqual(peer, [0]);

  const priv = call as unknown as {
    rawWebLevels: Map<string, number>;
    updateVadMeter(id: string): void;
  };
  priv.rawWebLevels.set('self', 0.5);
  priv.updateVadMeter('self');
  assert.equal(self.length, 2);
  assert.ok(self[1] > 0.3 && self[1] <= 0.5);
  assert.equal(peer.length, 1, 'other participants receive no callbacks');

  // Change below the 0.015 emit threshold stays silent.
  priv.rawWebLevels.set('self', 0.326);
  priv.updateVadMeter('self');
  assert.equal(self.length, 2);

  offSelf();
  priv.rawWebLevels.set('self', 0.9);
  priv.updateVadMeter('self');
  assert.equal(self.length, 2);
  offPeer();
  offSelf();
  call.stop();
});

test('Wave constraints: scoped sources stay TV-safe and overlay props stay stable', () => {
  const root = process.cwd().endsWith('packages/ui') ? resolve(process.cwd(), 'src') : resolve(process.cwd(), 'packages/ui/src');
  const files = [
    'player.tsx',
    'components/PlayerOverlays.tsx',
    'components/PartyCall.tsx',
    'party-call.ts',
    'party-relay.ts',
    'player/controls.tsx',
    'player/helpers.ts'
  ];
  const banned = [/\.flatMap\(/, /\.flat\(/, /\.matchAll\(/, /\.replaceAll\(/, /\.at\(/, /Object\.fromEntries/, /Object\.hasOwn/, /Promise\.allSettled/, /structuredClone/, /trimStart/, /\bglobalThis\b/, /\\p\{/];
  for (const f of files) {
    const src = readFileSync(resolve(root, f), 'utf8');
    for (const re of banned) assert.equal(re.test(src), false, `${f} matches ${re}`);
  }
  const controls = readFileSync(resolve(root, 'player/controls.tsx'), 'utf8');
  assert.match(controls, /useCallback\(\(\) => pRef\.current\.setPartyOpen\(false\), \[\]\)/);
  assert.match(controls, /onSyncApply=\{syncParty\}/);
  const partyCall = readFileSync(resolve(root, 'components/PartyCall.tsx'), 'utf8');
  assert.match(partyCall, /call\.subscribeLevel\(levelId, applyLevel\)/);
});
