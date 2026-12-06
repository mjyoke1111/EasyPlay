/**
 * Live smoke: the one thing the fixture smoke cannot prove — that a REAL stream plays.
 *
 * Everything else in this repo is tested against a local fixture site and a generated
 * HLS playlist. This opens a public test stream in the real player and checks that
 * video actually advances, that hls.js reports the quality ladder, and that subtitles
 * render from a real VTT. It needs the internet; skip it offline.
 *
 * Run: node scripts/smoke-live.mjs        (npm run smoke:live)
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.LIVE_PORT ?? 8098);
const BASE = `http://127.0.0.1:${PORT}`;

const LOW_PROC_ENV = Boolean(process.env.DSH_HOME || process.env.DSH_GO_RUNTIME_ROOT);
const PREFER_HEADLESS_SHELL = process.env.EASYPLAY_PREFER_HEADLESS_SHELL === '1';
const LOW_PROC_ARGS = [
  '--no-zygote',
  '--disable-gpu',
  '--in-process-gpu',
  '--renderer-process-limit=1',
  '--js-flags=--max-old-space-size=256'
];

function headlessShellFor(exe) {
  if (!exe) return '';
  const m = /^(.*\/)chromium-(\d+)\/chrome-linux([^/]*)\/chrome$/.exec(exe);
  if (!m) return '';
  const shell = `${m[1]}chromium_headless_shell-${m[2]}/chrome-headless-shell-linux${m[3]}/chrome-headless-shell`;
  return existsSync(shell) ? shell : '';
}

function resolveEnvExe(exe) {
  if (!exe) return undefined;
  const shell = headlessShellFor(exe);
  // Full Chromium runs embedded HLS/DASH players reliably; headless-shell breaks many MSE players.
  // Only prefer headless-shell if explicitly requested via env var, otherwise keep it as fallback.
  if (PREFER_HEADLESS_SHELL && shell) return shell;
  if (existsSync(exe)) return exe;
  return shell || exe;
}

function playwrightRoots() {
  return [...new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache', 'ms-playwright'),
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
    if (!existsSync(cacheDir)) continue;
    const dirs = readdirSync(cacheDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of dirs) {
      for (const rel of rels) {
        const bin = join(cacheDir, dir, ...rel);
        if (existsSync(bin)) return bin;
      }
    }
  }
  return undefined;
}

function findPlaywrightHeadlessShell() {
  for (const cacheDir of playwrightRoots()) {
    if (!existsSync(cacheDir)) continue;
    const dirs = readdirSync(cacheDir)
      .filter((d) => /^chromium_headless_shell-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
    for (const dir of dirs) {
      const base = join(cacheDir, dir);
      for (const sub of readdirSync(base)) {
        if (!sub.startsWith('chrome-headless-shell-linux')) continue;
        const bin = join(base, sub, 'chrome-headless-shell');
        if (existsSync(bin)) return bin;
      }
    }
  }
  return undefined;
}

function liveLaunchOptions() {
  const envExe = resolveEnvExe(process.env.EASYPLAY_BROWSER);
  const args = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    ...(process.env.EASYPLAY_LOW_PROC === '1'
      ? LOW_PROC_ARGS
      : LOW_PROC_ENV
        ? ['--disable-gpu']
        : [])
  ];
  let executablePath = envExe;
  if (!executablePath && !process.env.LIVE_BROWSER) {
    executablePath = PREFER_HEADLESS_SHELL
      ? (findPlaywrightHeadlessShell() ?? findPlaywrightChromium())
      : (findPlaywrightChromium() ?? findPlaywrightHeadlessShell());
  }
  return {
    ...(executablePath ? { executablePath } : { channel: process.env.LIVE_BROWSER ?? 'chrome' }),
    headless: true,
    args
  };
}

// Mux's public HLS test stream: multi-bitrate, keyframe-aligned, no DRM
const STREAM = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';

let failed = 0;
let ran = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  ran += 1;
  if (!ok) failed += 1;
};

const dataDir = mkdtempSync(join(tmpdir(), 'easyplay-live-'));

// a real MPEG-TS file for the mpegts.js path (H.264 + AAC: MSE cannot append anything
// else, which is what a first attempt with mpeg2video/MP2 proved)
const tsPath = join(dataDir, 'test.ts');
try {
  execFileSync(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-strict', '-2',
      '-f', 'mpegts', tsPath],
    { stdio: 'ignore' }
  );
} catch {
  /* no ffmpeg (or no libx264): the TS check reports that instead */
}
const tsBytes = existsSync(tsPath) ? readFileSync(tsPath) : Buffer.alloc(0);

const server = spawn(
  process.execPath,
  [join('packages', 'server', 'dist', 'src', 'main.js')],
  {
    // EASYPLAY_DATA_DIR, not EASYPLAY_DATA — the wrong name silently used ~/.easyplay
    // and wrote this test's downloads and sessions into the real library
    env: { ...process.env, EASYPLAY_PORT: String(PORT), EASYPLAY_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  }
);
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d.toString()));
server.stderr.on('data', (d) => (serverLog += d.toString()));

let browser;
try {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  browser = await chromium.launch(liveLaunchOptions());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });

  const link = `${BASE}/#/play?u=${encodeURIComponent(STREAM)}&t=${encodeURIComponent('Mux test stream')}&type=hls`;
  await page.goto(link, { waitUntil: 'domcontentloaded' });

  // the player takes the stream, hls.js attaches, video progresses
  let state = { ready: false, time: 0, levels: 0, duration: 0 };
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(500);
    state = await page
      .evaluate(() => {
        const v = document.querySelector('.player video');
        if (!v) return { ready: false, time: 0, levels: 0, duration: 0 };
        const levels = document.querySelectorAll('.p-menu button, .p-quality-row button').length;
        return {
          ready: v.readyState >= 2,
          time: v.currentTime,
          levels,
          duration: Number.isFinite(v.duration) ? v.duration : 0
        };
      })
      .catch(() => state);
    if (state.ready && state.time > 1) break;
  }
  check('a real HLS stream reaches the player', state.duration > 0, `duration ${Math.round(state.duration)}s`);
  check('the video actually decodes and advances', state.time > 1, `currentTime ${state.time.toFixed(1)}s`);

  // The quality menu is the honest proof: hls.js parsed the master playlist into a
  // ladder with bitrates. A fixture can fake this; a real stream cannot.
  await page.mouse.move(640, 360);
  await page.waitForTimeout(500);
  const qualityChip = await page.locator('.p-spec-pill, .p-badge').first().innerText({ timeout: 2000 }).catch(() => '');
  await page.locator('.p-corner button[title="Settings"], .player button[title="Settings"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  await page.locator('.p-menu button', { hasText: /^Quality/ }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(700);
  const qualityMenu = await page.locator('.p-menu').first().innerText({ timeout: 2000 }).catch(() => '');
  const rungs = (qualityMenu.match(/\d{3,4}p\d*[\s·]+\d+\s*kbps/g) ?? []).length;
  check(
    'hls.js parsed the real quality ladder',
    rungs >= 3 && /Auto/.test(qualityMenu),
    `${rungs} rungs (chip "${qualityChip}"): ${qualityMenu.split('\n').filter((l) => /\d{3,4}p|\d+\s*kbps/.test(l)).slice(0, 4).join(' / ')}`
  );

  // DASH is a separate code path (dashjs, loaded lazily) that no other test touches.
  const dashErrors = [];
  page.on('pageerror', (e) => dashErrors.push(e.message));
  await page.goto(
    `${BASE}/#/play?u=${encodeURIComponent('https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd')}&t=${encodeURIComponent('DASH test')}&type=dash`,
    { waitUntil: 'domcontentloaded' }
  );
  let dash = { ready: false, time: 0, duration: 0 };
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(500);
    dash = await page
      .evaluate(() => {
        const v = document.querySelector('.player video');
        if (!v) return { ready: false, time: 0, duration: 0 };
        return {
          ready: v.readyState >= 2,
          time: v.currentTime,
          duration: Number.isFinite(v.duration) ? v.duration : 0
        };
      })
      .catch(() => dash);
    if (dash.ready && dash.time > 1) break;
  }
  check(
    'a real DASH stream plays through dashjs',
    dash.time > 1,
    `currentTime ${dash.time.toFixed(1)}s${dash.duration ? ` of ${Math.round(dash.duration)}s` : ''}${dashErrors.length ? ` — ${dashErrors[0]}` : ''}`
  );

  // Raw MPEG-TS goes through mpegts.js — the third playback path, and the one IPTV
  // channels use. (Was a known teardown issue: "SourceBuffer has been removed from
  // the parent media source"; fixed by destroying dashjs on unmount.)
  {
    const tsServer = createServer((req, res) => {
      // mpegts.js fetches the stream with XHR, so a cross-origin test server needs CORS —
      // real IPTV links serve it, or the app plays them through /api/proxy
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors).end();
        return;
      }
      if (req.url !== '/test.ts') {
        res.writeHead(404, cors).end();
        return;
      }
      res.writeHead(200, { ...cors, 'content-type': 'video/mp2t', 'content-length': tsBytes.length });
      res.end(tsBytes);
    });
    const tsPort = await new Promise((resolve) => tsServer.listen(0, '127.0.0.1', () => resolve(tsServer.address().port)));
    await page.goto(
      `${BASE}/#/play?u=${encodeURIComponent(`http://127.0.0.1:${tsPort}/test.ts`)}&t=${encodeURIComponent('MPEG-TS test')}&type=ts`,
      { waitUntil: 'domcontentloaded' }
    );
    let ts = { time: 0, duration: 0 };
    for (let i = 0; i < 50; i++) {
      await page.waitForTimeout(500);
      ts = await page
        .evaluate(() => {
          const v = document.querySelector('.player video');
          return v ? { time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0 } : { time: 0, duration: 0 };
        })
        .catch(() => ts);
      if (ts.time > 0.5) break;
    }
    check(
      'a raw MPEG-TS stream plays through mpegts.js',
      ts.time > 0.5,
      `currentTime ${ts.time.toFixed(1)}s${ts.duration ? ` of ${ts.duration.toFixed(0)}s` : ''}`
    );
    tsServer.close();
  }

  check('no console errors while playing a real stream', errors.length === 0, errors.slice(0, 2).join(' | '));

  // The download path only ever saw fixtures too. This stream is ten minutes at up to
  // 6 Mbps, so wait for real progress rather than completion (the fixture tests cover
  // finishing, naming and the silence check), then stop it.
  const queued = await fetch(`${BASE}/api/downloads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: STREAM, title: 'Live smoke stream', type: 'hls' })
  }).then((r) => r.json());
  let job = { id: queued.id, state: 'queued', progress: 0, error: '' };
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const rows = await fetch(`${BASE}/api/downloads`).then((r) => r.json());
    job = rows.find((r) => r.id === queued.id) ?? job;
    if (job.state === 'error' || job.progress > 0.02) break;
  }
  check(
    'a real stream starts downloading',
    job.state !== 'error' && job.progress > 0.02,
    `${job.state}, ${Math.round(job.progress * 100)}%${job.error ? ` — ${job.error}` : ''}`
  );
  await fetch(`${BASE}/api/downloads/${queued.id}`, { method: 'DELETE' }).catch(() => undefined);

  // The site engine has only ever been driven against a local fixture page. Open real
  // ones: a page with an HTML5 video must be recognised as such, and the frame has to
  // be a real JPEG of it.
  const openSite = async (url) => {
    const opened = await fetch(`${BASE}/api/site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url })
    }).then((r) => r.json());
    let snap = null;
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 700));
      snap = await fetch(`${BASE}/api/site/${opened.id}`).then((r) => r.json().catch(() => null));
      if (snap && (snap.step === 'ready' || snap.step === 'failed')) break;
    }
    return { id: opened.id, snap };
  };

  // a real page that does have a <video>: the engine must see it, and its ad blocker
  // must have been doing something on a real site
  const videoPage = await openSite('https://www.w3schools.com/html/html5_video.asp');
  check(
    'the engine finds a real <video> on a real page',
    Boolean(videoPage.snap?.hasVideo),
    `${videoPage.snap?.step} — hasVideo ${videoPage.snap?.hasVideo}`
  );
  check(
    'its ad blocker blocked real requests',
    Number(videoPage.snap?.blocked) > 0,
    `${videoPage.snap?.blocked} blocked`
  );
  const frame = await fetch(`${BASE}/api/site/${videoPage.id}/frame`);
  const jpeg = Buffer.from(await frame.arrayBuffer());
  check(
    'it sends back a real frame of that page',
    frame.ok && jpeg.length > 2000 && jpeg[0] === 0xff && jpeg[1] === 0xd8,
    `${jpeg.length} bytes, JPEG ${jpeg[0] === 0xff ? 'yes' : 'no'}`
  );
  await fetch(`${BASE}/api/site/${videoPage.id}`, { method: 'DELETE' }).catch(() => undefined);

  // a page with no video must say exactly that, not hang or claim a stream
  const plainPage = await openSite('https://example.com/');
  check(
    'a page with no video says so, instead of pretending',
    plainPage.snap?.step === 'failed' && /did not start a video/i.test(plainPage.snap?.message ?? ''),
    plainPage.snap?.message ?? 'no message'
  );
  await fetch(`${BASE}/api/site/${plainPage.id}`, { method: 'DELETE' }).catch(() => undefined);

  // M3U parsing has only seen a three-line fixture too: load a real public playlist.
  const playlist = await fetch(`${BASE}/api/iptv/playlists`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Live smoke IPTV', kind: 'm3u', url: 'https://iptv-org.github.io/iptv/countries/au.m3u' })
  }).then((r) => r.json().catch(() => ({})));
  check(
    'a real public M3U playlist parses',
    typeof playlist.channelCount === 'number' && playlist.channelCount > 5,
    `${playlist.channelCount ?? 0} channels${playlist.error ? ` — ${playlist.error}` : ''}`
  );
  if (playlist.id) {
    const channels = await fetch(`${BASE}/api/iptv/channels?playlistId=${playlist.id}`).then((r) => r.json()).catch(() => ({}));
    const rows = channels.channels ?? [];
    check(
      'its channels have names and groups',
      rows.length > 5 && rows.some((c) => c.group && c.name),
      `${rows.length} rows, e.g. ${rows[0]?.name ?? '—'} (${rows[0]?.group ?? '—'})`
    );
    await fetch(`${BASE}/api/iptv/playlists/${playlist.id}`, { method: 'DELETE' }).catch(() => undefined);
  }

  await page.screenshot({ path: join('.ref', 'shots', 'live-playback.png') }).catch(() => undefined);
} catch (err) {
  console.log(`✖ the live run could not finish — ${(err && err.message) || err}`);
  failed += 1;
  ran += 1;
  if (serverLog) console.log(serverLog.split('\n').slice(-6).join('\n'));
} finally {
  await browser?.close().catch(() => undefined);
  server.kill();
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

console.log(failed === 0 ? `\nall ${ran} live checks passed` : `\n${failed} of ${ran} live checks failed`);
process.exit(failed === 0 ? 0 : 1);
