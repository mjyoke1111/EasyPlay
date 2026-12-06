/**
 * Build the optional Rust N-API accelerator for @easyplay/server and place the
 * resulting binary at packages/server/dist/native/easyplay-native.<platform>-<arch>.node.
 *
 * Usage:
 *   node scripts/build-native.mjs                          # host platform/arch
 *   node scripts/build-native.mjs --target x86_64-apple-darwin
 *   node scripts/build-native.mjs --optional               # exit 0 if cargo is missing
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = join(root, 'packages/server/native');
const outDir = join(root, 'packages/server/dist/native');

const TARGET_MAP = {
  'x86_64-pc-windows-msvc': { platform: 'win32', arch: 'x64', lib: 'easyplay_native.dll' },
  'x86_64-pc-windows-gnu': { platform: 'win32', arch: 'x64', lib: 'easyplay_native.dll' },
  'aarch64-pc-windows-msvc': { platform: 'win32', arch: 'arm64', lib: 'easyplay_native.dll' },
  'x86_64-apple-darwin': { platform: 'darwin', arch: 'x64', lib: 'libeasyplay_native.dylib' },
  'aarch64-apple-darwin': { platform: 'darwin', arch: 'arm64', lib: 'libeasyplay_native.dylib' },
  'x86_64-unknown-linux-gnu': { platform: 'linux', arch: 'x64', lib: 'libeasyplay_native.so' },
  'aarch64-unknown-linux-gnu': { platform: 'linux', arch: 'arm64', lib: 'libeasyplay_native.so' },
  'x86_64-unknown-linux-musl': { platform: 'linux', arch: 'x64', lib: 'libeasyplay_native.so' },
  'aarch64-unknown-linux-musl': { platform: 'linux', arch: 'arm64', lib: 'libeasyplay_native.so' }
};

const args = process.argv.slice(2);
let target = '';
let optional = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--optional') optional = true;
  else if (args[i] === '--target' && args[i + 1]) target = args[++i];
  else if (args[i].startsWith('--target=')) target = args[i].slice('--target='.length);
}

const cargoCheck = spawnSync('cargo', ['--version'], { encoding: 'utf8' });
if (cargoCheck.status !== 0) {
  if (optional) {
    console.log('build-native: cargo not found, skipping optional Rust accelerator (pure JS fallback active)');
    process.exit(0);
  }
  console.error('build-native: cargo is required to build packages/server/native');
  process.exit(1);
}

let platform = process.platform;
let arch = process.arch;
let libName =
  platform === 'win32'
    ? 'easyplay_native.dll'
    : platform === 'darwin'
      ? 'libeasyplay_native.dylib'
      : 'libeasyplay_native.so';

if (target) {
  const mapped = TARGET_MAP[target];
  if (!mapped) {
    console.error(`build-native: unsupported --target "${target}"`);
    process.exit(1);
  }
  ({ platform, arch, lib: libName } = mapped);
}

const cargoArgs = ['build', '--release', '--manifest-path', join(crateDir, 'Cargo.toml')];
if (target) cargoArgs.push('--target', target);

console.log(`▸ cargo ${cargoArgs.join(' ')}`);
const build = spawnSync('cargo', cargoArgs, { stdio: 'inherit', cwd: crateDir });
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const builtPath = target
  ? join(crateDir, 'target', target, 'release', libName)
  : join(crateDir, 'target', 'release', libName);

if (!existsSync(builtPath)) {
  console.error(`build-native: expected compiled library at ${builtPath}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `easyplay-native.${platform}-${arch}.node`);
copyFileSync(builtPath, outFile);
const sizeKb = (statSync(outFile).size / 1024).toFixed(1);
console.log(`✔ built ${outFile} (${sizeKb} KB)`);

// Smoke-load when the binary matches the host architecture
if (platform === process.platform && arch === process.arch) {
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      `const m = require(${JSON.stringify(outFile)});` +
        'if (typeof m.unpackPngTs !== "function" || typeof m.estimateOffset !== "function") {' +
        '  console.error("missing expected native exports:", Object.keys(m)); process.exit(1);' +
        '}' +
        'console.log("✔ native exports verified:", Object.keys(m).join(", "));'
    ],
    { stdio: 'inherit' }
  );
  if (probe.status !== 0) process.exit(probe.status ?? 1);
}
