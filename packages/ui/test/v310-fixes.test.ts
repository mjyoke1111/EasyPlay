import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { shouldDeferNativeCurtainLift } from '../src/player/native';
import { api } from '../src/api';

const readSrc = (rel: string): string => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

test('shouldDeferNativeCurtainLift handles resumed startSec >= 2.0, tracksLoaded=false, and 2000ms fallback', () => {
  // Fresh start at pos=0 defers until firstFrame or fallback timeout
  assert.equal(shouldDeferNativeCurtainLift({ playing: false, firstFrame: false, hasVideo: true }, 0, 100), true);
  // Resumed startSec >= 2.0 without firstFrame must STILL defer briefly (< 2000ms)
  assert.equal(shouldDeferNativeCurtainLift({ playing: true, firstFrame: false, hasVideo: true, tracksLoaded: true }, 120, 400), true);
  // After 2000ms playing fallback, lift curtain even if OEM never fired onRenderedFirstFrame
  assert.equal(shouldDeferNativeCurtainLift({ playing: true, firstFrame: false, hasVideo: true, tracksLoaded: true }, 120, 2100), false);
  // tracksLoaded=false briefly defers even when hasVideo is not yet true
  assert.equal(shouldDeferNativeCurtainLift({ playing: true, firstFrame: false, tracksLoaded: false }, 0, 100), true);
  // Normal firstFrame=true lifts immediately; tracksLoaded=true + hasVideo=false (audio-only) lifts immediately
  assert.equal(shouldDeferNativeCurtainLift({ playing: true, firstFrame: true, hasVideo: true, tracksLoaded: true }, 120, 100), false);
  assert.equal(shouldDeferNativeCurtainLift({ playing: true, firstFrame: false, hasVideo: false, tracksLoaded: true }, 0, 100), false);
});

test('standalone api.subs.vtt decodes and converts SRT/ASS to VTT, and api.subs.sync rejects standalone mode', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevLocDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');

  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', hostname: 'localhost', origin: 'http://localhost:5173', search: '', pathname: '/' }
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      EasyPlayNative: { getProxyBaseUrl: () => 'http://127.0.0.1:45555' },
      localStorage: {
        getItem: (k: string) => (k === 'easyplay.standalone' ? '1' : null),
        setItem: () => undefined,
        removeItem: () => undefined
      }
    }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('sample.srt')) {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nStandalone SRT\n', { status: 200 });
      }
      if (u.includes('sample.ass')) {
        return new Response('[Events]\nDialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\\p1}m 0 0 l 9 9{\\p0}\nDialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,Standalone ASS', { status: 200 });
      }
      return new Response('', { status: 404 });
    }
  });

  try {
    const srtVtt = await api.subs.vtt('ext:https://subs.example/sample.srt');
    assert.match(srtVtt, /^WEBVTT/);
    assert.match(srtVtt, /00:00:01\.000 --> 00:00:03\.000/);
    assert.match(srtVtt, /Standalone SRT/);

    const assVtt = await api.subs.vtt('ext:https://subs.example/sample.ass');
    assert.match(assVtt, /^WEBVTT/);
    assert.ok(!assVtt.includes('m 0 0 l 9 9'));
    assert.match(assVtt, /Standalone ASS/);

    await assert.rejects(
      () => api.subs.sync('https://cdn.example/video.mp4', undefined, [{ start: 1, end: 2 }]),
      /Auto-sync requires a connected EasyPlay server/
    );
  } finally {
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
    if (prevLocDesc) Object.defineProperty(globalThis, 'location', prevLocDesc);
    else delete (globalThis as Record<string, unknown>).location;
  }
});

test('engines.ts waits for MEDIA_ATTACHED, sets DASH 35 Mbps initialBitrate for auto/4K, and native.ts filters stale loadId', () => {
  const engines = readSrc('src/player/engines.ts');
  const attachedIdx = engines.indexOf('Hls.Events.MEDIA_ATTACHED');
  const loadSrcIdx = engines.indexOf('hls.loadSource(ctx.url)');
  assert.ok(attachedIdx > 0 && loadSrcIdx > attachedIdx, 'HLS loadSource must run inside MEDIA_ATTACHED handler');
  assert.match(engines, /initialBitrate:\s*\{\s*video:\s*\(qCap === 0 \|\| qCap >= 2160\)\s*\?\s*\(strictLowRam \? 12000 : 35000\)/);

  const nativeSrc = readSrc('src/player/native.ts');
  assert.match(nativeSrc, /let nativeLoadSeq = 0;/);
  assert.match(nativeSrc, /const loadId = \+\+nativeLoadSeq;/);

  const playerSrc = readSrc('src/player.tsx');
  assert.match(playerSrc, /Number\.isFinite\(typedRes\.offset\)/);
  assert.match(playerSrc, /Only write series-wide sticky preference for 4K winners/);
  assert.match(playerSrc, /api\.subs\.vtt\(pick\.id,\s*\{\s*season:\s*req\.season,\s*episode:\s*req\.episode,\s*lang:\s*pick\.language\s*\}\)/);
});

test('per-title audio/subtitle preference memory, Home swipe and MUBI platform are wired', () => {
  const playerSrc = readSrc('src/player.tsx');
  assert.match(playerSrc, /TITLE_AUDIO_KEY = 'easyplay\.audioLangByTitle'/);
  assert.match(playerSrc, /TITLE_SUB_KEY = 'easyplay\.subPrefByTitle'/);
  assert.match(playerSrc, /saveTitleAudioLang\(req, pref\)/);
  assert.match(playerSrc, /saveSavedSubPref\(req, \{ off: true \}\)/);
  assert.match(playerSrc, /loadSavedSubPref\(req\)/);
  const enginesSrc = readSrc('src/player/engines.ts');
  assert.match(enginesSrc, /ctx\.prefAudioLangRef\.current \|\| ctx\.lsGet\('easyplay\.audioLang'\)/);
  const homeSrc = readSrc('src/screens/home-sections.tsx');
  assert.match(homeSrc, /onHeroTouchStart/);
  assert.match(homeSrc, /onHeroTouchEnd/);
  assert.match(homeSrc, /suppressHeroClick/);
  const catalogCore = readSrc('../core/src/catalog.ts');
  assert.match(catalogCore, /\['mbi', 'MUBI', '#6F9BFF', ''\]/);
});

test('film series, unified catalog listings/genres, Continue grid, site player modes, pinch and X reels are wired', () => {
  const coreCatalog = readSrc('../core/src/catalog.ts');
  assert.match(coreCatalog, /export const ANIME_GENRES = \[/);
  assert.equal((coreCatalog.match(/'[^']+'/g) || []).length > 0, true);
  const seriesRail = readSrc('src/screens/series-rail.tsx');
  assert.match(seriesRail, /api\.catalog\.brands\(platform\)/);
  const catalog = readSrc('src/screens/catalog.tsx');
  assert.match(catalog, /const LISTINGS = \[[\s\S]*Popular[\s\S]*Latest[\s\S]*Top rated[\s\S]*Classics/);
  assert.match(catalog, /ANIME_GENRES/);
  assert.doesNotMatch(catalog, /SeriesRail platform="filmseries"/);
  assert.doesNotMatch(catalog, /SeriesRail platform="matureseries"/);
  assert.match(readSrc('src/screens/kids.tsx'), /SeriesRail platform="kidseries"/);
  assert.match(readSrc('src/screens/search.tsx'), /Film series/);
  assert.match(readSrc('src/screens/continue.tsx'), /ContinueScreen/);
  assert.match(readSrc('src/App.tsx'), /route\.startsWith\('\/continue'\)/);
  assert.match(readSrc('src/screens/settings.tsx'), /sitePlayerMode/);
  assert.match(readSrc('src/player.tsx'), /exoSetPinch/);
  assert.match(readSrc('src/player.tsx'), /avSetPinch/);
  const frame = readSrc('../server/assets/site/frame.js');
  assert.match(frame, /__fpXReels/);
  const nativeAndroid = readSrc('../mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java');
  assert.match(nativeAndroid, /setPinch\(float scale, float panX, float panY\)/);
  const nativeIos = readSrc('../mobile/ios/App/App/NativeAvPlayer.swift');
  assert.match(nativeIos, /func setPinch\(scale: Float, panX: Float, panY: Float\)/);
});
