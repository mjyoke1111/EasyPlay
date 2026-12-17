#!/usr/bin/env node
/**
 * Real 10-Foot Smart TV `file://` Emulated E2E Suite (Samsung Tizen 7.0 BYO + LG webOS 6.0).
 *
 * Extracts `EasyPlay-BYO.wgt` (if present, or falls back to `EasyPlay-BYO.tizen/`) AND
 * targets `easyplay-webos/`, starts a local easyPLAY server + deterministic 3-channel IPTV/HLS
 * fixture on spare ephemeral ports, and drives real 1920x1080 `file://` Chromium sessions with
 * `--allow-file-access-from-files` and full Tizen / webOS platform spies.
 *
 * Usage:
 *   npm run tv && node scripts/build-tizen.mjs --byo
 *   node scripts/smoke-tv.mjs [--shots <dir>]
 */
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
let shotsDir = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--shots' && argv[i + 1]) {
    shotsDir = path.resolve(argv[i + 1]);
    i += 1;
  } else if (argv[i].startsWith('--shots=')) {
    shotsDir = path.resolve(argv[i].slice('--shots='.length));
  }
}
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

let failed = 0;
let ran = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  ran += 1;
  if (!ok) failed += 1;
};

async function shot(page, name) {
  if (!shotsDir) return;
  const file = path.join(shotsDir, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.screenshot({ path: file });
      console.log(`  [shot] saved ${file}`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  console.log(`  (screenshot ${name} could not be written)`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function playwrightRoots() {
  return [...new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/root/.cache/ms-playwright'
  ].filter(Boolean))];
}

function findPlaywrightChromium() {
  const rels =
    process.platform === 'win32'
      ? [['chrome-win', 'chrome.exe'], ['chrome-win64', 'chrome.exe']]
      : process.platform === 'darwin'
        ? [
            ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
            ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
            ['chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']
          ]
        : [['chrome-linux64', 'chrome'], ['chrome-linux-arm64', 'chrome'], ['chrome-linux', 'chrome']];
  for (const cacheDir of playwrightRoots()) {
    if (!fs.existsSync(cacheDir)) continue;
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of dirs) {
      for (const rel of rels) {
        const bin = path.join(cacheDir, dir, ...rel);
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return undefined;
}

function browserPath() {
  const candidates = [process.env.EASYPLAY_BROWSER];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  const sys = candidates.find((p) => p && fs.existsSync(p));
  return sys ?? findPlaywrightChromium();
}

function extractWgt(wgtPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  try {
    execFileSync('unzip', ['-qo', wgtPath, '-d', destDir], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync(
        'python3',
        ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', wgtPath, destDir],
        { stdio: 'ignore' }
      );
      return true;
    } catch {
      return false;
    }
  }
}

function createMinimalTsSegment(workDir) {
  const tsFile = path.join(workDir, 'seg.ts');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25',
        '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-t', '3',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-strict', '-2',
        '-f', 'mpegts', tsFile
      ],
      { stdio: 'ignore', timeout: 15000 }
    );
    if (fs.existsSync(tsFile) && fs.statSync(tsFile).size > 1024) {
      return fs.readFileSync(tsFile);
    }
  } catch {
    /* ffmpeg unavailable: emit minimal 188-byte aligned MPEG-TS null packets */
  }
  const pktCount = 16;
  const buf = Buffer.alloc(pktCount * 188, 0xff);
  for (let i = 0; i < pktCount; i++) {
    const off = i * 188;
    buf[off] = 0x47;
    buf[off + 1] = 0x1f;
    buf[off + 2] = 0xff;
    buf[off + 3] = 0x10 | (i & 0x0f);
  }
  return buf;
}

const BYO_FORBIDDEN_RE =
  /EasyPlay-Feeds|raw\.githubusercontent\.com|baby-beamup\.club|tmdb\.elfhosted\.com|tenor\.com|\bfmhy\b|cinejoy\.pk|rivestream\.app|vidplay\.to/i;

const TIZEN_UA =
  'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) 94.0.4606.31/7.0 TV Safari/537.36';
const WEBOS_UA =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager';

const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-smoke-tv-'));
const dataDir = path.join(tmpWork, 'server-data');
fs.mkdirSync(dataDir, { recursive: true });

// Locate Tizen BYO package (extract EasyPlay-BYO.wgt when present, else use EasyPlay-BYO.tizen/)
const wgtByoPath = path.join(ROOT, 'EasyPlay-BYO.wgt');
const tizenByoDirFallback = path.join(ROOT, 'EasyPlay-BYO.tizen');
const webosDir = path.join(ROOT, 'easyplay-webos');

let tizenByoDir = '';
let tizenByoSource = '';
if (fs.existsSync(wgtByoPath)) {
  const extractedDir = path.join(tmpWork, 'extracted-byo');
  if (extractWgt(wgtByoPath, extractedDir) && fs.existsSync(path.join(extractedDir, 'index.html'))) {
    tizenByoDir = extractedDir;
    tizenByoSource = 'EasyPlay-BYO.wgt (extracted)';
  }
}
if (!tizenByoDir && fs.existsSync(path.join(tizenByoDirFallback, 'index.html'))) {
  tizenByoDir = tizenByoDirFallback;
  tizenByoSource = 'EasyPlay-BYO.tizen/';
}
const hasWebos = fs.existsSync(path.join(webosDir, 'index.html'));

if (!tizenByoDir || !hasWebos) {
  console.error(
    `Missing built Smart TV package(s) — Tizen BYO: ${tizenByoDir ? 'ok' : 'MISSING'}, webOS: ${hasWebos ? 'ok' : 'MISSING'}.\n` +
      'Build them first with: npm run tv && node scripts/build-tizen.mjs --byo'
  );
  fs.rmSync(tmpWork, { recursive: true, force: true });
  process.exit(2);
}

const tsSegment = createMinimalTsSegment(tmpWork);
const serverEntry = path.join(ROOT, 'packages', 'server', 'dist', 'src', 'main.js');
if (!fs.existsSync(serverEntry)) {
  console.error(`Missing built server at ${serverEntry} — run "npm run build" first.`);
  fs.rmSync(tmpWork, { recursive: true, force: true });
  process.exit(2);
}

let fixtureServer;
let epServer;
let browser;

try {
  // 1. Local 3-channel IPTV + HLS/MPEG-TS fixture server on ephemeral port
  let fPort = 0;
  fixtureServer = http.createServer((req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': '*',
      'access-control-allow-private-network': 'true'
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    const u = (req.url ?? '/').split('?')[0];
    if (u === '/playlist.m3u') {
      const m3u = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="tv.ch1" tvg-name="Alpha News 4K" group-title="News",Alpha News 4K',
        `http://127.0.0.1:${fPort}/ch1/index.m3u8`,
        '#EXTINF:-1 tvg-id="tv.ch2" tvg-name="Bravo Cinema HD" group-title="Movies",Bravo Cinema HD',
        `http://127.0.0.1:${fPort}/ch2/index.m3u8`,
        '#EXTINF:-1 tvg-id="tv.ch3" tvg-name="Charlie Sports Live" group-title="Sports",Charlie Sports Live',
        `http://127.0.0.1:${fPort}/ch3/index.m3u8`
      ].join('\n');
      res.writeHead(200, { ...cors, 'content-type': 'audio/x-mpegurl; charset=utf-8' });
      res.end(m3u);
      return;
    }
    if (/^\/ch[123]\/index\.m3u8$/.test(u)) {
      const ch = u.split('/')[1];
      const hls = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:3',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXTINF:3.000,',
        `/${ch}/seg0.ts`,
        '#EXTINF:3.000,',
        `/${ch}/seg1.ts`,
        '#EXTINF:3.000,',
        `/${ch}/seg2.ts`,
        '#EXT-X-ENDLIST'
      ].join('\n');
      res.writeHead(200, { ...cors, 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(hls);
      return;
    }
    if (/^\/ch[123]\/seg\d+\.ts$/.test(u)) {
      res.writeHead(200, { ...cors, 'content-type': 'video/mp2t', 'content-length': String(tsSegment.length) });
      res.end(tsSegment);
      return;
    }
    res.writeHead(404, cors).end('not found');
  });
  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  fPort = fixtureServer.address().port;

  // 2. Local easyPLAY server on spare ephemeral port (PIN-paired Smart TV flow + local fixture proxy)
  const TV_TEST_PIN = '4242';
  const srvPort = await getFreePort();
  const BASE = `http://127.0.0.1:${srvPort}`;
  epServer = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      EASYPLAY_PORT: String(srvPort),
      EASYPLAY_HOST: '127.0.0.1',
      EASYPLAY_DATA_DIR: dataDir,
      EASYPLAY_PIN: TV_TEST_PIN,
      EASYPLAY_ALLOW_LOOPBACK_PROXY: '1',
      EASYPLAY_LOG_LEVEL: 'warn'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let serverErr = '';
  epServer.stderr.on('data', (d) => {
    if (serverErr.length < 4000) serverErr += d.toString();
  });

  let srvUp = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) {
        srvUp = true;
        break;
      }
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  check('local easyPLAY test server starts on ephemeral port', srvUp, srvUp ? BASE : serverErr.slice(-200));
  if (!srvUp) throw new Error(`Local easyPLAY server failed to boot on ${BASE}`);

  // Pre-seed the 3-channel IPTV fixture playlist on the local server
  const plRes = await fetch(`${BASE}/api/iptv/playlists`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-easyplay-pin': TV_TEST_PIN },
    body: JSON.stringify({
      name: 'TV 10-Foot Fixture',
      kind: 'm3u',
      url: `http://127.0.0.1:${fPort}/playlist.m3u`
    })
  });
  const plJson = await plRes.json().catch(() => ({}));
  check(
    'local IPTV/HLS 3-channel fixture loads on test server',
    plRes.ok && plJson?.channelCount === 3,
    `channels=${plJson?.channelCount ?? 0}`
  );

  // 3. Launch Playwright Chromium at 1920x1080 with --allow-file-access-from-files
  const LOW_PROC_ENV = process.env.EASYPLAY_LOW_PROC === '1';
  browser = await chromium.launch({
    executablePath: browserPath(),
    headless: true,
    args: [
      '--allow-file-access-from-files',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      ...(LOW_PROC_ENV ? ['--disable-gpu'] : [])
    ]
  });

  const isIgnoredTvConsoleErr = (text, locUrl = '') => {
    const combined = `${text} ${locUrl}`;
    // Samsung Tizen `$WEBAPIS/webapis/webapis.js` is a TV-WRT virtual path absent on desktop Chromium file://
    if (/\$WEBAPIS\/webapis\/webapis\.js/i.test(combined)) return true;
    if (/Failed to load resource.*ERR_FILE_NOT_FOUND/i.test(text)) return true;
    // Standalone startup update check queries GitHub Releases API (and falls back to github.com HTML on 403/429
    // rate-limit, which desktop Chromium file:// blocks with CORS unlike Tizen WRT <access origin="*">)
    if (/api\.github\.com|github\.com\/mjyoke1111\/EasyPlay(?:-Tizen)?\/releases\/latest/i.test(combined)) return true;
    if (/Failed to load resource.*(?:403|429|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED)/i.test(text)) return true;
    // Server CSWSH guard (`isAllowedWsUpgradeOrigin`) intentionally rejects `Origin: null` (`file://`) on
    // loopback `127.0.0.1` WebSocket upgrades (LAN Smart TV traffic uses `onLoopback === false`).
    if (/^WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/ws(?:\?[^']*)?' failed:.*\b403\b/i.test(text)) return true;
    return false;
  };

  /* ========================================================================
   * PROFILE 1: Samsung Tizen 7.0 BYO (`file://<extracted-byo>/index.html`)
   * ====================================================================== */
  {
    const ctx = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      userAgent: TIZEN_UA
    });
    const page = await ctx.newPage();
    const tizenErrors = [];
    const forbiddenByoReqs = [];

    page.on('pageerror', (err) => tizenErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const txt = msg.text();
      if (isIgnoredTvConsoleErr(txt, msg.location()?.url ?? '')) return;
      tizenErrors.push(`console.error: ${txt}`);
    });
    page.on('request', (req) => {
      const u = req.url();
      if (BYO_FORBIDDEN_RE.test(u)) forbiddenByoReqs.push(u);
    });

    await page.addInitScript(() => {
      window.__tvSpy = {
        registerBatchCalls: 0,
        registeredKeys: [],
        exitCalls: 0,
        screenSaverCalls: [],
        backEvents: 0
      };
      window.tizen = {
        tvinputdevice: {
          registerKeyBatch(keys, onSuccess) {
            window.__tvSpy.registerBatchCalls += 1;
            if (Array.isArray(keys)) window.__tvSpy.registeredKeys.push(...keys);
            if (typeof onSuccess === 'function') onSuccess();
          },
          registerKey(k) {
            window.__tvSpy.registeredKeys.push(String(k));
          }
        },
        application: {
          getCurrentApplication() {
            return {
              exit() {
                window.__tvSpy.exitCalls += 1;
              }
            };
          }
        }
      };
      window.webapis = {
        appcommon: {
          AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
          setScreenSaver(state) {
            window.__tvSpy.screenSaverCalls.push(state);
          }
        },
        productinfo: {
          isUdPanelSupported() {
            return true;
          }
        },
        avinfo: {
          isHdrTvSupport() {
            return true;
          }
        },
        avplay: {
          getState() {
            return 'NONE';
          }
        }
      };
      document.addEventListener('easyplay:back', () => {
        window.__tvSpy.backEvents += 1;
      });
    });

    const tizenFileUrl = pathToFileURL(path.join(tizenByoDir, 'index.html')).href;
    await page.goto(tizenFileUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app .rail', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(1200);

    const bootState = await page.evaluate(async () => {
      const bridge = window.EasyPlayTvNative;
      const caps = bridge && typeof bridge.getDisplayCaps === 'function' ? await bridge.getDisplayCaps() : null;
      return {
        protocol: location.protocol,
        hasApp: Boolean(document.querySelector('.app')),
        navCount: document.querySelectorAll('[data-nav]').length,
        isTvData: document.documentElement.dataset.tv ?? '',
        platform: bridge?.platform ?? null,
        hasAvPlay: typeof bridge?.hasAvPlay === 'function' ? bridge.hasAvPlay() : false,
        caps,
        spy: window.__tvSpy
      };
    });

    check(
      `Tizen BYO: boots cleanly over file:// (${tizenByoSource})`,
      bootState.protocol === 'file:' && bootState.hasApp && bootState.navCount > 5,
      `protocol=${bootState.protocol} navTargets=${bootState.navCount}`
    );
    check(
      'Tizen BYO: zero requests to EasyPlay-Feeds or preset streaming catalogs',
      forbiddenByoReqs.length === 0,
      forbiddenByoReqs.length ? forbiddenByoReqs.slice(0, 3).join(', ') : '0 forbidden requests'
    );

    const regKeys = new Set(bootState.spy?.registeredKeys ?? []);
    const requiredTizenKeys = [
      'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop',
      'ChannelUp', 'ChannelDown',
      'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
      '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'
    ];
    const missingKeys = requiredTizenKeys.filter((k) => !regKeys.has(k));
    check(
      'Tizen BYO: registerKeyBatch registers media, color, and 0-9 numpad keys',
      (bootState.spy?.registerBatchCalls ?? 0) >= 1 && missingKeys.length === 0,
      `batchCalls=${bootState.spy?.registerBatchCalls ?? 0} keys=${regKeys.size}${missingKeys.length ? ` missing=${missingKeys.join(',')}` : ''}`
    );
    check(
      'Tizen BYO: window.EasyPlayTvNative detects tizen + avplay + { hdr: true, uhd: true }',
      bootState.platform === 'tizen' &&
        bootState.hasAvPlay === true &&
        bootState.caps?.hdr === true &&
        bootState.caps?.uhd === true,
      `platform=${bootState.platform} avplay=${bootState.hasAvPlay} caps=${JSON.stringify(bootState.caps)}`
    );
    await shot(page, 'tv-tizen-byo.png');

    // Verify Origin: null + Private Network Access CORS from file:// to local test server
    const corsProbe = await page.evaluate(async ([baseUrl, pin]) => {
      try {
        const opt = await fetch(`${baseUrl}/api/health`, {
          method: 'GET',
          mode: 'cors',
          headers: { 'x-easyplay-pin': pin }
        });
        const body = await opt.json().catch(() => null);
        return {
          ok: opt.ok,
          status: opt.status,
          acao: opt.headers.get('access-control-allow-origin'),
          app: body?.app ?? '',
          version: body?.version ?? ''
        };
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    }, [BASE, TV_TEST_PIN]);
    check(
      'Tizen BYO: file:// (Origin: null) + PNA CORS connects cleanly to local server',
      corsProbe.ok === true && Boolean(corsProbe.version),
      corsProbe.ok ? `HTTP ${corsProbe.status} v${corsProbe.version} ACAO=${corsProbe.acao}` : (corsProbe.error ?? 'failed')
    );

    // Pair/connect the Tizen file:// app to the local easyPLAY server (paired LAN PIN + server URL)
    await page.evaluate(([baseUrl, pin]) => {
      localStorage.setItem('easyplay.server', baseUrl);
      localStorage.setItem('easyplay.pin', pin);
    }, [BASE, TV_TEST_PIN]);
    await page.goto(`${tizenFileUrl}#/home`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.screen.home', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(1000);
    const connectedHome = await page.evaluate(() => ({
      offlineBanners: document.querySelectorAll('.offline-banner').length,
      storedServer: localStorage.getItem('easyplay.server') ?? ''
    }));
    check(
      'Tizen BYO: pairs with local server without offline banner',
      connectedHome.offlineBanners === 0 && connectedHome.storedServer === BASE,
      `server=${connectedHome.storedServer} offlineBanners=${connectedHome.offlineBanners}`
    );

    // 10-Foot Spatial D-pad navigation: ArrowRight / ArrowDown / ArrowUp / ArrowLeft / Enter
    const dpadTrace = [];
    const describeActive = () =>
      page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        return {
          tag: el.tagName,
          nav: el.hasAttribute('data-nav'),
          cls: el.className || '',
          text: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 40)
        };
      });
    // Start focus cleanly on the left rail Home button
    await page.locator('.rail .rail-item').first().focus().catch(() => undefined);
    dpadTrace.push(await describeActive());
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(120);
      dpadTrace.push(await describeActive());
    }
    const allNavFocused = dpadTrace.filter(Boolean).every((s) => s.nav);
    const uniqueTargets = new Set(dpadTrace.filter(Boolean).map((s) => `${s.cls}|${s.text}`));
    // Press Enter on a focused Settings rail button to prove Enter activates [data-nav]
    await page.locator('.rail .rail-gear').first().focus().catch(() => undefined);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(450);
    const enterActivatedSettings = await page.evaluate(() => location.hash.includes('/settings'));
    check(
      'Tizen BYO: 10-foot Spatial D-pad (Arrows + Enter) navigates [data-nav] smoothly without traps',
      allNavFocused && uniqueTargets.size >= 4 && enterActivatedSettings,
      `uniqueTargets=${uniqueTargets.size} enterSettings=${enterActivatedSettings}`
    );

    // Tizen Return key (keyCode 10009 / XF86Back) dispatches easyplay:back, Exit (10182) calls tizen.exit()
    const backBefore = await page.evaluate(() => window.__tvSpy.backEvents);
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'XF86Back', keyCode: 10009, which: 10009, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 10009 });
      Object.defineProperty(ev, 'which', { value: 10009 });
      window.dispatchEvent(ev);
    });
    await page.waitForTimeout(200);
    const backAfter = await page.evaluate(() => window.__tvSpy.backEvents);
    check(
      'Tizen BYO: Tizen Back key (keyCode 10009 / XF86Back) dispatches easyplay:back',
      backAfter > backBefore,
      `backEvents ${backBefore} -> ${backAfter}`
    );

    const exitBefore = await page.evaluate(() => window.__tvSpy.exitCalls);
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Exit', keyCode: 10182, which: 10182, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 10182 });
      Object.defineProperty(ev, 'which', { value: 10182 });
      window.dispatchEvent(ev);
    });
    await page.waitForTimeout(120);
    const exitAfter = await page.evaluate(() => window.__tvSpy.exitCalls);
    check(
      'Tizen BYO: Tizen Exit key (keyCode 10182) invokes application.getCurrentApplication().exit()',
      exitAfter > exitBefore,
      `exitCalls ${exitBefore} -> ${exitAfter}`
    );

    // 0-9 Numpad & ChannelUp/Down Zapping (keyCode 427 / 428) + preventScreensaver spy
    await page.goto(`${tizenFileUrl}#/iptv`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button', { timeout: 10000 }).catch(() => undefined);
    // Select the fixture playlist if channels aren't already visible
    const plBtn = page.locator('button', { hasText: 'TV 10-Foot Fixture' }).first();
    if ((await plBtn.count()) > 0) {
      await plBtn.click({ timeout: 5000 }).catch(() => undefined);
    }
    for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(250);
      if ((await page.locator('button[data-nav]', { hasText: 'Alpha News 4K' }).count()) > 0) break;
    }
    // Reset screensaver log right before opening playback
    await page.evaluate(() => { window.__tvSpy.screenSaverCalls.length = 0; });
    await page.locator('button[data-nav]', { hasText: 'Alpha News 4K' }).first().click({ timeout: 6000 });
    await page.waitForSelector('.player video', { timeout: 10000 }).catch(() => undefined);
    // Wait for playback or trigger play so preventScreensaver(true) fires reliably
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(250);
      const playing = await page.evaluate(() => {
        const v = document.querySelector('.player video');
        if (v && v.paused) void v.play().catch(() => undefined);
        return Boolean(v && (!v.paused || v.readyState >= 2 || window.__tvSpy.screenSaverCalls.includes(0)));
      });
      if (playing && (await page.evaluate(() => window.__tvSpy.screenSaverCalls.includes(0)))) break;
    }
    const ch1Title = (await page.locator('.p-title .t').first().innerText().catch(() => '')).trim();
    check('Tizen BYO: IPTV fixture Channel 1 opens in 10-foot player', /Alpha News 4K/i.test(ch1Title), ch1Title);

    // Numpad digit '2' -> .p-zap-osd appears -> Enter commits zap to Channel 2
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: '2', keyCode: 50, which: 50, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 50 });
      window.dispatchEvent(ev);
    });
    await page.waitForSelector('.p-zap-osd', { timeout: 3000 }).catch(() => undefined);
    const zapOsdText = (await page.locator('.p-zap-osd').first().innerText().catch(() => '')).trim();
    await shot(page, 'tv-zap-osd.png');
    check(
      'Tizen BYO: pressing digit 2 shows .p-zap-osd preview for Channel 2',
      /CH\s*2/i.test(zapOsdText) && /Bravo Cinema HD/i.test(zapOsdText),
      zapOsdText.replace(/\s+/g, ' ')
    );

    await page.keyboard.press('Enter');
    await page.waitForTimeout(600);
    const ch2Title = (await page.locator('.p-title .t').first().innerText().catch(() => '')).trim();
    check('Tizen BYO: Enter commits 0-9 numpad zap to Channel 2', /Bravo Cinema HD/i.test(ch2Title), ch2Title);

    // ChannelUp (keyCode 427) -> Channel 3
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'ChannelUp', keyCode: 427, which: 427, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 427 });
      Object.defineProperty(ev, 'which', { value: 427 });
      window.dispatchEvent(ev);
    });
    await page.waitForTimeout(600);
    const ch3Title = (await page.locator('.p-title .t').first().innerText().catch(() => '')).trim();
    check('Tizen BYO: ChannelUp (keyCode 427) zaps to Channel 3', /Charlie Sports Live/i.test(ch3Title), ch3Title);

    // ChannelDown (keyCode 428) -> Channel 2
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'ChannelDown', keyCode: 428, which: 428, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 428 });
      Object.defineProperty(ev, 'which', { value: 428 });
      window.dispatchEvent(ev);
    });
    await page.waitForTimeout(600);
    const chBack2Title = (await page.locator('.p-title .t').first().innerText().catch(() => '')).trim();
    check('Tizen BYO: ChannelDown (keyCode 428) zaps back to Channel 2', /Bravo Cinema HD/i.test(chBack2Title), chBack2Title);

    // Close player via Tizen Back (10009) and verify preventScreensaver(true/false) calls
    for (let attempt = 0; attempt < 3 && (await page.locator('.player').count()) > 0; attempt++) {
      await page.evaluate(() => {
        const ev = new KeyboardEvent('keydown', { key: 'XF86Back', keyCode: 10009, which: 10009, bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'keyCode', { value: 10009 });
        window.dispatchEvent(ev);
      });
      await page.waitForTimeout(350);
    }
    const playerClosed = (await page.locator('.player').count()) === 0;
    const saverCalls = await page.evaluate(() => window.__tvSpy.screenSaverCalls.slice());
    check(
      'Tizen BYO: Tizen Back closes player & setScreenSaver toggled OFF on play and ON on close',
      playerClosed && saverCalls.includes(0) && saverCalls[saverCalls.length - 1] === 1,
      `closed=${playerClosed} calls=[${saverCalls.join(',')}]`
    );

    // 5% Overscan Safe Margin via Settings -> Connection toggle -> zero overflow across Home, IPTV, Settings, Player
    await page.goto(`${tizenFileUrl}#/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.locator('.set-row', { hasText: /Connection/i }).first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(350);
    const overscanToggle = page.locator('label', { hasText: /TV Overscan Safe Margin/i }).first();
    await overscanToggle.click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    const overscanAttr = await page.evaluate(() => document.documentElement.getAttribute('data-overscan'));
    check('Tizen BYO: toggling TV Overscan sets html[data-overscan="1"]', overscanAttr === '1', `data-overscan=${overscanAttr}`);

    const tizenOverscanFailures = [];
    for (const [label, routeHash] of [
      ['Settings', '#/settings'],
      ['Home', '#/home'],
      ['IPTV', '#/iptv']
    ]) {
      await page.goto(`${tizenFileUrl}${routeHash}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(550);
      const ov = await page.evaluate(() => ({
        attr: document.documentElement.getAttribute('data-overscan'),
        diff: document.documentElement.scrollWidth - document.documentElement.clientWidth
      }));
      if (ov.attr !== '1' || ov.diff > 0) tizenOverscanFailures.push(`${label}(attr=${ov.attr},ov=${ov.diff})`);
    }
    // Also check Player under overscan (select fixture playlist first so channel list renders)
    const ovPlBtn = page.locator('button', { hasText: 'TV 10-Foot Fixture' }).first();
    if ((await ovPlBtn.count()) > 0) {
      await ovPlBtn.click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(350);
    }
    await page.locator('button[data-nav]', { hasText: 'Alpha News 4K' }).first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForSelector('.player video', { timeout: 6000 }).catch(() => undefined);
    await page.waitForTimeout(400);
    const playerOv = await page.evaluate(() => ({
      hasPlayer: Boolean(document.querySelector('.player')),
      attr: document.documentElement.getAttribute('data-overscan'),
      diff: document.documentElement.scrollWidth - document.documentElement.clientWidth
    }));
    if (!playerOv.hasPlayer || playerOv.attr !== '1' || playerOv.diff > 0) {
      tizenOverscanFailures.push(`Player(has=${playerOv.hasPlayer},attr=${playerOv.attr},ov=${playerOv.diff})`);
    }
    check(
      'Tizen BYO: 5% Overscan has zero horizontal overflow across Home, IPTV, Settings, and Player',
      tizenOverscanFailures.length === 0,
      tizenOverscanFailures.length ? tizenOverscanFailures.join(', ') : '0px overflow on all 4 views'
    );
    check(
      'Tizen BYO: zero console/page errors across entire 10-foot session',
      tizenErrors.length === 0,
      tizenErrors.slice(0, 3).join(' | ') || 'clean'
    );

    await ctx.close();
  }

  /* ========================================================================
   * PROFILE 2: LG webOS 6.0 (`file://<easyplay-webos>/index.html`)
   * ====================================================================== */
  {
    const ctx = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      userAgent: WEBOS_UA
    });
    const page = await ctx.newPage();
    const webosErrors = [];

    page.on('pageerror', (err) => webosErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const txt = msg.text();
      if (isIgnoredTvConsoleErr(txt, msg.location()?.url ?? '') || /Failed to load resource/i.test(txt)) return;
      webosErrors.push(`console.error: ${txt}`);
    });

    await page.addInitScript(([srvBase, pin]) => {
      localStorage.setItem('easyplay.server', srvBase);
      localStorage.setItem('easyplay.pin', pin);
      window.__webosSpy = {
        platformBackCalls: 0,
        lunaCalls: [],
        backEvents: 0
      };
      window.PalmSystem = {
        identifier: 'app.easyplay.tv 1001',
        deviceInfo: JSON.stringify({
          modelName: 'OLED65C1PUB',
          version: '6.0.0',
          screenWidth: 1920,
          screenHeight: 1080
        }),
        platformBack() {
          window.__webosSpy.platformBackCalls += 1;
        }
      };
      window.PalmServiceBridge = function PalmServiceBridge() {
        this.onservicecallback = null;
        this.call = (uri, params) => {
          window.__webosSpy.lunaCalls.push({ uri, params });
          setTimeout(() => {
            if (typeof this.onservicecallback !== 'function') return;
            if (uri.indexOf('getConfigs') >= 0) {
              this.onservicecallback(
                JSON.stringify({
                  returnValue: true,
                  configs: {
                    'tv.model.modelname': 'OLED65C1PUB',
                    'tv.nyx.firmwareVersion': '6.0.0',
                    'tv.hw.panelResolution': 'UD',
                    'tv.config.supportHDR': true,
                    'tv.config.supportDolbyHDRContents': true
                  }
                })
              );
            } else {
              this.onservicecallback(JSON.stringify({ returnValue: true }));
            }
          }, 10);
        };
        this.cancel = () => {};
      };
      document.addEventListener('easyplay:back', () => {
        window.__webosSpy.backEvents += 1;
      });
    }, [BASE, TV_TEST_PIN]);

    const webosFileUrl = pathToFileURL(path.join(webosDir, 'index.html')).href;
    await page.goto(webosFileUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app .rail', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(1000);

    const webosBoot = await page.evaluate(async () => {
      const bridge = window.EasyPlayTvNative;
      const caps = bridge && typeof bridge.getDisplayCaps === 'function' ? await bridge.getDisplayCaps() : null;
      return {
        protocol: location.protocol,
        hasApp: Boolean(document.querySelector('.app')),
        hasWebOSGlobal: Boolean(window.webOS && typeof window.webOS.deviceInfo === 'function'),
        platform: bridge?.platform ?? null,
        caps,
        lunaCount: window.__webosSpy.lunaCalls.length
      };
    });

    check(
      'LG webOS 6.0: boots over file:// with vendor/webos-bridge.js & EasyPlayTvNative.platform === "webos"',
      webosBoot.protocol === 'file:' &&
        webosBoot.hasApp &&
        webosBoot.hasWebOSGlobal &&
        webosBoot.platform === 'webos',
      `platform=${webosBoot.platform} webOS=${webosBoot.hasWebOSGlobal} lunaCalls=${webosBoot.lunaCount}`
    );
    check(
      'LG webOS 6.0: PalmServiceBridge Luna getConfigs resolves { hdr: true, uhd: true }',
      webosBoot.caps?.hdr === true && webosBoot.caps?.uhd === true && webosBoot.lunaCount >= 1,
      `caps=${JSON.stringify(webosBoot.caps)} lunaCalls=${webosBoot.lunaCount}`
    );

    // webOS Back key (keyCode 461) dispatches easyplay:back
    const wbBefore = await page.evaluate(() => window.__webosSpy.backEvents);
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'GoBack', keyCode: 461, which: 461, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 461 });
      Object.defineProperty(ev, 'which', { value: 461 });
      window.dispatchEvent(ev);
    });
    await page.waitForTimeout(200);
    const wbAfter = await page.evaluate(() => window.__webosSpy.backEvents);
    check(
      'LG webOS 6.0: Back key (keyCode 461) dispatches easyplay:back',
      wbAfter > wbBefore,
      `backEvents ${wbBefore} -> ${wbAfter}`
    );

    // Toggle 5% Overscan and verify zero horizontal overflow across Home, IPTV, Settings
    await page.goto(`${webosFileUrl}#/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(550);
    await page.locator('.set-row', { hasText: /Connection/i }).first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    await page.locator('label', { hasText: /TV Overscan Safe Margin/i }).first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(300);

    const webosOverscanFails = [];
    for (const [label, routeHash] of [
      ['Settings', '#/settings'],
      ['IPTV', '#/iptv'],
      ['Home', '#/home']
    ]) {
      await page.goto(`${webosFileUrl}${routeHash}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(600);
      const ov = await page.evaluate(() => ({
        attr: document.documentElement.getAttribute('data-overscan'),
        diff: document.documentElement.scrollWidth - document.documentElement.clientWidth
      }));
      if (ov.attr !== '1' || ov.diff > 0) webosOverscanFails.push(`${label}(attr=${ov.attr},ov=${ov.diff})`);
    }
    await shot(page, 'tv-webos-overscan.png');
    check(
      'LG webOS 6.0: 5% Overscan has zero horizontal overflow across Home, IPTV, and Settings',
      webosOverscanFails.length === 0,
      webosOverscanFails.length ? webosOverscanFails.join(', ') : '0px overflow on all 3 views'
    );
    check(
      'LG webOS 6.0: zero console/page errors across session',
      webosErrors.length === 0,
      webosErrors.slice(0, 3).join(' | ') || 'clean'
    );

    await ctx.close();
  }
} catch (err) {
  console.error(`✖ Smart TV E2E run failed: ${(err && err.message) || err}`);
  failed += 1;
  ran += 1;
} finally {
  await browser?.close().catch(() => undefined);
  epServer?.kill();
  fixtureServer?.close();
  await new Promise((r) => setTimeout(r, 400));
  try {
    fs.rmSync(tmpWork, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  } catch {
    /* best effort */
  }
}

console.log(failed === 0 ? `\nall ${ran} Smart TV 10-foot E2E checks passed` : `\n${failed} of ${ran} Smart TV 10-foot E2E checks failed`);
process.exit(failed === 0 ? 0 : 1);
