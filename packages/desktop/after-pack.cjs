'use strict';

/**
 * electron-builder afterPack hook:
 * Prunes foreign-platform and foreign-architecture `easyplay-native.*.node`
 * binaries from `resources/server/native/` inside each packed bundle so
 * multi-arch builds (e.g., macOS arm64 + x64) ship only the matching addon.
 */
const fs = require('node:fs');
const path = require('node:path');

// Mirrors builder-util's Arch enum (0=ia32, 1=x64, 2=armv7l, 3=arm64, 4=universal).
const ARCH_MAP = Object.freeze({
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal'
});

const NATIVE_ADDON_RE = /^easyplay-native\.([a-z0-9]+)-([a-z0-9]+)\.node$/i;

function resolveArchName(arch) {
  if (typeof arch === 'string' && arch.trim()) return arch.trim().toLowerCase();
  if (typeof arch === 'number' && Object.prototype.hasOwnProperty.call(ARCH_MAP, arch)) {
    return ARCH_MAP[arch];
  }
  return process.arch;
}

function resolvePlatformName(platform) {
  const raw = String(platform || process.platform).trim().toLowerCase();
  return raw === 'mas' ? 'darwin' : raw;
}

function resolveNativeDir(context) {
  const appOutDir = context && typeof context.appOutDir === 'string' ? context.appOutDir : '';
  if (!appOutDir) return '';
  const platform = resolvePlatformName(context.electronPlatformName);
  if (platform === 'darwin') {
    const productFilename = context.packager && context.packager.appInfo && context.packager.appInfo.productFilename;
    const candidates = [];
    if (productFilename) {
      candidates.push(path.join(appOutDir, `${productFilename}.app`, 'Contents', 'Resources', 'server', 'native'));
    }
    try {
      for (const entry of fs.readdirSync(appOutDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.endsWith('.app')) {
          candidates.push(path.join(appOutDir, entry.name, 'Contents', 'Resources', 'server', 'native'));
        }
      }
    } catch {}
    return candidates.find((p) => fs.existsSync(p)) || candidates[0] || '';
  }
  return path.join(appOutDir, 'resources', 'server', 'native');
}

async function afterPack(context) {
  const platform = resolvePlatformName(context && context.electronPlatformName);
  const arch = resolveArchName(context && context.arch);
  const nativeDir = resolveNativeDir(context);
  if (!nativeDir) return { kept: [], removed: [] };

  let entries;
  try {
    entries = await fs.promises.readdir(nativeDir, { withFileTypes: true });
  } catch {
    return { kept: [], removed: [] };
  }

  const allowedFiles = arch === 'universal' && platform === 'darwin'
    ? new Set(['easyplay-native.darwin-arm64.node', 'easyplay-native.darwin-x64.node'])
    : new Set([`easyplay-native.${platform}-${arch}.node`]);

  const kept = [];
  const removed = [];

  for (const entry of entries) {
    if (!entry.isFile() || !NATIVE_ADDON_RE.test(entry.name)) continue;
    const lower = entry.name.toLowerCase();
    if (allowedFiles.has(lower)) {
      kept.push(entry.name);
      continue;
    }
    try {
      await fs.promises.unlink(path.join(nativeDir, entry.name));
      removed.push(entry.name);
    } catch {}
  }

  return { kept, removed };
}

afterPack.resolveArchName = resolveArchName;
afterPack.resolvePlatformName = resolvePlatformName;
afterPack.resolveNativeDir = resolveNativeDir;

module.exports = afterPack;
