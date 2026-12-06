/**
 * Desktop smoke: the packaged Electron app must render its window, not just start a
 * server. Until now `EASYPLAY_SMOKE=1` only proved the server came up inside it — the
 * window and preload bridge were never checked, and that is the whole desktop client.
 *
 * Run: node scripts/smoke-desktop.mjs [path\to\win-unpacked]
 * Needs a built app: see the packaging note in docs/STATUS.md.
 */
import { _electron as electron } from 'playwright-core';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const appDir = process.argv[2] ?? join('packages', 'desktop', 'dist-run', 'win-unpacked');
const exeCandidates = [
  join(appDir, 'easyplay.exe'),
  join(appDir, 'easyplay'),
  join(appDir, 'Easy Play.app', 'Contents', 'MacOS', 'Easy Play')
];
const exe = exeCandidates.find((p) => existsSync(p)) ?? exeCandidates[0];
if (!existsSync(exe)) {
  console.log(`no packaged app at ${exe} — build one first (see docs/STATUS.md)`);
  process.exit(2);
}

let failed = 0;
let ran = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
  ran += 1;
  if (!ok) failed += 1;
};

const dataDir = mkdtempSync(join(tmpdir(), 'easyplay-desktop-'));
// EASYPLAY_DATA_DIR — EASYPLAY_DATA is not read and lands in ~/.easyplay
const env = { ...process.env, EASYPLAY_DATA_DIR: dataDir, EASYPLAY_PORT: '8093' };
delete env.EASYPLAY_SMOKE;
delete env.ELECTRON_RUN_AS_NODE;

let app;
try {
  app = await electron.launch({ executablePath: exe, args: [], env });

  // the shell's window: the app's own UI, served by its in-process server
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
  check('the window is served by the in-process server', /^http:\/\/127\.0\.0\.1:\d+\//.test(url), url);

  const bridge = await win.evaluate(() => {
    const b = window.easyplay; // the preload exposes one bridge
    return b ? Object.keys(b).slice(0, 12) : null;
  });
  check('the preload bridge is available to the UI', Boolean(bridge && bridge.length >= 5), bridge ? bridge.join(', ') : 'no bridge');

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

  // The desktop shell hosts its own site window (the P1 "Electron host"). Open a real
  // page in it: it must load, keep the site's video reachable, and report back.
  const hasOpenSite = await win.evaluate(() => typeof window.easyplay?.openSite === 'function');
  if (hasOpenSite) {
    const newWindow = app.waitForEvent('window', { timeout: 45000 });
    const target = 'https://www.w3schools.com/html/html5_video.asp';
    await win.evaluate((u) => window.easyplay.openSite(u, 'Desktop live test'), target);
    const siteWin = await newWindow.catch(() => null);
    if (siteWin) {
      await siteWin.waitForLoadState('domcontentloaded').catch(() => undefined);
      await siteWin.waitForTimeout(3000);
      const siteUrl = siteWin.url();
      check('the desktop site window opens a real page', /w3schools\.com/i.test(siteUrl), siteUrl);
      const video = await siteWin.evaluate(() => {
        const v = document.querySelector('video');
        return v ? { src: Boolean(v.currentSrc || v.src), w: v.getBoundingClientRect().width } : null;
      });
      check('the real page keeps its video reachable', Boolean(video && video.w > 100), video ? `${Math.round(video.w)}px wide, src ${video.src}` : 'no video');
      const captured = await win.evaluate(() => window.easyplay.getCaptured());
      check('the shell captured what the page offered', Array.isArray(captured), `${(captured ?? []).length} candidate(s)`);
      await siteWin.close().catch(() => undefined);
    } else {
      check('the desktop site window opens a real page', false, 'no window appeared');
    }
  }
} catch (err) {
  console.log(`✖ the desktop run could not finish — ${(err && err.message) || err}`);
  failed += 1;
  ran += 1;
} finally {
  await app?.close().catch(() => undefined);
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

console.log(failed === 0 ? `\nall ${ran} desktop checks passed` : `\n${failed} of ${ran} desktop checks failed`);
process.exit(failed === 0 ? 0 : 1);
