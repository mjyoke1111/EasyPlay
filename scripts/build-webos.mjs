/**
 * Build the LG TV (webOS) package.
 * Produces the easyplay-webos/ app folder ready for:
 *   ares-package easyplay-webos            (creates app.easyplay.tv_<ver>_all.ipk)
 *   ares-install app.easyplay.tv_*.ipk     (installs .ipk onto TV in dev mode)
 *
 * Usage: node scripts/build-webos.mjs
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { ROOT, ensureTvDist, stageTvVendors } from './tv-common.mjs';

const webosPkg = resolve(ROOT, 'packages/webos');
const outDir = resolve(ROOT, 'easyplay-webos');

const uiDistTv = ensureTvDist({ isByo: false });

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const TV_SKIP_FILES = new Set([
  'sw.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-256.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'icon-117.png',
  'logo.svg',
  'favicon.svg'
]);
cpSync(uiDistTv, outDir, {
  recursive: true,
  filter: (src) => {
    const lower = basename(src).toLowerCase();
    return !lower.endsWith('.apk') && !TV_SKIP_FILES.has(lower);
  }
});
await stageTvVendors(outDir, { target: 'chrome53' });

// Stage optional LG webOSTV.js (if provided) and our lightweight zero-dependency webOS bridge
// so window.webOS (platformBack, deviceInfo, Luna service.request) works across webOS 4-24
// while staying non-fatal on browsers/simulators.
const webosScripts = [];
const optionalWebOsTv = resolve(webosPkg, 'webOSTV.js');
if (existsSync(optionalWebOsTv)) {
  cpSync(optionalWebOsTv, resolve(outDir, 'vendor', 'webOSTV.js'));
  webosScripts.push('  <script src="./vendor/webOSTV.js" onerror="void 0"></script>');
}
const bridgeSrc = resolve(webosPkg, 'webos-bridge.js');
if (existsSync(bridgeSrc)) {
  cpSync(bridgeSrc, resolve(outDir, 'vendor', 'webos-bridge.js'));
  webosScripts.push('  <script src="./vendor/webos-bridge.js" onerror="void 0"></script>');
}
const webosHtmlPath = resolve(outDir, 'index.html');
if (webosScripts.length && existsSync(webosHtmlPath)) {
  let html = readFileSync(webosHtmlPath, 'utf8');
  const missing = webosScripts.filter((tag) => {
    const srcMatch = /src="([^"]+)"/.exec(tag)?.[1];
    return srcMatch && !html.includes(srcMatch);
  });
  if (missing.length) {
    html = html.replace('</head>', `${missing.join('\n')}\n</head>`);
    writeFileSync(webosHtmlPath, html, 'utf8');
  }
}

cpSync(resolve(webosPkg, 'appinfo.json'), resolve(outDir, 'appinfo.json'));
cpSync(resolve(ROOT, 'assets/icon-80.png'), resolve(outDir, 'icon-80x80.png'));
cpSync(resolve(ROOT, 'assets/icon-130.png'), resolve(outDir, 'icon-130x130.png'));
// appinfo.json names this file, and a package that references a missing splash is
// rejected by ares-package — so it ships with the folder, not only in the repo.
cpSync(resolve(webosPkg, 'splash.png'), resolve(outDir, 'splash.png'));

// Fail fast on broken webOS appinfo.json before ares-package runs.
const appInfo = JSON.parse(readFileSync(resolve(outDir, 'appinfo.json'), 'utf8'));
for (const [k, ok] of [
  ['id', Boolean(appInfo.id)],
  ['type === "web"', appInfo.type === 'web'],
  ['main', Boolean(appInfo.main) && existsSync(resolve(outDir, appInfo.main))],
  ['supportJoystick === true', appInfo.supportJoystick === true],
  ['disableBackHistoryAPI === true', appInfo.disableBackHistoryAPI === true],
  ['handlesRelaunch === true', appInfo.handlesRelaunch === true],
  ['icon', Boolean(appInfo.icon) && existsSync(resolve(outDir, appInfo.icon))],
  ['largeIcon', Boolean(appInfo.largeIcon) && existsSync(resolve(outDir, appInfo.largeIcon))],
  ['splashBackground', Boolean(appInfo.splashBackground) && existsSync(resolve(outDir, appInfo.splashBackground))]
]) {
  if (!ok) {
    console.error(`Invalid LG webOS appinfo.json: failed check "${k}".`);
    process.exit(1);
  }
}

console.log(`\nBuilt ${outDir}\nNext (webOS SDK CLI):`);
console.log('  ares-setup-device                       # add your TV (dev mode key)');
console.log('  ares-package easyplay-webos             # build .ipk package');
console.log('  ares-install app.easyplay.tv_*.ipk      # install .ipk onto TV');
console.log('  ares-launch app.easyplay.tv             # launch easyPLAY');
