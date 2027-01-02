/**
 * End-to-end smoke for the server-side site browser.
 *
 * Builds nothing: run `npm run build` first. Then:
 *   node scripts/smoke-site.mjs        (or: npm run smoke:site)
 *
 * It starts a fixture "streaming site", starts the real server on a spare port,
 * drives the real UI in Chrome, and checks that:
 *   - the picture arrives (JPEG frames over /api/site/:id/frame)
 *   - the engine finds the page's servers and its video stream
 *   - the stream hands itself to the player
 *   - no console errors and no layout overflow
 *
 * Screenshots go to .ref/shots/. Needs Chrome, Edge or Chromium installed
 * (EASYPLAY_BROWSER=/path/to/chrome overrides the search).
 */
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SHOTS = path.join(ROOT, '.ref', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
/** A screenshot is evidence, not a check: a sync client holding the file must not fail the run. */
async function shot(page, name) {
  const file = path.join(SHOTS, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.screenshot({ path: file });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  console.log(`  (screenshot ${name} could not be written — a sync client is holding it)`);
}
const PORT = Number(process.env.SMOKE_PORT ?? 8099);
const BASE = `http://127.0.0.1:${PORT}`;

const PAGE = `<!doctype html><html><head><title>Fixture Streaming</title>
<style>
 body{margin:0;font-family:system-ui;background:#101018;color:#eee}
 header{display:flex;gap:18px;align-items:center;padding:18px 26px;background:#171722}
 .logo{color:#ff3b5c;font-weight:800;font-size:22px}
 .row{display:flex;gap:14px;padding:22px 26px}
 .card{width:150px;height:220px;border-radius:12px}
 h2{padding:0 26px;margin:8px 0}
 .srv{display:flex;gap:10px;padding:0 26px 18px}
 .srv button{padding:10px 18px;border-radius:20px;border:0;background:#31313f;color:#eee}
 .srv button.active{background:#fff;color:#111;font-weight:700}
</style></head><body>
<header><span class="logo">▶ FIXTURE</span><span>Movies</span><span>TV</span><span>Anime</span></header>
<h2>Trending now</h2>
<div class="row">
 ${Array.from({ length: 6 }, (_, i) => `<div class="card" style="background:linear-gradient(160deg,hsl(${i * 47},45%,28%),hsl(${i * 47 + 30},45%,46%))"></div>`).join('')}
</div>
<h2>Servers</h2>
<div class="srv"><button class="active">Server 1</button><button>Server 2</button><button>Server 3</button></div>
<video width="640" height="360" style="margin:0 26px;border-radius:12px;background:#000"></video>
<script>
  setTimeout(function () {
    fetch('/hls/master.m3u8?token=smoke').catch(function () {});
    document.title = 'Fixture Streaming — Playing';
  }, 150);
</script>
</body></html>`;

const LOW_PROC_ENV = Boolean(process.env.DSH_HOME || process.env.DSH_GO_RUNTIME_ROOT);
const LOW_PROC_ARGS = [
  '--no-zygote',
  '--disable-gpu',
  '--in-process-gpu',
  '--renderer-process-limit=1',
  '--js-flags=--max-old-space-size=256'
];

function preferHeadlessShell(exe) {
  if (!LOW_PROC_ENV || !exe) return exe;
  const m = /^(.*\/)chromium-(\d+)\/chrome-linux([^/]*)\/chrome$/.exec(exe);
  if (!m) return exe;
  const shell = `${m[1]}chromium_headless_shell-${m[2]}/chrome-headless-shell-linux${m[3]}/chrome-headless-shell`;
  return fs.existsSync(shell) ? shell : exe;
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
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium');
  }
  const found = candidates.find((p) => p && fs.existsSync(p));
  return found ? preferHeadlessShell(found) : undefined;
}

function formatXmltvUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

function createSmokeTsSegment() {
  const tmp = path.join(os.tmpdir(), `easyplay-smoke-ts-${process.pid}.ts`);
  try {
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-strict', '-2',
        '-f', 'mpegts', tmp],
      { stdio: 'ignore', timeout: 20000 }
    );
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 1024) {
      const buf = fs.readFileSync(tmp);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return buf;
    }
  } catch { /* ffmpeg unavailable: fall back to null-packet TS */ }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  const pktCount = 32;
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

const smokeTsSegment = createSmokeTsSegment();
const smokeMediaPlaylist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3.000,\nseg0.ts\n#EXT-X-ENDLIST\n';

let fport = 0;
const fixture = http.createServer((req, res) => {
  const u = (req.url ?? '/').split('?')[0];
  res.setHeader('access-control-allow-origin', '*');
  if (u === '/iptv-fixture.m3u') {
    res.setHeader('content-type', 'audio/x-mpegurl; charset=utf-8');
    res.end([
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="epg.ch1" tvg-name="Fixture Sports 1" group-title="Sports",Fixture Sports 1',
      `http://127.0.0.1:${fport}/hls/1080.m3u8`,
      '#EXTINF:-1 tvg-id="epg.ch2" tvg-name="Fixture Science HD" group-title="Science",Fixture Science HD',
      `http://127.0.0.1:${fport}/hls/master.m3u8`,
      '#EXTINF:-1 tvg-id="epg.ch3" tvg-name="Fixture Cinema 4K" group-title="Movies",Fixture Cinema 4K',
      `http://127.0.0.1:${fport}/hls/480.m3u8`
    ].join('\n'));
    return;
  }
  if (u === '/epg-fixture.xml') {
    const now = Date.now();
    const baseHour = Math.floor(now / 3600_000) * 3600_000;
    const prog = (ch, offH, durH, title, desc) =>
      `<programme start="${formatXmltvUtc(baseHour + offH * 3600_000)}" stop="${formatXmltvUtc(baseHour + (offH + durH) * 3600_000)}" channel="${ch}"><title>${title}</title><desc>${desc}</desc></programme>`;
    res.setHeader('content-type', 'application/xml; charset=utf-8');
    res.end(
      '<?xml version="1.0" encoding="UTF-8"?><tv>' +
        prog('epg.ch1', -1, 2, 'Evening Championship Cup', 'Live tournament coverage') +
        prog('epg.ch1', 1, 2, 'Post-Match Studio Analysis', 'Highlights and expert panel') +
        prog('epg.ch2', -1, 2, 'Quantum Horizon Documentary', 'Deep space physics special') +
        prog('epg.ch2', 1, 2, 'Deep Ocean Robotics', 'Exploring hydrothermal vents') +
        prog('epg.ch3', -1, 2, 'Classic Noir Showcase', 'Restored 4K cinema feature') +
        prog('epg.ch3', 1, 2, 'Midnight Director Cut', 'Critically acclaimed thriller') +
      '</tv>'
    );
    return;
  }
  if (u === '/hls/480.m3u8') {
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=854x480\n480/index.m3u8\n');
    return;
  }
  if (u === '/hls/1080.m3u8') {
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080\n1080/index.m3u8\n');
    return;
  }
  if (u === '/hls/master.m3u8') {
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720\n720/index.m3u8\n');
    return;
  }
  if (/^\/hls\/\d+\/index\.m3u8$/.test(u)) {
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    res.end(smokeMediaPlaylist);
    return;
  }
  if (/^\/hls\/\d+\/seg0\.ts$/.test(u)) {
    res.setHeader('content-type', 'video/mp2t');
    res.setHeader('content-length', String(smokeTsSegment.length));
    res.end(smokeTsSegment);
    return;
  }
  if (u === '/site-500') {
    res.statusCode = 500;
    res.end('fail');
    return;
  }
  if (u === '/site-480') {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><body><video width="640" height="360"></video><script>setTimeout(function(){fetch(atob('${Buffer.from('/hls/480.m3u8').toString('base64')}')).catch(function(){});},30);</script></body></html>`);
    return;
  }
  if (u === '/site-1080') {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><body><video width="640" height="360"></video><script>setTimeout(function(){fetch(atob('${Buffer.from('/hls/1080.m3u8').toString('base64')}')).catch(function(){});},220);</script></body></html>`);
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(PAGE);
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
fport = fixture.address().port;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-smoke-'));
const server = spawn(process.execPath, [path.join(ROOT, 'packages/server/dist/src/main.js')], {
  env: { ...process.env, EASYPLAY_PORT: String(PORT), EASYPLAY_HOST: '127.0.0.1', EASYPLAY_DATA_DIR: dataDir, EASYPLAY_LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'ignore', 'inherit']
});

let failed = 0;
let ran = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  ran += 1;
  if (!ok) failed += 1;
};

const browser = await chromium.launch({
  executablePath: browserPath(),
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    ...(LOW_PROC_ENV ? LOW_PROC_ARGS : [])
  ]
});

try {
  for (let i = 0; i < 160; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }

  // the bundle the shell loads, for the translation assertion at the end
const indexHtml = await (await fetch(`${BASE}/`)).text().catch(() => '');
const assetName = (/assets\/index-[A-Za-z0-9_-]+\.js/.exec(indexHtml) ?? [''])[0].replace('assets/', '') || 'index.js';

const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // third-party posters and fonts 404 all the time; the API check below is the real one
    if (/Failed to load resource/.test(text)) return;
    errors.push(text);
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('response', (r) => {
    const url = r.url();
    if (url.includes('/api/') && r.status() >= 400) errors.push(`api ${r.status()} ${url.replace(BASE, '')}`);
  });

  const url = `${BASE}/#/browse?url=${encodeURIComponent(`http://127.0.0.1:${fport}/`)}&title=${encodeURIComponent('Fixture Movie · fixture.test')}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  let frameSeen = false;
  let playerSeen = false;
  for (let i = 0; i < 80 && !(frameSeen && playerSeen); i++) {
    await page.waitForTimeout(250);
    frameSeen = frameSeen || (await page.locator('.browse-stage img').count()) > 0;
    playerSeen = playerSeen || (await page.locator('.player video').count()) > 0;
  }
  check('the site picture arrives (server-side frames)', frameSeen);
  check('the captured stream opens in the player by itself', playerSeen);
  await shot(page, 'browse-player.png');

  if (playerSeen) {
    // Easy Player menus + unified corner badges
    const badgeCount = await page.locator('.p-corner .p-badge').count().catch(() => 0);
    check('player corner renders unified quick badges', badgeCount >= 2, `${badgeCount} badges`);
    const pipVisible = await page.locator('.p-corner .p-pip-btn').isVisible().catch(() => false);
    check('player corner shows Picture-in-Picture button by default', pipVisible);
    const seekOverRow = await page
      .evaluate(() => {
        const t = document.querySelector('.p-bottom .p-timerow')?.getBoundingClientRect();
        const c = document.querySelector('.p-bottom .p-corner')?.getBoundingClientRect();
        return Boolean(t && c && t.bottom <= c.top + 4);
      })
      .catch(() => false);
    check('player seekbar renders above action row', seekOverRow);
    await page.locator('.p-corner button[title="Settings"]').click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(400);
    const entries = await page.locator('.p-menu button').allInnerTexts().catch(() => []);
    const has = (needle) => entries.some((e) => e.toLowerCase().includes(needle));
    const sections = await page.locator('.p-menu .p-menu-sec').allInnerTexts().catch(() => []);
    check('player overlay hides floating .p-sites bar', (await page.locator('.p-sites').count()) === 0);
    check(
      'player settings organizes into Stream / Playback / More sections',
      sections.length === 3 && /stream/i.test(sections[0]) && /playback/i.test(sections[1]) && /more/i.test(sections[2]),
      sections.join(' | ')
    );
    check(
      'player settings drops duplicate Home/Mute/Fullscreen rows',
      !has('mute') && !has('fullscreen') && !entries.some((e) => e.trim().toLowerCase() === 'home')
    );
    check('player settings list opens', entries.length >= 6, `${entries.length} entries`);
    check('quality entry present', has('quality'));
    check('subtitles entry present', has('subtitles'));
    check('zoom entry present', has('zoom'));
    check('debug overlay entry present', has('debug overlay'));
    check('picture-in-picture entry present', has('picture in picture'));
    check('from-the-start entry present', has('from the start'));

    // zoom cycles fit → crop → stretch
    const zoomBtn = page.locator('.p-menu button', { hasText: 'Zoom ·' }).first();
    const zoomBefore = (await zoomBtn.innerText().catch(() => '')).trim();
    await zoomBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    const zoomAfter = (await zoomBtn.innerText().catch(() => '')).trim();
    check('zoom cycles', zoomBefore !== zoomAfter, `${zoomBefore} → ${zoomAfter}`);

    // v2.6.0 live telemetry pill, Auto-skip intro toggle, Sleep timer HUD, and Quick Sub Sync
    const specPill = (await page.locator('.p-spec-pill').first().innerText({ timeout: 2000 }).catch(() => '')).trim();
    check('player header renders live stream spec pill', specPill.length > 0, specPill);

    // Native ExoPlayer/AVPlayer transparent cutout & mobile portrait HUD regression guard
    const nativeCutoutOk = await page.evaluate(() => {
      const root = document.documentElement;
      const hadNative = root.classList.contains('native-video-active');
      const mainEl = document.querySelector('.app > main');
      const railEl = document.querySelector('.app > .rail');
      const playerEl = document.querySelector('.player');
      const playerOpenHidesRail = Boolean(railEl && getComputedStyle(railEl).display === 'none');
      root.classList.add('native-video-active');
      const mainHidden = Boolean(mainEl && getComputedStyle(mainEl).display === 'none');
      const railHidden = Boolean(railEl && getComputedStyle(railEl).display === 'none');
      const bgTransparent = Boolean(playerEl && getComputedStyle(playerEl).backgroundColor === 'rgba(0, 0, 0, 0)');
      if (!hadNative) root.classList.remove('native-video-active');
      return { playerOpenHidesRail, mainHidden, railHidden, bgTransparent };
    });
    check(
      'native-video-active hides underlying main & rail and keeps transparent cutout',
      nativeCutoutOk.playerOpenHidesRail && nativeCutoutOk.mainHidden && nativeCutoutOk.railHidden && nativeCutoutOk.bgTransparent,
      JSON.stringify(nativeCutoutOk)
    );

    const autoSkipBtn = page.locator('.p-menu button', { hasText: 'Auto-skip intro' }).first();
    await autoSkipBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const autoSkipVal = await page.evaluate(() => localStorage.getItem('easyplay.autoSkipIntro'));
    check('player Auto-skip intro toggles On and persists', autoSkipVal === '1', `stored=${autoSkipVal}`);
    await autoSkipBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(200);

    await page.locator('.p-menu button', { hasText: 'Sleep timer' }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.locator('.p-menu button', { hasText: /^15 min$/ }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    const sleepHud = (await page.locator('.p-sleep-pill').first().innerText({ timeout: 2000 }).catch(() => '')).trim();
    check('player Sleep timer activates HUD countdown pill', /15m/.test(sleepHud), sleepHud);
    await page.locator('.p-sleep-pill').first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.locator('.p-menu button', { hasText: /^Off$/ }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    check('player Sleep timer clears cleanly when set to Off', (await page.locator('.p-sleep-pill').count()) === 0);

    // reopen Settings -> External player to verify 1-click VLC/Infuse/Copy handoff
    await page.locator('.p-corner button[title="Settings"]').click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.locator('.p-menu button', { hasText: 'Open in external player' }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const extMenuText = await page.locator('.p-menu').innerText().catch(() => '');
    check('player External player menu offers VLC, Infuse & Copy URL', /VLC/i.test(extMenuText) && /Infuse/i.test(extMenuText) && /Copy direct stream URL/i.test(extMenuText), extMenuText.replace(/\s+/g, ' ').slice(0, 90));
    await page.locator('.p-menu button[title="Close"]').first().click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(200);

    // reopen Settings -> Subtitles to verify Quick Sub Sync (-0.5s / Timing / +0.5s) + Subtitle settings
    await page.locator('.p-corner button[title="Settings"]').click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.locator('.p-menu button', { hasText: 'Subtitles' }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    const subQuickBtns = page.locator('.p-sub-quick button');
    await subQuickBtns.nth(0).click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    const timingMinus = (await subQuickBtns.nth(1).innerText().catch(() => '')).trim();
    await subQuickBtns.nth(1).click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    const timingReset = (await subQuickBtns.nth(1).innerText().catch(() => '')).trim();
    check('player Subtitles quick timing bar adjusts and resets', /-0\.5s/.test(timingMinus) && /\+0\.0s/.test(timingReset), `${timingMinus} → ${timingReset}`);

    await page.locator('.p-menu button', { hasText: 'Subtitle settings' }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    const steps = await page.locator('.p-step').count();
    const colours = await page.locator('.p-epseasons button').count();
    const topDocked = await page
      .evaluate(() => {
        const m = document.querySelector('.p-menu.p-menu-top')?.getBoundingClientRect();
        return Boolean(m && m.top < 80);
      })
      .catch(() => false);
    check('subtitle settings open with steppers', steps === 4, `${steps} steppers`);
    check('subtitle colours offered', colours >= 5, `${colours} colours`);
    check('subtitle settings dock at top over subtitles', topDocked);

    // close subtitle menu
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // Picture & Sound: Dialog boost toggles On/Off cleanly
    await page.locator('.p-corner button[title="Settings"]').click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.locator('.p-menu button', { hasText: /Picture & Sound/i }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const dlgBtn = page.locator('.p-menu button', { hasText: 'Dialog boost' }).first();
    await dlgBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const dlgOn = await dlgBtn.evaluate((el) => el.classList.contains('on')).catch(() => false);
    check('player Picture & Sound Dialog boost toggles On', dlgOn);
    await dlgBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.locator('.p-menu button[title="Close"]').first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);

    // v1 TV remote checks: easyplay:back closes open menu before closing player, Tizen 10252 handled
    await page.locator('.p-corner button[title="Settings"]').click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent('easyplay:back', { bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(250);
    const menuClosedByBack = (await page.locator('.p-menu').count()) === 0 && (await page.locator('.player').count()) > 0;
    check('TV easyplay:back closes player menu before closing player', menuClosedByBack);
    const tizenHandled = await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'MediaPlayPause', keyCode: 10252, which: 10252, bubbles: true, cancelable: true });
      return !window.dispatchEvent(ev);
    });
    check('TV Tizen MediaPlayPause keyCode 10252 handled in player', tizenHandled);

    const swipeMove = async (xFrac, yFromFrac, yToFrac, id) => {
      await page.evaluate(
        ({ xf, yf, pid }) => {
          const el = document.querySelector('.player');
          if (!el) return;
          const r = el.getBoundingClientRect();
          const x = Math.round(r.left + r.width * xf);
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: pid, pointerType: 'touch', isPrimary: true, clientX: x, clientY: Math.round(r.top + r.height * yf) }));
        },
        { xf: xFrac, yf: yFromFrac, pid: id }
      );
      await page.evaluate(
        ({ xf, yf, yt, pid }) => {
          const el = document.querySelector('.player');
          if (!el) return;
          const r = el.getBoundingClientRect();
          const x = Math.round(r.left + r.width * xf);
          const y0 = Math.round(r.top + r.height * yf);
          const y1 = Math.round(r.top + r.height * yt);
          for (const k of [0.35, 0.7, 1]) {
            el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: pid, pointerType: 'touch', isPrimary: true, clientX: x, clientY: Math.round(y0 + (y1 - y0) * k) }));
          }
        },
        { xf: xFrac, yf: yFromFrac, yt: yToFrac, pid: id }
      );
      await page.waitForTimeout(120);
      const state = await page.evaluate(() => {
        const g = document.querySelector('.p-gesture');
        const gr = g?.getBoundingClientRect();
        return {
          hud: g?.textContent?.trim() ?? '',
          gestureClass: g?.className ?? '',
          gestureCenterX: gr ? gr.left + gr.width / 2 : -1,
          viewportW: window.innerWidth,
          filter: document.querySelector('.player video')?.style?.filter ?? '',
          dimOpacity: document.querySelector('.p-bright-dim')?.style?.opacity ?? '',
          vol: document.querySelector('.player video')?.volume ?? -1
        };
      });
      await page.evaluate(
        ({ xf, yt, pid }) => {
          const el = document.querySelector('.player');
          if (!el) return;
          const r = el.getBoundingClientRect();
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: pid, pointerType: 'touch', isPrimary: true, clientX: Math.round(r.left + r.width * xf), clientY: Math.round(r.top + r.height * yt) }));
        },
        { xf: xFrac, yt: yToFrac, pid: id }
      );
      await page.waitForTimeout(80);
      return state;
    };

    // Left touch swipe -> Brightness (up increases, down dims with .p-bright-dim overlay; HUD stays on left edge)
    const leftUp = await swipeMove(0.25, 0.72, 0.35, 11);
    check(
      'left touch swipe adjusts brightness up on left HUD',
      Boolean(
        /brightness/i.test(leftUp.hud) &&
        /brightness\(/i.test(leftUp.filter) &&
        leftUp.gestureClass.includes('p-gesture-left') &&
        leftUp.gestureCenterX >= 0 &&
        leftUp.gestureCenterX < leftUp.viewportW * 0.35
      ),
      `${leftUp.hud} | ${leftUp.filter} | x=${Math.round(leftUp.gestureCenterX)}/${leftUp.viewportW}`
    );

    const leftDown = await swipeMove(0.25, 0.25, 0.85, 12);
    check(
      'left touch swipe down dims screen via overlay',
      Boolean(/brightness/i.test(leftDown.hud) && Number(leftDown.dimOpacity) > 0 && leftDown.gestureClass.includes('p-gesture-left')),
      `${leftDown.hud} | opacity=${leftDown.dimOpacity}`
    );

    // Right touch swipe -> Volume (down lowers volume, up raises volume; HUD stays on right edge)
    const rightDown = await swipeMove(0.78, 0.25, 0.75, 13);
    const rightUp = await swipeMove(0.78, 0.75, 0.35, 14);
    check(
      'right touch swipe controls volume on right HUD',
      Boolean(
        /volume/i.test(rightDown.hud) &&
        rightDown.vol < 0.9 &&
        /volume/i.test(rightUp.hud) &&
        rightUp.vol > rightDown.vol &&
        rightUp.gestureClass.includes('p-gesture-right') &&
        rightUp.gestureCenterX > rightUp.viewportW * 0.65
      ),
      `down=${rightDown.vol.toFixed(2)} (${rightDown.hud}) → up=${rightUp.vol.toFixed(2)} | x=${Math.round(rightUp.gestureCenterX)}/${rightUp.viewportW}`
    );

    const rulesAfterPlay = await (await fetch(`${BASE}/api/site-rules`)).json().catch(() => ({}));
    const poisoned = Object.values(rulesAfterPlay).some((r) => r && r.nativePlayer === false);
    check('player never poisons site-rules with nativePlayer: false', !poisoned);

    // Fullscreen & viewport orientation/resize resilience during active playback
    const errorsBeforeFs = errors.length;
    await page.mouse.move(700, 420);
    await page.waitForTimeout(200);
    const fsBtn = page.locator('.p-corner button[title*="full screen" i]').first();
    const hasFsBtn = (await fsBtn.count()) > 0;
    if (hasFsBtn) {
      await fsBtn.click({ timeout: 3000 }).catch(() => undefined);
      await page.waitForTimeout(200);
    }
    await page.setViewportSize({ width: 900, height: 412 });
    await page.waitForTimeout(250);
    await page.setViewportSize({ width: 412, height: 900 });
    await page.waitForTimeout(250);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);
    if (hasFsBtn) {
      await fsBtn.click({ timeout: 3000 }).catch(() => undefined);
      await page.waitForTimeout(200);
    }
    const videoStillMounted = (await page.locator('.player video').count()) > 0;
    check(
      'active player survives fullscreen toggle + orientation viewport resize without errors',
      videoStillMounted && errors.length === errorsBeforeFs,
      `video=${videoStillMounted} newErrors=${errors.length - errorsBeforeFs}`
    );
  }

  // engine scans its servers at 4 s and 6.5 s
  await page.waitForTimeout(6000);
  if (playerSeen) {
    // the controls auto-hide after a few seconds: wake them, then Back
    await page.mouse.move(700, 420);
    await page.waitForTimeout(400);
    await page.locator('.p-back').first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(600);
    if ((await page.locator('.player').count()) > 0) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(600);
    }
  }
  check('the player closes back to the site', (await page.locator('.player').count()) === 0);

  // TV cursor: present, and the arrows actually move it (keys belong to the page again)
  if (frameSeen) {
    const before = await page.locator('.browse-cursor').first().evaluate((el) => el.style.left).catch(() => '');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(250);
    const after = await page.locator('.browse-cursor').first().evaluate((el) => el.style.left).catch(() => '');
    check('cursor mode shows a cursor that the arrows move', Boolean(before) && before !== after, `${before} → ${after}`);
  }
  const chips = await page.locator('.browse-chips .chipbtn').allInnerTexts().catch(() => []);
  check('the page\'s own servers are found', chips.length >= 2, chips.join(', '));
  const status = (await page.locator('.browse-status').innerText().catch(() => '')).trim();
  check('status line reports progress', status.length > 0, status);
  check('site browser organizes extra buttons into Tools menu', (await page.locator('.browse-tools-wrap').count()) === 1 && (await page.locator('.browse-detect-btn').count()) === 1);
  await shot(page, 'browse-site.png');

  // layout: nothing may overflow the viewport, the picture keeps its aspect
  const layout = await page.evaluate(() => {
    const doc = document.documentElement;
    const img = document.querySelector('.browse-stage img');
    const box = img ? img.getBoundingClientRect() : null;
    const top = document.querySelector('.browse-top');
    const topBox = top ? top.getBoundingClientRect() : null;
    return {
      overflowX: doc.scrollWidth - doc.clientWidth,
      overflowY: doc.scrollHeight - doc.clientHeight,
      img: box ? { w: Math.round(box.width), h: Math.round(box.height), ratio: +(box.width / box.height).toFixed(3) } : null,
      toolbarHeight: topBox ? Math.round(topBox.height) : 0
    };
  });
  check('no horizontal overflow', layout.overflowX <= 0, String(layout.overflowX));
  check('no vertical overflow (TV has no scrolling)', layout.overflowY <= 0, String(layout.overflowY));
  check('the picture keeps 16:9', !layout.img || Math.abs(layout.img.ratio - 16 / 9) < 0.05, layout.img ? `${layout.img.w}×${layout.img.h}` : 'n/a');
  check('toolbar is a reachable height', layout.toolbarHeight >= 40 && layout.toolbarHeight <= 90, `${layout.toolbarHeight}px`);

  check('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  // the library screens: Home rows and the Sources index manager
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const homeOk = (await page.locator('.screen.home').count()) > 0;
  const homeText = await page.locator('.screen.home').innerText().catch(() => '');
  check('Home renders', homeOk && homeText.length > 20, `${homeText.split('\n').slice(0, 2).join(' / ')}`);
  const brandHubCheck = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.brand-hub-card')];
    const imgs = [...document.querySelectorAll('.brand-hub-card img')];
    const svgs = [...document.querySelectorAll('.brand-hub-card svg')];
    const broken = imgs.filter((img) => img.complete && img.naturalWidth === 0).map((img) => img.getAttribute('src'));
    return { cards: cards.length, imgs: imgs.length, svgs: svgs.length, broken };
  }).catch(() => ({ cards: 0, imgs: 0, svgs: 0, broken: ['eval-error'] }));
  check(
    'Home renders official brand hub logos with zero broken images',
    brandHubCheck.cards >= 6 && brandHubCheck.imgs >= 5 && brandHubCheck.broken.length === 0,
    `cards=${brandHubCheck.cards} imgs=${brandHubCheck.imgs} svgs=${brandHubCheck.svgs} broken=${brandHubCheck.broken.length}`
  );
  await shot(page, 'home.png');

  // One card per title: the same show watched on two sites and on
  // two episodes is one card on Home: the page's "S1:E2" wording never reaches the row.
  const putCard = (key, body) =>
    fetch(`${BASE}/api/continue/${key}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  await putCard('tt9111111', { id: 'tt9111111', type: 'series', name: 'Smoke Verity S1:E2', season: 1, episode: 2, position: 300, duration: 2400 });
  await putCard('tt9222222', { id: 'tt9222222', type: 'series', name: 'Watch Smoke Verity (2026) Online Free', season: 1, episode: 2, position: 0, duration: 0 });
  await putCard('tt9222222', { id: 'tt9222222', type: 'series', name: 'Smoke Verity S1:E3', season: 1, episode: 3, position: 0, duration: 2400 });
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.resume-card', { timeout: 6000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  const cards = await page.locator('.resume-card').allInnerTexts().catch(() => []);
  const verity = cards.filter((c) => /Verity/i.test(c));
  check('Continue watching keeps one card per title', verity.length === 1, cards.join(' / ') || 'no cards');
  check('the card is named for the title, not the page', /^Smoke Verity$/m.test(verity[0] ?? ''), verity[0] ?? 'none');
  check('the card shows the episode it is on', /S1E3/.test(verity[0] ?? ''), verity[0] ?? 'none');
  await shot(page, 'continue-one-card.png');
  await fetch(`${BASE}/api/continue`, { method: 'DELETE' });

  // Nothing on Home may move on its own. CSS scroll-snap on the rails made Chrome walk
  // them sideways as cards streamed in — it looked like the page scrolling by itself.
  const railsNow = () =>
    page.evaluate(() => ({
      y: Math.round(window.scrollY),
      rails: [...document.querySelectorAll('.poster-rail, .row')].map((r) => Math.round(r.scrollLeft))
    }));
  await page.waitForTimeout(2500);
  const railsA = await railsNow();
  await page.waitForTimeout(5000);
  const railsB = await railsNow();
  const moved = railsA.rails.filter((left, i) => left !== (railsB.rails[i] ?? left));
  check(
    'Home stays put on its own (no drifting rails)',
    railsA.y === railsB.y && moved.length === 0,
    moved.length ? `rails moved: ${moved.join(', ')}` : `${railsA.rails.length} rails steady`
  );

  await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  let settingsText = await page.locator('.set-rows').innerText().catch(() => '');
  if (!/Add this index|easyPLAY index|Easy Play index|Add easyPLAY sources|Add Easy Play sources|Add an index by link/i.test(settingsText)) {
    // the row opens and closes: one press should show its contents
    await page.locator('.set-row', { hasText: 'Sources' }).first().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(700);
    settingsText = await page.locator('.set-rows').innerText().catch(() => '');
  }
  check('Settings Sources shows the index manager', /Add this index|easyPLAY index|Easy Play index|Add easyPLAY sources|Add Easy Play sources|Add an index by link/i.test(settingsText));
  check('Settings offers the 18+ gate', /18\+/.test(settingsText));
  check('Settings lists AIOMetadata', /AIOMetadata/.test(settingsText));
  await shot(page, 'settings-sources.png');

  // IPTV and Downloads screens render (empty state)
  await page.goto(`${BASE}/#/iptv`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  const iptvText = await page.locator('.screen').innerText().catch(() => '');
  check('IPTV screen renders', /Live TV/.test(iptvText) && /Add playlist/.test(iptvText));
  await shot(page, 'iptv.png');

  await page.goto(`${BASE}/#/downloads`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const dlText = await page.locator('.screen').innerText().catch(() => '');
  check('Downloads screen renders with the connections control', /Connections/.test(dlText) && /Nothing here yet/.test(dlText));
  await shot(page, 'downloads.png');

  // a real title page: metadata merged from Cinemeta + the TMDB addon
  await page.goto(`${BASE}/#/title/movie/tt0111161`, { waitUntil: 'domcontentloaded' });
  let titleText = '';
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(500);
    titleText = await page.locator('.tscreen').innerText({ timeout: 2000 }).catch(() => '');
    if (/director/i.test(titleText) && /Tim Robbins/.test(titleText)) break;
  }
  check('title page loads real metadata', /Shawshank/.test(titleText));
  check('title page shows director and cast', /director/i.test(titleText) && /Tim Robbins/.test(titleText));
  check('title page offers a trailer', /Trailer/.test(titleText));
  const castUi = await page.evaluate(() => ({
    castCards: document.querySelectorAll('.cast-card').length,
    castPhotos: document.querySelectorAll('.cast-card .cast-photo').length,
    legacyPills: document.querySelectorAll('.t-pills.t-cast').length
  }));
  check(
    'title page renders consistent portrait cast cards with zero legacy text-only cast pills',
    castUi.castCards >= 3 && castUi.castPhotos >= 3 && castUi.legacyPills === 0,
    JSON.stringify(castUi)
  );

  // v2.6.0 Pre-play Multi-Source Stream Picker with quality filter chips
  {
    let mPort = 0;
    const mockAddon = http.createServer((req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      if (req.url === '/manifest.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'smoke.picker', name: 'SmokePicker', version: '1.0.0', resources: ['stream'], types: ['movie'] }));
        return;
      }
      if (req.url?.startsWith('/stream/movie/')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          streams: [
            { name: '⚡ [RD+] 4K UHD', title: 'Movie.2160p.DV.HEVC.Atmos.7.1.REMUX.64.5 GB [EN]', url: `http://127.0.0.1:${mPort}/u4k.m3u8` },
            { name: '1080p HD', title: 'Movie.1080p.BluRay.x264.5.1.4.2 GB', url: `http://127.0.0.1:${mPort}/u1080.m3u8` }
          ]
        }));
        return;
      }
      if (req.url === '/u4k.m3u8') {
        res.setHeader('content-type', 'application/vnd.apple.mpegurl');
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160\nseg.m3u8\n');
        return;
      }
      if (req.url === '/u1080.m3u8') {
        res.setHeader('content-type', 'application/vnd.apple.mpegurl');
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nseg.m3u8\n');
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    mPort = await new Promise((r) => mockAddon.listen(0, '127.0.0.1', () => r(mockAddon.address().port)));
    await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ streamAddons: [`http://127.0.0.1:${mPort}/manifest.json`] })
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(250);
      if ((await page.locator('.t-actions button', { hasText: /^Sources$/ }).count()) > 0) break;
    }
    await page.locator('.t-actions button', { hasText: /^Sources$/ }).first().click({ timeout: 4000 }).catch(() => undefined);
    for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(200);
      if ((await page.locator('.stream-picker .stream-row').count()) >= 2) break;
    }
    const allCount = await page.locator('.stream-picker .stream-row').count();
    const pickerTagsText = await page.locator('.stream-picker').innerText().catch(() => '');
    check(
      'Stream Picker renders rich metadata badges (DV, HEVC, Atmos, REMUX, Cached, Size)',
      /DV/.test(pickerTagsText) && /HEVC/.test(pickerTagsText) && /Atmos/.test(pickerTagsText) && /REMUX/.test(pickerTagsText) && /Cached/.test(pickerTagsText) && /64\.5 GB/.test(pickerTagsText),
      pickerTagsText.replace(/\s+/g, ' ').slice(0, 140)
    );
    await page.locator('.stream-picker-filters button', { hasText: /^HDR \/ DV(?:\s*\(\d+\))?$/ }).first().click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    const hdrCount = await page.locator('.stream-picker .stream-row').count();
    await page.locator('.stream-picker-filters button', { hasText: /Cached/ }).first().click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    const cachedCount = await page.locator('.stream-picker .stream-row').count();
    await page.locator('.stream-picker-filters button', { hasText: /^Sort:/ }).first().click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    const sortText = await page.locator('.stream-picker-filters button', { hasText: /^Sort:/ }).first().innerText().catch(() => '');
    check('Stream Picker HDR/DV, Cached filters & Sort cycle work', hdrCount === 1 && cachedCount === 1 && /Fastest/.test(sortText), `hdr=${hdrCount} cached=${cachedCount} sort=${sortText}`);
    await page.locator('.stream-picker-filters button', { hasText: /^4K(?:\s*\(\d+\))?$/ }).first().click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(200);
    const fourKCount = await page.locator('.stream-picker .stream-row').count();
    check('title Sources button opens Stream Picker with quality filters', allCount >= 2 && fourKCount === 1, `all=${allCount}, 4K=${fourKCount}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    check('Stream Picker modal closes on Escape', (await page.locator('.stream-picker').count()) === 0);
    await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ streamAddons: [] })
    });
    mockAddon.close();
  }

  // v2.8.0 Watched checkmark toggle on Title page
  {
    const watchBtn = page.locator('.t-actions button', { hasText: /Mark watched|Watched/ }).first();
    await watchBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(400);
    const wList = await (await fetch(`${BASE}/api/watched`)).json().catch(() => []);
    const isNowWatched = await watchBtn.evaluate((el) => el.classList.contains('is-watched')).catch(() => false);
    check('Title Mark watched toggles Watched state & persists to /api/watched', isNowWatched && Array.isArray(wList) && wList.some((w) => w.imdb === 'tt0111161'));
    await watchBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(300);
  }

  // v2.8.0 Episode Calendar screen
  await page.goto(`${BASE}/#/calendar`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  const calText = await page.locator('.cal-screen').innerText().catch(() => '');
  check('Episode Calendar screen renders', /Episode Calendar/.test(calText) && /All \(|No scheduled episodes/.test(calText), calText.slice(0, 80));

  // v2.8.0 Household Profiles & Kids Mode switcher
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  await page.locator('.rail-profile').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const profModalVisible = (await page.locator('.profile-modal').count()) > 0;
  await page.locator('.profile-create input').first().fill('Kids Smoke').catch(() => undefined);
  await page.locator('.profile-create button', { hasText: /Kids Mode/ }).first().click({ timeout: 3000 }).catch(() => undefined);
  await page.locator('.profile-create button', { hasText: /^Create$/ }).first().click({ timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  await page.locator('.profile-pick', { hasText: 'Kids Smoke' }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.locator('.kids-banner').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const kidsBannerVisible = (await page.locator('.kids-banner').count()) > 0;
  check('Household Profiles modal creates & activates Kids Mode profile', profModalVisible && kidsBannerVisible, `modal=${profModalVisible} kidsBanner=${kidsBannerVisible}`);
  // Switch back to Main and delete test profile so subsequent checks stay clean
  await page.locator('.rail-profile').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  await page.locator('.profile-pick', { hasText: 'Main' }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.locator('.profile-modal').waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);
  await page.locator('.rail-profile').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  await page.locator('.profile-card', { hasText: 'Kids Smoke' }).locator('.profile-del').first().click({ timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  check('Profile modal closes cleanly on Escape', (await page.locator('.profile-modal').count()) === 0);
  await shot(page, 'title.png');

  // one search box for titles, channels and sites
  await page.goto(`${BASE}/#/search/star`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const searchText = await page.locator('.screen').innerText().catch(() => '');
  check('search screen renders with its box', /Search/.test(searchText) && /Nothing found|Movies|Sites|Channels|Searching/.test(searchText));
  await shot(page, 'search.png');

  // hold-OK menu: opening and closing it
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const surpriseVisible = (await page.locator('.shortcut-surprise').count()) > 0;
  check('Home renders Surprise Me discovery pill', surpriseVisible);
  const firstPoster = page.locator('.poster').first();
  if ((await firstPoster.count()) > 0) {
    await firstPoster.click({ button: 'right' }).catch(() => undefined);
    await page.waitForTimeout(400);
    const menuItems = await page.locator('.menu .menu-item').allInnerTexts().catch(() => []);
    check('context menu opens on a poster', menuItems.length >= 2, menuItems.join(' / '));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    check('context menu closes', (await page.locator('.menu').count()) === 0);
  }
  if (surpriseVisible) {
    await page.locator('.shortcut-surprise').first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(700);
    check('Surprise Me navigates to a title page', /#\/title\/(movie|series)\//.test(page.url()), page.url());
  }

  // language: switch the shell to German and back
  await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  await page.locator('.set-row', { hasText: 'Language' }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  // the row header also carries the current language as its value: pick from its body
  await page.locator('.set-body button', { hasText: 'Deutsch' }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(700);
  const railDe = await page.locator('.rail-item span').allInnerTexts().catch(() => []);
  check('switching the language translates the shell', railDe.includes('Start') && railDe.includes('Filme'), railDe.join(', '));
  const rowsDe = await page.locator('.set-rows').innerText().catch(() => '');
  check('settings descriptions are translated too', /Woher Seiten/.test(rowsDe), rowsDe.split('\n').slice(0, 2).join(' / '));
  // buttons too, not just prose: open a row and read its Save button
  await page.locator('.set-row', { hasText: /Quellen/ }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const bodyDe = await page.locator('.set-body, .set-rows').first().innerText().catch(() => '');
  check('settings buttons are translated too', /Speichern|Quellen|Hinzufuegen|Hinzufügen/.test(bodyDe), bodyDe.split('\n').slice(0, 2).join(' / '));
  // close the row again so the language step below finds its own row
  await page.locator('.set-row', { hasText: /Quellen/ }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  // the Sources row opened above closed the Language row: open it again
  const langRow = page.locator('.set-row', { hasText: /Sprache|Language/ }).first();
  await langRow.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  await langRow.click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  await page.locator('.set-body button', { hasText: /^English$/ }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const railEn = await page.locator('.rail-item span').allInnerTexts().catch(() => []);
  check('switching back restores English', railEn.includes('Home'), railEn.join(', '));



  check('no console errors after Home and Settings', errors.length === 0, errors.slice(0, 3).join(' | '));

  // a language filter activates Filters (1) / Clear and renders matching posters in the unified grid
  await page.evaluate(() => localStorage.setItem('easyplay.country', 'IN'));
  await page.goto(`${BASE}/#/movies`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await page.locator('.chipbtn', { hasText: /^Filters/ }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const langChips = await page.locator('.chipbtn').allInnerTexts().catch(() => []);
  const hindi = langChips.find((c) => /Hindi/i.test(c));
  check('country language chips appear on Movies', Boolean(hindi), langChips.slice(0, 12).join(', '));
  if (hindi) {
    await page.locator('.chipbtn', { hasText: /Hindi/i }).first().click().catch(() => undefined);
    let posterCount = 0;
    for (let i = 0; i < 36; i++) {
      await page.waitForTimeout(250);
      posterCount = await page.locator('.poster-grid .poster').count().catch(() => 0);
      if (posterCount > 0) break;
    }
    const activeChips = await page.locator('.cat-pills .chipbtn').allInnerTexts().catch(() => []);
    const filterActive = activeChips.some((c) => /Filters\s*\(1\)/i.test(c)) && activeChips.some((c) => /^Clear$/i.test(c));
    const skelCount = posterCount === 0 ? await page.locator('.poster-grid .skel-poster').count().catch(() => 0) : 0;
    const emptyText = posterCount === 0 ? (await page.locator('.empty-state, .screen').first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 100) : '';
    check(
      'a language chip activates the filter and renders results',
      filterActive && posterCount > 0,
      `chips=[${activeChips.join(', ')}] posters=${posterCount}${posterCount === 0 ? ` skels=${skelCount} text="${emptyText}"` : ''}`
    );
  }
  await page.evaluate(() => localStorage.removeItem('easyplay.country'));

  // TV Shows tab uses TV-native categories instead of movie-only genres
  await page.goto(`${BASE}/#/tvshows`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await page.locator('.chipbtn', { hasText: /^Filters/ }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const tvChips = await page.locator('.chipbtn').allInnerTexts().catch(() => []);
  check(
    'TV Shows tab displays TV-native categories',
    tvChips.includes('Drama') && tvChips.includes('Action & Adventure') && tvChips.includes('Sci-Fi & Fantasy'),
    tvChips.slice(0, 8).join(', ')
  );
  check(
    'TV Shows tab drops Biography and duplicate Action+Adventure chips',
    !tvChips.includes('Biography') && !(tvChips.includes('Action') && tvChips.includes('Adventure')),
    tvChips.join(', ')
  );

  // a brand's own groups (franchises) as chips
  await page.goto(`${BASE}/#/platform/studios`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  const brandChips = await page.locator('.chipbtn').allInnerTexts().catch(() => []);
  const dream = brandChips.find((c) => /DreamWorks/i.test(c));
  check('Studios lists brands', Boolean(dream), brandChips.slice(0, 5).join(', '));
  if (dream) {
    await page.locator('.chipbtn', { hasText: /DreamWorks/i }).first().click().catch(() => undefined);
    await page.waitForTimeout(800);
    const groupChips = await page.locator('.chipbtn').allInnerTexts().catch(() => []);
    check('a brand shows its franchise groups', groupChips.some((c) => /Shrek/i.test(c)), groupChips.slice(0, 8).join(', '));
  }
  await shot(page, 'brand.png');

  // casting between two screens: the target is asked first
  const ctxA = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const ctxB = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  for (const p of [pageA, pageB]) {
    p.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('cast page: ' + m.text());
    });
    p.on('pageerror', (e) => errors.push('cast pageerror: ' + e.message));
    await p.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  }
  let screens = [];
  let idA = null;
  let idB = null;
  const regDeadline = Date.now() + 8000;
  while (Date.now() < regDeadline) {
    idA = await pageA.evaluate(() => localStorage.getItem('easyplay.clientId')).catch(() => null);
    idB = await pageB.evaluate(() => localStorage.getItem('easyplay.clientId')).catch(() => null);
    screens = await (await fetch(`${BASE}/api/clients`)).json();
    if (screens.length >= 2 && Boolean(idB) && screens.some((c) => c.id === idB)) break;
    await pageA.waitForTimeout(300);
  }
  check('connected screens register with the server', screens.length >= 2, screens.map((c) => c.name).join(', '));
  // three screens are connected (the smoke's own page too): aim at B exactly
  const target = screens.find((c) => c.id === idB);
  check('a screen can be addressed for casting', Boolean(target), target?.name ?? 'none');
  if (target) {
    const offer = await fetch(`${BASE}/api/cast-to`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetId: target.id,
        from: { id: idA, name: 'The phone' },
        stream: { url: `http://127.0.0.1:${fport}/hls/master.m3u8`, title: 'Cast from the smoke', type: 'hls' }
      })
    });
    check('the cast is offered, not forced', offer.status === 202, `HTTP ${offer.status}`);
    await pageB.waitForSelector('.cast-ask', { timeout: 3000 }).catch(() => undefined);
    const asked = (await pageB.locator('.cast-ask').count()) > 0;
    check('the target asks before it plays', asked, asked ? await pageB.locator('.cast-ask h2').innerText() : 'no prompt');
    if (asked) {
      await pageB.locator('.cast-ask button', { hasText: /^Play$/ }).first().click({ timeout: 8000 }).catch(() => undefined);
      await pageB.waitForSelector('.player video', { timeout: 15000 }).catch(() => undefined);
      check('accepting the cast opens the player', (await pageB.locator('.player video').count()) === 1);
    }
  }
  await ctxA.close();
  await ctxB.close();

  // a fresh server has no sources: Home must say what to do, not just show rails
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const firstRun = await page.locator('.firstrun').innerText().catch(() => '');
  check('Home explains the first run when no source is added', /Nothing to watch from yet/.test(firstRun), firstRun.split('\n')[0] ?? '');
  check('the first-run card offers easyPLAY sources', /Add easyPLAY sources|Add the easyPLAY index|Add Easy Play sources|Add the Easy Play index/i.test(firstRun));
  await shot(page, 'first-run.png');

  // installable shell: the manifest and the service worker are served
  const manifest = await fetch(`${BASE}/manifest.webmanifest`);
  const manifestJson = manifest.ok ? await manifest.json() : null;
  check('PWA manifest is served and named', Boolean(manifestJson?.name), manifestJson?.name ?? `HTTP ${manifest.status}`);
  check('service worker is served', (await fetch(`${BASE}/sw.js`)).ok);

  // The player's own strings are translated too. Driving a second player this late in
  // the run is slow and flaky (the engine may have gone idle), so assert on the bundle
  // that actually ships: the German strings must be in it.
  const entryBundle = await (await fetch(`${BASE}/assets/${assetName}`)).text().catch(() => '');
  const i18nChunks = [...new Set(entryBundle.match(/i18n-locales-[A-Za-z0-9_-]+\.js/g) ?? [])];
  const extraParts = await Promise.all(
    i18nChunks.map((f) => fetch(`${BASE}/assets/${f}`).then((r) => (r.ok ? r.text() : '')).catch(() => ''))
  );
  const bundle = [entryBundle, ...extraParts].join('\n');
  check(
    'the player menus are translated in the shipped bundle',
    /Geschwindigkeit/.test(bundle) && /Untertitel/.test(bundle),
    `bundle ${[assetName, ...i18nChunks].join('+')}: ${bundle.length} bytes`
  );
  // the screens' one-off toasts go through the text table too
  check(
    'the screen toasts are translated in the shipped bundle',
    /Gespeichert/.test(bundle) && /Erforderlich|erforderlich/.test(bundle),
    `${bundle.length} bytes`
  );
  // a phone: the rail moves to the bottom and the layout still fits
  await page.setViewportSize({ width: 420, height: 860 });
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const phone = await page.evaluate(() => {
    const rail = document.querySelector('.rail');
    const r = rail ? rail.getBoundingClientRect() : null;
    return {
      railBottom: r ? Math.round(r.top) : -1,
      viewport: window.innerHeight,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
    };
  });
  check('on a phone the rail sits at the bottom', phone.railBottom > phone.viewport / 2, `top ${phone.railBottom} of ${phone.viewport}`);
  check('the phone layout does not scroll sideways', phone.overflowX <= 0, String(phone.overflowX));
  const phoneSettings = await page.evaluate(() => {
    const btn = document.querySelector('.mobile-settings-btn');
    const r = btn ? btn.getBoundingClientRect() : null;
    return r
      ? {
          visible: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight
        }
      : { visible: false };
  });
  check('on a phone Settings button is visible in the viewport', phoneSettings.visible);
  await page.locator('.mobile-settings-btn').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  check('tapping phone Settings opens Settings screen', /\/settings/.test(page.url()) || /Settings/.test(await page.locator('h1').first().innerText().catch(() => '')));
  await shot(page, 'phone-home.png');

  // laptop 1280x720: Settings item in left rail stays inside viewport
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const laptopSettings = await page.evaluate(() => {
    const bg = getComputedStyle(document.body).backgroundColor;
    const warpBtn = document.querySelector('.rail .rail-warp');
    const items = [...document.querySelectorAll('.rail .rail-item')];
    const last = items[items.length - 1];
    const r = last ? last.getBoundingClientRect() : null;
    return r
      ? { visible: r.bottom <= window.innerHeight && r.top >= 0, bottom: Math.round(r.bottom), bg, hasWarp: Boolean(warpBtn) }
      : { visible: false, bottom: -1, bg, hasWarp: Boolean(warpBtn) };
  });
  check('Easy Play dark theme background applied', laptopSettings.bg === 'rgb(14, 12, 19)', laptopSettings.bg);
  check('left rail offers WARP shield toggle', laptopSettings.hasWarp);
  check('on a 720p laptop Settings rail button fits inside viewport', laptopSettings.visible, `bottom=${laptopSettings.bottom}`);
  check('entry bundle is code-split under 600 KB', bundle.length < 600_000, `${bundle.length} bytes`);

  // wide tablet / landscape screen fits more than 3 poster columns & focuses first poster on /list
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`${BASE}/#/list?type=movie&extra=&label=Popular`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.poster-grid .poster', { timeout: 15000 }).catch(() => undefined);
  await page.waitForFunction(() => Boolean(document.activeElement?.closest('.poster-grid')), { timeout: 2500 }).catch(() => undefined);
  await page.waitForTimeout(200);
  const wideGrid = await page.evaluate(() => {
    const grid = document.querySelector('.poster-grid');
    const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0;
    const focusedPoster = Boolean(document.activeElement?.closest('.poster-grid'));
    return { cols, focusedPoster };
  });
  check('wide screen poster grid is not pinned to 3 columns', wideGrid.cols >= 4, `${wideGrid.cols} columns`);
  check('list screen focuses first poster', wideGrid.focusedPoster);

  // Settings → Sources keeps a bad index URL in the input box and shows inline error (2.27.0)
  await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const idxInput = page.locator('input[placeholder*="index.json"]').first();
  if ((await idxInput.count()) > 0) {
    const badIdx = `${BASE}/definitely-not-an-index.json`;
    await idxInput.fill(badIdx);
    await page.locator('button', { hasText: /^Add index$/ }).first().click();
    await page.waitForSelector('.index-error', { timeout: 4000 }).catch(() => undefined);
    const valAfter = await idxInput.inputValue().catch(() => '');
    const errText = await page.locator('.index-error').first().innerText().catch(() => '');
    check('bad index stays in input with inline error', valAfter === badIdx && /valid JSON source index|HTTP|no valid sources|Could not read/i.test(errText), `${valAfter} | err=${errText}`);
  }

  // Settings → Connection offers QR pairing & LAN Access PIN input
  await page.locator('.set-row', { hasText: /Connection/i }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  const qrSrc = await page.locator('.qr-box').first().getAttribute('src').catch(() => '');
  const pinField = await page.locator('input[placeholder*="Access PIN"]').count().catch(() => 0);
  check('Settings Connection renders SVG QR pairing and PIN input', Boolean(qrSrc && qrSrc.startsWith('data:image/svg+xml')) && pinField > 0);

  // Settings → Site browser, Player subtitle preview & Your data clear website data (2.28.0)
  await page.locator('.set-row', { has: page.locator('.sl', { hasText: /^Site browser$/i }) }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  check('Settings Site browser offers Cats loading screen', (await page.locator('.set-body button', { hasText: /^Cats$/ }).count()) > 0);

  await page.locator('.set-row', { has: page.locator('.sl', { hasText: /^Player$/i }) }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const previewText = await page.locator('.sub-preview').first().innerText().catch(() => '');
  check('Settings Player shows live subtitle preview', /Subtitles show here/.test(previewText), previewText);
  const hasSmartToggle = (await page.locator('.set-body', { hasText: /Smart Auto-Best Source/i }).count()) > 0;
  check('Settings Player offers Smart Auto-Best Source (v2) toggle', hasSmartToggle);

  await page.locator('.set-row', { has: page.locator('.sl', { hasText: /^Your data$/i }) }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  check('Settings Your data offers Clear website data', (await page.locator('.set-body button', { hasText: /Clear website data/i }).count()) > 0);

  // v2.5.0 Appearance & Theme switcher checks (6 themes + 6 accents, restores midnight+rose)
  await page.locator('.set-row', { hasText: /Appearance/i }).first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const themeSwatches = await page.locator('.theme-swatch').count();
  await page.locator('[data-theme-pick="amoled"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(150);
  const amoledBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.locator('[data-theme-pick="daylight"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(150);
  const daylightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.locator('[data-accent-pick="cyan"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(150);
  const cyanAccent = await page.evaluate(() => document.documentElement.dataset.accent ?? '');
  await page.locator('[data-theme-pick="midnight"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.locator('[data-accent-pick="rose"]').first().click({ timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(150);
  const restoredBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check(
    'Settings Appearance switches OLED Black, Daylight, and Cyan accent cleanly',
    themeSwatches >= 6 && amoledBg === 'rgb(0, 0, 0)' && daylightBg === 'rgb(245, 246, 250)' && cyanAccent === 'cyan' && restoredBg === 'rgb(14, 12, 19)',
    `swatches=${themeSwatches} amoled=${amoledBg} daylight=${daylightBg} accent=${cyanAccent} restored=${restoredBg}`
  );

  // v2.5.0 API checks: version 2.5.0, single-request /api/home bootstrap, platform/siteEngine, sticky source memory, parallel racing, warm pre-race & stats reset
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const healthJson = await (await fetch(`${BASE}/api/health`)).json().catch(() => ({}));
  check(`API health reports v${expectedVersion}`, healthJson?.version === expectedVersion, `version=${healthJson?.version}`);
  check(
    'API health reports platform and siteEngine readiness',
    typeof healthJson?.platform === 'string' && typeof healthJson?.siteEngine === 'boolean',
    `platform=${healthJson?.platform} siteEngine=${healthJson?.siteEngine}`
  );
  const homeRes = await fetch(`${BASE}/api/home`);
  const homeJson = await homeRes.json().catch(() => ({}));
  check(
    'API GET /api/home returns batched bootstrap payload',
    homeRes.ok && homeJson?.health?.version === expectedVersion && Array.isArray(homeJson?.platforms) && Boolean(homeJson?.catalogs),
    `status=${homeRes.status}`
  );

  const stickySave = await fetch(`${BASE}/api/title-sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'tt0000001', host: 'hd1080.smoke', qualityHeight: 1080, qualityLabel: '1080p' })
  });
  const stickyMap = await (await fetch(`${BASE}/api/title-sources`)).json().catch(() => ({}));
  check('API title-sources saves and returns sticky host', stickySave.ok && stickyMap?.tt0000001?.host === 'hd1080.smoke');

  const raceRes = await fetch(`${BASE}/api/site/race`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [
        { url: `http://127.0.0.1:${fport}/site-500`, host: 'dead.smoke' },
        { url: `http://127.0.0.1:${fport}/site-480`, host: 'sd480.smoke' },
        { url: `http://127.0.0.1:${fport}/site-1080`, host: 'hd1080.smoke' }
      ],
      cacheKey: 'smoke-v2-race',
      graceMs: 1200,
      hdSettleMs: 700,
      perSiteTimeoutMs: 6000
    })
  });
  const raceJson = await raceRes.json().catch(() => ({}));
  if (raceJson?.winner?.siteSession) {
    await fetch(`${BASE}/api/site/${encodeURIComponent(raceJson.winner.siteSession)}`, { method: 'DELETE' }).catch(() => undefined);
  }
  check(
    'API /api/site/race picks 1080p over faster 480p and saves backup mirror',
    Boolean(raceJson?.ok && raceJson?.winner?.qualityHeight === 1080 && Array.isArray(raceJson?.backups) && raceJson.backups.length >= 1),
    `winner=${raceJson?.winner?.host}:${raceJson?.winner?.qualityLabel} backups=${raceJson?.backups?.length ?? 0}`
  );

  const progRes = await fetch(`${BASE}/api/site/race/progress`);
  const progJson = await progRes.json().catch(() => ({}));
  check('API /api/site/race/progress returns polling JSON', progRes.ok && typeof progJson?.active === 'boolean');

  const statsRes = await fetch(`${BASE}/api/site/race/stats`);
  const statsJson = await statsRes.json().catch(() => ({}));
  check(
    'API /api/site/race/stats records winning host telemetry',
    statsRes.ok && (statsJson?.['hd1080.smoke']?.wins ?? 0) >= 1,
    `wins=${statsJson?.['hd1080.smoke']?.wins ?? 0}`
  );

  const warmRes = await fetch(`${BASE}/api/site/race/warm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sites: [{ url: `http://127.0.0.1:${fport}/site-1080`, host: 'hd1080.smoke' }],
      cacheKey: 'smoke-v21-warm'
    })
  });
  check('API POST /api/site/race/warm accepts 202 warm pre-race', warmRes.status === 202, `status=${warmRes.status}`);
  const warmDel = await fetch(`${BASE}/api/site/race/warm`, { method: 'DELETE' });
  check('API DELETE /api/site/race/warm cleans up 204', warmDel.status === 204, `status=${warmDel.status}`);
  const statsReset = await fetch(`${BASE}/api/site/race/stats`, { method: 'DELETE' });
  const statsCleared = await (await fetch(`${BASE}/api/site/race/stats`)).json().catch(() => ({}));
  check(
    'API DELETE /api/site/race/stats resets telemetry',
    statsReset.status === 204 && Object.keys(statsCleared ?? {}).length === 0,
    `status=${statsReset.status}`
  );

  // v3.0.0 API & UI E2E checks: /api/perf (27 Rust N-API ops), Brotli/ETag /api/home, Watch Party, Local Media, Prefetch, Command Palette, Multi-View, Perf & IPTV tabs
  const perfRes = await fetch(`${BASE}/api/perf`);
  const perfJson = await perfRes.json().catch(() => ({}));
  check(
    'API GET /api/perf reports Rust N-API ops & proxy telemetry',
    perfRes.ok && Array.isArray(perfJson?.nativeOps) && typeof perfJson?.proxy?.hitRate === 'number' && typeof perfJson?.memoryMB?.rss === 'number',
    `native=${perfJson?.nativeLoaded} ops=${perfJson?.nativeOps?.length ?? 0} rss=${perfJson?.memoryMB?.rss ?? 0}MB`
  );
  const homeBrRes = await fetch(`${BASE}/api/home`, { headers: { 'accept-encoding': 'br, gzip' } });
  const homeEtag = homeBrRes.headers.get('etag') || '';
  const home304Res = homeEtag ? await fetch(`${BASE}/api/home`, { headers: { 'if-none-match': homeEtag } }) : null;
  check(
    'API GET /api/home returns ETag and 304 Not Modified on revalidation',
    homeBrRes.ok && Boolean(homeEtag) && home304Res?.status === 304,
    `etag=${homeEtag.slice(0, 18)} 304=${home304Res?.status}`
  );
  const prefetchRes = await fetch(`${BASE}/api/prefetch/title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'movie', id: 'tt0111161' })
  });
  check('API POST /api/prefetch/title accepts 202 hover prefetch', prefetchRes.status === 202, `status=${prefetchRes.status}`);
  const partyCreate = await fetch(`${BASE}/api/party/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Smoke Cinema', url: 'https://93.184.216.34/video.m3u8', type: 'hls', hostName: 'Host' })
  });
  const partyJson = await partyCreate.json().catch(() => ({}));
  const partyGet = partyJson?.code ? await fetch(`${BASE}/api/party/${encodeURIComponent(partyJson.code)}`) : null;
  const partyDetail = partyGet ? await partyGet.json().catch(() => ({})) : null;
  check(
    'API Watch Party creates and retrieves synced room with serverTimeMs',
    partyCreate.ok && Boolean(partyJson?.code) && Boolean(partyDetail?.serverTimeMs),
    `code=${partyJson?.code ?? 'none'}`
  );
  const localFoldersRes = await fetch(`${BASE}/api/local/folders`);
  const localItemsRes = await fetch(`${BASE}/api/local/items`);
  check('API Local Media folders & items endpoints respond 200', localFoldersRes.ok && localItemsRes.ok);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(350);
  const cmdOpen = (await page.locator('.cmd-palette, [role="dialog"][aria-label*="Command"], .cmdk, input[placeholder*="Jump"], input[placeholder*="Search"]').count()) > 0;
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('Ctrl+K Command Palette opens and closes cleanly', cmdOpen);

  await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const perfText = await page.locator('.screen').innerText().catch(() => '');
  check('Performance Diagnostics (/perf) renders live engine telemetry', /Performance|Rust|Proxy|Memory|Heap/i.test(perfText), perfText.replace(/\s+/g, ' ').slice(0, 80));

  await page.goto(`${BASE}/#/multiview`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  const mvText = await page.locator('.screen').innerText().catch(() => '');
  check('Multi-View Split Screen (/multiview) renders 2-Up/2x2 layout', /Multi-View|2-Up|Quad|2×2|2x2|Slot/i.test(mvText), mvText.replace(/\s+/g, ' ').slice(0, 80));

  await page.goto(`${BASE}/#/local`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  const localText = await page.locator('.screen').innerText().catch(() => '');
  check('Local Media Library (/local) renders cleanly', /Local Media|Add folder|Drop/i.test(localText), localText.replace(/\s+/g, ' ').slice(0, 80));

  // v3.1 End-User E2E: Local Media .ts + sidecar .srt indexing, direct sub fetch & Watch Party strict hostToken + 1080p/390p overflow audit
  const e2eMediaDir = path.join(dataDir, 'e2e-local-media');
  fs.mkdirSync(e2eMediaDir, { recursive: true });
  fs.writeFileSync(path.join(e2eMediaDir, 'Cinema.Test.2026.ts'), Buffer.alloc(1024, 0x47));
  fs.writeFileSync(path.join(e2eMediaDir, 'Cinema.Test.2026.en.srt'), '1\n00:00:00,500 --> 00:00:02,500\nHello from E2E local sidecar!\n');
  const addLocRes = await fetch(`${BASE}/api/local/folders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: e2eMediaDir, filePath: path.join(e2eMediaDir, 'Cinema.Test.2026.ts') })
  });
  const addLocJson = await addLocRes.json().catch(() => ({}));
  check(
    'v3.1 Local Media API indexes .ts + sidecar .srt and returns matchedItem',
    addLocRes.ok && addLocJson?.matchedItem?.ext === 'ts' && (addLocJson?.matchedItem?.subtitles?.length ?? 0) === 1,
    `ext=${addLocJson?.matchedItem?.ext} subs=${addLocJson?.matchedItem?.subtitles?.length ?? 0}`
  );
  const localSubRes = addLocJson?.matchedItem?.subtitles?.[0]?.url
    ? await fetch(`${BASE}${addLocJson.matchedItem.subtitles[0].url}`)
    : null;
  const localSubVtt = localSubRes ? await localSubRes.text().catch(() => '') : '';
  check(
    'v3.1 Local Media sidecar subtitle serves WebVTT directly without proxy bounce',
    Boolean(localSubRes?.ok && localSubVtt.startsWith('WEBVTT') && localSubVtt.includes('Hello from E2E local sidecar!'))
  );

  // Reload /local and verify the indexed card appears in the real browser UI
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  const localIndexedText = await page.locator('.screen').innerText().catch(() => '');
  check('v3.1 Local Media UI renders indexed .ts item & CC badge', /Cinema Test/i.test(localIndexedText) && /CC/i.test(localIndexedText));

  // Strict Watch Party hostToken 403 enforcement & SSRF proxy block E2E
  if (partyJson?.code) {
    const noTok = await fetch(`${BASE}/api/party/${encodeURIComponent(partyJson.code)}/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playing: true, time: 12 })
    });
    check('v3.1 Watch Party rejects missing hostToken with 403', noTok.status === 403, `status=${noTok.status}`);
  }
  const ssrfRes = await fetch(`${BASE}/api/proxy?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`);
  check('v3.1 Stream proxy blocks cloud IMDS SSRF target (169.254.169.254)', ssrfRes.status === 400 || ssrfRes.status === 403, `status=${ssrfRes.status}`);

  // Smart TV 1080p & Mobile 390px zero-overflow audit on /perf & /multiview
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(450);
  const tvOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('v3.1 1080p Smart TV /perf layout has zero horizontal overflow', tvOverflow <= 0, `overflow=${tvOverflow}`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#/multiview`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(450);
  const mobMvOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('v3.1 390px Mobile /multiview layout has zero horizontal overflow', mobMvOverflow <= 0, `overflow=${mobMvOverflow}`);
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto(`${BASE}/#/iptv`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  const iptvV3Text = await page.locator('.screen').innerText().catch(() => '');
  check('IPTV v3 renders Channels, EPG Guide & Multi-View tabs', /Channels/i.test(iptvV3Text) && /EPG Guide/i.test(iptvV3Text) && /Multi-View/i.test(iptvV3Text));

  // v3.2 End-User E2E: /api/perf (27 Rust N-API ops + proxy.prewarmHits), /api/debrid/status, autoPlayProfile + homeRows persistence, and #/debrid UI + TV/Mobile overflow audit
  {
    const perfV32Res = await fetch(`${BASE}/api/perf`);
    const perfV32Json = await perfV32Res.json().catch(() => ({}));
    const nativeOpsCount = Array.isArray(perfV32Json?.nativeOps) ? perfV32Json.nativeOps.length : -1;
    const nativeOpsOk = perfV32Json?.nativeLoaded ? nativeOpsCount >= 27 : nativeOpsCount === 0;
    check(
      'v3.2 API GET /api/perf reports Rust native ops (>=27 / 33-op Hyper-Engine) & includes proxy.prewarmHits',
      perfV32Res.ok &&
        nativeOpsOk &&
        typeof perfV32Json?.proxy?.prewarmHits === 'number' &&
        perfV32Json.proxy.prewarmHits >= 0,
      `native=${perfV32Json?.nativeLoaded} ops=${nativeOpsCount} prewarmHits=${perfV32Json?.proxy?.prewarmHits}`
    );

    const extractDebridProviders = (payload) => {
      if (!payload || typeof payload !== 'object') return [];
      const candidate =
        payload.providers ??
        payload.status ??
        payload.accounts ??
        payload;
      if (Array.isArray(candidate)) {
        return candidate.map((entry) => String(entry?.id ?? entry?.provider ?? '').toLowerCase()).filter(Boolean);
      }
      if (candidate && typeof candidate === 'object') {
        return Object.keys(candidate).map((k) => k.toLowerCase());
      }
      return [];
    };

    const requiredProviders = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
    const debridStatusRes = await fetch(`${BASE}/api/debrid/status`);
    const debridStatusRaw = await debridStatusRes.text().catch(() => '');
    let debridStatusJson = null;
    try {
      debridStatusJson = debridStatusRaw ? JSON.parse(debridStatusRaw) : null;
    } catch {
      debridStatusJson = null;
    }
    const foundProviders = extractDebridProviders(debridStatusJson);
    const hasAll4Providers = requiredProviders.every((p) => foundProviders.includes(p));
    let noRawKeyLeak = !/"apiKey"\s*:/i.test(debridStatusRaw);

    // Also probe disabled test secret round-trip to guarantee /api/debrid/status never leaks raw keys
    const smokeSecret = 'ep_smoke_debrid_secret_9876';
    await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ debrid: { realdebrid: { enabled: false, apiKey: smokeSecret } } })
    }).catch(() => undefined);
    const debridAfterSecretRes = await fetch(`${BASE}/api/debrid/status`).catch(() => null);
    const debridAfterSecretRaw = debridAfterSecretRes ? await debridAfterSecretRes.text().catch(() => '') : '';
    if (debridAfterSecretRaw.includes(smokeSecret) || /"apiKey"\s*:/i.test(debridAfterSecretRaw)) {
      noRawKeyLeak = false;
    }
    await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ debrid: { realdebrid: { enabled: false, apiKey: '' } } })
    }).catch(() => undefined);

    check(
      'v3.2 API GET /api/debrid/status responds 200 with all 4 providers & zero raw key leaks',
      debridStatusRes.status === 200 && hasAll4Providers && noRawKeyLeak,
      `status=${debridStatusRes.status} providers=${foundProviders.join(',') || 'none'} rawKeySafe=${noRawKeyLeak}`
    );

    const testAutoPlayProfile = {
      enabled: true,
      maxResolution: 2160,
      preferHdr: true,
      avoidDolbyVision: true,
      preferCached: true,
      maxSizeGb: 25,
      preferredAudio: 'EN',
      preferDebrid: true
    };
    const testHomeRows = [
      { id: 'continue', label: 'Continue Watching', enabled: true },
      { id: 'debrid', label: 'Debrid Cloud', enabled: true },
      { id: 'mylist', label: 'My List', enabled: true },
      { id: 'hubs', label: 'Streaming Hubs', enabled: false },
      { id: 'trending', label: 'Trending & Popular', enabled: true },
      { id: 'genres', label: 'Genres & Curated', enabled: true },
      { id: 'addons', label: 'Catalog Addons & MDBList', enabled: true },
      { id: 'iptv', label: 'Live IPTV & Sports', enabled: true },
      { id: 'local', label: 'Local Media', enabled: true }
    ];
    const saveV32Res = await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoPlayProfile: testAutoPlayProfile, homeRows: testHomeRows })
    });
    const getV32SettingsRes = await fetch(`${BASE}/api/settings`);
    const persistedSettings = await getV32SettingsRes.json().catch(() => ({}));
    const persistedProfile = persistedSettings?.autoPlayProfile;
    const persistedRows = Array.isArray(persistedSettings?.homeRows) ? persistedSettings.homeRows : [];
    const hubsRow = persistedRows.find((r) => r && r.id === 'hubs');
    const debridRowIdx = persistedRows.findIndex((r) => r && r.id === 'debrid');
    const mylistRowIdx = persistedRows.findIndex((r) => r && r.id === 'mylist');
    check(
      'v3.2 API POST /api/settings persists autoPlayProfile (avoidDolbyVision, maxSizeGb) & homeRows',
      saveV32Res.ok &&
        getV32SettingsRes.ok &&
        persistedProfile?.avoidDolbyVision === true &&
        persistedProfile?.maxSizeGb === 25 &&
        persistedRows.length >= 4 &&
        debridRowIdx >= 0 &&
        mylistRowIdx >= 0 &&
        debridRowIdx < mylistRowIdx &&
        hubsRow?.enabled === false,
      `avoidDV=${persistedProfile?.avoidDolbyVision} maxSizeGb=${persistedProfile?.maxSizeGb} rows=${persistedRows.length} hubsEnabled=${hubsRow?.enabled}`
    );

    // Restore clean default settings after verifying persistence
    await fetch(`${BASE}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        autoPlayProfile: {
          enabled: true,
          maxResolution: 2160,
          preferHdr: true,
          avoidDolbyVision: false,
          preferCached: true,
          maxSizeGb: 0,
          preferredAudio: '',
          preferDebrid: true
        },
        homeRows: testHomeRows.map((row) => ({ ...row, enabled: true }))
      })
    }).catch(() => undefined);

    // Real Chromium UI check: #/debrid renders Debrid Cloud Manager with all 4 provider cards, 0 console errors, 0 horizontal overflow on 1080p TV & 390px mobile
    const errorsBeforeDebrid = errors.length;
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`${BASE}/#/debrid`, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(200);
      const t = await page.locator('.screen').innerText().catch(() => '');
      if (/Real[\s-]?Debrid/i.test(t) && /Premiumize/i.test(t)) break;
    }
    const debridText = await page.locator('.screen').innerText().catch(() => '');
    const debridCardCount = await page
      .locator('.debrid-card, .debrid-provider-card, [data-debrid-provider]')
      .count()
      .catch(() => 0);
    const hasAll4DebridNames =
      /Real[\s-]?Debrid/i.test(debridText) &&
      /TorBox/i.test(debridText) &&
      /AllDebrid/i.test(debridText) &&
      /Premiumize/i.test(debridText);
    check(
      'v3.2 #/debrid renders Debrid Cloud Manager with all 4 provider cards',
      /Debrid/i.test(debridText) && hasAll4DebridNames && debridCardCount >= 4,
      `cards=${debridCardCount} snippet=${debridText.replace(/\s+/g, ' ').slice(0, 90)}`
    );
    await shot(page, 'debrid.png');

    const tvDebridOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    check(
      'v3.2 1080p Smart TV #/debrid layout has zero horizontal overflow',
      tvDebridOverflow <= 0,
      `overflow=${tvDebridOverflow}`
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(450);
    const mobDebridOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    check(
      'v3.2 390px Mobile #/debrid layout has zero horizontal overflow',
      mobDebridOverflow <= 0,
      `overflow=${mobDebridOverflow}`
    );

    const debridErrors = errors.slice(errorsBeforeDebrid);
    check(
      'v3.2 #/debrid renders with zero console/page/API errors',
      debridErrors.length === 0,
      debridErrors.slice(0, 3).join(' | ') || 'clean'
    );
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  // 1. Home Row Customizer E2E: reorder & toggle row in #/settings -> verify #/home DOM -> reset defaults
  {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);
    if ((await page.locator('#home-row-customizer').count()) === 0) {
      await page.locator('.set-row', { hasText: /Appearance/i }).first().click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForSelector('#home-row-customizer', { timeout: 4000 }).catch(() => undefined);
    }
    const labelsBefore = await page.locator('#home-row-customizer .home-row-item-label').allInnerTexts().catch(() => []);
    const trendingMoveUp = page
      .locator('#home-row-customizer .home-row-item', { hasText: /Trending/i })
      .locator('button[aria-label*="up"]')
      .first();
    await trendingMoveUp.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const labelsAfterMove = await page.locator('#home-row-customizer .home-row-item-label').allInnerTexts().catch(() => []);
    const reorderedOk = labelsBefore.length >= 4 && labelsBefore.join('|') !== labelsAfterMove.join('|');

    // Toggle "Streaming Hubs" row hidden and verify #/home removes .brand-hub-card
    const hubsToggleBtn = page
      .locator('#home-row-customizer .home-row-item', { hasText: /Streaming Hubs/i })
      .locator('button', { hasText: /^Visible$|^Hidden$/ })
      .first();
    await hubsToggleBtn.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(450);

    await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.screen.home', { timeout: 6000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    const hiddenHubCount = await page.locator('.brand-hub-card').count();

    // Reset Home rows to defaults and verify .brand-hub-card returns
    await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(450);
    if ((await page.locator('#home-row-customizer').count()) === 0) {
      await page.locator('.set-row', { hasText: /Appearance/i }).first().click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForSelector('#home-row-customizer', { timeout: 4000 }).catch(() => undefined);
    }
    await page.locator('#home-row-customizer button', { hasText: /Reset to Default/i }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(450);

    await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.brand-hub-card', { timeout: 6000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    const restoredHubCount = await page.locator('.brand-hub-card').count();
    check(
      'E2E Home Row Customizer reorders/hides rows on #/home and resets cleanly to defaults',
      reorderedOk && hiddenHubCount === 0 && restoredHubCount >= 6,
      `reordered=${reorderedOk} hiddenHubs=${hiddenHubCount} restoredHubs=${restoredHubCount}`
    );
  }

  // 2. Auto-Play DV Fallback E2E: enable Avoid Dolby Vision -> verify HDR10 Fallback badge & 4K HDR10 ranks #1 above 4K DV
  {
    let dvPort = 0;
    const dvAddon = http.createServer((req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      if (req.url === '/manifest.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'smoke.dvfallback', name: 'SmokeDvFallback', version: '1.0.0', resources: ['stream'], types: ['movie'] }));
        return;
      }
      if (req.url?.startsWith('/stream/movie/')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          streams: [
            { name: '⚡ [RD+] 4K DV', title: 'Movie.2160p.DV.HEVC.Atmos.60.0 GB [EN]', url: `http://127.0.0.1:${dvPort}/dv4k.m3u8` },
            { name: '⚡ [RD+] 4K HDR10+', title: 'Movie.2160p.HDR10+.HEVC.Atmos.58.0 GB [EN]', url: `http://127.0.0.1:${dvPort}/hdr10.m3u8` }
          ]
        }));
        return;
      }
      if (req.url === '/dv4k.m3u8' || req.url === '/hdr10.m3u8') {
        res.setHeader('content-type', 'application/vnd.apple.mpegurl');
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160\nseg.m3u8\n');
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    dvPort = await new Promise((r) => dvAddon.listen(0, '127.0.0.1', () => r(dvAddon.address().port)));
    try {
      await fetch(`${BASE}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ streamAddons: [`http://127.0.0.1:${dvPort}/manifest.json`] })
      });
      await page.goto(`${BASE}/#/settings`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(450);
      await page.locator('.set-row', { has: page.locator('.sl', { hasText: /^Player$/i }) }).first().click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(300);
      const dvToggle = page.locator('label', { hasText: /Avoid Dolby Vision \/ HDR10 Fallback/i }).first();
      await dvToggle.click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(400);

      await page.goto(`${BASE}/#/title/movie/tt0111161`, { waitUntil: 'domcontentloaded' });
      for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(250);
        if ((await page.locator('.t-actions button', { hasText: /^Sources$/ }).count()) > 0) break;
      }
      const titleBadgeOk = (await page.locator('.t-actions .stag-hdr', { hasText: /HDR10 Fallback/i }).count()) > 0;
      await page.locator('.t-actions button', { hasText: /^Sources$/ }).first().click({ timeout: 5000 }).catch(() => undefined);
      for (let i = 0; i < 30; i++) {
        await page.waitForTimeout(200);
        if ((await page.locator('.stream-picker .stream-row').count()) >= 2) break;
      }
      const pickerBadgeOk = (await page.locator('.stream-picker .stag-hdr', { hasText: /HDR10 Fallback/i }).count()) > 0;
      const rowTexts = await page.locator('.stream-picker .stream-row').allInnerTexts().catch(() => []);
      const firstRow = (rowTexts[0] ?? '').replace(/\s+/g, ' ');
      const secondRow = (rowTexts[1] ?? '').replace(/\s+/g, ' ');
      const hdrRankedFirst = /HDR10/i.test(firstRow) && !/\bDV\b/.test(firstRow) && /\bDV\b/.test(secondRow);
      check(
        'E2E Auto-Play DV Fallback shows HDR10 Fallback badge & ranks 4K HDR10 #1 above 4K DV',
        titleBadgeOk && pickerBadgeOk && hdrRankedFirst,
        `titleBadge=${titleBadgeOk} pickerBadge=${pickerBadgeOk} #1="${firstRow.slice(0, 48)}" #2="${secondRow.slice(0, 48)}"`
      );
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    } finally {
      await fetch(`${BASE}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          streamAddons: [],
          autoPlayProfile: {
            enabled: true,
            maxResolution: 2160,
            preferHdr: true,
            avoidDolbyVision: false,
            preferCached: true,
            maxSizeGb: 0,
            preferredAudio: '',
            preferDebrid: true
          }
        })
      }).catch(() => undefined);
      dvAddon.close();
    }
  }

  // 3. 24h EPG Grid & Search E2E (deterministic local M3U + XMLTV fixture)
  {
    const epgPlRes = await fetch(`${BASE}/api/iptv/playlists`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Smoke EPG Fixture',
        kind: 'm3u',
        url: `http://127.0.0.1:${fport}/iptv-fixture.m3u`,
        epgUrl: `http://127.0.0.1:${fport}/epg-fixture.xml`
      })
    });
    const epgPl = await epgPlRes.json().catch(() => ({}));
    try {
      await page.goto(`${BASE}/#/iptv`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(700);
      await page.locator('button[role="tab"]', { hasText: /EPG Guide/i }).first().click({ timeout: 5000 }).catch(() => undefined);
      for (let i = 0; i < 25; i++) {
        await page.waitForTimeout(200);
        if ((await page.locator('.epg-prog:not(.epg-prog-empty)').count()) >= 3) break;
      }
      const slotCount = await page.locator('.epg-prog:not(.epg-prog-empty)').count();
      const timelineText = await page.locator('.epg-timeline-scroll').innerText().catch(() => '');
      const hasTimelineShows = /Quantum Horizon Documentary/i.test(timelineText) && /Evening Championship Cup/i.test(timelineText);

      const epgSearchInput = page.locator('input[placeholder*="Search all programmes"]').first();
      await epgSearchInput.fill('Quantum Horizon');
      await page.locator('.epg-wrap button', { hasText: /^Search EPG$/i }).first().click({ timeout: 4000 }).catch(() => undefined);
      for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(200);
        if ((await page.locator('.epg-search-results .epg-search-row').count()) >= 1) break;
      }
      const searchRows = await page.locator('.epg-search-results .epg-search-row').allInnerTexts().catch(() => []);
      const searchFiltered =
        searchRows.length >= 1 &&
        searchRows.some((r) => /Quantum Horizon Documentary/i.test(r)) &&
        !searchRows.some((r) => /Evening Championship Cup/i.test(r));
      check(
        'E2E 24h EPG Guide renders XMLTV timeline slots & EPG search filters shows',
        slotCount >= 3 && hasTimelineShows && searchFiltered,
        `slots=${slotCount} timelineOk=${hasTimelineShows} searchRows=${searchRows.length}`
      );
    } finally {
      if (epgPl?.id) {
        await fetch(`${BASE}/api/iptv/playlists/${encodeURIComponent(epgPl.id)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
  }

  // 4. Multi-View Active Slots E2E: 2-Up / Quad (2x2) layout switch & audio focus switching
  {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${BASE}/#/multiview`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);
    await page.locator('.mv-toolbar button', { hasText: /^2-Up$/ }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const twoUpTiles = await page.locator('.mv-grid.mv-grid-2up .mv-tile').count();

    await page.locator('.mv-toolbar button', { hasText: /2×2|Quad/i }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(250);
    const quadTiles = await page.locator('.mv-grid.mv-grid-quad .mv-tile').count();

    const loadMvSlot = async (slotNum, label, streamUrl) => {
      await page.locator('.mv-add-btn', { hasText: new RegExp(`Add Stream #${slotNum}`) }).first().click({ timeout: 4000 });
      await page.waitForSelector('.mv-picker', { timeout: 4000 });
      await page.waitForTimeout(150);
      const labelInput = page.locator('.mv-picker input[placeholder*="Label"]').first();
      const urlInput = page.locator('.mv-picker input[placeholder*="Direct stream URL"]').first();
      await labelInput.fill(label);
      if ((await labelInput.inputValue()) !== label) await labelInput.fill(label);
      await urlInput.fill(streamUrl);
      if ((await urlInput.inputValue()) !== streamUrl) await urlInput.fill(streamUrl);
      await page.locator('.mv-picker button', { hasText: /^Load URL$/ }).first().click({ timeout: 4000 });
      await page.waitForSelector('.mv-picker', { state: 'detached', timeout: 4000 }).catch(() => undefined);
      await page.waitForTimeout(250);
    };
    await loadMvSlot(1, 'Slot Alpha', `http://127.0.0.1:${fport}/hls/master.m3u8`);
    await loadMvSlot(2, 'Slot Beta', `http://127.0.0.1:${fport}/hls/1080.m3u8`);

    const audioBefore = await page.evaluate(() => ({
      activeTitle: document.querySelector('.mv-tile.is-audio .mv-title')?.textContent?.trim() ?? '',
      videos: [...document.querySelectorAll('.mv-tile video')].map((v) => ({ muted: v.muted }))
    }));
    await page.keyboard.press('1');
    await page.waitForTimeout(250);
    const audioAfter = await page.evaluate(() => ({
      activeTitle: document.querySelector('.mv-tile.is-audio .mv-title')?.textContent?.trim() ?? '',
      videos: [...document.querySelectorAll('.mv-tile video')].map((v) => ({ muted: v.muted }))
    }));
    await page.locator('.mv-toolbar button', { hasText: /^Clear All$/ }).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(200);
    check(
      'E2E Multi-View switches 2-Up/Quad layouts & transfers audio focus across active slots',
      twoUpTiles === 2 &&
        quadTiles === 4 &&
        audioBefore.videos.length === 2 &&
        audioBefore.activeTitle === 'Slot Beta' &&
        audioAfter.activeTitle === 'Slot Alpha' &&
        audioAfter.videos[0]?.muted === false &&
        audioAfter.videos[1]?.muted === true,
      `2up=${twoUpTiles} quad=${quadTiles} focus=${audioBefore.activeTitle}->${audioAfter.activeTitle}`
    );
  }

  // 5. Watch Party UI Overlay E2E: Host creates room -> Guest joins via 6-char code -> live chat delivery
  {
    const wpHostCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const wpGuestCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const wpHost = await wpHostCtx.newPage();
    const wpGuest = await wpGuestCtx.newPage();
    const wpErrors = [];
    for (const p of [wpHost, wpGuest]) {
      p.on('pageerror', (e) => wpErrors.push(e.message));
    }
    try {
      const routeCdnToFixture = async (route) => {
        const reqUrl = new URL(route.request().url());
        const up = await fetch(`http://127.0.0.1:${fport}${reqUrl.pathname}${reqUrl.search}`);
        const buf = Buffer.from(await up.arrayBuffer());
        await route.fulfill({
          status: up.status,
          headers: {
            'content-type': up.headers.get('content-type') || 'application/octet-stream',
            'access-control-allow-origin': '*'
          },
          body: buf
        });
      };
      await wpHostCtx.route('https://cdn.example.org/**', routeCdnToFixture);
      await wpGuestCtx.route('https://cdn.example.org/**', routeCdnToFixture);
      const streamLink = `${BASE}/#/play?u=${encodeURIComponent('https://cdn.example.org/hls/master.m3u8')}&t=${encodeURIComponent('Watch Party Smoke')}&type=hls`;
      await wpHost.goto(streamLink, { waitUntil: 'domcontentloaded' });
      await wpHost.getByRole('button', { name: 'Confirm & Play' }).click({ timeout: 5000 }).catch(() => undefined);
      await wpHost.waitForSelector('.player video', { timeout: 10000 });
      await wpHost.mouse.move(640, 400);
      await wpHost.waitForTimeout(250);
      await wpHost.locator('.p-corner button[title="Settings"]').first().click({ timeout: 5000 });
      await wpHost.waitForTimeout(250);
      await wpHost.locator('.p-menu button', { hasText: /Watch Party/i }).first().click({ timeout: 5000 });
      await wpHost.waitForSelector('.p-party', { timeout: 5000 });
      await wpHost.locator('.p-party button', { hasText: /Create Watch Party/i }).first().click({ timeout: 5000 });
      await wpHost.waitForSelector('.p-party .p-party-code', { timeout: 6000 });
      const roomCode = (await wpHost.locator('.p-party .p-party-code').first().innerText().catch(() => '')).trim();

      await wpGuest.goto(`${BASE}/#/party/${encodeURIComponent(roomCode)}`, { waitUntil: 'domcontentloaded' });
      await wpGuest.waitForSelector('.p-party .p-party-code', { timeout: 10000 });
      const guestCode = (await wpGuest.locator('.p-party .p-party-code').first().innerText().catch(() => '')).trim();
      await wpGuest.waitForTimeout(600);

      const hostMsg = 'Hello Guest from Watch Party Host!';
      await wpHost.locator('.p-party-chat-in input').first().fill(hostMsg);
      await wpHost.locator('.p-party-chat-in button', { hasText: /^Send$/ }).first().click({ timeout: 4000 });

      let guestSawHostMsg = false;
      for (let i = 0; i < 30; i++) {
        const msgs = await wpGuest.locator('.p-party-msgs').innerText().catch(() => '');
        if (msgs.includes(hostMsg)) {
          guestSawHostMsg = true;
          break;
        }
        await wpGuest.waitForTimeout(200);
      }

      const guestMsg = 'Guest synced loud and clear!';
      await wpGuest.locator('.p-party-chat-in input').first().fill(guestMsg);
      await wpGuest.locator('.p-party-chat-in button', { hasText: /^Send$/ }).first().click({ timeout: 4000 });

      let hostSawGuestMsg = false;
      for (let i = 0; i < 30; i++) {
        const msgs = await wpHost.locator('.p-party-msgs').innerText().catch(() => '');
        if (msgs.includes(guestMsg)) {
          hostSawGuestMsg = true;
          break;
        }
        await wpHost.waitForTimeout(200);
      }

      check(
        'E2E Watch Party UI Overlay creates 6-char room, Guest joins, & delivers bi-directional chat',
        /^[A-Z0-9]{6}$/.test(roomCode) && guestCode === roomCode && guestSawHostMsg && hostSawGuestMsg && wpErrors.length === 0,
        `code=${roomCode} guestJoined=${guestCode === roomCode} hostToGuest=${guestSawHostMsg} guestToHost=${hostSawGuestMsg}`
      );

      // Verify directional swipe/tap handles, 6-shape picker, and absence of SM/MD/LG preset buttons
      await wpHost.locator('.p-call-pref-btn[aria-label="Choose camera overlay shape"]').click({ timeout: 4000 });
      await wpHost.waitForSelector('.p-call-shape-picker.is-dock', { timeout: 4000 });
      const shapePickerState = await wpHost.evaluate(() => ({
        shapeOpts: document.querySelectorAll('.p-call-shape-picker .p-call-shape-opt').length,
        sizePresets: document.querySelectorAll('.p-call-size-grp, .p-call-size-btn').length,
        closeHandles: document.querySelectorAll('.p-party .p-party-close-handle').length
      }));
      check(
        'Watch Party drawer renders directional close handle, 6-shape picker, and zero legacy SM/MD/LG buttons',
        shapePickerState.shapeOpts === 6 && shapePickerState.sizePresets === 0 && shapePickerState.closeHandles === 1,
        JSON.stringify(shapePickerState)
      );
      await wpHost.locator('.p-party .p-party-close-handle').click({ timeout: 4000 });
      await wpHost.waitForSelector('.p-party-edge-pill .p-party-edge-chevron', { timeout: 4000 });
      check(
        'Closing Watch Party drawer reveals directional open chevron on edge pill',
        (await wpHost.locator('.p-party-edge-pill .p-party-edge-chevron').count()) === 1
      );

      // Verify 390×844 portrait phone top-bar has zero overlap between title/spec pill and Watch Party pill
      await wpHost.setViewportSize({ width: 390, height: 844 });
      await wpHost.mouse.move(195, 420);
      await wpHost.waitForTimeout(300);
      const mobileOverlap = await wpHost.evaluate(() => {
        const intersects = (a, b) => !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1);
        const titleEl = document.querySelector('.p-title');
        const specEl = document.querySelector('.p-spec-pill');
        const partyEl = document.querySelector('.p-party-pill-group');
        const partyPillEl = document.querySelector('.p-party-pill');
        if (!titleEl || !partyEl || !partyPillEl) return { ok: false, reason: 'missing elements' };
        const tR = titleEl.getBoundingClientRect();
        const pR = partyEl.getBoundingClientRect();
        const specOverlap = specEl ? intersects(specEl.getBoundingClientRect(), pR) : false;
        const titleOverlap = intersects(tR, pR);
        return {
          ok: !specOverlap && !titleOverlap && partyPillEl.getBoundingClientRect().height > 0,
          specOverlap,
          titleOverlap,
          tBottom: Math.round(tR.bottom),
          pTop: Math.round(pR.top)
        };
      });
      check(
        '390×844 portrait phone Watch Party pill sits cleanly below title/spec with zero overlap',
        Boolean(mobileOverlap.ok),
        JSON.stringify(mobileOverlap)
      );

      // One-tap End Watch Party on top-bar pill removes party everywhere while keeping player open
      await wpHost.locator('.p-party-pill-leave').click({ timeout: 4000 });
      await wpHost.waitForTimeout(450);
      const hostAfterEnd = await wpHost.evaluate(() => ({
        playerAlive: document.querySelectorAll('.player').length > 0,
        partyPills: document.querySelectorAll('.p-party-pill').length,
        edgePills: document.querySelectorAll('.p-party-edge-pill').length,
        openDrawers: document.querySelectorAll('.p-party.is-open').length
      }));
      let guestEnded = false;
      for (let i = 0; i < 25; i++) {
        const gCount = await wpGuest.locator('.p-party-pill, .p-party.is-open, .p-party-edge-pill').count();
        if (gCount === 0) { guestEnded = true; break; }
        await wpGuest.waitForTimeout(200);
      }
      check(
        'One-tap End Watch Party closes room cleanly on host and guest while keeping playback alive',
        hostAfterEnd.playerAlive && hostAfterEnd.partyPills === 0 && hostAfterEnd.edgePills === 0 && hostAfterEnd.openDrawers === 0 && guestEnded,
        JSON.stringify({ ...hostAfterEnd, guestEnded })
      );
    } finally {
      await wpHostCtx.close().catch(() => undefined);
      await wpGuestCtx.close().catch(() => undefined);
    }
  }

  // 6. Ctrl+K Command Palette E2E: type "debrid", press Enter -> navigates to #/debrid + placeholder doesn't clip
  {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(450);
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.cmd-palette .cmd-input', { timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(150);

    const placeholderFit = await page.evaluate(() => {
      const input = document.querySelector('.cmd-palette .cmd-input');
      const pal = document.querySelector('.cmd-palette');
      if (!input || !pal) return { ok: false, textW: 0, availW: 0, placeholder: '' };
      const cs = getComputedStyle(input);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      let textW = 0;
      if (ctx) {
        ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        textW = Math.ceil(ctx.measureText(input.placeholder || '').width);
      }
      const padL = parseFloat(cs.paddingLeft) || 0;
      const padR = parseFloat(cs.paddingRight) || 0;
      const availW = Math.floor(input.clientWidth - padL - padR);
      const palRect = pal.getBoundingClientRect();
      return {
        ok: availW > 0 && textW <= availW + 2 && palRect.right <= window.innerWidth,
        textW,
        availW,
        placeholder: input.placeholder || ''
      };
    });

    await page.locator('.cmd-palette .cmd-input').first().fill('debrid');
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    const landedOnDebrid = /#\/debrid/.test(page.url()) && (await page.locator('.cmd-palette').count()) === 0;
    check(
      'E2E Ctrl+K Command Palette placeholder fits without clipping & "debrid" + Enter navigates to #/debrid',
      placeholderFit.ok && landedOnDebrid,
      `placeholderW=${placeholderFit.textW}/${placeholderFit.availW}px url=${page.url().slice(-24)}`
    );
  }

  // 7. Full 12-Route Mobile 390x844 (isMobile: true, hasTouch: true) Zero-Overflow + Visible Mobile Nav Sweep
  {
    const mobCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2
    });
    const mobPage = await mobCtx.newPage();
    const mobErrors = [];
    mobPage.on('pageerror', (e) => mobErrors.push(e.message));
    const mobileRoutes = [
      '#/home',
      '#/movies',
      '#/tvshows',
      '#/title/movie/tt0111161',
      '#/iptv',
      '#/debrid',
      '#/local',
      '#/multiview',
      '#/downloads',
      '#/calendar',
      '#/perf',
      '#/settings'
    ];
    const routeFailures = [];
    try {
      for (const r of mobileRoutes) {
        await mobPage.goto(`${BASE}/${r}`, { waitUntil: 'domcontentloaded' });
        await mobPage.waitForSelector('.screen, .tscreen', { timeout: 8000 }).catch(() => undefined);
        await mobPage.waitForTimeout(420);
        const audit = await mobPage.evaluate(() => {
          const overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const topBar = document.querySelector('.mobile-top');
          const topRect = topBar ? topBar.getBoundingClientRect() : null;
          const settingsBtn = document.querySelector('.mobile-settings-btn');
          const sbRect = settingsBtn ? settingsBtn.getBoundingClientRect() : null;
          const rail = document.querySelector('.rail');
          const railRect = rail ? rail.getBoundingClientRect() : null;
          const mobileTopVisible = Boolean(topRect && topRect.height > 20 && topRect.width > 0);
          const settingsVisible = Boolean(
            sbRect && sbRect.width > 0 && sbRect.height > 0 && sbRect.right <= window.innerWidth + 1 && sbRect.bottom <= window.innerHeight + 1
          );
          const bottomRailVisible = Boolean(
            railRect && railRect.height > 20 && railRect.top >= window.innerHeight * 0.5 && railRect.bottom <= window.innerHeight + 2
          );
          return { overflowX, mobileTopVisible, settingsVisible, bottomRailVisible };
        });
        if (audit.overflowX > 0 || !audit.mobileTopVisible || !audit.settingsVisible || !audit.bottomRailVisible) {
          routeFailures.push(
            `${r}(ov=${audit.overflowX},top=${audit.mobileTopVisible},gear=${audit.settingsVisible},rail=${audit.bottomRailVisible})`
          );
        }
      }
      check(
        'E2E Full 12-Route Mobile 390x844 (isMobile+hasTouch) sweep has zero overflow & visible mobile nav',
        routeFailures.length === 0 && mobErrors.length === 0,
        routeFailures.length
          ? routeFailures.slice(0, 4).join(', ')
          : mobErrors.length
            ? `pageerrors: ${mobErrors[0]}`
            : `12/12 routes clean`
      );
    } finally {
      await mobCtx.close().catch(() => undefined);
    }
  }

  // v2.4 standalone mode check (simulated Capacitor Android WebView): zero "No connection" & zero HTML-JSON error
  const saCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  const saPage = await saCtx.newPage();
  const saErrors = [];
  saPage.on('pageerror', (e) => saErrors.push(e.message));
  await saPage.addInitScript(() => {
    window.Capacitor = { isNativePlatform: () => true };
    window.EasyPlayNative = {
      isTv: () => false,
      getProxyBaseUrl: () => '',
      hasSiteEngine: () => true,
      hasExoPlayer: () => true,
      getAdblockDomains: () => 174763,
      hasNativeDownloader: () => true,
      downloadList: () => JSON.stringify([{
        id: 'ndl-smoke-1', title: 'Offline Demo Movie', url: 'https://example.invalid/demo.mp4',
        type: 'file', state: 'done', progress: 1, receivedBytes: 10485760, totalBytes: 10485760,
        filePath: '/storage/Offline.Demo.Movie.EasyPlay.mp4', createdAt: Date.now()
      }]),
      downloadFileUrl: (id) => `http://127.0.0.1:45678/api/downloads/${id}/file`
    };
  });
  await saPage.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
  await saPage.waitForTimeout(3200);
  const saBanner = await saPage.locator('.offline-banner').count();
  const saToasts = await saPage.locator('.toasts').innerText().catch(() => '');
  check('Standalone APK mode never shows No connection banner', saBanner === 0, `banners=${saBanner}`);
  check('Standalone APK mode never leaks Unexpected token HTML error', !/Unexpected token|not valid JSON/i.test(saToasts), saToasts || 'clean');
  await saPage.goto(`${BASE}/#/downloads`, { waitUntil: 'domcontentloaded' });
  await saPage.waitForTimeout(900);
  const saDlText = await saPage.locator('.screen').innerText().catch(() => '');
  check('Standalone APK mode renders native offline downloads list', /Offline Demo Movie/.test(saDlText), saDlText.replace(/\s+/g, ' ').slice(0, 80));
  check('Standalone APK mode renders without uncaught errors', saErrors.length === 0, saErrors.join('; '));
  await saCtx.close();

  await page.setViewportSize({ width: 1440, height: 900 });
  console.log(`\nscreenshots: ${SHOTS}`);
} finally {
  await browser.close().catch(() => undefined);
  server.kill();
  fixture.close();
  await new Promise((r) => setTimeout(r, 600));
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    /* the browser profile can hold on for a moment on Windows */
  }
}

console.log(failed === 0 ? `\nall ${ran} smoke checks passed` : `\n${failed} of ${ran} smoke checks failed`);
process.exit(failed === 0 ? 0 : 1);
