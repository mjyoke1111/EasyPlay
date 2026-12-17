#!/usr/bin/env node
/**
 * Optional Vision-LLM End-User Explorer using Midscene.js (`@midscene/web`).
 *
 * When `MIDSCENE_MODEL_API_KEY` or `OPENAI_API_KEY` is configured in GitHub
 * Actions secrets, launches Chromium against an ephemeral easyPLAY instance
 * and drives natural-language exploratory user goals (`aiAction` / `aiAssert`)
 * with Midscene HTML visual replay reports.
 *
 * When no LLM API key secret is available in CI, records an honest structured
 * blocker file (`midscene-blocker.json`) rather than failing silently or faking
 * vision execution.
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';
import { addFinding, createReceipt, recordJourney, writeReceipt } from './schema.mjs';
import { attachErrorWatchers, saveShot } from './ux-auditor.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const argv = process.argv.slice(2);
let outDir = path.join(ROOT, 'agent-qa-out', 'midscene');
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i]);
}
fs.mkdirSync(outDir, { recursive: true });

const hasKey = Boolean(
  process.env.MIDSCENE_MODEL_API_KEY ||
  process.env.OPENAI_API_KEY ||
  process.env.GEMINI_API_KEY ||
  process.env.ANTHROPIC_API_KEY
);

if (!hasKey) {
  const blocker = {
    tool: 'web-infra-dev/midscene',
    status: 'blocked_missing_secret',
    reason: 'Neither MIDSCENE_MODEL_API_KEY nor OPENAI_API_KEY is configured in repository Actions secrets (repo secret management API returned HTTP 403 for token).',
    howToEnable: 'Add MIDSCENE_MODEL_API_KEY (plus MIDSCENE_MODEL_BASE_URL / MIDSCENE_MODEL_NAME) or OPENAI_API_KEY in GitHub Repo Settings -> Secrets and variables -> Actions to unlock autonomous vision-LLM exploratory runs alongside the always-on keyless suite.'
  };
  fs.writeFileSync(path.join(outDir, 'midscene-blocker.json'), JSON.stringify(blocker, null, 2));
  console.log('[midscene-web-agent] Blocker recorded:', blocker.reason);
  process.exit(0);
}

if (!process.env.MIDSCENE_MODEL_API_KEY && process.env.OPENAI_API_KEY) {
  process.env.MIDSCENE_MODEL_API_KEY = process.env.OPENAI_API_KEY;
}
if (!process.env.MIDSCENE_MODEL_NAME) {
  process.env.MIDSCENE_MODEL_NAME = 'gpt-4o';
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

const receipt = createReceipt({
  surface: 'web-vision-llm',
  platform: 'Midscene.js PlaywrightAgent (1280x800)',
  persona: 'midscene-vision-explorer',
  engine: 'midscene-playwright',
  tools: ['web-infra-dev/midscene', 'playwright-chromium'],
  outDir
});

let fixture = null;
let epServer = null;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-midscene-'));

try {
  const { chromium } = await import('playwright-core');
  const { PlaywrightAgent } = await import('@midscene/web/playwright');
  const { createEasyPlayServer } = require(path.join(ROOT, 'packages/server/dist/src/main.js'));

  fixture = await startFixtureServer();
  const port = await getFreePort();
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  epServer = await createEasyPlayServer({ port, host: '127.0.0.1', dataDir });
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const watchers = attachErrorWatchers(page, { ownOriginPrefix: baseUrl });
    const agent = new PlaywrightAgent(page, { generateReport: true, outputFormat: 'single-html' });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.rail-item', { timeout: 20000 });

    const goals = [
      { id: 'onboarding-home', prompt: 'Inspect the Home screen navigation and verify there is no error dialog or blank page.', assert: 'The app navigation and easyPLAY content sections are visibly rendered.' },
      { id: 'catalog-browse', prompt: 'Open the Movies section from the navigation menu and browse the catalog items.', assert: 'Movies catalog screen is open and interactive.' },
      { id: 'settings-theme-daylight', prompt: 'Go to Settings, open Appearance & Theme, and switch to the Daylight light theme.', assert: 'The interface switched to the light Daylight color scheme with legible dark text.' }
    ];

    for (const g of goals) {
      const t0 = Date.now();
      try {
        await agent.aiAction(g.prompt);
        await agent.aiAssert(g.assert);
        const shot = await saveShot(page, outDir, `midscene-${g.id}.png`);
        recordJourney(receipt, { id: g.id, status: 'passed', durationMs: Date.now() - t0, screenshot: shot });
      } catch (err) {
        const shot = await saveShot(page, outDir, `midscene-${g.id}-fail.png`);
        addFinding(receipt, {
          category: 'journey_blocked',
          severity: 'high',
          confidence: 'medium',
          journeyId: g.id,
          route: page.url(),
          title: `Vision agent failed goal: ${g.id}`,
          evidence: String(err?.message || err),
          screenshot: shot
        });
        recordJourney(receipt, { id: g.id, status: 'failed', durationMs: Date.now() - t0, detail: String(err?.message || err), screenshot: shot });
      }
    }

    const errs = watchers.drainErrors();
    for (const pe of errs.pageErrors) {
      addFinding(receipt, { category: 'crash_or_console_error', severity: 'critical', journeyId: 'onboarding-home', route: page.url(), title: 'Page error during Midscene run', evidence: pe });
    }
    await context.close();
  } finally {
    await browser.close();
  }
} catch (err) {
  addFinding(receipt, {
    category: 'crash_or_console_error',
    severity: 'high',
    confidence: 'medium',
    journeyId: 'onboarding-home',
    route: '',
    title: 'Midscene vision-LLM runner errored',
    evidence: String(err?.stack || err?.message || err)
  });
  recordJourney(receipt, { id: 'onboarding-home', status: 'failed', detail: String(err?.message || err) });
} finally {
  await epServer?.close?.();
  await fixture?.close?.();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

writeReceipt(outDir, receipt, 'receipt-midscene-vision.json');
