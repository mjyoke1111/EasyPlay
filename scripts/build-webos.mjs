/**
 * Build the LG TV (webOS) package.
 * Produces the easyplay-webos/ app folder ready for:
 *   ares-package easyplay-webos            (creates app.easyplay.tv_<ver>_all.ipk)
 *   ares-install app.easyplay.tv_*.ipk     (installs .ipk onto TV in dev mode)
 *
 * Usage: node scripts/build-webos.mjs
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = resolve(root, 'packages/ui');
const uiDist = resolve(uiDir, 'dist');
const uiDistTv = resolve(uiDir, 'dist-tv');
const webosPkg = resolve(root, 'packages/webos');
const outDir = resolve(root, 'easyplay-webos');

function newestMtime(target) {
  if (!existsSync(target)) return 0;
  const st = statSync(target);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const t = newestMtime(join(target, entry.name));
    if (t > max) max = t;
  }
  return max;
}

function ensureTvDist() {
  const tvIndex = resolve(uiDistTv, 'index.html');
  const distIndex = resolve(uiDist, 'index.html');
  if (process.env.EASYPLAY_SKIP_UI_BUILD === '1' && existsSync(tvIndex)) return;
  let needsBuild = process.env.FORCE_TV_BUILD === '1' || !existsSync(tvIndex);
  if (!needsBuild) {
    const tvMtime = statSync(tvIndex).mtimeMs;
    const latestInput = Math.max(
      newestMtime(distIndex),
      newestMtime(resolve(uiDir, 'index.html')),
      newestMtime(resolve(uiDir, 'vite.config.ts')),
      newestMtime(resolve(uiDir, 'package.json')),
      newestMtime(resolve(uiDir, 'public')),
      newestMtime(resolve(uiDir, 'src')),
      newestMtime(resolve(root, 'packages/core/src')),
      newestMtime(resolve(root, 'packages/core/dist/esm'))
    );
    if (tvMtime < latestInput) needsBuild = true;
    else {
      const html = readFileSync(tvIndex, 'utf8');
      if (!/assets\/index-tv-[\w-]+\.js/.test(html) || /type\s*=\s*["']?module\b/i.test(html)) {
        needsBuild = true;
      }
    }
  }
  if (!needsBuild) return;
  console.log('Building classic non-module TV UI bundle (packages/ui/dist-tv)…');
  const viteBin = existsSync(resolve(root, 'node_modules/vite/bin/vite.js'))
    ? resolve(root, 'node_modules/vite/bin/vite.js')
    : resolve(uiDir, 'node_modules/vite/bin/vite.js');
  execFileSync(process.execPath, [viteBin, 'build'], {
    cwd: uiDir,
    env: { ...process.env, EASYPLAY_TV_BUNDLE: '1', EASYPLAY_TV_BYO: '0' },
    stdio: 'inherit'
  });
}

ensureTvDist();

if (!existsSync(resolve(uiDistTv, 'index.html'))) {
  console.error('TV UI bundle failed to produce packages/ui/dist-tv/index.html');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const TV_VENDORS = [
  ['hls.min.js', 'node_modules/hls.js/dist/hls.min.js'],
  ['dash.all.min.js', 'node_modules/dashjs/dist/dash.all.min.js'],
  ['mpegts.js', 'node_modules/mpegts.js/dist/mpegts.js']
];
const ES2018_RE = /\?\.(?!\d)|\?\?|\bcatch\s*\{|\\p\{|\(\?<[=!a-zA-Z_$]/;

async function stageTvVendors(destDir) {
  const vendorDir = resolve(destDir, 'vendor');
  mkdirSync(vendorDir, { recursive: true });
  let esbuild = null;
  for (const [outName, rel] of TV_VENDORS) {
    const srcPath = existsSync(resolve(root, rel)) ? resolve(root, rel) : resolve(uiDir, rel);
    if (!existsSync(srcPath)) {
      console.error(`Missing TV playback vendor: ${rel}`);
      process.exit(1);
    }
    const raw = readFileSync(srcPath, 'utf8').replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, '');
    let code = raw;
    let needsDownlevel = ES2018_RE.test(raw);
    if (!needsDownlevel) {
      if (!esbuild) esbuild = await import('esbuild');
      const c63 = esbuild.transformSync(raw, { target: 'chrome63', minify: false, legalComments: 'none' }).code;
      const next = esbuild.transformSync(raw, { target: 'esnext', minify: false, legalComments: 'none' }).code;
      needsDownlevel = c63 !== next;
    }
    if (needsDownlevel) {
      if (!esbuild) esbuild = await import('esbuild');
      code = esbuild.transformSync(raw, { target: 'chrome63', minify: true, legalComments: 'none' }).code;
    }
    writeFileSync(resolve(vendorDir, outName), code, 'utf8');
  }
}

const TV_SKIP_FILES = new Set([
  'sw.js',
  'manifest.webmanifest',
  'icon-256.png',
  'icon-512.png',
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
await stageTvVendors(outDir);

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
cpSync(resolve(root, 'assets/icon-80.png'), resolve(outDir, 'icon-80x80.png'));
cpSync(resolve(root, 'assets/icon-130.png'), resolve(outDir, 'icon-130x130.png'));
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
console.log('  ares-launch app.easyplay.tv             # launch Easy Play');
