import fs from 'node:fs';
import path from 'node:path';

export interface NativeCue {
  start: number;
  end: number;
}

export interface NativeSyncResult {
  offset: number;
  score: number;
  audioSeconds: number;
}

export interface EasyPlayNativeAddon {
  unpackPngTs(buf: Buffer): Buffer | null;
  estimateOffset(pcm: Buffer, cues: NativeCue[], maxShiftSec?: number): NativeSyncResult;
  rewriteM3u8Native?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  loadBlocklistNative?: (text: string, seedHosts: string[]) => number;
  isHostBlockedNative?: (host: string) => boolean;
  blocklistSizeNative?: () => number;
}

let cached: EasyPlayNativeAddon | null | undefined;
let loadedPath = '';

function isNativeDisabled(): boolean {
  return process.env.EASYPLAY_DISABLE_NATIVE === '1' || process.env.FAST_ANYTHING_DISABLE === '1';
}

function candidatePaths(): string[] {
  const filename = `easyplay-native.${process.platform}-${process.arch}.node`;
  const out: string[] = [];
  // 1. Packaged Electron extraResources (always outside app.asar, safe for dlopen)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    out.push(path.join(resourcesPath, 'server', 'native', filename));
  }
  // 2. Local / standalone Node / dev / Docker (packages/server/dist/native/)
  const localDist = path.join(__dirname, '..', 'native', filename);
  if (!/\.asar(?:[\\/]|$)/i.test(localDist)) {
    out.push(localDist);
  }
  return out;
}

export function getNativeAddon(): EasyPlayNativeAddon | null {
  if (isNativeDisabled()) return null;
  if (cached !== undefined) return cached;

  for (const candidate of candidatePaths()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(candidate) as Partial<EasyPlayNativeAddon>;
      if (typeof mod?.unpackPngTs === 'function' && typeof mod?.estimateOffset === 'function') {
        cached = mod as EasyPlayNativeAddon;
        loadedPath = candidate;
        return cached;
      }
    } catch {
      /* incompatible ABI or missing binary — fall back cleanly to pure JS */
    }
  }

  cached = null;
  return null;
}

export function isNativeLoaded(): boolean {
  return getNativeAddon() !== null;
}

export function getNativeAddonPath(): string {
  getNativeAddon();
  return loadedPath;
}
