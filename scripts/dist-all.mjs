/**
 * Rebuild every shipped artifact from the current tree, in dependency order, and check
 * that each one carries the bundle the UI just built. Every UI change invalidates all
 * artifacts, and a stale installer is invisible until someone installs it.
 *
 * Run: npm run dist:all
 * Needs, in this environment only: the real node.exe for electron-builder, JDK 17 and
 * the Android SDK for the APK (see packages/mobile/README.md).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const step = (name, command, args, cwd) => {
  console.log(`\n▸ ${name}`);
  // npm and gradlew are .cmd/.bat on Windows: execFileSync needs a shell to run those
  execFileSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /^(npm|npx|(\.[\\/])?gradlew)/i.test(command)
  });
};

const root = process.cwd();

// 1. Core + Server + UI in dependency order so desktop/TV/mobile share the exact same build
step('Core', 'npm', ['run', 'build', '-w', '@easyplay/core'], root);
step('Server', 'npm', ['run', 'build', '-w', '@easyplay/server'], root);
step('Native Rust accelerator (optional)', 'node', ['scripts/build-native.mjs', '--optional'], root);
step('UI', 'npm', ['run', 'build', '-w', '@easyplay/ui'], root);

const html = readFileSync(join(root, 'packages/ui/dist/index.html'), 'utf8');
const want = /assets\/index-[\w-]+\.js/.exec(html)?.[0] ?? '?';
console.log(`\nweb bundle to ship: ${want}`);

// 2. desktop installer for the current OS (fresh dir avoids cloud-sync locks)
const outDir = `dist-${Date.now()}`;
const desktopCfg =
  process.platform === 'darwin'
    ? { label: 'Desktop installer (macOS DMG)', args: ['--mac', 'dmg'], ext: '.dmg', copyName: '' }
    : process.platform === 'linux'
      ? { label: 'Desktop installer (Linux AppImage + deb)', args: ['--linux', 'AppImage', 'deb'], ext: '.AppImage', copyName: '' }
      : { label: 'Desktop installer (Windows NSIS)', args: ['--win', 'nsis'], ext: '.exe', copyName: 'EasyPlay-Setup.exe' };
step(
  desktopCfg.label,
  process.env.ELECTRON_BUILDER_NODE ?? process.execPath,
  [join(root, 'node_modules/electron-builder/cli.js'), ...desktopCfg.args, '--publish', 'never', `--config.directories.output=${outDir}`],
  join(root, 'packages/desktop')
);

// 3. TV packages (classic file:// ES2017 IIFE bundles in packages/ui/dist-tv & dist-tv-byo)
step('Tizen Standard .wgt', 'npm', ['run', 'build:tizen'], root);
step('Tizen BYO .wgt', 'node', ['scripts/build-tizen.mjs', '--byo'], root);
step('webOS package', 'npm', ['run', 'build:webos'], root);

// 4. Android APK. `cap sync` hangs in some environments, so copy the built UI into the
// project directly (excluding any mirrored *.apk) before invoking Gradle.
step(
  'Android assets',
  'node',
  [
    '-e',
    [
      "const {cpSync, rmSync, mkdirSync} = require('node:fs');",
      "const dst = 'android/app/src/main/assets/public';",
      'rmSync(dst, {recursive:true, force:true}); mkdirSync(dst, {recursive:true});',
      "cpSync('../ui/dist', dst, {recursive:true, filter: (src) => !src.toLowerCase().endsWith('.apk')});",
      "console.log('web assets copied');"
    ].join('')
  ],
  join(root, 'packages/mobile')
);
step(
  'Android APK',
  process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew',
  ['assembleDebug', '--no-daemon'],
  join(root, 'packages/mobile/android')
);

// 5. verify: desktop carries the web bundle and TV packages carry the classic TV bundles
const check = (label, filePath, expected, read) => {
  if (!existsSync(filePath)) {
    console.log(`✖ ${label}: missing (${filePath})`);
    process.exitCode = 1;
    return;
  }
  const found = read();
  const ok = Boolean(expected) && found === expected;
  console.log(`${ok ? '✔' : '✖'} ${label}: ${found || 'no bundle'}`);
  if (!ok) process.exitCode = 1;
};

const tvHtml = existsSync(join(root, 'packages/ui/dist-tv/index.html'))
  ? readFileSync(join(root, 'packages/ui/dist-tv/index.html'), 'utf8')
  : '';
const wantTv = /assets\/index-tv-[\w-]+\.js/.exec(tvHtml)?.[0] ?? '';

const tvByoHtml = existsSync(join(root, 'packages/ui/dist-tv-byo/index.html'))
  ? readFileSync(join(root, 'packages/ui/dist-tv-byo/index.html'), 'utf8')
  : '';
const wantTvByo = /assets\/index-tv-[\w-]+\.js/.exec(tvByoHtml)?.[0] ?? '';

check('EasyPlay.wgt', 'EasyPlay.tizen/index.html', wantTv, () =>
  /assets\/index-tv-[\w-]+\.js/.exec(readFileSync('EasyPlay.tizen/index.html', 'utf8'))?.[0] ?? ''
);
check('EasyPlay-BYO.wgt', 'EasyPlay-BYO.tizen/index.html', wantTvByo, () =>
  /assets\/index-tv-[\w-]+\.js/.exec(readFileSync('EasyPlay-BYO.tizen/index.html', 'utf8'))?.[0] ?? ''
);
check('easyplay-webos', 'easyplay-webos/index.html', wantTv, () =>
  /assets\/index-tv-[\w-]+\.js/.exec(readFileSync('easyplay-webos/index.html', 'utf8'))?.[0] ?? ''
);

const desktopUiCandidates =
  process.platform === 'darwin'
    ? [
        join('packages/desktop', outDir, 'mac-arm64/easyPLAY.app/Contents/Resources/ui/index.html'),
        join('packages/desktop', outDir, 'mac/easyPLAY.app/Contents/Resources/ui/index.html')
      ]
    : process.platform === 'linux'
      ? [
          join('packages/desktop', outDir, 'linux-unpacked/resources/ui/index.html'),
          join('packages/desktop', outDir, 'linux-arm64-unpacked/resources/ui/index.html')
        ]
      : [join('packages/desktop', outDir, 'win-unpacked/resources/ui/index.html')];
const desktopUiPath = desktopUiCandidates.find((p) => existsSync(p)) ?? desktopUiCandidates[0];
check(`desktop ${outDir}`, desktopUiPath, want, () =>
  /assets\/index-[\w-]+\.js/.exec(readFileSync(desktopUiPath, 'utf8'))?.[0] ?? ''
);

const apkCandidates = [
  join(tmpdir(), 'easyplay-android-build', '_app', 'outputs', 'apk', 'debug', 'app-debug.apk'),
  join(root, 'packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk')
];
const apk = apkCandidates.find((p) => existsSync(p));
if (apk) {
  copyFileSync(apk, join(root, 'EasyPlay.apk'));
  console.log(`✔ Android APK: copied to EasyPlay.apk (${(statSync(apk).size / 1024 / 1024).toFixed(1)} MB)`);
} else {
  console.error(`✖ Android APK missing (checked: ${apkCandidates.join(', ')}) — see packages/mobile/README.md`);
  process.exitCode = 1;
}

// copy convenience installer out of the build dir on Windows (or report built file on macOS/Linux)
const installer = readdirSync(join('packages/desktop', outDir)).find((f) => f.endsWith(desktopCfg.ext));
if (installer) {
  if (desktopCfg.copyName) {
    copyFileSync(join('packages/desktop', outDir, installer), join(root, desktopCfg.copyName));
    console.log(`✔ installer: copied to ${desktopCfg.copyName}`);
  } else {
    console.log(`✔ installer: packages/desktop/${outDir}/${installer}`);
  }
}

// 6. Strict verification: every TV package (Standard, BYO, webOS) must exist and pass all checks.
step('TV packages are shippable (strict)', 'node', ['scripts/verify-tv.mjs', '--strict'], root);

if (process.exitCode) {
  console.error('\nOne or more artifact checks failed.');
} else {
  console.log('\nartifacts built');
}
