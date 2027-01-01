/**
 * Shared Smart TV packaging helpers for Samsung Tizen (scripts/build-tizen.mjs),
 * LG webOS (scripts/build-webos.mjs), and the TV shippability verifier (scripts/verify-tv.mjs).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const UI_DIR = resolve(ROOT, 'packages/ui');
export const UI_DIST = resolve(UI_DIR, 'dist');

export const TV_VENDORS = [
  ['hls.min.js', 'node_modules/hls.js/dist/hls.min.js'],
  ['dash.all.min.js', 'node_modules/dashjs/dist/dash.all.min.js'],
  ['mpegts.js', 'node_modules/mpegts.js/dist/mpegts.js']
];

/** Lazy vendor scripts every TV package carries (relative to the package root). */
export const TV_VENDOR_FILES = [
  ...TV_VENDORS.map(([outName]) => `vendor/${outName}`),
  'vendor/party-engine.js',
  'vendor/standalone.js',
  'vendor/i18n-locales.js',
  'vendor/tv-player.js'
];

/** PWA/mobile assets that must never ship inside Smart TV packages. */
export const TV_SKIP_FILES = new Set([
  'sw.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-256.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'logo.svg',
  'favicon.svg'
]);

/** Samsung Tizen public privileges only — partner/restricted privileges fail store review. */
export const PUBLIC_TIZEN_PRIVILEGES = new Set([
  'http://tizen.org/privilege/internet',
  'http://tizen.org/privilege/network.get',
  'http://tizen.org/privilege/volume.set',
  'http://tizen.org/privilege/display',
  'http://tizen.org/privilege/tv.inputdevice',
  'http://developer.samsung.com/privilege/productinfo'
]);

export const ES2018_RE = /\?\.(?!\d)|\?\?|\bcatch\s*\{|\\p\{|\(\?<[=!a-zA-Z_$]/;

/** Detect bare ES2017 async/await syntax outside single/double-quoted string literals (incompatible with Chrome 53 / webOS 4.x). */
export function hasBareAsyncAwait(jsCode) {
  const stripped = jsCode.replace(/'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"/g, '""');
  return /\basync\s*(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)|\bawait\s+[A-Za-z_$([{!~+-]/.test(stripped);
}

export function newestMtime(target) {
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

/**
 * Ensure the classic non-module ES2017 TV bundle (dist-tv or dist-tv-byo) is up to date.
 * Returns the resolved output directory path.
 */
export function ensureTvDist({ isByo = false } = {}) {
  const uiDistTv = resolve(UI_DIR, isByo ? 'dist-tv-byo' : 'dist-tv');
  const tvIndex = resolve(uiDistTv, 'index.html');
  const distIndex = resolve(UI_DIST, 'index.html');

  if (process.env.EASYPLAY_SKIP_UI_BUILD === '1' && existsSync(tvIndex)) {
    return uiDistTv;
  }

  let needsBuild = process.env.FORCE_TV_BUILD === '1' || !existsSync(tvIndex);
  if (!needsBuild) {
    const tvMtime = statSync(tvIndex).mtimeMs;
    const latestInput = Math.max(
      newestMtime(distIndex),
      newestMtime(resolve(UI_DIR, 'index.html')),
      newestMtime(resolve(UI_DIR, 'vite.config.ts')),
      newestMtime(resolve(UI_DIR, 'package.json')),
      newestMtime(resolve(UI_DIR, 'public')),
      newestMtime(resolve(UI_DIR, 'src')),
      newestMtime(resolve(ROOT, 'packages/core/src')),
      newestMtime(resolve(ROOT, 'packages/core/dist/esm'))
    );
    if (tvMtime < latestInput) {
      needsBuild = true;
    } else {
      const html = readFileSync(tvIndex, 'utf8');
      if (!/assets\/index-tv-[\w-]+\.js/.test(html) || /type\s*=\s*["']?module\b/i.test(html)) {
        needsBuild = true;
      }
    }
  }

  if (needsBuild) {
    console.log(
      isByo
        ? 'Building classic non-module BYO TV UI bundle (packages/ui/dist-tv-byo)…'
        : 'Building classic non-module TV UI bundle (packages/ui/dist-tv)…'
    );
    const viteBin = existsSync(resolve(ROOT, 'node_modules/vite/bin/vite.js'))
      ? resolve(ROOT, 'node_modules/vite/bin/vite.js')
      : resolve(UI_DIR, 'node_modules/vite/bin/vite.js');
    execFileSync(process.execPath, [viteBin, 'build'], {
      cwd: UI_DIR,
      env: {
        ...process.env,
        EASYPLAY_TV_BUNDLE: '1',
        EASYPLAY_TV_BYO: isByo ? '1' : '0'
      },
      stdio: 'inherit'
    });
  }

  if (!existsSync(tvIndex)) {
    console.error(`TV UI bundle failed to produce ${tvIndex}`);
    process.exit(1);
  }
  return uiDistTv;
}

/**
 * Copy lazy playback vendor libraries (hls.js, dashjs, mpegts.js) into destDir/vendor,
 * downleveling to Chrome 63 (Tizen 5.0) or Chrome 53 (webOS 4.x) syntax when needed.
 */
export async function stageTvVendors(destDir, { target = 'chrome63', isByo = false } = {}) {
  const vendorDir = resolve(destDir, 'vendor');
  mkdirSync(vendorDir, { recursive: true });
  const esbuild = await import('esbuild');

  // Every vendor task runs concurrently on the esbuild service (outputs identical to serial staging).
  const vendorTasks = TV_VENDORS.map(async ([outName, rel]) => {
    const srcPath = existsSync(resolve(ROOT, rel)) ? resolve(ROOT, rel) : resolve(UI_DIR, rel);
    if (!existsSync(srcPath)) {
      console.error(`Missing TV playback vendor: ${rel}`);
      process.exit(1);
    }
    const raw = readFileSync(srcPath, 'utf8').replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, '');
    let code = raw;
    let needsDownlevel = ES2018_RE.test(raw) || (target === 'chrome53' && hasBareAsyncAwait(raw));
    if (!needsDownlevel) {
      const down = (await esbuild.transform(raw, { target, minify: false, legalComments: 'none' })).code;
      const next = (await esbuild.transform(raw, { target: 'esnext', minify: false, legalComments: 'none' })).code;
      needsDownlevel = down !== next;
    }
    if (needsDownlevel) {
      code = (await esbuild.transform(raw, { target, minify: true, legalComments: 'none' })).code;
    }
    writeFileSync(resolve(vendorDir, outName), code, 'utf8');
  });

  // Watch Party voice/video + serverless relay engine: lazy classic script (window.EasyPlayPartyEngine)
  const party = esbuild.build({
    entryPoints: [resolve(UI_DIR, 'src/party-engine.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'EasyPlayPartyEngine',
    target,
    minify: true,
    drop: ['debugger', 'console'],
    legalComments: 'none',
    write: false,
    logLevel: 'silent'
  });

  // Non-English UI translations: lazy classic script (window.EasyPlayI18nLocales)
  const locales = esbuild.build({
    entryPoints: [resolve(UI_DIR, 'src/i18n-locales.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'EasyPlayI18nLocales',
    target,
    minify: true,
    drop: ['debugger', 'console'],
    legalComments: 'none',
    write: false,
    logLevel: 'silent'
  });

  // On-device standalone catalog/IPTV/debrid engine: lazy classic script (window.EasyPlayStandalone)
  // Kept out of the TV cold-boot bundle so cold-boot stays well under the 900 KB Smart TV budget.
  const standalone = esbuild.build({
    entryPoints: [resolve(UI_DIR, 'src/standalone.ts')],
    bundle: true,
    platform: 'browser',
    mainFields: ['module', 'main'],
    format: 'iife',
    globalName: 'EasyPlayStandalone',
    target,
    minify: true,
    drop: ['debugger', 'console'],
    legalComments: 'none',
    define: {
      __TV_CLASSIC__: 'true',
      'import.meta.env.VITE_BYO_SOURCES': JSON.stringify(isByo ? '1' : '0')
    },
    plugins: [
      {
        name: 'tv-standalone-vendor-shim',
        setup(build) {
          build.onResolve({ filter: /^\.\/tv-vendor$/ }, () => ({
            path: 'tv-vendor-shim',
            namespace: 'tv-shim'
          }));
          if (isByo) {
            build.onResolve({ filter: /(?:^|\/)fallback-feeds(?:\.js)?$/ }, () => ({
              path: 'byo-empty-feeds',
              namespace: 'tv-byo-feeds'
            }));
            build.onLoad({ filter: /.*/, namespace: 'tv-byo-feeds' }, () => ({
              // Must declare every export of packages/core/src/fallback-feeds.ts, or the BYO bundle fails on
              // a missing name (v3.12.0 broke it this way). Keep in step with the stub in packages/ui/vite.config.ts.
              contents: [
                'export var EASYPLAY_INDEX_URL = "";',
                'export var EASYPLAY_SITES_URL = "";',
                'export var EASYPLAY_EVENTS_URL = "";',
                'export var EASYPLAY_DEEPLINKS_URL = "";',
                'export var EASYPLAY_COLLECTIONS_URL = "";',
                'export var EASYPLAY_FILM_SERIES_URL = "";',
                'export var EASYPLAY_LANGUAGES_BASE = "";',
                'export var EASYPLAY_BRANDS_BASE = "";',
                'export var INDEX_MIRRORS = [];',
                'export var DEEPLINK_MIRRORS = [];',
                'export var COLLECTION_MIRRORS = [];',
                'export var FILM_SERIES_MIRRORS = [];',
                'export var LANGUAGE_BASE_MIRRORS = [];',
                'export var BRAND_BASE_MIRRORS = [];',
                'export var BUNDLED_FALLBACK_INDEX = { name: "", sources: [] };',
                'export var BUNDLED_FALLBACK_DEEPLINKS = {};'
              ].join('\n'),
              loader: 'js'
            }));
          }
          build.onLoad({ filter: /.*/, namespace: 'tv-shim' }, () => ({
            contents: [
              'var partyPromise = null;',
              'export function loadPartyEngine() {',
              '  if (window.EasyPlayPartyEngine) return Promise.resolve(window.EasyPlayPartyEngine);',
              '  if (!partyPromise) {',
              '    partyPromise = new Promise(function (resolve, reject) {',
              '      var s = document.createElement("script");',
              '      s.src = "vendor/party-engine.js";',
              '      s.async = true;',
              '      s.onload = function () {',
              '        if (window.EasyPlayPartyEngine) resolve(window.EasyPlayPartyEngine);',
              '        else { partyPromise = null; reject(new Error("Missing EasyPlayPartyEngine")); }',
              '      };',
              '      s.onerror = function () { partyPromise = null; reject(new Error("Failed to load vendor/party-engine.js")); };',
              '      document.head.appendChild(s);',
              '    });',
              '  }',
              '  return partyPromise;',
              '}'
            ].join('\n'),
            loader: 'js'
          }));
        }
      }
    ],
    write: false,
    logLevel: 'silent'
  });

  // Cinema Player + Overlays + Menus + Engines: lazy classic script (window.EasyPlayTvPlayer)
  // Shares React/core/store/api host references registered on window.__EP_TV_HOST by index-tv.
  const TV_PLAYER_HOST_SUFFIXES = [
    ['/api', 'api'],
    ['/store', 'store'],
    ['/theme', 'theme'],
    ['/i18n', 'i18n'],
    ['/icons', 'icons'],
    ['/nav', 'nav'],
    ['/storage', 'storage'],
    ['/tv-native', 'tv-native'],
    ['/tv-vendor', 'tv-vendor'],
    ['/ux-helpers', 'ux-helpers'],
    ['/player-dsp', 'player-dsp'],
    ['/player/helpers', 'player/helpers'],
    ['/components/PlayerPills', 'components/PlayerPills']
  ];
  const tvPlayer = esbuild.build({
    entryPoints: [resolve(UI_DIR, 'src/player.tsx')],
    bundle: true,
    platform: 'browser',
    mainFields: ['module', 'main'],
    format: 'iife',
    globalName: 'EasyPlayTvPlayer',
    jsx: 'automatic',
    target,
    minify: true,
    drop: ['debugger', 'console'],
    legalComments: 'none',
    define: {
      __TV_CLASSIC__: 'true',
      'import.meta.env.VITE_BYO_SOURCES': JSON.stringify(isByo ? '1' : '0')
    },
    plugins: [
      {
        name: 'tv-player-host-bridge',
        setup(build) {
          build.onResolve({ filter: /^(?:react|react\/jsx-runtime|@easyplay\/core)$/ }, (args) => ({
            path: args.path,
            namespace: 'tv-player-host'
          }));
          build.onResolve({ filter: /^\./ }, (args) => {
            if (!args.importer) return null;
            const norm = resolve(dirname(args.importer), args.path).replace(/\\/g, '/').replace(/\.(?:tsx?|jsx?)$/, '');
            if (norm.endsWith('/packages/ui/src/player/native')) return { path: 'native', namespace: 'tv-player-stub' };
            if (norm.endsWith('/packages/ui/src/components/PartyCall')) return { path: 'party-call', namespace: 'tv-player-stub' };
            for (let i = 0; i < TV_PLAYER_HOST_SUFFIXES.length; i++) {
              const [suffix, key] = TV_PLAYER_HOST_SUFFIXES[i];
              if (norm.endsWith(`/packages/ui/src${suffix}`)) return { path: key, namespace: 'tv-player-host' };
            }
            return null;
          });
          build.onLoad({ filter: /.*/, namespace: 'tv-player-host' }, (args) => ({
            contents: `module.exports = window.__EP_TV_HOST[${JSON.stringify(args.path)}];`,
            loader: 'js'
          }));
          build.onLoad({ filter: /.*/, namespace: 'tv-player-stub' }, (args) => {
            if (args.path === 'native') {
              return {
                contents: [
                  'export function nativeZoomMode(z) { return z; }',
                  'export function runFullscreenToggle(opts) { return { handled: false, toggledAt: (opts && opts.lastToggleAt) || 0 }; }',
                  'export function attachNativePlayback() { return { started: null, handled: false }; }',
                  'export function stopNativeSession() {}',
                  'export function dispatchNativePlay() { return false; }',
                  'export function dispatchNativePause() { return false; }',
                  'export function dispatchNativeVolume() { return false; }',
                  'export function dispatchNativeSeek() { return false; }',
                  'export function dispatchNativeSpeed() { return false; }',
                  'export function dispatchNativeBrightness() {}',
                  'export function dispatchNativeZoom() {}',
                  'export function dispatchNativeQuality() { return false; }',
                  'export function createNativeEventHandler() { return function () {}; }'
                ].join('\n'),
                loader: 'js'
              };
            }
            return {
              contents: [
                'export function readPartyCamPrefs() { return { shape: "circle", sizePx: 124, mode: "float", corner: "tl" }; }',
                'export function writePartyCamPrefs(p) { return Object.assign({ shape: "circle", sizePx: 124, mode: "float", corner: "tl" }, p || {}); }',
                'export function usePartyCamPrefs() { return [readPartyCamPrefs(), function () {}]; }',
                'export function usePartyCall() { return null; }',
                'export function clearParkedCall() {}',
                'export function PartyCallGrid() { return null; }',
                'export function PartyCallTiles() { return null; }',
                'export function PartyCallDock() { return null; }',
                'export function PartyCallControls() { return null; }'
              ].join('\n'),
              loader: 'js'
            };
          });
        }
      }
    ],
    write: false,
    logLevel: 'silent'
  });

  const [partyOut, localesOut, standaloneOut, tvPlayerOut] = await Promise.all([
    Promise.all(vendorTasks).then(() => party),
    locales,
    standalone,
    tvPlayer
  ]);
  writeFileSync(resolve(vendorDir, 'party-engine.js'), partyOut.outputFiles[0].text, 'utf8');
  writeFileSync(resolve(vendorDir, 'i18n-locales.js'), localesOut.outputFiles[0].text, 'utf8');
  writeFileSync(resolve(vendorDir, 'standalone.js'), standaloneOut.outputFiles[0].text, 'utf8');
  writeFileSync(resolve(vendorDir, 'tv-player.js'), tvPlayerOut.outputFiles[0].text, 'utf8');
}
function normalizeLicense(pkg) {
  if (!pkg || typeof pkg !== 'object') return '';
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses)) {
    return pkg.licenses.map((l) => (typeof l === 'string' ? l : l?.type ?? '')).filter(Boolean).join(' OR ');
  }
  return '';
}

function resolveDepDir(dep, fromDir) {
  if (dep.startsWith('@easyplay/')) {
    const wsDir = resolve(ROOT, 'packages', dep.slice('@easyplay/'.length));
    return existsSync(join(wsDir, 'package.json')) ? wsDir : '';
  }
  const candidates = [
    resolve(fromDir, 'node_modules', dep),
    resolve(UI_DIR, 'node_modules', dep),
    resolve(ROOT, 'node_modules', dep)
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json'))) return dir;
  }
  return '';
}

/**
 * Recursively inspect direct AND transitive runtime dependencies of packages/ui
 * (including internal @easyplay/* workspace dependencies) and return any with
 * GPL / LGPL / AGPL licenses.
 */
export function findCopyleftDeps(entryDir = UI_DIR) {
  const bad = [];
  const rootPkgPath = join(entryDir, 'package.json');
  if (!existsSync(rootPkgPath)) return bad;

  const visited = new Set();
  const queue = [{ name: '@easyplay/ui', dir: entryDir, isRoot: true }];

  while (queue.length > 0) {
    const { name, dir, isRoot } = queue.shift();
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;

    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      continue;
    }

    if (!isRoot && !name.startsWith('@easyplay/')) {
      const lic = normalizeLicense(pkg);
      if (/\b(?:A?L?GPL)\b/i.test(lic)) {
        bad.push(`${name}${pkg.version ? `@${pkg.version}` : ''} (${lic})`);
      }
    }

    const nextDeps = Object.keys({
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {})
    });
    for (const dep of nextDeps) {
      const depDir = resolveDepDir(dep, dir);
      if (!depDir) continue;
      const key = `${dep}@${depDir}`;
      if (visited.has(key)) continue;
      visited.add(key);
      queue.push({ name: dep, dir: depDir, isRoot: false });
    }
  }

  return bad;
}
