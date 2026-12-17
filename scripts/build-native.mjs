/**
 * Build the optional Rust N-API accelerator for @easyplay/server and place the
 * resulting binary at packages/server/dist/native/easyplay-native.<platform>-<arch>.node.
 *
 * Usage:
 *   node scripts/build-native.mjs                          # host platform/arch
 *   node scripts/build-native.mjs --target x86_64-apple-darwin
 *   node scripts/build-native.mjs --clean                  # clean Rust build artifacts first
 *   node scripts/build-native.mjs --optional               # exit 0 if cargo is missing
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = join(root, 'packages/server/native');
const outDir = join(root, 'packages/server/dist/native');

const EXPECTED_NATIVE_OPS = [
  'assToVttNative',
  'blocklistSizeNative',
  'clearEpgPlaylistNative',
  'clearIptvChannelsNative',
  'clearSearchCorpusNative',
  'epgChannelIdsNative',
  'epgNowNextNative',
  'epgSearchNative',
  'epgTotalCountNative',
  'epgWindowNative',
  'estimateOffset',
  'estimateOffsetAdvanced',
  'estimateOffsetFromVttNative',
  'extractMediaUrlsNative',
  'fuzzyScoreBatchNative',
  'isHostBlockedNative',
  'loadBlocklistNative',
  'loadEpgXmltvNative',
  'loadIptvChannelsNative',
  'loadSearchCorpusNative',
  'matchDebridCloudBatchNative',
  'parseM3uNative',
  'parseStreamMetaNative',
  'parseStremioStreamsBatchNative',
  'parseVttNative',
  'probeManifestNative',
  'queryIptvChannelsNative',
  'querySearchCorpusNative',
  'rewriteAndExtractM3u8Native',
  'rewriteM3u8Native',
  'rewriteMpdNative',
  'scoreRankStreamsNative',
  'srtToVttNative',
  'unpackPngTs'
];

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
let clean = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--optional') optional = true;
  else if (args[i] === '--clean') clean = true;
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

const outFile = join(outDir, `easyplay-native.${platform}-${arch}.node`);

if (clean) {
  const cleanArgs = ['clean', '--manifest-path', join(crateDir, 'Cargo.toml')];
  console.log(`▸ cargo ${cleanArgs.join(' ')}`);
  const cleanRes = spawnSync('cargo', cleanArgs, { stdio: 'inherit', cwd: crateDir });
  if (cleanRes.status !== 0) {
    process.exit(cleanRes.status ?? 1);
  }
  if (existsSync(outFile)) {
    rmSync(outFile, { force: true });
  }
}

const cargoArgs = ['build', '--release', '--locked', '--manifest-path', join(crateDir, 'Cargo.toml')];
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
copyFileSync(builtPath, outFile);
const sizeKb = (statSync(outFile).size / 1024).toFixed(1);
console.log(`✔ built ${outFile} (${sizeKb} KB)`);

// Smoke-load and verify all 34 FastAnything N-API exports when the binary matches the host architecture
if (platform === process.platform && arch === process.arch) {
  const probeScript =
    `const expected = ${JSON.stringify(EXPECTED_NATIVE_OPS)};` +
    `const m = require(${JSON.stringify(outFile)});` +
    'const exported = Object.keys(m).filter((k) => typeof m[k] === "function").sort();' +
    'const missing = expected.filter((k) => typeof m[k] !== "function");' +
    'if (missing.length > 0) {' +
    '  console.error("missing expected native exports (" + missing.length + "):", missing.join(", "));' +
    '  console.error("actual exports (" + exported.length + "):", exported.join(", "));' +
    '  process.exit(1);' +
    '}' +
    'console.log("✔ all " + expected.length + " FastAnything native exports verified:", exported.join(", "));';
  const probe = spawnSync(process.execPath, ['-e', probeScript], { stdio: 'inherit' });
  if (probe.status !== 0) process.exit(probe.status ?? 1);
}
