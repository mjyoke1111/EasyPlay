import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium } from 'playwright-core';
import type { BrowserContext } from 'playwright-core';
import { DESKTOP_UA } from '@easyplay/core';
import type { Logger } from '../util';

const VIEWPORT = { width: 1280, height: 720 };
const LOW_PROC_ARGS = [
  '--no-zygote',
  '--disable-gpu',
  '--in-process-gpu',
  '--renderer-process-limit=1',
  '--js-flags=--max-old-space-size=256'
];
const HEADLESS_SHELL_RE = /^(.*\/)chromium-(\d+)\/chrome-linux([^/]*)\/chrome$/;

export function isLowProcEnv(): boolean {
  return process.env.EASYPLAY_LOW_PROC === '1';
}

function headlessShellFor(exe: string): string {
  if (!exe) return '';
  const m = HEADLESS_SHELL_RE.exec(exe);
  if (!m) return '';
  const shell = `${m[1]}chromium_headless_shell-${m[2]}/chrome-headless-shell-linux${m[3]}/chrome-headless-shell`;
  try {
    return fs.existsSync(shell) ? shell : '';
  } catch {
    return '';
  }
}

function pushExe(list: string[], exe: string): void {
  const shell = headlessShellFor(exe);
  // Full Chromium runs embedded HLS/DASH players reliably; headless-shell breaks many MSE players.
  // Only prefer headless-shell if explicitly requested via env var, otherwise keep it as fallback.
  if (process.env.EASYPLAY_PREFER_HEADLESS_SHELL === '1' && shell) {
    list.push(shell, exe);
    return;
  }
  list.push(exe);
  if (shell) list.push(shell);
}

function playwrightCachedCandidates(): string[] {
  const roots: string[] = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'ms-playwright'));
    if (process.env.USERPROFILE) roots.push(path.join(process.env.USERPROFILE, 'AppData', 'Local', 'ms-playwright'));
  } else if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else {
    roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'));
    try {
      const realHome = os.userInfo().homedir;
      if (realHome && realHome !== os.homedir()) roots.push(path.join(realHome, '.cache', 'ms-playwright'));
    } catch {
      /* ignore */
    }
  }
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

  const found: string[] = [];
  for (const root of new Set(roots)) {
    try {
      const dirs = fs
        .readdirSync(root)
        .filter((d) => /^chromium-\d+/i.test(d))
        .sort((a, b) => Number(/\d+/.exec(b)?.[0] ?? 0) - Number(/\d+/.exec(a)?.[0] ?? 0));
      for (const dir of dirs) {
        for (const rel of rels) {
          const exe = path.join(root, dir, ...rel);
          if (fs.existsSync(exe)) pushExe(found, exe);
        }
      }
    } catch {
      /* cache dir missing */
    }
  }
  return found;
}

function executableCandidates(): string[] {
  const out: string[] = [];
  if (process.env.EASYPLAY_BROWSER) pushExe(out, process.env.EASYPLAY_BROWSER);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA ?? '';
    out.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(local ? [path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ...(local
        ? [path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), path.join(local, 'Chromium', 'Application', 'chrome.exe')]
        : [])
    );
  } else if (process.platform === 'darwin') {
    for (const app of [
      ['Google Chrome', 'Google Chrome'],
      ['Microsoft Edge', 'Microsoft Edge'],
      ['Brave Browser', 'Brave Browser'],
      ['Vivaldi', 'Vivaldi'],
      ['Arc', 'Arc'],
      ['Chromium', 'Chromium']
    ]) {
      out.push(`/Applications/${app[0]}.app/Contents/MacOS/${app[1]}`);
    }
  } else {
    out.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/brave-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
      '/var/lib/flatpak/exports/bin/com.google.Chrome',
      '/var/lib/flatpak/exports/bin/org.chromium.Chromium'
    );
  }
  out.push(...playwrightCachedCandidates());
  return [...new Set(out)].filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

export interface BrowserHostOptions {
  dataDir: string;
  log: Logger;
  headless?: boolean;
  proxy?: string;
}

/** Chromium persistent-context launch options (exported for tests). */
export function launchOptions(proxy?: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    headless: true,
    viewport: VIEWPORT,
    userAgent: DESKTOP_UA,
    locale: 'en-US',
    ignoreHTTPSErrors: process.env.EASYPLAY_INSECURE_TLS === '1',
    acceptDownloads: false,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=Translate,MediaRouter',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-extensions',
      '--disable-background-networking',
      '--no-first-run',
      ...(isLowProcEnv() ? LOW_PROC_ARGS : [])
    ]
  };
  if (proxy) base.proxy = { server: proxy };
  return base;
}

function closeWithTimeout(p: Promise<unknown>, ms = 5000): Promise<void> {
  return Promise.race([
    p.then(() => undefined, () => undefined),
    new Promise<void>((r) => setTimeout(r, ms).unref?.())
  ]);
}

/** One persistent Chromium instance shared across the whole server. */
export class BrowserHost {
  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private launchEpoch = 0;
  private dir: string;
  private log: Logger;
  private lastError = '';
  private proxy?: string;
  private availCache?: boolean;

  constructor(opts: BrowserHostOptions) {
    this.dir = path.join(opts.dataDir, 'browser');
    this.log = opts.log;
    this.proxy = opts.proxy;
  }

  available(): boolean {
    if (this.availCache === undefined) this.availCache = executableCandidates().length > 0;
    return this.availCache;
  }

  why(): string {
    return this.available()
      ? this.lastError
      : 'No Chrome, Edge or Chromium found. Install one, or set EASYPLAY_BROWSER to its path.';
  }

  async getContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (this.launching) return this.launching;
    const epoch = ++this.launchEpoch;
    this.launching = this.launch();
    try {
      const ctx = await this.launching;
      if (this.launchEpoch !== epoch) {
        await ctx.close().catch(() => undefined);
        throw new Error('browser closed during launch');
      }
      this.context = ctx;
      ctx.on('close', () => {
        if (this.context === ctx) this.context = null;
      });
      return ctx;
    } finally {
      this.launching = null;
    }
  }

  private async launch(): Promise<BrowserContext> {
    fs.mkdirSync(this.dir, { recursive: true });
    const problems: string[] = [];
    const base = launchOptions(this.proxy) as Parameters<typeof chromium.launchPersistentContext>[1];
    const attempts: Array<{ label: string; extra: Record<string, string> }> = [
      ...executableCandidates().map((executablePath) => ({ label: executablePath, extra: { executablePath } })),
      ...(['chrome', 'msedge', 'chromium'] as const).map((channel) => ({ label: channel, extra: { channel } }))
    ];
    for (const a of attempts) {
      try {
        const ctx = await chromium.launchPersistentContext(this.dir, { ...base, ...a.extra });
        this.log.info(a.extra, 'site engine browser started');
        return ctx;
      } catch (err) {
        problems.push(`${a.label}: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    this.lastError = problems.join(' | ') || 'no browser';
    throw new Error(`Could not start a browser for the site engine. ${this.lastError}`);
  }

  async close(): Promise<void> {
    this.launchEpoch += 1;
    if (this.launching) {
      await closeWithTimeout(this.launching.then((c) => c.close().catch(() => undefined)));
    }
    const ctx = this.context;
    this.context = null;
    if (ctx) await closeWithTimeout(ctx.close());
  }

  async clearData(): Promise<void> {
    await this.close();
    try {
      fs.rmSync(this.dir, { recursive: true, force: true });
    } catch {
      /* directory may be held briefly */
    }
    fs.mkdirSync(this.dir, { recursive: true });
  }
}
