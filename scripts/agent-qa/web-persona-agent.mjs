#!/usr/bin/env node
/**
 * Multi-Engine Web & Smart-TV Browser End-User Persona Matrix Agent.
 *
 * Runs real end-user personas across Chromium, Firefox, and WebKit (Desktop,
 * Phone, Tablet, and 10-foot Smart TV `file://`), using zero API keys:
 *   PR matrix (--mode pr):
 *     - alex-desktop-chrome        (Chromium 1440x900, EN, Daylight contrast + Watch Party + Back)
 *     - layla-mobile-rtl-webkit    (WebKit 390x844 touch, AR RTL, Daylight, mobile shell)
 *     - maya-lowvision-firefox     (Firefox 1280x800, EN, keyboard-only + 200% text scale + reducedMotion)
 *     - carlos-flaky-network       (Chromium 1366x768, ES, OLED Black, offline & invalid-input recovery)
 *     - priya-standalone-tablet    (Chromium 820x1180, DE, Aurora, zero-server Standalone PWA)
 *   Full / Scheduled matrix (--mode full adds):
 *     - hans-hindi-compact-webkit  (WebKit 1440x900, HI, Ember)
 *     - bruno-pt-mobile-landscape  (Chromium 915x412 landscape phone, PT, Obsidian)
 *     - siti-id-daylight-large     (Chromium 1280x800, ID, Daylight, 150% text scale)
 *     - tv-classic-10ft-dpad       (Chromium 1920x1080 on EasyPlay-BYO.tizen/ & easyplay-webos/ file:// D-pad + 5% overscan)
 */
import { chromium, firefox, webkit } from 'playwright-core';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';
import { runPersonaJourneys } from './journeys-runner.mjs';
import { addFinding, createReceipt, recordJourney, writeReceipt } from './schema.mjs';
import { attachErrorWatchers, auditCurrentScreen, createActionLogger, saveShot } from './ux-auditor.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const WEB_PERSONAS = {
  'alex-desktop-chrome': {
    engine: 'chromium',
    viewport: { width: 1440, height: 900 },
    locale: 'en',
    theme: 'midnight',
    verifyDaylightContrast: true,
    restoreMidnightAfterDaylight: true,
    checkWatchParty: true,
    mode: 'pr'
  },
  'layla-mobile-rtl-webkit': {
    engine: 'webkit',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: 'ar',
    theme: 'daylight',
    checkWatchParty: false,
    mode: 'pr'
  },
  'maya-lowvision-firefox': {
    engine: 'firefox',
    viewport: { width: 1280, height: 800 },
    locale: 'en',
    theme: 'midnight',
    textScale: 2.0,
    reducedMotion: 'reduce',
    keyboardOnly: true,
    checkWatchParty: false,
    mode: 'pr'
  },
  'carlos-flaky-network': {
    engine: 'chromium',
    viewport: { width: 1366, height: 768 },
    locale: 'es',
    theme: 'amoled',
    checkOfflineRecovery: true,
    checkWatchParty: false,
    mode: 'pr'
  },
  'priya-standalone-tablet': {
    engine: 'chromium',
    viewport: { width: 820, height: 1180 },
    hasTouch: true,
    locale: 'de',
    theme: 'aurora',
    isStandalone: true,
    mode: 'pr'
  },
  'hans-hindi-compact-webkit': {
    engine: 'webkit',
    viewport: { width: 1440, height: 900 },
    locale: 'hi',
    theme: 'ember',
    checkWatchParty: false,
    mode: 'full'
  },
  'bruno-pt-mobile-landscape': {
    engine: 'chromium',
    viewport: { width: 915, height: 412 },
    hasTouch: true,
    isMobile: true,
    locale: 'pt',
    theme: 'cinema',
    checkWatchParty: false,
    mode: 'full'
  },
  'siti-id-daylight-large': {
    engine: 'chromium',
    viewport: { width: 1280, height: 800 },
    locale: 'in',
    theme: 'daylight',
    textScale: 1.5,
    checkWatchParty: false,
    mode: 'full'
  },
  'tv-classic-10ft-dpad': {
    engine: 'chromium',
    viewport: { width: 1920, height: 1080 },
    locale: 'en',
    theme: 'midnight',
    isTvFileMode: true,
    mode: 'full'
  }
};

const argv = process.argv.slice(2);
let personaFilter = '';
let mode = 'pr';
let externalUrl = '';
let outBase = path.join(ROOT, 'agent-qa-out', 'web');
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--persona' && argv[i + 1]) personaFilter = argv[++i];
  else if (a === '--mode' && argv[i + 1]) mode = argv[++i];
  else if (a === '--url' && argv[i + 1]) externalUrl = argv[++i];
  else if (a === '--out' && argv[i + 1]) outBase = path.resolve(argv[++i]);
}
fs.mkdirSync(outBase, { recursive: true });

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

function startStaticStandaloneServer(uiDistDir) {
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json'
  };
  const srv = http.createServer((req, res) => {
    const rel = decodeURIComponent((req.url || '/').split('?')[0]);
    const clean = rel === '/' ? '/index.html' : rel;
    const candidate = path.resolve(uiDistDir, `.${clean}`);
    if (!candidate.startsWith(uiDistDir) || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(candidate).pipe(res);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      resolve({ url: `http://127.0.0.1:${a.port}`, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

const selectedIds = personaFilter && personaFilter !== 'all'
  ? personaFilter.split(',').map((s) => s.trim()).filter(Boolean)
  : Object.entries(WEB_PERSONAS)
      .filter(([, cfg]) => mode === 'full' || cfg.mode === 'pr')
      .map(([id]) => id);

const fixture = await startFixtureServer();
let epServer = null;
let serverBaseUrl = externalUrl ? externalUrl.replace(/\/+$/, '') : '';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-web-qa-'));

if (!serverBaseUrl && selectedIds.some((id) => !WEB_PERSONAS[id]?.isStandalone && !WEB_PERSONAS[id]?.isTvFileMode)) {
  process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY = '1';
  const { createEasyPlayServer } = require(path.join(ROOT, 'packages/server/dist/src/main.js'));
  const port = await getFreePort();
  const dataDir = path.join(tmpRoot, 'server-data');
  fs.mkdirSync(dataDir, { recursive: true });
  epServer = await createEasyPlayServer({ port, host: '127.0.0.1', dataDir });
  serverBaseUrl = `http://127.0.0.1:${port}`;
  await fetch(`${serverBaseUrl}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      streamAddons: [`${fixture.baseUrl}/direct/manifest.json`],
      catalogAddons: [{ url: `${fixture.baseUrl}/direct/manifest.json`, name: 'AgentQA Catalog' }],
      subtitleAddons: [`${fixture.baseUrl}/direct/manifest.json`]
    })
  }).catch(() => undefined);
  console.log(`[web-persona-agent] Ephemeral easyPLAY server listening at ${serverBaseUrl}`);
}

let standaloneSrv = null;
if (selectedIds.some((id) => WEB_PERSONAS[id]?.isStandalone)) {
  const uiDist = path.join(ROOT, 'packages', 'ui', 'dist');
  if (fs.existsSync(path.join(uiDist, 'index.html'))) {
    standaloneSrv = await startStaticStandaloneServer(uiDist);
    console.log(`[web-persona-agent] Standalone static PWA serving at ${standaloneSrv.url}`);
  }
}

const ENGINES = { chromium, firefox, webkit };

async function runTvFilePersona(id, cfg, outDir) {
  const receipt = createReceipt({
    surface: 'smart-tv-file',
    platform: 'Tizen+webOS file:// Chromium 1080p',
    persona: id,
    engine: 'chromium',
    viewport: `${cfg.viewport.width}x${cfg.viewport.height}`,
    locale: cfg.locale,
    theme: cfg.theme,
    tools: ['playwright-chromium', 'ux-auditor'],
    outDir
  });
  const logger = createActionLogger(outDir, id);
  const browser = await chromium.launch({
    headless: true,
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  try {
    const targets = [
      {
        label: 'tizen-byo',
        html: path.join(ROOT, 'EasyPlay-BYO.tizen', 'index.html'),
        ua: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) 94.0.4606.31/7.0 TV Safari/537.36'
      },
      {
        label: 'webos',
        html: path.join(ROOT, 'easyplay-webos', 'index.html'),
        ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager'
      }
    ];
    for (const tgt of targets) {
      const tStart = Date.now();
      if (!fs.existsSync(tgt.html)) {
        addFinding(receipt, {
          category: 'dead_end',
          severity: 'high',
          journeyId: 'onboarding-home',
          route: tgt.html,
          title: `Missing built TV bundle for ${tgt.label}`,
          evidence: `Expected ${tgt.html}`
        });
        recordJourney(receipt, { id: 'onboarding-home', status: 'failed', detail: `Missing ${tgt.html}` });
        continue;
      }
      const context = await browser.newContext({
        viewport: cfg.viewport,
        userAgent: tgt.ua,
        recordVideo: { dir: outDir, size: { width: 1280, height: 720 } }
      });
      const page = await context.newPage();
      const watchers = attachErrorWatchers(page);
      await page.goto(pathToFileURL(tgt.html).href, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-nav]', { timeout: 15000 }).catch(() => null);
      await page.waitForTimeout(800);
      for (const k of ['ArrowRight', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'ArrowUp']) {
        await page.keyboard.press(k);
        await page.waitForTimeout(220);
      }
      const shot = await saveShot(page, outDir, `tv-${tgt.label}-home.png`);
      await auditCurrentScreen(page, receipt, {
        journeyId: 'catalog-browse',
        locale: 'en',
        theme: 'midnight',
        checkFocus: true,
        isTv: true,
        screenshot: shot
      });
      const errs = watchers.drainErrors();
      // Ignore expected TV virtual script ($WEBAPIS) & file:// Origin null WS 403 noise (same as smoke-tv)
      const realPageErrors = errs.pageErrors;
      for (const pe of realPageErrors) {
        addFinding(receipt, {
          category: 'crash_or_console_error',
          severity: 'critical',
          journeyId: 'onboarding-home',
          route: tgt.label,
          title: `TV ${tgt.label} file:// threw pageerror`,
          evidence: pe,
          screenshot: shot
        });
      }
      recordJourney(receipt, {
        id: tgt.label === 'tizen-byo' ? 'onboarding-home' : 'catalog-browse',
        status: realPageErrors.length ? 'failed' : 'passed',
        durationMs: Date.now() - tStart,
        detail: `${tgt.label} 10ft file:// D-pad nav verified`,
        screenshot: shot
      });
      await context.close();
    }
  } finally {
    await browser.close();
    logger.flush();
  }
  writeReceipt(outDir, receipt, `receipt-${id}.json`);
}

try {
  for (const id of selectedIds) {
    const cfg = WEB_PERSONAS[id];
    if (!cfg) {
      console.warn(`[web-persona-agent] Unknown persona "${id}", skipping`);
      continue;
    }
    const outDir = path.join(outBase, id);
    fs.mkdirSync(outDir, { recursive: true });

    if (cfg.isTvFileMode) {
      await runTvFilePersona(id, cfg, outDir);
      continue;
    }

    const receipt = createReceipt({
      surface: cfg.isStandalone ? 'pwa-standalone' : (cfg.isMobile ? 'web-mobile' : 'web-desktop'),
      platform: `${cfg.engine} ${cfg.viewport.width}x${cfg.viewport.height}`,
      persona: id,
      engine: cfg.engine,
      locale: cfg.locale,
      theme: cfg.theme,
      viewport: `${cfg.viewport.width}x${cfg.viewport.height}`,
      tools: [`playwright-${cfg.engine}`, 'ux-auditor'],
      outDir
    });
    const logger = createActionLogger(outDir, id);
    const launcher = ENGINES[cfg.engine];
    const browser = await launcher.launch({ headless: true });

    try {
      const targetBaseUrl = cfg.isStandalone ? (standaloneSrv?.url || serverBaseUrl) : serverBaseUrl;
      const context = await browser.newContext({
        viewport: cfg.viewport,
        hasTouch: Boolean(cfg.hasTouch),
        reducedMotion: cfg.reducedMotion || 'no-preference',
        recordVideo: { dir: outDir, size: { width: Math.min(1280, cfg.viewport.width), height: Math.min(720, cfg.viewport.height) } }
      });
      if (cfg.isStandalone) {
        await context.addInitScript(() => {
          window.Capacitor = { isNativePlatform: () => true };
        });
      }
      const page = await context.newPage();
      const watchers = attachErrorWatchers(page, { ownOriginPrefix: targetBaseUrl });

      logger.log('boot', `Opening ${targetBaseUrl}`, `engine=${cfg.engine}, viewport=${cfg.viewport.width}x${cfg.viewport.height}`);
      await page.goto(targetBaseUrl, { waitUntil: 'domcontentloaded' });

      await runPersonaJourneys({
        page,
        context,
        receipt,
        logger,
        watchers,
        baseUrl: targetBaseUrl,
        fixtureBaseUrl: fixture.baseUrl,
        outDir,
        persona: cfg
      });

      await context.close();
    } catch (err) {
      addFinding(receipt, {
        category: 'crash_or_console_error',
        severity: 'critical',
        journeyId: 'onboarding-home',
        route: '',
        title: `Persona "${id}" aborted with fatal harness error`,
        evidence: String(err?.stack || err?.message || err)
      });
      recordJourney(receipt, { id: 'onboarding-home', status: 'failed', detail: String(err?.message || err) });
    } finally {
      await browser.close();
      logger.flush();
    }

    const rFile = writeReceipt(outDir, receipt, `receipt-${id}.json`);
    console.log(`[web-persona-agent] Wrote ${rFile} (findings=${receipt.findings.length})`);
  }
} finally {
  await standaloneSrv?.close?.();
  await epServer?.close?.();
  await fixture.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
