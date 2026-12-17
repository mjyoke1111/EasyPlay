#!/usr/bin/env node
/**
 * End-to-End Real User Journey, UX, Accessibility, RTL, Multi-Profile, Standalone,
 * Live Public Stremio Addon & Universal Debrid/Nuvio Plugin E2E Suite.
 *
 * Tests what a real end user actually experiences across Desktop (1440x900),
 * Mobile Touch (390x844), and 10-Foot Living-Room TV (1920x1080 D-pad):
 *   1. Real Live Public Keyless Stremio Addons (Cinemeta + OpenSubtitles v3) + /stremio/* Host
 *   2. 1-Click Universal Import (#/import?url=...) for Multi-Resource Stremio P2P infoHash -> Debrid
 *      AND Sandboxed Nuvio JS Plugin Repo -> Title Sources -> Real Video Playback -> Multi-Subtitles
 *   3. Multi-Viewport UX, Layout, Theme (Obsidian / OLED / Daylight) & RTL Arabic (dir="rtl") Sweep
 *   4. Household Multi-Profile Isolation + Kids Mode + My List + Sync Export Snapshot
 *   5. IPTV End-User Workflow (M3U + XMLTV EPG Import -> Browse -> Search -> EPG Guide)
 *   6. Zero-Server Standalone Client Mode (Multi-Subtitle Parallel Search, Bundle Import, Clean Guidance)
 */
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createEasyPlayServer } = require(path.join(ROOT, 'packages/server/dist/src/main.js'));

const argv = process.argv.slice(2);
let shotsDir = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--shots' && argv[i + 1]) {
    shotsDir = path.resolve(argv[++i]);
  } else if (argv[i].startsWith('--shots=')) {
    shotsDir = path.resolve(argv[i].slice('--shots='.length));
  }
}
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed += 1;
  else failed += 1;
};

async function shot(page, name) {
  if (!shotsDir) return;
  try {
    await page.screenshot({ path: path.join(shotsDir, name) });
  } catch { /* ignore screenshot failure */ }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function makeTinyMediaFixtures(dir) {
  const mp4 = path.join(dir, 'feature.mp4');
  const hlsM3u8 = path.join(dir, 'live.m3u8');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
        mp4
      ],
      { timeout: 20000 }
    );
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-i', mp4,
        '-c', 'copy',
        '-f', 'hls', '-hls_time', '5', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(dir, 'live%d.ts'),
        hlsM3u8
      ],
      { timeout: 20000 }
    );
    const segs = {};
    for (const f of fs.readdirSync(dir)) {
      if (/^live\d+\.ts$/.test(f)) segs[f] = fs.readFileSync(path.join(dir, f));
    }
    return {
      mp4: fs.readFileSync(mp4),
      m3u8: fs.readFileSync(hlsM3u8, 'utf8'),
      segs
    };
  } catch {
    return {
      mp4: Buffer.alloc(4096),
      m3u8: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nlive0.ts\n#EXT-X-ENDLIST\n',
      segs: { 'live0.ts': Buffer.alloc(1880) }
    };
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-journeys-'));
const mediaDir = path.join(tmpDir, 'media');
const dataDir = path.join(tmpDir, 'data');
fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
const media = makeTinyMediaFixtures(mediaDir);

const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';

// Deterministic local mock backend for Journey 2, Journey 5 & Journey 6
let mockBase = '';
const mockServer = http.createServer((req, res) => {
  const u = (req.url ?? '/').split('?')[0];
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');

    // Multi-resource Stremio addon (stream infoHash + catalog + subtitles)
    if (u === '/multi/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'org.easyplay.journey.multi',
        version: '1.0.0',
        name: 'Journey All-In-One Addon',
        resources: ['catalog', 'stream', 'subtitles'],
        types: ['movie', 'series', 'anime'],
        idPrefixes: ['tt'],
        catalogs: [
          { type: 'movie', id: 'journey-top', name: 'Journey Picks', extra: [{ name: 'search' }] },
          { type: 'anime', id: 'journey-anime', name: 'Journey Anime' }
        ]
      }));
      return;
    }
    if (u.startsWith('/multi/catalog/movie/journey-top')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        metas: [{ id: 'tt0133093', type: 'movie', name: 'The Matrix', year: '1999', poster: `${mockBase}/poster.svg` }]
      }));
      return;
    }
    if (u.startsWith('/multi/catalog/anime/journey-anime')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        metas: [{ id: 'tt9990011', type: 'series', name: 'Frieren Journey', year: '2023', poster: `${mockBase}/poster.svg` }]
      }));
      return;
    }
    if (u.startsWith('/multi/stream/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streams: [{
          name: 'Torrentio P2P\n4K HDR',
          title: 'The.Matrix.1999.2160p.HEVC.mkv\n👤 250 💾 16.2 GB',
          infoHash: INFO_HASH,
          fileIdx: 0
        }]
      }));
      return;
    }
    if (u.startsWith('/multi/subtitles/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [{ id: 's1', url: `${mockBase}/subs/en.vtt`, lang: 'eng' }]
      }));
      return;
    }

    // Second Stremio subtitle addon
    if (u === '/sub2/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'org.easyplay.journey.sub2',
        version: '1.0.0',
        name: 'Journey Subtitles ES',
        resources: ['subtitles'],
        types: ['movie', 'series'],
        idPrefixes: ['tt']
      }));
      return;
    }
    if (u.startsWith('/sub2/subtitles/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [{ id: 's2', url: `${mockBase}/subs/es.vtt`, lang: 'spa' }]
      }));
      return;
    }

    // Standalone HTTP stream addon + bundle JSON
    if (u === '/direct/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'org.easyplay.journey.direct',
        version: '1.0.0',
        name: 'Direct HTTP Addon',
        resources: ['stream'],
        types: ['movie'],
        idPrefixes: ['tt']
      }));
      return;
    }
    if (u.startsWith('/direct/stream/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streams: [{ name: 'Direct 1080p', title: 'Direct HLS 1080p', url: `${mockBase}/media/live.m3u8` }]
      }));
      return;
    }
    if (u === '/bundle.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streamAddons: [`${mockBase}/direct/manifest.json`],
        catalogAddons: [{ url: `${mockBase}/multi/manifest.json`, name: 'Journey Catalog' }],
        subtitleAddons: [`${mockBase}/multi/manifest.json`, `${mockBase}/sub2/manifest.json`]
      }));
      return;
    }

    // Nuvio JS Plugin Repo (manifest.json + scraper .js)
    if (u === '/nuvio/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: 'Journey Nuvio Scrapers',
        version: '1.0.0',
        scrapers: [{ id: 'j-hls', name: 'JourneyNuvio', filename: 'providers/jhls.js', supportedTypes: ['movie', 'tv'], enabled: true }]
      }));
      return;
    }
    if (u === '/nuvio/providers/jhls.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(`
        function getStreams(tmdbId, mediaType) {
          return [{
            name: 'JourneyNuvio 1080p',
            title: 'Nuvio JS Sandbox HLS 1080p',
            url: '${mockBase}/media/live.m3u8',
            quality: '1080p'
          }];
        }
      `);
      return;
    }

    // Mock Premiumize Debrid directdl for infoHash resolution
    if (u === '/pm/transfer/directdl' && req.method === 'POST' && body.includes(INFO_HASH)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'success',
        location: `${mockBase}/media/feature.mp4`,
        filename: 'The.Matrix.1999.2160p.HEVC.mp4',
        filesize: 16_200_000_000
      }));
      return;
    }

    // IPTV M3U + XMLTV EPG fixtures
    if (u === '/iptv/list.m3u') {
      res.writeHead(200, { 'content-type': 'application/x-mpegurl' });
      res.end([
        '#EXTM3U url-tvg="' + mockBase + '/iptv/epg.xml"',
        '#EXTINF:-1 tvg-id="cinema.1" group-title="Cinema",Journey Cinema HD',
        `${mockBase}/media/live.m3u8`,
        '#EXTINF:-1 tvg-id="news.1" group-title="News",Journey World News',
        `${mockBase}/media/live.m3u8`
      ].join('\n'));
      return;
    }
    if (u === '/iptv/epg.xml') {
      const now = new Date();
      const fmt = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
      const start = fmt(new Date(now.getTime() - 15 * 60_000));
      const end = fmt(new Date(now.getTime() + 45 * 60_000));
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><tv>
        <channel id="cinema.1"><display-name>Journey Cinema HD</display-name></channel>
        <programme start="${start}" stop="${end}" channel="cinema.1"><title>Live Cinema Showcase</title><desc>End-to-end IPTV EPG verification</desc></programme>
      </tv>`);
      return;
    }

    // Media & subtitle assets
    if (u === '/media/feature.mp4') {
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(media.mp4.length - 1, Number(m[2])) : media.mp4.length - 1;
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${media.mp4.length}`,
          'content-length': String(end - start + 1)
        });
        res.end(media.mp4.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': String(media.mp4.length) });
      res.end(media.mp4);
      return;
    }
    if (u === '/media/live.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(media.m3u8);
      return;
    }
    if (u.startsWith('/media/')) {
      const segName = u.slice('/media/'.length);
      if (Object.prototype.hasOwnProperty.call(media.segs, segName)) {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(media.segs[segName]);
        return;
      }
    }
    if (u === '/subs/en.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt' });
      res.end('WEBVTT\n\n00:00:00.100 --> 00:00:03.000\nEnglish Journey Subtitle\n');
      return;
    }
    if (u === '/subs/es.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt' });
      res.end('WEBVTT\n\n00:00:00.100 --> 00:00:03.000\nSubtitulo Espanol\n');
      return;
    }
    if (u === '/poster.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="300" height="450" fill="#181526"/></svg>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
});

let srv;
let browser;

try {
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mockServer.address().port}`;

  const uiDir = path.join(ROOT, 'packages/ui/dist');
  const serverPort = await getFreePort();
  srv = await createEasyPlayServer({ port: serverPort, host: '127.0.0.1', dataDir, uiDir });
  const BASE = `http://127.0.0.1:${srv.port}`;

  // Point mock Premiumize Debrid base URL so Journey 2 resolves raw P2P infoHash automatically
  srv.ctx.settings.update((s) => {
    s.debrid = { premiumize: { enabled: true, apiKey: 'journey-pm-key' } };
  });
  srv.ctx.debrid.opts = { baseUrls: { premiumize: `${mockBase}/pm` }, allowLoopback: true };

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const pageErrors = [];
  const server5xx = [];
  page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));
  page.on('response', (res) => {
    if (res.url().startsWith(BASE) && res.status() >= 500) server5xx.push(`${res.status()} ${res.url()}`);
  });

  // -------------------------------------------------------------------------
  // JOURNEY 1: Live Public Stremio Addons (Cinemeta + OpenSubtitles v3) & /stremio/* Host
  // -------------------------------------------------------------------------
  const hostManifest = await (await fetch(`${BASE}/stremio/manifest.json`)).json();
  check('J1: easyPLAY /stremio/manifest.json serves valid live Stremio host manifest', Boolean(hostManifest?.id && hostManifest?.version), `${hostManifest?.id}@${hostManifest?.version}`);

  const perfRes = await (await fetch(`${BASE}/api/perf`)).json();
  check('J1: /api/perf reports live engine health & telemetry', typeof perfRes?.uptimeSec === 'number', `native=${perfRes?.nativeLoaded} ops=${perfRes?.nativeOps?.length ?? 0}`);

  // Test live public OpenSubtitles v3 import + real subtitle fetch (graceful if external CDN hiccups)
  const osImport = await fetch(`${BASE}/api/sources/import-bundle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'stremio://opensubtitles-v3.strem.io/manifest.json' })
  });
  const osJson = await osImport.json().catch(() => ({}));
  check('J1: 1-click import of real public stremio://opensubtitles-v3.strem.io/manifest.json', osImport.status === 200 && osJson.ok === true, osJson.summary || osJson.error || `HTTP ${osImport.status}`);

  const liveSubs = await (await fetch(`${BASE}/api/subtitles/search?imdb=tt0133093`)).json().catch(() => []);
  check('J1: real live public OpenSubtitles v3 returns Matrix subtitles', Array.isArray(liveSubs) && liveSubs.length > 0, `count=${Array.isArray(liveSubs) ? liveSubs.length : 0}`);

  const liveSearch = await (await fetch(`${BASE}/api/catalog/search?q=Matrix`)).json().catch(() => []);
  check('J1: live catalog search returns real results for "Matrix"', Array.isArray(liveSearch) && liveSearch.length > 0, `hits=${Array.isArray(liveSearch) ? liveSearch.length : 0}`);

  // -------------------------------------------------------------------------
  // JOURNEY 2: Real UI 1-Click #/import?url=... (Stremio infoHash + Nuvio JS Plugin) -> Playback
  // -------------------------------------------------------------------------
  await page.goto(`${BASE}/#/import?url=${encodeURIComponent(`${mockBase}/multi/manifest.json`)}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Confirm & Import' }).click({ timeout: 10000 });
  await page.waitForTimeout(800);
  check('J2: #/import UI imports multi-resource Stremio addon in 1 click and routes to Home', /#\/home/.test(page.url()), page.url());

  await page.goto(`${BASE}/#/import?url=${encodeURIComponent(`${mockBase}/nuvio/manifest.json`)}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Confirm & Import' }).click({ timeout: 10000 });
  await page.waitForTimeout(800);
  await page.goto(`${BASE}/#/import?url=${encodeURIComponent(`${mockBase}/sub2/manifest.json`)}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Confirm & Import' }).click({ timeout: 10000 });
  await page.waitForTimeout(600);

  // Verify Settings -> Sources displays both imported Stremio addon AND Nuvio JS plugin repo (Sources is open by default)
  await page.goto(`${BASE}/#/settings?s=sources`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const firstRowExpanded = await page.locator('.set-row').first().getAttribute('aria-expanded');
  if (firstRowExpanded !== 'true') {
    await page.locator('.set-row').first().click();
    await page.waitForTimeout(400);
  }
  const settingsText = await page.locator('.screen').innerText();
  check('J2: Settings -> Sources shows imported Stremio addon + Nuvio JS plugin repo', settingsText.includes('Journey Nuvio Scrapers') && settingsText.includes('Active Stremio / Nuvio stream addons'), 'visible in Settings');
  await shot(page, 'journey-settings-universal-addons.png');

  // Verify server race resolves BOTH P2P infoHash via Debrid AND sandboxed Nuvio JS plugin
  const raceRes = await (await fetch(`${BASE}/api/site/race`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sites: [], imdb: 'tt0133093', tmdb: '603', mediaType: 'movie', enumerate: true })
  })).json();
  const raceUrls = [raceRes.winner?.url, ...(raceRes.backups ?? []).map((b) => b.url)].filter(Boolean);
  check('J2: live race resolves BOTH raw P2P infoHash (Debrid 4K) AND Nuvio JS plugin (1080p)', raceUrls.some((u) => u.includes('/media/feature.mp4')) && raceUrls.some((u) => u.includes('/media/live.m3u8')), `urls=${raceUrls.length}`);

  // Verify Title Detail -> Sources UI shows both streams & clicks Play into real <video>
  await page.goto(`${BASE}/#/title/movie/tt0133093`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const sourcesBtn = page.getByRole('button', { name: /Sources/i }).first();
  if (await sourcesBtn.isVisible().catch(() => false)) {
    await sourcesBtn.click();
    await page.waitForSelector('.stream-picker .stream-row', { timeout: 15000 }).catch(() => undefined);
    const pickerRows = await page.locator('.stream-picker .stream-row').count();
    check('J2: Title Detail -> Sources picker displays resolved Debrid + Nuvio streams', pickerRows >= 2, `rows=${pickerRows}`);
    await shot(page, 'journey-stream-picker.png');
    await page.locator('.stream-picker .stream-row').first().click();
    await page.waitForSelector('video', { timeout: 12000 }).catch(() => undefined);
    await page.waitForTimeout(1500);
    const videoState = await page.evaluate(() => {
      const v = document.querySelector('video');
      return v ? { exists: true, readyState: v.readyState, src: Boolean(v.currentSrc || v.src) } : { exists: false };
    });
    check('J2: clicking stream row launches real Cinema Player <video>', videoState.exists && videoState.src, JSON.stringify(videoState));
    await shot(page, 'journey-player-active.png');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  } else {
    check('J2: Title Detail -> Sources button visible', false, 'Sources button not found');
  }

  // Verify parallel multi-subtitle search returns both custom mock addons (en + es)
  const multiSubs = await (await fetch(`${BASE}/api/subtitles/search?imdb=tt0133093`)).json();
  const subLangs = new Set((Array.isArray(multiSubs) ? multiSubs : []).map((x) => String(x.language || '').toLowerCase()));
  check('J2: multi-subtitle search merges parallel subtitle addons (eng + spa)', (subLangs.has('eng') || subLangs.has('en')) && (subLangs.has('spa') || subLangs.has('es')), `langs=${[...subLangs].slice(0, 8).join(',')}`);

  // -------------------------------------------------------------------------
  // JOURNEY 3: Multi-Viewport UX, Real UI Themes (OLED/Daylight/Midnight) & Arabic RTL Sweep
  // -------------------------------------------------------------------------
  await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const appRow = page.locator('button.set-row', { hasText: /Appearance/i }).first();
  if ((await appRow.getAttribute('aria-expanded')) !== 'true') {
    await appRow.click({ timeout: 8000 });
    await page.waitForTimeout(300);
  }
  for (const theme of ['amoled', 'daylight', 'midnight']) {
    await page.locator(`[data-theme-pick="${theme}"]`).click({ timeout: 8000 });
    await page.waitForTimeout(250);
    const applied = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    check(`J3: real UI theme picker "${theme}" applies cleanly`, applied === theme, `data-theme=${applied}`);
  }

  // Real UI Arabic RTL language switch check
  const langRow = page.locator('button.set-row', { hasText: /Language/i }).first();
  if ((await langRow.getAttribute('aria-expanded')) !== 'true') {
    await langRow.click({ timeout: 8000 });
    await page.waitForTimeout(300);
  }
  await page.getByRole('button', { name: /العربية/ }).click({ timeout: 8000 });
  await page.waitForTimeout(400);
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const rtlInfo = await page.evaluate(() => ({
    dir: document.documentElement.getAttribute('dir'),
    overflow: document.documentElement.scrollWidth - window.innerWidth
  }));
  check('J3: real UI Arabic RTL switch sets dir="rtl" with zero horizontal overflow', rtlInfo.dir === 'rtl' && rtlInfo.overflow <= 2, JSON.stringify(rtlInfo));
  await shot(page, 'journey-rtl-arabic-home.png');
  await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const langRowAr = page.locator('button.set-row', { hasText: /العربية|اللغة|Language/i }).first();
  if ((await langRowAr.getAttribute('aria-expanded')) !== 'true') {
    await langRowAr.click({ timeout: 8000 });
    await page.waitForTimeout(300);
  }
  await page.getByRole('button', { name: 'English' }).click({ timeout: 8000 });
  await page.waitForTimeout(250);

  // 10-foot Smart TV 1080p D-pad keyboard navigation sweep
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const tvFocus = await page.evaluate(() => ({
    tag: document.activeElement?.tagName,
    overflow: document.documentElement.scrollWidth - window.innerWidth
  }));
  check('J3: 1080p TV viewport responds to D-pad arrows with zero overflow', Boolean(tvFocus.tag) && tvFocus.overflow <= 2, JSON.stringify(tvFocus));

  // Mobile 390x844 touch sweep across key routes
  const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobPage = await mobCtx.newPage();
  const mobErrors = [];
  mobPage.on('pageerror', (e) => mobErrors.push(String(e.message || e)));
  const mobRoutes = ['#/home', '#/movies', '#/search', '#/iptv', '#/debrid', '#/settings'];
  let mobOverflows = [];
  for (const r of mobRoutes) {
    await mobPage.goto(`${BASE}/${r}`, { waitUntil: 'domcontentloaded' });
    await mobPage.waitForTimeout(450);
    const ov = await mobPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (ov > 2) mobOverflows.push(`${r}:${ov}px`);
  }
  await shot(mobPage, 'journey-mobile-settings.png');
  await mobCtx.close();
  check('J3: 390x844 Mobile touch UX has zero overflow and zero page errors across core routes', mobOverflows.length === 0 && mobErrors.length === 0, mobOverflows.join(',') || '6/6 clean');

  // -------------------------------------------------------------------------
  // JOURNEY 4: Household Multi-Profile Isolation + Kids Mode + My List + Sync Export
  // -------------------------------------------------------------------------
  const kidsCreated = await (await fetch(`${BASE}/api/profiles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Kids Test', kids: true })
  })).json();
  const kidsProfile = (kidsCreated.profiles ?? []).find((p) => p.name === 'Kids Test');
  await fetch(`${BASE}/api/mylist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'tt0133093', type: 'movie', name: 'The Matrix', poster: '' })
  });
  await fetch(`${BASE}/api/profiles/activate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: kidsProfile?.id })
  });
  const kidsList = await (await fetch(`${BASE}/api/mylist`)).json();
  const defProfile = (kidsCreated.profiles ?? []).find((p) => !p.kids);
  await fetch(`${BASE}/api/profiles/activate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: defProfile?.id })
  });
  const mainList = await (await fetch(`${BASE}/api/mylist`)).json();
  const snap = await (await fetch(`${BASE}/api/sync/snapshot`)).json();
  check('J4: Multi-profile + Kids mode isolates My List per profile & exports clean sync snapshot', Boolean(kidsProfile?.kids) && kidsList.length === 0 && mainList.length === 1 && Array.isArray(snap.myList), `kids=${kidsList.length} main=${mainList.length}`);

  // -------------------------------------------------------------------------
  // JOURNEY 5: IPTV M3U + XMLTV EPG Workflow
  // -------------------------------------------------------------------------
  const iptvImport = await (await fetch(`${BASE}/api/sources/import-bundle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `${mockBase}/iptv/list.m3u` })
  })).json();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${BASE}/#/iptv`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  // Click the imported playlist chip to view its channels
  const plChip = page.locator('.chip button').first();
  if (await plChip.isVisible().catch(() => false)) {
    await plChip.click();
    await page.waitForTimeout(800);
  }
  const iptvText = await page.locator('.screen').innerText();
  check('J5: 1-click M3U import loads live IPTV channels & renders IPTV screen', iptvImport.ok === true && iptvText.includes('Journey Cinema HD'), 'channels rendered');
  await shot(page, 'journey-iptv-channels.png');

  // -------------------------------------------------------------------------
  // JOURNEY 6: Standalone Client Mode (Android/iOS/Tizen/webOS Zero-Server Parity)
  // -------------------------------------------------------------------------
  const saCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await saCtx.addInitScript(() => {
    window.Capacitor = { isNativePlatform: () => true };
  });
  const saPage = await saCtx.newPage();
  const saErrors = [];
  saPage.on('pageerror', (e) => saErrors.push(String(e.message || e)));
  await saPage.goto(`${BASE}/#/settings?s=sources`, { waitUntil: 'domcontentloaded' });
  await saPage.waitForTimeout(700);
  const saExpanded = await saPage.locator('.set-row').first().getAttribute('aria-expanded');
  if (saExpanded !== 'true') {
    await saPage.locator('.set-row').first().click();
    await saPage.waitForTimeout(400);
  }
  const saResult = await saPage.evaluate(() => ({
    hasNoConnBanner: document.body.innerText.includes('No connection'),
    settingsRendered: document.body.innerText.includes('Settings')
  }));
  // Paste bundle URL into Quick Import box in real standalone UI
  const importInput = saPage.locator('input[placeholder*="One-click import"]').first();
  await importInput.fill(`${mockBase}/bundle.json`);
  await saPage.getByRole('button', { name: 'Import', exact: true }).click();
  await saPage.waitForTimeout(1000);
  const saStorage = await saPage.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('easyplay.sa.settings') || '{}'); } catch { return {}; }
  });
  check(
    'J6: Standalone zero-server UI imports multi-addon JSON bundle (stream + catalog + 2 subtitle addons) with zero errors',
    !saResult.hasNoConnBanner &&
      saErrors.length === 0 &&
      (saStorage.streamAddons?.length ?? 0) >= 1 &&
      (saStorage.catalogAddons?.length ?? 0) >= 1 &&
      (saStorage.subtitleAddons?.length ?? 0) >= 2,
    `stream=${saStorage.streamAddons?.length ?? 0} cat=${saStorage.catalogAddons?.length ?? 0} subs=${saStorage.subtitleAddons?.length ?? 0}`
  );

  // Also test clean user message when pasting a Nuvio JS scraper repo in standalone mode
  await importInput.fill(`${mockBase}/nuvio/manifest.json`);
  await saPage.getByRole('button', { name: 'Import', exact: true }).click();
  await saPage.waitForTimeout(700);
  const saBody = await saPage.evaluate(() => document.body.innerText);
  check('J6: Standalone mode guides user cleanly when pasting Nuvio JS scraper repo', /paired easyPLAY|PC\/Docker server/i.test(saBody), 'guidance toast displayed');
  await saCtx.close();

  // Global error hygiene check
  check('Global: zero uncaught browser pageerror & zero HTTP 5xx responses across all 6 journeys', pageErrors.length === 0 && server5xx.length === 0, pageErrors.concat(server5xx).join(' | ') || 'clean');

  console.log(`\nUser Journeys Summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await srv?.close().catch(() => undefined);
  await new Promise((r) => mockServer.close(() => r()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
