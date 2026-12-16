import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Level } from 'hls.js';
import {
  DEFAULT_PLAYER_BAR_PINS,
  PLAYER_BAR_CONTROL_IDS,
  normalizePlayerBarPins,
  type PlayerBarControlId
} from '@easyplay/core';
import {
  PLAYER_BAR_CONTROLS,
  PLAYER_BAR_PINS_KEY,
  computeStreamSpecMeta,
  formatAudioBadge,
  formatQualityBadge,
  getAvailablePlayerBarControls,
  getVisiblePlayerBarPins,
  isPlayerBarPinned,
  loadPlayerBarPins,
  reorderPlayerBarPin,
  resetPlayerBarPins,
  savePlayerBarPinsLocal,
  togglePlayerBarPin
} from '../src/player/helpers';

test('PLAYER_BAR_CONTROLS metadata covers every PLAYER_BAR_CONTROL_IDS entry uniquely', () => {
  const metaIds = PLAYER_BAR_CONTROLS.map((c) => c.id);
  assert.equal(metaIds.length, PLAYER_BAR_CONTROL_IDS.length);
  for (const id of PLAYER_BAR_CONTROL_IDS) {
    assert.ok(metaIds.includes(id), `Missing metadata for ${id}`);
  }
  assert.deepEqual([...DEFAULT_PLAYER_BAR_PINS], ['subtitles', 'audio', 'quality', 'cast', 'pip', 'fullscreen']);
});

test('togglePlayerBarPin adds, removes, preserves empty state, and never mutates input', () => {
  const start: PlayerBarControlId[] = ['subtitles', 'audio', 'quality'];
  const snapshot = start.slice();

  const added = togglePlayerBarPin(start, 'speed');
  assert.deepEqual(added, ['subtitles', 'audio', 'quality', 'speed']);
  assert.deepEqual(start, snapshot);

  const removed = togglePlayerBarPin(added, 'audio');
  assert.deepEqual(removed, ['subtitles', 'quality', 'speed']);

  let cleared: PlayerBarControlId[] = ['subtitles'];
  cleared = togglePlayerBarPin(cleared, 'subtitles');
  assert.deepEqual(cleared, []);

  const reAdded = togglePlayerBarPin(cleared, 'cast');
  assert.deepEqual(reAdded, ['cast']);

  assert.deepEqual(togglePlayerBarPin(reAdded, 'not-a-control' as PlayerBarControlId), ['cast']);
  assert.equal(isPlayerBarPinned(reAdded, 'cast'), true);
  assert.equal(isPlayerBarPinned(reAdded, 'pip'), false);
});

test('reorderPlayerBarPin swaps adjacent pins left/right and handles boundaries safely', () => {
  const base: PlayerBarControlId[] = ['subtitles', 'audio', 'quality', 'cast'];
  const snapshot = base.slice();

  assert.deepEqual(reorderPlayerBarPin(base, 'audio', -1), ['audio', 'subtitles', 'quality', 'cast']);
  assert.deepEqual(reorderPlayerBarPin(base, 'audio', 1), ['subtitles', 'quality', 'audio', 'cast']);
  assert.deepEqual(base, snapshot);

  // Boundary no-ops
  assert.deepEqual(reorderPlayerBarPin(base, 'subtitles', -1), base);
  assert.deepEqual(reorderPlayerBarPin(base, 'cast', 1), base);
  // Unpinned control no-op
  assert.deepEqual(reorderPlayerBarPin(base, 'zoom', -1), base);

  assert.deepEqual(resetPlayerBarPins(), [...DEFAULT_PLAYER_BAR_PINS]);
});

test('getVisiblePlayerBarPins & getAvailablePlayerBarControls filter TV and live-only controls', () => {
  const all: PlayerBarControlId[] = ['subtitles', 'audio', 'speed', 'pip', 'fullscreen', 'quality'];
  assert.deepEqual(getVisiblePlayerBarPins(all), all);
  assert.deepEqual(getVisiblePlayerBarPins(all, { isTvClassic: true }), ['subtitles', 'audio', 'speed', 'quality']);
  assert.deepEqual(getVisiblePlayerBarPins(all, { live: true }), ['subtitles', 'audio', 'pip', 'fullscreen', 'quality']);
  assert.deepEqual(getVisiblePlayerBarPins(all, { isTvClassic: true, live: true }), ['subtitles', 'audio', 'quality']);

  const tvControls = getAvailablePlayerBarControls(true).map((c) => c.id);
  assert.equal(tvControls.includes('pip'), false);
  assert.equal(tvControls.includes('fullscreen'), false);
  assert.equal(tvControls.includes('subtitles'), true);
});

test('formatAudioBadge and formatQualityBadge always produce clean non-empty badges', () => {
  assert.equal(formatAudioBadge('en', 'English'), 'EN');
  assert.equal(formatAudioBadge('en-US', ''), 'EN');
  assert.equal(formatAudioBadge('', 'English (5.1)'), 'EN');
  assert.equal(formatAudioBadge('ja', 'Japanese'), 'JA');
  assert.equal(formatAudioBadge('', 'Hindi Dub'), 'HI');
  assert.equal(formatAudioBadge('und', 'Audio 1'), 'AUD');
  assert.equal(formatAudioBadge('', ''), 'AUD');

  assert.equal(formatQualityBadge({ lvlHeight: 2160, activeHeight: 2160 }), '4K');
  assert.equal(formatQualityBadge({ lvlHeight: 1080, activeHeight: 1080 }), '1080p');
  assert.equal(formatQualityBadge({ lvlHeight: 0, activeHeight: 720 }), '720p');
  assert.equal(formatQualityBadge({ lvlHeight: 0, activeHeight: 0, qualityHint: '1080p' }), '1080p');
  assert.equal(formatQualityBadge({ lvlHeight: 0, activeHeight: 0, qualityHint: '4K HDR' }), '4K');
  assert.equal(formatQualityBadge({ lvlHeight: 0, activeHeight: 0 }), 'Auto');
});

test('computeStreamSpecMeta handles HLS, DASH/MP4 single-resolution, and Auto modes', () => {
  const levels = [{ height: 720, bitrate: 2_500_000 }, { height: 1080, bitrate: 5_500_000 }] as unknown as Level[];
  const manual = computeStreamSpecMeta({
    req: { url: 'https://cdn.example/master.m3u8', title: 'Demo', type: 'hls', site: 'example.com' },
    levels,
    levelIdx: 1,
    currentHlsLevel: 1,
    videoHeight: 1080,
    measuredFps: 24,
    live: false,
    hasHdrCap: true,
    exoActive: false,
    iosAvActive: false
  });
  assert.equal(manual.qualityBadge, '1080p');
  assert.equal(manual.qualityLabel, '1080p24');
  assert.match(manual.streamSpecText, /1080p · HDR · HLS · example\.com/);

  const singleMp4 = computeStreamSpecMeta({
    req: { url: 'https://cdn.example/movie.mp4', title: 'Demo', type: 'mp4' },
    levels: [],
    levelIdx: -1,
    currentHlsLevel: -1,
    videoHeight: 1080,
    measuredFps: 0,
    live: false,
    hasHdrCap: false,
    exoActive: false,
    iosAvActive: true
  });
  assert.equal(singleMp4.qualityBadge, '1080p');
  assert.equal(singleMp4.qualityLabel, '1080p');
  assert.match(singleMp4.streamSpecText, /1080p · MP4 · AVPlayer/);
});

test('loadPlayerBarPins and savePlayerBarPinsLocal roundtrip standalone localStorage & dispatch sync event', () => {
  assert.deepEqual(loadPlayerBarPins(), [...DEFAULT_PLAYER_BAR_PINS]);

  const store = new Map<string, string>();
  const events: unknown[] = [];
  const prevLs = (globalThis as Record<string, unknown>).localStorage;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;

  try {
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, val: string) => { store.set(k, val); }
    };
    (globalThis as Record<string, unknown>).CustomEvent = class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
    (globalThis as Record<string, unknown>).window = {
      dispatchEvent: (ev: { detail?: unknown }) => { events.push(ev.detail); return true; }
    };

    const customOrder: PlayerBarControlId[] = ['quality', 'subtitles', 'speed', 'cast'];
    const saved = savePlayerBarPinsLocal(customOrder);
    assert.deepEqual(saved, customOrder);
    assert.deepEqual(loadPlayerBarPins(), customOrder);
    assert.deepEqual(events[0], customOrder);

    savePlayerBarPinsLocal([]);
    assert.deepEqual(loadPlayerBarPins(), []);

    store.set(PLAYER_BAR_PINS_KEY, '{corrupt json');
    assert.deepEqual(loadPlayerBarPins(), [...DEFAULT_PLAYER_BAR_PINS]);

    assert.deepEqual(normalizePlayerBarPins(['audio', 'audio', 'bad']), ['audio']);
  } finally {
    if (prevLs === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevLs;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
    else (globalThis as Record<string, unknown>).CustomEvent = prevCustomEvent;
  }
});

test('player UX, Chrome53 CSS safety, lazy overlays, PiP close=pause, and vite bundle settings invariants hold', () => {
  const uiRoot = resolve(process.cwd());
  const controlsSrc = readFileSync(resolve(uiRoot, 'src/player/controls.tsx'), 'utf8');
  const menusSrc = readFileSync(resolve(uiRoot, 'src/player/menus.tsx'), 'utf8');
  const playerSrc = readFileSync(resolve(uiRoot, 'src/player.tsx'), 'utf8');
  const cssSrc = readFileSync(resolve(uiRoot, 'src/styles/player.css'), 'utf8');
  const viteSrc = readFileSync(resolve(uiRoot, 'vite.config.ts'), 'utf8');

  // Quality is never hidden on phone; lazy overlays split PlayerOverlays out; smoke selectors preserved
  const qStart = controlsSrc.indexOf('quality:');
  const qEnd = controlsSrc.indexOf('cast:', qStart);
  assert.ok(qStart !== -1 && qEnd > qStart);
  assert.equal(controlsSrc.slice(qStart, qEnd).includes('p-hide-phone'), false);
  assert.match(controlsSrc, /lazy\(\(\)\s*=>[\s\S]*WatchPartyOverlay/);
  assert.match(controlsSrc, /lazy\(\(\)\s*=>[\s\S]*MiniEpgDrawer/);
  assert.match(controlsSrc, /lazy\(\(\)\s*=>[\s\S]*PlayerShortcutsOverlay/);
  assert.match(controlsSrc, /Suspense/);
  assert.match(controlsSrc, /p-pip-btn/);
  assert.match(controlsSrc, /title="Settings"/);
  assert.equal(/import\s*\{[^}]*WatchPartyOverlay[^}]*\}\s*from\s*'\.\/components\/PlayerOverlays'/.test(playerSrc), false);

  // Settings menu preserves Stream / Playback / More + barpins customizer
  assert.match(menusSrc, /p-menu-sec">Stream</);
  assert.match(menusSrc, /p-menu-sec">Playback</);
  assert.match(menusSrc, /p-menu-sec">More</);
  assert.match(menusSrc, /Customize player bar/);

  // PiP close = pause refs and listeners exist
  assert.match(playerSrc, /internalPipExitRef/);
  assert.match(playerSrc, /leavepictureinpicture/);
  assert.match(playerSrc, /easyplay:pip-dismissed/);

  // Chrome 53 / Safari 13 CSS safety in player.css: no inset shorthand, no #rrggbbaa
  assert.equal(/(^|[;\s{])inset\s*:/.test(cssSrc), false);
  assert.equal(/#[0-9a-fA-F]{8}\b/.test(cssSrc), false);

  // Vite esbuild drop & legalComments enabled across all targets
  assert.match(viteSrc, /legalComments:\s*'none'/);
  assert.match(viteSrc, /drop:[\s\S]*'debugger'/);
});
