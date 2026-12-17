#!/usr/bin/env node
/**
 * Real Desktop Electron End-User Persona Agent (Windows / macOS / Linux).
 *
 * Launches the real Electron application (`packages/desktop`) with isolated
 * `EASYPLAY_DATA_DIR`, drives human end-user journeys inside the Electron window
 * (Home, Catalog, Search/Ctrl+K, Title Cast/Filmography, Daylight contrast,
 * Arabic RTL, Playback + Watch Party shapes, Desktop fullscreen IPC toggle,
 * Error/Offline recovery, Back/Forward history), audits every screen, and
 * writes `receipt-desktop-<platform>.json` + screenshots + action logs.
 */
import { _electron as electron } from 'playwright-core';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';
import { runPersonaJourneys } from './journeys-runner.mjs';
import { addFinding, createReceipt, recordJourney, writeReceipt } from './schema.mjs';
import { attachErrorWatchers, createActionLogger, saveShot } from './ux-auditor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const argv = process.argv.slice(2);
let outDir = path.join(ROOT, 'agent-qa-out', `desktop-${process.platform}`);
let platformTag = `${process.platform}-${process.arch}`;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i]);
  else if (argv[i] === '--platform' && argv[i + 1]) platformTag = argv[++i];
}
fs.mkdirSync(outDir, { recursive: true });

function findDevElectronExe() {
  const base = path.join(ROOT, 'node_modules', 'electron', 'dist');
  const candidates =
    process.platform === 'win32'
      ? [path.join(base, 'electron.exe')]
      : process.platform === 'darwin'
        ? [path.join(base, 'Electron.app', 'Contents', 'MacOS', 'Electron')]
        : [path.join(base, 'electron')];
  return candidates.find((p) => fs.existsSync(p)) ?? '';
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const electronExe = findDevElectronExe();
const desktopDir = path.join(ROOT, 'packages', 'desktop');
if (!electronExe || !fs.existsSync(path.join(desktopDir, 'main.cjs'))) {
  console.error(`[desktop-persona-agent] Missing Electron binary (${electronExe}) or desktop main.cjs`);
  process.exit(1);
}

const receipt = createReceipt({
  surface: `desktop-${process.platform}`,
  platform: `Electron ${platformTag}`,
  persona: `desktop-user-${process.platform}`,
  engine: 'playwright-electron',
  locale: 'en',
  theme: 'midnight',
  viewport: 'electron-window',
  tools: ['playwright-electron', 'ux-auditor'],
  outDir
});

const logger = createActionLogger(outDir, `desktop-${process.platform}`);
const fixture = await startFixtureServer();
const freePort = await getFreePort();
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-desktop-agent-'));
const dataDir = path.join(tmpBase, 'data');
const userDataDir = path.join(tmpBase, 'userdata');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });

const isHeadlessContainer = Boolean(
  process.env.CI ||
  process.env.EASYPLAY_HEADLESS === '1' ||
  (typeof process.getuid === 'function' && process.getuid() === 0)
);

const flags = [`--user-data-dir=${userDataDir}`];
if (isHeadlessContainer) {
  flags.push('--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage');
} else if (process.platform === 'linux') {
  flags.push('--disable-dev-shm-usage');
}

const env = {
  ...process.env,
  EASYPLAY_DATA_DIR: dataDir,
  EASYPLAY_PORT: String(freePort),
  EASYPLAY_DISABLE_TRAY: '1',
  EASYPLAY_ALLOW_LOOPBACK_PROXY: '1',
  ...(isHeadlessContainer ? { EASYPLAY_HEADLESS: '1', EASYPLAY_DISABLE_GPU: '1' } : {})
};
delete env.EASYPLAY_SMOKE;
delete env.ELECTRON_RUN_AS_NODE;

let app = null;
try {
  logger.log('boot', `Launching Electron (${platformTag})`, `exe=${electronExe}`);
  app = await electron.launch({
    executablePath: electronExe,
    args: [...flags, desktopDir],
    env
  });

  const win = await app.firstWindow({ timeout: 60000 });
  await win.waitForLoadState('domcontentloaded').catch(() => undefined);
  await win.waitForSelector('.rail-item', { timeout: 30000 });
  const winUrl = win.url();
  const origin = new URL(winUrl).origin;
  await fetch(`${origin}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      streamAddons: [`${fixture.baseUrl}/direct/manifest.json`],
      catalogAddons: [{ url: `${fixture.baseUrl}/direct/manifest.json`, name: 'AgentQA Catalog' }],
      subtitleAddons: [`${fixture.baseUrl}/direct/manifest.json`]
    })
  }).catch(() => undefined);
  const watchers = attachErrorWatchers(win, { ownOriginPrefix: origin });

  // Verify Desktop contextIsolation & preload IPC surface before running UI journeys
  const bridgeCheck = await win.evaluate(async () => {
    const b = window.easyplay;
    return {
      hasBridge: Boolean(b && b.isDesktop === true),
      hasToggleFs: typeof b?.toggleFullscreen === 'function',
      hasOpenSite: typeof b?.openSite === 'function',
      caps: typeof b?.getHardwareCaps === 'function' ? await b.getHardwareCaps().catch(() => null) : null
    };
  });
  if (!bridgeCheck.hasBridge || !bridgeCheck.hasToggleFs) {
    addFinding(receipt, {
      category: 'crash_or_console_error',
      severity: 'critical',
      journeyId: 'onboarding-home',
      route: winUrl,
      title: 'Electron preload bridge missing expected Desktop APIs',
      evidence: JSON.stringify(bridgeCheck)
    });
  }

  await runPersonaJourneys({
    page: win,
    context: win.context(),
    receipt,
    logger,
    watchers,
    baseUrl: origin,
    fixtureBaseUrl: fixture.baseUrl,
    outDir,
    persona: {
      locale: 'en',
      theme: 'midnight',
      verifyDaylightContrast: true,
      restoreMidnightAfterDaylight: true,
      checkWatchParty: true,
      checkDesktopFullscreen: true,
      checkOfflineRecovery: true
    }
  });

  // Also test Arabic RTL switch specifically on Desktop
  await runPersonaJourneys({
    page: win,
    context: win.context(),
    receipt,
    logger,
    watchers,
    baseUrl: origin,
    fixtureBaseUrl: '',
    outDir,
    persona: {
      locale: 'ar',
      theme: 'midnight',
      verifyDaylightContrast: false,
      checkWatchParty: false,
      checkOfflineRecovery: false,
      onlyJourneys: ['i18n-rtl-arabic']
    }
  }).catch(() => null);

  await saveShot(win, outDir, 'desktop-final.png');
} catch (err) {
  addFinding(receipt, {
    category: 'crash_or_console_error',
    severity: 'critical',
    journeyId: 'onboarding-home',
    route: '',
    title: `Electron Desktop agent aborted on ${platformTag}`,
    evidence: String(err?.stack || err?.message || err)
  });
  recordJourney(receipt, { id: 'onboarding-home', status: 'failed', detail: String(err?.message || err) });
} finally {
  if (app) await app.close().catch(() => undefined);
  await fixture.close();
  logger.flush();
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

// Keep latest outcome per journey ID if desktop ran a second localization sweep
const byId = new Map();
for (const j of receipt.journeys) byId.set(j.id, j);
receipt.journeys = Array.from(byId.values());

const rFile = writeReceipt(outDir, receipt, `receipt-desktop-${process.platform}.json`);
console.log(`[desktop-persona-agent] Wrote ${rFile} (findings=${receipt.findings.length})`);
