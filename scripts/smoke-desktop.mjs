#!/usr/bin/env node
/**
 * Real Desktop Electron Smoke & Runtime Security Suite.
 *
 * Launches the real Electron desktop shell (either packaged `dist-run/*` or `--dev` using
 * `node_modules/electron/dist/electron` + `packages/desktop`), verifies UI rendering, preload
 * contextIsolation, IPC methods (`getHardwareCaps`, `setPlaybackPowerSave`/`setPlaybackActive`,
 * `getLanInfo`), live SSRF IPC rejection (`127.0.0.1`, `169.254.169.254`, `file://`), and
 * live `SITE_PARTITION` loopback isolation + deterministic `<video>`/HLS capture against a
 * local HTTP fixture server.
 *
 * Run:
 *   node scripts/smoke-desktop.mjs [--dev] [--live] [--shots <dir>] [path/to/unpacked-app]
 */
import { _electron as electron } from 'playwright-core';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
let forceDev = false;
let runLive = false;
let shotsDir = '';
let explicitAppDir = '';

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--dev') {
    forceDev = true;
  } else if (a === '--live') {
    runLive = true;
  } else if (a === '--shots' && argv[i + 1]) {
    shotsDir = resolve(argv[i + 1]);
    i += 1;
  } else if (a.startsWith('--shots=')) {
    shotsDir = resolve(a.slice('--shots='.length));
  } else if (!a.startsWith('-') && !explicitAppDir) {
    explicitAppDir = resolve(a);
  }
}
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

function findPackagedExe(baseDir) {
  const candidates = [
    join(baseDir, 'easyplay.exe'),
    join(baseDir, 'easyplay'),
    join(baseDir, 'easyPLAY.app', 'Contents', 'MacOS', 'easyPLAY')
  ];
  return candidates.find((p) => existsSync(p)) ?? '';
}

function findDevElectronExe() {
  const base = join(ROOT, 'node_modules', 'electron', 'dist');
  const candidates =
    process.platform === 'win32'
      ? [join(base, 'electron.exe')]
      : process.platform === 'darwin'
        ? [join(base, 'Electron.app', 'Contents', 'MacOS', 'Electron')]
        : [join(base, 'electron')];
  return candidates.find((p) => existsSync(p)) ?? '';
}

function resolveLaunchTarget() {
  if (!forceDev) {
    const searchDirs = explicitAppDir
      ? [explicitAppDir]
      : [
          join(ROOT, 'packages', 'desktop', 'dist-run', 'win-unpacked'),
          join(ROOT, 'packages', 'desktop', 'dist-run', 'linux-unpacked'),
          join(ROOT, 'packages', 'desktop', 'dist-run', 'mac'),
          join(ROOT, 'packages', 'desktop', 'dist-run', 'mac-arm64')
        ];
    for (const dir of searchDirs) {
      const exe = findPackagedExe(dir);
      if (exe) return { mode: 'packaged', executablePath: exe, appArgs: [] };
    }
    if (explicitAppDir) {
      return { mode: 'missing', executablePath: join(explicitAppDir, 'easyplay'), appArgs: [] };
    }
  }
  const devExe = findDevElectronExe();
  const desktopDir = join(ROOT, 'packages', 'desktop');
  if (devExe && existsSync(join(desktopDir, 'main.cjs'))) {
    return { mode: 'dev', executablePath: devExe, appArgs: [desktopDir] };
  }
  return { mode: 'missing', executablePath: devExe || join(ROOT, 'node_modules', 'electron', 'dist', 'electron'), appArgs: [] };
}

const target = resolveLaunchTarget();
if (target.mode === 'missing') {
  console.log(
    `no packaged app or Electron dev binary at ${target.executablePath} — run "node node_modules/electron/install.js" or build the desktop app first`
  );
  process.exit(2);
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

let failed = 0;
let ran = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  ran += 1;
  if (!ok) failed += 1;
};

async function shot(page, name) {
  if (!shotsDir) return;
  const file = join(shotsDir, name);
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

const isHeadlessContainer = Boolean(
  process.env.CI ||
    process.env.EASYPLAY_HEADLESS === '1' ||
    (typeof process.getuid === 'function' && process.getuid() === 0)
);
const freePort = await getFreePort();
const tmpBase = mkdtempSync(join(tmpdir(), 'easyplay-desktop-'));
const dataDir = join(tmpBase, 'data');
const userDataDir = join(tmpBase, 'userdata');
mkdirSync(dataDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });

// Deterministic local HTTP fixture server for SITE_PARTITION isolation + video/HLS capture tests
let liveServerPort = freePort;
const fixtureServer = http.createServer((req, res) => {
  const u = (req.url ?? '/').split('?')[0];
  if (u === '/hls/master.m3u8') {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*'
    });
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1920x1080\n/hls/1080.m3u8\n');
    return;
  }
  if (u === '/hls/1080.m3u8') {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-origin': '*'
    });
    res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>Desktop Fixture Site</title></head>
<body style="margin:0;background:#111;color:#eee;font-family:system-ui">
  <h1>Desktop Fixture Site</h1>
  <video id="fixture-video" width="640" height="360" controls muted playsinline style="display:block;width:640px;height:360px;background:#000"></video>
  <script>
    window.__ssrfProbe = { done: false, blocked: false, status: 0, error: '' };
    fetch('http://127.0.0.1:${liveServerPort}/api/health')
      .then(function (r) {
        window.__ssrfProbe = { done: true, blocked: false, status: r.status, error: '' };
      })
      .catch(function (err) {
        window.__ssrfProbe = { done: true, blocked: true, status: 0, error: String((err && err.message) || err) };
      });
    setTimeout(function () {
      fetch('/hls/master.m3u8?token=desktop-smoke').catch(function () {});
    }, 400);
  </script>
</body></html>`);
});
await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
const fixturePort = fixtureServer.address().port;

const chromiumFlags = [
  `--user-data-dir=${userDataDir}`,
  '--host-resolver-rules=MAP fixture.easyplay.test 127.0.0.1'
];
if (isHeadlessContainer) {
  chromiumFlags.push('--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage');
} else if (process.platform === 'linux') {
  chromiumFlags.push('--disable-dev-shm-usage');
}

// EASYPLAY_DATA_DIR isolates server state; EASYPLAY_DISABLE_TRAY prevents headless Xvfb tray crashes
const env = {
  ...process.env,
  EASYPLAY_DATA_DIR: dataDir,
  EASYPLAY_PORT: String(freePort),
  EASYPLAY_DISABLE_TRAY: '1',
  ...(isHeadlessContainer ? { EASYPLAY_HEADLESS: '1', EASYPLAY_DISABLE_GPU: '1' } : {})
};
delete env.EASYPLAY_SMOKE;
delete env.ELECTRON_RUN_AS_NODE;

console.log(
  `[smoke-desktop] mode=${target.mode} headless=${isHeadlessContainer} exe=${target.executablePath}`
);

let app;
try {
  app = await electron.launch({
    executablePath: target.executablePath,
    args: [...chromiumFlags, ...target.appArgs],
    env
  });

  // Main desktop window served by the in-process easyPLAY server
  const win = await app.firstWindow({ timeout: 60000 });
  await win.waitForLoadState('domcontentloaded').catch(() => undefined);

  let rail = [];
  for (let i = 0; i < 40 && rail.length === 0; i++) {
    await win.waitForTimeout(500);
    rail = await win.locator('.rail-item span').allInnerTexts().catch(() => []);
  }
  check('the desktop window renders the app', rail.length > 5, rail.slice(0, 4).join(', '));
  check('it is the English shell on a fresh profile', rail.includes('Home') && rail.includes('Settings'), rail.join(', '));

  const url = win.url();
  const parsedUrl = new URL(url);
  if (parsedUrl.port) liveServerPort = Number(parsedUrl.port);
  check('the window is served by the in-process server', /^http:\/\/127\.0\.0\.1:\d+\//.test(url), url);

  await win.waitForTimeout(800);
  await shot(win, 'desktop-electron-home.png');

  // Preload contextIsolation & IPC verification
  const isolation = await win.evaluate(async () => {
    const b = window.easyplay;
    const keys = b ? Object.keys(b) : [];
    const caps = typeof b?.getHardwareCaps === 'function' ? await b.getHardwareCaps() : null;
    const lan = typeof b?.getLanInfo === 'function' ? await b.getLanInfo() : null;
    const psFn =
      typeof b?.setPlaybackPowerSave === 'function'
        ? 'setPlaybackPowerSave'
        : typeof b?.setPlaybackActive === 'function'
          ? 'setPlaybackActive'
          : '';
    let psOn = null;
    let psOff = null;
    if (psFn) {
      psOn = await b[psFn](true);
      psOff = await b[psFn](false);
    }
    return {
      noRequire: typeof window.require === 'undefined',
      noProcess: typeof window.process === 'undefined',
      noModule: typeof window.module === 'undefined',
      bridgeCount: keys.length,
      bridgeSample: keys.slice(0, 10),
      caps,
      lan,
      psFn,
      psOn,
      psOff
    };
  });

  check(
    'preload.cjs enforces contextIsolation (window.require & window.process are undefined)',
    isolation.noRequire && isolation.noProcess && isolation.noModule,
    `require=${!isolation.noRequire} process=${!isolation.noProcess}`
  );
  check(
    'the preload bridge is available to the UI',
    isolation.bridgeCount >= 5,
    isolation.bridgeSample.join(', ')
  );
  check(
    'window.easyplay.getHardwareCaps() responds with structured hardware capabilities',
    Boolean(
      isolation.caps &&
        typeof isolation.caps.gpuAccel === 'boolean' &&
        typeof isolation.caps.hevc === 'boolean' &&
        typeof isolation.caps.av1 === 'boolean' &&
        typeof isolation.caps.hdr === 'boolean' &&
        typeof isolation.caps.platform === 'string'
    ),
    JSON.stringify(isolation.caps)
  );
  check(
    'window.easyplay power-save IPC toggles cleanly (true -> false)',
    Boolean(isolation.psFn && typeof isolation.psOn === 'boolean' && isolation.psOff === false),
    `${isolation.psFn || 'missing'}(true)=${isolation.psOn}, (false)=${isolation.psOff}`
  );
  check(
    'window.easyplay.getLanInfo() returns LAN URLs, stremioUrl, and active port',
    Boolean(
      isolation.lan &&
        Array.isArray(isolation.lan.lanUrls) &&
        typeof isolation.lan.stremioUrl === 'string' &&
        isolation.lan.stremioUrl.includes('/stremio/manifest.json') &&
        Number(isolation.lan.port) === liveServerPort
    ),
    `port=${isolation.lan?.port} stremio=${isolation.lan?.stremioUrl}`
  );

  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  const apiOk = await win.evaluate(async () => {
    try {
      const r = await fetch('/api/health');
      return r.ok;
    } catch {
      return false;
    }
  });
  check('its API answers from inside the window', apiOk === true);
  check('no page errors in the desktop window', errors.length === 0, errors.slice(0, 2).join(' | '));

  // Desktop fullscreen IPC + window resize stress (preload + main window-tray contract)
  const fsIpc = await win.evaluate(async () => {
    const b = window.easyplay;
    if (typeof b?.toggleFullscreen !== 'function' || typeof b?.isFullscreen !== 'function' || typeof b?.onFullscreenChange !== 'function') {
      return { ok: false, reason: 'missing fs methods' };
    }
    const seen = [];
    let lastEvent = null;
    const unsub = b.onFullscreenChange((v) => {
      lastEvent = v;
      seen.push(v);
    });
    const waitForFs = async (want, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const cur = await b.isFullscreen();
        if (lastEvent === want && cur === want) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return (await b.isFullscreen()) === want;
    };
    const initial = await b.isFullscreen();
    const toggled1 = await b.toggleFullscreen();
    await waitForFs(toggled1, 2500);
    await new Promise((r) => setTimeout(r, 200));
    const toggled2 = await b.toggleFullscreen();
    await waitForFs(initial, 3000);
    let finalState = await b.isFullscreen();
    if (finalState !== initial) {
      await b.toggleFullscreen();
      await waitForFs(initial, 3000);
      finalState = await b.isFullscreen();
    }
    unsub();
    return {
      ok: typeof initial === 'boolean' && typeof toggled1 === 'boolean' && typeof toggled2 === 'boolean' && finalState === initial,
      initial,
      toggled1,
      toggled2,
      finalState,
      seen
    };
  });
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w && !w.isDestroyed()) w.setSize(1024, 600);
  }).catch(() => undefined);
  await win.setViewportSize({ width: 1024, height: 600 }).catch(() => undefined);
  await win.waitForTimeout(200);
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w && !w.isDestroyed()) w.setSize(1280, 800);
  }).catch(() => undefined);
  await win.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);
  await win.waitForTimeout(200);
  check(
    'desktop fullscreen IPC toggles cleanly and survives window resize without page errors',
    Boolean(fsIpc?.ok && !win.isClosed() && errors.length === 0),
    JSON.stringify(fsIpc)
  );

  // Live SSRF IPC rejection: blocked URLs must spawn 0 BrowserWindows
  const hasOpenSite = await win.evaluate(() => typeof window.easyplay?.openSite === 'function');
  if (hasOpenSite) {
    const winsBefore = app.windows().length;
    let ssrfSpawned = 0;
    const onSsrfWin = () => {
      ssrfSpawned += 1;
    };
    app.on('window', onSsrfWin);
    await win.evaluate((port) => {
      window.easyplay.openSite('http://127.0.0.1:8093/api/settings', 'SSRF 8093');
      window.easyplay.openSite(`http://127.0.0.1:${port}/api/settings`, 'SSRF active port');
      window.easyplay.openSite('http://169.254.169.254/latest/meta-data/', 'SSRF IMDS');
      window.easyplay.openSite('file:///etc/passwd', 'SSRF file');
    }, liveServerPort);
    await win.waitForTimeout(1200);
    app.off('window', onSsrfWin);
    const winsAfter = app.windows().length;
    check(
      'live SSRF IPC rejection blocks 127.0.0.1, 169.254.169.254, and file:// (spawns 0 windows)',
      ssrfSpawned === 0 && winsAfter === winsBefore,
      `spawned=${ssrfSpawned} windows=${winsBefore}->${winsAfter}`
    );

    // Live SITE_PARTITION isolation + deterministic <video>/HLS playback capture via local fixture
    await win.evaluate(() => window.easyplay.clearCaptured?.());
    const newWinPromise = app.waitForEvent('window', { timeout: 30000 });
    const fixtureUrl = `http://fixture.easyplay.test:${fixturePort}/`;
    await win.evaluate((u) => window.easyplay.openSite(u, 'Desktop fixture test', { manual: true }), fixtureUrl);
    const siteWin = await newWinPromise.catch(() => null);
    if (siteWin) {
      await siteWin.waitForLoadState('domcontentloaded').catch(() => undefined);
      let ssrfProbe = { done: false, blocked: false, status: 0, error: '' };
      for (let i = 0; i < 30; i++) {
        ssrfProbe = await siteWin.evaluate(() => window.__ssrfProbe ?? { done: false, blocked: false }).catch(() => ssrfProbe);
        if (ssrfProbe.done) break;
        await siteWin.waitForTimeout(200);
      }
      const siteUrl = siteWin.url();
      check('SITE_PARTITION opens deterministic local HTTP fixture window', /fixture\.easyplay\.test/i.test(siteUrl), siteUrl);
      check(
        'SITE_PARTITION blocks loopback fetch to 127.0.0.1:<port>/api/health',
        ssrfProbe.done === true && ssrfProbe.blocked === true,
        ssrfProbe.done ? `blocked=${ssrfProbe.blocked} status=${ssrfProbe.status} err=${ssrfProbe.error}` : 'probe timed out'
      );

      const video = await siteWin
        .evaluate(() => {
          const v = document.querySelector('video');
          return v ? { w: v.getBoundingClientRect().width, h: v.getBoundingClientRect().height } : null;
        })
        .catch(() => null);
      check(
        'SITE_PARTITION keeps fixture <video> reachable',
        Boolean(video && video.w > 100),
        video ? `${Math.round(video.w)}x${Math.round(video.h)}` : 'no video'
      );

      let captured = [];
      for (let i = 0; i < 25; i++) {
        captured = await win.evaluate(() => window.easyplay.getCaptured()).catch(() => []);
        if (Array.isArray(captured) && captured.some((c) => typeof c?.url === 'string' && c.url.includes('/hls/master.m3u8'))) {
          break;
        }
        await win.waitForTimeout(250);
      }
      const capturedHls = Array.isArray(captured) && captured.some((c) => typeof c?.url === 'string' && c.url.includes('/hls/master.m3u8'));
      check(
        'SITE_PARTITION captures HLS manifest stream while blocking loopback',
        capturedHls,
        `${(captured ?? []).length} candidate(s): ${(captured ?? []).map((c) => c.url).slice(0, 2).join(', ')}`
      );
      await siteWin.close().catch(() => undefined);
    } else {
      check('SITE_PARTITION opens deterministic local HTTP fixture window', false, 'no window appeared');
    }

    // Optional external internet test (--live)
    if (runLive) {
      const liveWinP = app.waitForEvent('window', { timeout: 45000 });
      await win.evaluate((u) => window.easyplay.openSite(u, 'Desktop live test'), 'https://www.w3schools.com/html/html5_video.asp');
      const liveWin = await liveWinP.catch(() => null);
      if (liveWin) {
        await liveWin.waitForLoadState('domcontentloaded').catch(() => undefined);
        await liveWin.waitForTimeout(3000);
        const liveUrl = liveWin.url();
        check('[--live] desktop site window opens external page', /w3schools\.com/i.test(liveUrl), liveUrl);
        const video = await liveWin.evaluate(() => {
          const v = document.querySelector('video');
          return v ? { src: Boolean(v.currentSrc || v.src), w: v.getBoundingClientRect().width } : null;
        });
        check('[--live] external page keeps its video reachable', Boolean(video && video.w > 100), video ? `${Math.round(video.w)}px wide` : 'no video');
        await liveWin.close().catch(() => undefined);
      } else {
        check('[--live] desktop site window opens external page', false, 'no window appeared');
      }
    }
  }
} catch (err) {
  console.log(`✖ the desktop run could not finish — ${(err && err.message) || err}`);
  failed += 1;
  ran += 1;
} finally {
  await app?.close().catch(() => undefined);
  fixtureServer.close();
  rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

console.log(failed === 0 ? `\nall ${ran} desktop checks passed` : `\n${failed} of ${ran} desktop checks failed`);
process.exit(failed === 0 ? 0 : 1);
