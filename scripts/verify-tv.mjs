/**
 * Are the TV packages actually shippable?
 *
 * `build:tizen` and `build:webos` copy the UI next to a manifest and call it done.
 * That is not enough to install: a Samsung package is refused if its package name is
 * over 10 characters, a webOS package is refused if appinfo.json names a file that
 * is not in the folder, and both are useless if the manifest points at a bundle the
 * UI no longer emits. None of that is visible until someone tries to install it on a
 * TV, which is the one place this repo cannot test.
 *
 * This script checks the packages that were built, so CI (and `npm run dist:all`)
 * fails here instead of on a TV.
 *
 * Run: node scripts/verify-tv.mjs [--strict]   (npm run verify:tv)
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findCopyleftDeps, hasBareAsyncAwait } from './tv-common.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const strict = process.argv.includes('--strict') || process.env.VERIFY_TV_STRICT === '1';
const problems = [];
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  if (!ok) problems.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const exists = (p) => existsSync(join(ROOT, p));

const PUBLIC_TIZEN_PRIVILEGES = new Set([
  'http://tizen.org/privilege/internet',
  'http://tizen.org/privilege/network.get',
  'http://tizen.org/privilege/volume.set',
  'http://tizen.org/privilege/display',
  'http://tizen.org/privilege/tv.inputdevice',
  'http://developer.samsung.com/privilege/productinfo'
]);

const ES2018_RUNTIME_CHECKS = [
  ['.matchAll(', /\.matchAll\s*\(/],
  ['.flatMap(', /\.flatMap\s*\(/],
  ['.replaceAll(', /\.replaceAll\s*\(/],
  // `...at()` is a spread call of a minified identifier, not Array.prototype.at.
  ['.at(', /(?<!\.)\.at\s*\(/],
  ['Object.fromEntries', /\bObject\.fromEntries\b/],
  ['Object.hasOwn', /\bObject\.hasOwn\b/],
  ['Promise.allSettled', /\bPromise\.allSettled\b/],
  ['structuredClone(', /\bstructuredClone\s*\(/],
  ['.trimStart(', /\.trimStart\s*\(/],
  ['ES2018 \\p{ regex escapes', /\\p\{/]
];

function hasGroupedFocusVisible(cssText) {
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{};@]+)\{/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const sel = m[1];
    if (/\[data-nav\][^,{]*:focus(?![-\w])/.test(sel) && /:focus-visible\b/.test(sel)) {
      return true;
    }
  }
  return false;
}

function findCopyleftUiDeps() {
  return findCopyleftDeps();
}

/** The classic TV bundle index.html actually loads, which every TV package must carry. */
const TV_INDEX_PATH = 'packages/ui/dist-tv/index.html';
const hasTvDist = exists(TV_INDEX_PATH);
const uiIndex = hasTvDist ? read(TV_INDEX_PATH) : '';
const bundle = /assets\/index-tv-[\w-]+\.js/.exec(uiIndex)?.[0];
const css = /assets\/(?:index|style)-[\w-]+\.css/.exec(uiIndex)?.[0];

function verifyTvHtmlAndAssets(prefix, dir, opts = {}) {
  const distIndexPath = opts.distIndexPath ?? TV_INDEX_PATH;
  const distBuilt = exists(distIndexPath);
  const distIndex = distBuilt ? read(distIndexPath) : '';
  const expectedBundle = /assets\/index-tv-[\w-]+\.js/.exec(distIndex)?.[0];
  const expectedCss = /assets\/(?:index|style)-[\w-]+\.css/.exec(distIndex)?.[0];

  check(`${prefix}: ${distIndexPath} was built`, distBuilt, distIndexPath);
  check(`${prefix}: index.html is present`, exists(`${dir}/index.html`));
  const pkgIndex = exists(`${dir}/index.html`) ? read(`${dir}/index.html`) : '';
  check(`${prefix}: index.html has no type="module" (file:// compat)`, !/type\s*=\s*["']?module\b/i.test(pkgIndex));
  check(`${prefix}: index.html has no crossorigin attributes (file:// CORS-free)`, !/\bcrossorigin\b/i.test(pkgIndex));
  check(`${prefix}: index.html has no modulepreload links`, !/\bmodulepreload\b/i.test(pkgIndex));
  check(
    `${prefix}: index.html loads the current classic TV bundle (${expectedBundle ?? 'missing'})`,
    Boolean(expectedBundle) &&
      pkgIndex.includes(expectedBundle) &&
      /<script\b[^>]*\bdefer\b[^>]*\bsrc=["']\.\/assets\/index-tv-[\w-]+\.js["']/i.test(pkgIndex)
  );
  let jsContent = '';
  if (expectedBundle) {
    check(`${prefix}: carries the current TV bundle (${expectedBundle})`, exists(`${dir}/${expectedBundle}`));
    if (exists(`${dir}/${expectedBundle}`)) {
      jsContent = read(`${dir}/${expectedBundle}`);
      const jsKB = Math.round(Buffer.byteLength(jsContent, 'utf8') / 1024);
      check(`${prefix}: TV cold-boot JS bundle is under 800 KB (lazy vendors split out)`, jsKB < 800, `${jsKB} KB`);
      for (const [label, re] of ES2018_RUNTIME_CHECKS) {
        check(`${prefix}: TV JS bundle has zero ${label} (ES2017 / Tizen 5.0 compat)`, !re.test(jsContent));
      }
    }
  }
  const TV_VENDORS = ['vendor/hls.min.js', 'vendor/dash.all.min.js', 'vendor/mpegts.js', 'vendor/party-engine.js', 'vendor/standalone.js', 'vendor/i18n-locales.js', 'vendor/tv-player.js'];
  const VENDOR_ES2018_RE = /\?\.(?!\d)|\?\?|\bcatch\s*\{|\\p\{|\(\?<[=!a-zA-Z_$]/;
  for (const v of TV_VENDORS) {
    const hasV = exists(`${dir}/${v}`);
    check(`${prefix}: carries lazy playback vendor (${v})`, hasV);
    if (hasV) {
      const vCode = read(`${dir}/${v}`);
      let parseOk = true;
      let parseErr = '';
      try {
        new Function(vCode);
      } catch (err) {
        parseOk = false;
        parseErr = err.message;
      }
      const failedRuntimeCheck = ES2018_RUNTIME_CHECKS.find(([, re]) => re.test(vCode));
      check(
        `${prefix}: ${v} is valid ES2017/Chrome 53-63 JS`,
        parseOk && !VENDOR_ES2018_RE.test(vCode) && !failedRuntimeCheck,
        !parseOk ? parseErr : failedRuntimeCheck ? `contains ${failedRuntimeCheck[0]}` : `${Math.round(Buffer.byteLength(vCode, 'utf8') / 1024)} KB`
      );
    }
  }
  check(`${prefix}: stylesheet is referenced by index.html`, Boolean(expectedCss), expectedCss ?? 'missing');
  if (expectedCss) {
    check(`${prefix}: carries the current stylesheet (${expectedCss})`, exists(`${dir}/${expectedCss}`));
    if (exists(`${dir}/${expectedCss}`)) {
      const cssContent = read(`${dir}/${expectedCss}`);
      check(`${prefix}: stylesheet avoids CSS inset shorthand (Tizen 5-6 / webOS 4-6 compat)`, !/(?:^|[{;])\s*inset\s*:/.test(cssContent));
      check(`${prefix}: stylesheet has zero 8-digit #rrggbbaa hex colors (webOS 4 / Chrome 53 compat)`, !/#[0-9a-fA-F]{8}\b/.test(cssContent));
      check(`${prefix}: stylesheet never groups [data-nav]:focus with :focus-visible`, !hasGroupedFocusVisible(cssContent));
    }
  }
  const rootEntries = readdirSync(join(ROOT, dir));
  check(`${prefix}: no APK leaked into package`, !rootEntries.some((f) => f.endsWith('.apk')));
  if (opts.unusedAssets) {
    const leaked = opts.unusedAssets.filter((f) => rootEntries.includes(f));
    check(`${prefix}: unused icons/assets stripped`, leaked.length === 0, leaked.join(', '));
  }
  return { expectedBundle, jsContent, pkgIndex };
}

function verifyTizenPackage({ prefix, dir, wgt, distIndexPath, assertByo = false }) {
  const cfgPath = exists(`${dir}/config.xml`) ? `${dir}/config.xml` : null;
  check(`${prefix}: package folder exists`, Boolean(cfgPath), dir);
  let pkgBundle = bundle;
  if (cfgPath) {
    const cfg = read(cfgPath);

    // the id rules a Samsung TV enforces at install time
    const app = /<tizen:application\s+id="([^"]+)"\s+package="([^"]+)"/.exec(cfg);
    check(`${prefix}: <tizen:application> is declared`, Boolean(app));
    if (app) {
      const [, appId, pkg] = app;
      check(`${prefix}: package name is exactly 10 alphanumeric characters`, /^[0-9a-zA-Z]{10}$/.test(pkg), `"${pkg}" (${pkg.length})`);
      check(`${prefix}: app id starts with the package name`, appId.startsWith(`${pkg}.`), `"${appId}" vs "${pkg}"`);
      check(`${prefix}: app id has no spaces`, !/\s/.test(appId), appId);
    }

    const version = /<widget\b[^>]*\bversion="([^"]+)"/.exec(cfg)?.[1];
    const rootVersion = JSON.parse(read('package.json')).version;
    check(`${prefix}: version matches package.json`, version === rootVersion, `${version} vs ${rootVersion}`);

    const required = /required_version="([\d.]+)"/.exec(cfg)?.[1];
    check(`${prefix}: required_version is set`, Boolean(required), required ?? 'missing');

    check(`${prefix}: profile is tv`, /<tizen:profile\s+name="tv"/.test(cfg));
    check(
      `${prefix}: access allows wildcard with subdomains="true"`,
      /<access\b[^>]*origin="\*".*subdomains="true"|<access\b[^>]*subdomains="true".*origin="\*"/.test(cfg)
    );
    check(`${prefix}: hwkey-event="enable" is set`, /<tizen:setting\b[^>]*hwkey-event="enable"/.test(cfg));
    const cspMatch = /<tizen:content-security-policy>([\s\S]*?)<\/tizen:content-security-policy>/.exec(cfg);
    check(
      `${prefix}: valid <tizen:content-security-policy> with ws: declared`,
      Boolean(cspMatch) && /\bws:/i.test(cspMatch[1]) && !/<tizen:csp\b/i.test(cfg)
    );
    check(`${prefix}: internet privilege declared`, /privilege\/internet/.test(cfg));
    check(`${prefix}: tv.inputdevice privilege declared`, /privilege\/tv\.inputdevice/.test(cfg));
    check(`${prefix}: display privilege declared`, /privilege\/display/.test(cfg));
    check(`${prefix}: volume.set privilege declared`, /privilege\/volume\.set/.test(cfg));
    check(`${prefix}: productinfo privilege declared`, /privilege\/productinfo/.test(cfg));
    const declaredPrivs = [...cfg.matchAll(/<tizen:privilege\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
    const disallowedPrivs = declaredPrivs.filter((p) => !PUBLIC_TIZEN_PRIVILEGES.has(p));
    check(`${prefix}: declares public privileges only (no partner/restricted privileges)`, disallowedPrivs.length === 0, disallowedPrivs.join(', '));
    check(`${prefix}: MSE metadata enabled`, /use\.mse"[^>]*value="true"/.test(cfg));
    check(`${prefix}: prelaunch.support metadata enabled`, /prelaunch\.support"[^>]*value="true"/.test(cfg));

    // every file the config names must be in the package
    const named = [...cfg.matchAll(/(?:icon|src)="([^"]+)"/g)].map((m) => m[1]);
    for (const f of named) {
      if (f.startsWith('http') || f.includes('://')) continue;
      check(`${prefix}: config references ${f}`, exists(`${dir}/${f}`));
    }

    // the UI the package carries must be the classic TV bundle that was just built
    const res = verifyTvHtmlAndAssets(prefix, dir, {
      distIndexPath,
      unusedAssets: ['icon-192.png', 'icon-256.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'icon-130.png', 'logo.svg', 'favicon.svg']
    });
    pkgBundle = res.expectedBundle;
    check(
      `${prefix}: index.html loads $WEBAPIS/webapis/webapis.js`,
      /<script\b[^>]*\bsrc=["']\$WEBAPIS\/webapis\/webapis\.js["']/i.test(res.pkgIndex)
    );

    if (assertByo && res.jsContent) {
      const byoStandalone = exists(`${dir}/vendor/standalone.js`) ? read(`${dir}/vendor/standalone.js`) : '';
      const byoSurface = `${res.pkgIndex}\n${res.jsContent}\n${byoStandalone}`;
      const forbiddenPatterns = [
        ['raw.githubusercontent.com reference', /raw\.githubusercontent\.com/i],
        ['baby-beamup.club reference', /baby-beamup\.club/i],
        ['tmdb.elfhosted.com reference', /tmdb\.elfhosted\.com/i],
        ['tenor.com reference', /tenor\.com/i],
        ['non-Tizen mjyoke1111/EasyPlay URL', /mjyoke1111\/EasyPlay(?!-Tizen)/i],
        ['AnantPlay brand reference', /anantplay/i],
        ['FMHY preset feed reference', /\bfmhy\b/i],
        ['opensubtitles-v3.strem.io reference', /opensubtitles-v3\.strem\.io/i],
        ['bundled fallback deeplink table', /cinejoy\.pk|rivestream\.app|vidplay\.to/i]
      ];
      for (const [label, re] of forbiddenPatterns) {
        check(`${prefix}: zero ${label} in BYO HTML/JS`, !re.test(byoSurface));
      }
      check(`${prefix}: BYO config.xml has no non-Tizen EasyPlay repo URL`, !/mjyoke1111\/EasyPlay(?!-Tizen)/i.test(cfg));
      check(`${prefix}: BYO config.xml has no "site extraction" wording`, !/site extraction/i.test(cfg));
      check(`${prefix}: BYO config.xml has BYO <shortdescription>`, /<shortdescription>[^<]*Bring-your-own-sources/i.test(cfg) && !/Any streaming site/i.test(cfg));
      const copyleftDeps = findCopyleftUiDeps();
      check(`${prefix}: zero GPL/LGPL/AGPL runtime dependencies in BYO package`, copyleftDeps.length === 0, copyleftDeps.join(', '));
    }
  }

  check(`${prefix}: ${wgt} archive exists`, exists(wgt), wgt);
  if (exists(wgt)) {
    const size = statSync(join(ROOT, wgt)).size;
    check(`${prefix}: ${wgt} is a zip with content`, size > 200 * 1024, `${Math.round(size / 1024)} KB`);
    try {
      const list = execFileSync('unzip', ['-l', join(ROOT, wgt)], { encoding: 'utf8' });
      check(`${prefix}: .wgt contains config.xml`, /\bconfig\.xml/.test(list));
      check(`${prefix}: .wgt contains index.html`, /\bindex\.html/.test(list));
      check(`${prefix}: .wgt contains icon-117.png`, /\bicon-117\.png/.test(list));
      check(`${prefix}: .wgt leaks no APK/PWA files`, !/\.(?:apk|webmanifest)\b|\bsw\.js\b/i.test(list));
      if (pkgBundle) check(`${prefix}: .wgt contains ${pkgBundle}`, list.includes(pkgBundle));
      for (const v of ['vendor/hls.min.js', 'vendor/dash.all.min.js', 'vendor/mpegts.js', 'vendor/party-engine.js', 'vendor/standalone.js', 'vendor/i18n-locales.js', 'vendor/tv-player.js']) {
        check(`${prefix}: .wgt contains ${v}`, list.includes(v));
      }
      const wgtHtml = execFileSync('unzip', ['-p', join(ROOT, wgt), 'index.html'], { encoding: 'utf8' });
      check(
        `${prefix}: .wgt index.html includes $WEBAPIS/webapis/webapis.js`,
        /<script\b[^>]*\bsrc=["']\$WEBAPIS\/webapis\/webapis\.js["']/i.test(wgtHtml)
      );
    } catch {
      check(`${prefix}: .wgt can be listed`, false, 'unzip failed');
    }
  }
}

/* ---------------------------------------------------------------- Tizen */

const TIZEN_DIR = 'EasyPlay.tizen';
const WGT = 'EasyPlay.wgt';

if (exists(TIZEN_DIR) || exists(WGT)) {
  verifyTizenPackage({ prefix: 'tizen', dir: TIZEN_DIR, wgt: WGT, distIndexPath: TV_INDEX_PATH });
} else if (strict) {
  check('tizen: package built', false, 'missing (--strict requires npm run build:tizen)');
} else {
  checks.push({ name: 'tizen: package built', ok: true, detail: 'skipped (run npm run build:tizen)' });
}

/* ----------------------------------------------------- Tizen BYO (Apps2Samsung) */

const TIZEN_BYO_DIR = 'EasyPlay-BYO.tizen';
const WGT_BYO = 'EasyPlay-BYO.wgt';
const TV_BYO_INDEX_PATH = 'packages/ui/dist-tv-byo/index.html';

if (exists(TIZEN_BYO_DIR) || exists(WGT_BYO)) {
  verifyTizenPackage({
    prefix: 'tizen-byo',
    dir: TIZEN_BYO_DIR,
    wgt: WGT_BYO,
    distIndexPath: TV_BYO_INDEX_PATH,
    assertByo: true
  });
} else if (strict) {
  check('tizen-byo: package built', false, 'missing (--strict requires node scripts/build-tizen.mjs --byo)');
} else {
  checks.push({ name: 'tizen-byo: package built', ok: true, detail: 'skipped (run node scripts/build-tizen.mjs --byo)' });
}

/* ---------------------------------------------------------------- webOS */

const WEBOS_DIR = 'easyplay-webos';

if (exists(WEBOS_DIR)) {
  const infoPath = `${WEBOS_DIR}/appinfo.json`;
  check('webos: appinfo.json is present', exists(infoPath));
  if (exists(infoPath)) {
    let info;
    try {
      info = JSON.parse(read(infoPath));
      check('webos: appinfo.json is valid JSON', true);
    } catch (err) {
      check('webos: appinfo.json is valid JSON', false, err.message);
      info = null;
    }
    if (info) {
      check('webos: id is set', Boolean(info.id), info.id ?? 'missing');
      check('webos: type is web', info.type === 'web', String(info.type));
      check('webos: main is set', Boolean(info.main), info.main ?? 'missing');
      check('webos: disableBackHistoryAPI is enabled', info.disableBackHistoryAPI === true);
      check('webos: handlesRelaunch is enabled', info.handlesRelaunch === true);
      check('webos: supportJoystick is enabled', info.supportJoystick === true);
      check(
        'webos: resolution is 1920x1080 or 3840x2160 (without redundant resolutions array)',
        (info.resolution === '1920x1080' || info.resolution === '3840x2160') && !('resolutions' in info),
        String(info.resolution ?? 'missing')
      );
      const rootVersion = JSON.parse(read('package.json')).version;
      check('webos: version matches package.json', info.version === rootVersion, `${info.version} vs ${rootVersion}`);

      // ares-package refuses a package whose appinfo names a file that is not there
      for (const key of ['icon', 'largeIcon', 'splashBackground']) {
        const f = info[key];
        if (!f) continue;
        check(`webos: ${key} "${f}" is in the package`, exists(`${WEBOS_DIR}/${f}`));
      }

      const webosRes = verifyTvHtmlAndAssets('webos', WEBOS_DIR, {
        unusedAssets: ['icon-192.png', 'icon-256.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'icon-117.png', 'logo.svg', 'favicon.svg']
      });
      if (webosRes.jsContent) {
        check('webos: TV JS bundle has zero bare async/await syntax (webOS 4.x / Chrome 53 compat)', !hasBareAsyncAwait(webosRes.jsContent));
      }
      if (exists(`${WEBOS_DIR}/vendor/standalone.js`)) {
        check('webos: vendor/standalone.js has zero bare async/await syntax (webOS 4.x / Chrome 53 compat)', !hasBareAsyncAwait(read(`${WEBOS_DIR}/vendor/standalone.js`)));
      }
      if (exists(`${WEBOS_DIR}/vendor/party-engine.js`)) {
        check('webos: vendor/party-engine.js has zero bare async/await syntax (webOS 4.x / Chrome 53 compat)', !hasBareAsyncAwait(read(`${WEBOS_DIR}/vendor/party-engine.js`)));
      }
      if (exists(`${WEBOS_DIR}/vendor/tv-player.js`)) {
        check('webos: vendor/tv-player.js has zero bare async/await syntax (webOS 4.x / Chrome 53 compat)', !hasBareAsyncAwait(read(`${WEBOS_DIR}/vendor/tv-player.js`)));
      }
      if (exists(`${WEBOS_DIR}/vendor/i18n-locales.js`)) {
        check('webos: vendor/i18n-locales.js has zero bare async/await syntax (webOS 4.x / Chrome 53 compat)', !hasBareAsyncAwait(read(`${WEBOS_DIR}/vendor/i18n-locales.js`)));
      }
      const hasBridge = exists(`${WEBOS_DIR}/vendor/webos-bridge.js`) || exists(`${WEBOS_DIR}/vendor/webOSTV.js`);
      check('webos: carries webOS native bridge (vendor/webos-bridge.js or vendor/webOSTV.js)', hasBridge);
      check(
        'webos: index.html loads webOS native bridge script',
        /vendor\/(?:webos-bridge|webOSTV)\.js/i.test(webosRes.pkgIndex)
      );
      if (exists(`${WEBOS_DIR}/vendor/webos-bridge.js`)) {
        const bCode = read(`${WEBOS_DIR}/vendor/webos-bridge.js`);
        let bOk = true;
        let bErr = '';
        try { new Function(bCode); } catch (err) { bOk = false; bErr = err.message; }
        check(
          'webos: vendor/webos-bridge.js is valid ES5/Chrome 53+ JS',
          bOk && !/\?\.(?!\d)|\?\?|\bcatch\s*\{|\bconst\s+|\blet\s+|=>/.test(bCode),
          bOk ? `${Math.max(1, Math.round(Buffer.byteLength(bCode, 'utf8') / 1024))} KB` : bErr
        );
      }
    }
  }
} else if (strict) {
  check('webos: package built', false, 'missing (--strict requires npm run build:webos)');
} else {
  checks.push({ name: 'webos: package built', ok: true, detail: 'skipped (run npm run build:webos)' });
}

/* ------------------------------------------------------- Android / TV APK */

const MANIFEST = 'packages/mobile/android/app/src/main/AndroidManifest.xml';
if (exists(MANIFEST)) {
  const m = read(MANIFEST);
  check('android: leanback launcher category is declared', /LEANBACK_LAUNCHER/.test(m));
  check('android: a TV banner is declared', /android:banner=/.test(m));
  check('android: touchscreen is not required', /hardware\.touchscreen"\s+android:required="false"/.test(m));
  check('android: leanback feature is declared', /software\.leanback/.test(m));
  check('android: internet permission', /android\.permission\.INTERNET/.test(m));
  const netSecMatch = /networkSecurityConfig="@xml\/([\w]+)"/.exec(m);
  const hasNetSecXml = Boolean(netSecMatch && exists(`packages/mobile/android/app/src/main/res/xml/${netSecMatch[1]}.xml`));
  check(
    'android: LAN network security config or cleartext LAN traffic configured',
    hasNetSecXml || /usesCleartextTraffic="true"/.test(m),
    hasNetSecXml ? `@xml/${netSecMatch[1]}` : undefined
  );
  check('android: hardware acceleration enabled', /hardwareAccelerated="true"/.test(m));
  check('android: network state permission declared', /ACCESS_NETWORK_STATE/.test(m));
  check('android: picture-in-picture supported', /supportsPictureInPicture="true"/.test(m));

  const mainJavaPath = 'packages/mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java';
  if (exists(mainJavaPath)) {
    const mj = read(mainJavaPath);
    check(
      'android: MainActivity enables autoplay, TV remote keys, and native bridge',
      /setMediaPlaybackRequiresUserGesture\(false\)/.test(mj) &&
        /onBackPressed/.test(mj) &&
        /dispatchKeyEvent/.test(mj) &&
        /KEYCODE_MENU/.test(mj) &&
        /KEYCODE_MEDIA_NEXT/.test(mj) &&
        /EasyPlayNative/.test(mj)
    );
  }

  const banner = /android:banner="@drawable\/([\w]+)"/.exec(m)?.[1];
  if (banner) {
    const dirs = readdirSync(join(ROOT, 'packages/mobile/android/app/src/main/res')).filter((d) => d.startsWith('drawable-'));
    const found = dirs.filter((d) => exists(`packages/mobile/android/app/src/main/res/${d}/${banner}.png`));
    check(`android: TV banner @drawable/${banner} exists at one or more densities`, found.length > 0, found.join(', ') || 'not found');
  }
  const androidPublic = 'packages/mobile/android/app/src/main/assets/public';
  if (exists(androidPublic)) {
    check('android: no APK leaked into Capacitor web assets', !readdirSync(join(ROOT, androidPublic)).some((f) => f.endsWith('.apk')));
  }
}

/* ------------------------------------------------------- iOS Capacitor */

const IOS_PLIST = 'packages/mobile/ios/App/App/Info.plist';
if (exists(IOS_PLIST)) {
  const plist = read(IOS_PLIST);
  const rootVersion = JSON.parse(read('package.json')).version;
  check('ios: ATS allows LAN server connections', /NSAppTransportSecurity/.test(plist) && (/NSAllowsArbitraryLoads/.test(plist) || /NSAllowsLocalNetworking/.test(plist)));
  check('ios: local network usage permission declared', /NSLocalNetworkUsageDescription/.test(plist));
  check('ios: background audio playback mode declared', /UIBackgroundModes/.test(plist) && /<string>audio<\/string>/.test(plist));
  const appDelPath = 'packages/mobile/ios/App/App/AppDelegate.swift';
  if (exists(appDelPath)) {
    const swift = read(appDelPath);
    check('ios: AppDelegate configures AVAudioSession playback', /AVAudioSession/.test(swift) && /\.playback/.test(swift));
  }
  const pbxPath = 'packages/mobile/ios/App/App.xcodeproj/project.pbxproj';
  if (exists(pbxPath)) {
    const mv = [...read(pbxPath).matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)].map((x) => x[1].trim());
    check('ios: Xcode MARKETING_VERSION matches package.json', mv.length > 0 && mv.every((v) => v === rootVersion), mv.join(', '));
  }
  const capCfgPath = 'packages/mobile/capacitor.config.ts';
  if (exists(capCfgPath)) {
    check('ios: capacitor.config.ts declares ios settings', /\bios:\s*\{/.test(read(capCfgPath)));
  }
}

/* ------------------------------------------------------- UI TV Source Safety */

function collectSourceFiles(relDir) {
  const out = [];
  const abs = join(ROOT, relDir);
  if (!existsSync(abs)) return out;
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${ent.name}`;
    if (ent.isDirectory()) out.push(...collectSourceFiles(rel));
    else if (/\.(?:ts|tsx)$/.test(ent.name)) out.push(rel);
  }
  return out;
}

const uiSrcFiles = collectSourceFiles('packages/ui/src');
const urlParamsObjectFiles = uiSrcFiles.filter((f) => /new\s+URLSearchParams\s*\(\s*\{/.test(read(f)));
check(
  'ui-src: zero plain-object new URLSearchParams({ ... }) calls (Chrome 53 / Tizen 4-5 compat)',
  urlParamsObjectFiles.length === 0,
  urlParamsObjectFiles.join(', ')
);

/* ---------------------------------------------------------------- report */

for (const c of checks) {
  if (
    c.detail === 'skipped (run npm run build:tizen)' ||
    c.detail === 'skipped (run node scripts/build-tizen.mjs --byo)' ||
    c.detail === 'skipped (run npm run build:webos)'
  ) {
    console.log(`· ${c.name}`);
    continue;
  }
  console.log(`${c.ok ? '✔' : '✖'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
}

if (problems.length) {
  console.error(`\n${problems.length} TV package problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('\nTV packages are shippable.');
