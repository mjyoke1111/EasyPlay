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

export interface NativeAdvancedSyncResult extends NativeSyncResult {
  driftRatio?: number;
}

export interface NativeStreamMeta {
  resolution?: string;
  height: number;
  hdr?: string;
  audio?: string;
  codec?: string;
  source?: string;
  cached: boolean;
  sizeBytes?: number;
  seeders?: number;
  languages: string[];
  score: number;
}

export interface NativeEpgProgram {
  channelId: string;
  start: string;
  stop: string;
  title: string;
  desc?: string;
}

export interface NativeM3uEntry {
  name: string;
  url: string;
  logo?: string;
  group?: string;
  language?: string;
  country?: string;
  epgId?: string;
  epgName?: string;
  userAgent?: string;
  referrer?: string;
}

export interface NativeChannelQueryResult {
  total: number;
  indices: number[];
}

export interface NativeFuzzyMatch {
  index: number;
  score: number;
}

export interface EasyPlayNativeAddon {
  // Existing v2.9.0
  unpackPngTs(buf: Buffer): Buffer | null;
  estimateOffset(pcm: Buffer, cues: NativeCue[], maxShiftSec?: number): NativeSyncResult;
  rewriteM3u8Native?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  loadBlocklistNative?: (text: string, seedHosts: string[]) => number;
  isHostBlockedNative?: (host: string) => boolean;
  blocklistSizeNative?: () => number;

  // Existing v3.0.0
  estimateOffsetAdvanced?: (pcm: Buffer, cues: NativeCue[], maxShiftSec?: number) => NativeAdvancedSyncResult;
  rewriteMpdNative?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  parseM3uNative?: (text: string) => NativeM3uEntry[];
  loadEpgXmltvNative?: (playlistId: string, xmlText: string) => { count: number; channels: number };
  clearEpgPlaylistNative?: (playlistId: string) => void;
  epgNowNextNative?: (playlistId: string, channelId: string, nowMs: number) => { now?: NativeEpgProgram; next?: NativeEpgProgram };
  epgWindowNative?: (playlistId: string, channelIds: string[], startMs: number, endMs: number) => Record<string, NativeEpgProgram[]>;
  epgSearchNative?: (playlistId: string, query: string, limit?: number) => NativeEpgProgram[];
  epgTotalCountNative?: () => number;
  srtToVttNative?: (text: string) => string;
  assToVttNative?: (text: string) => string;
  parseStreamMetaNative?: (name: string, title: string, url?: string) => NativeStreamMeta;
  extractMediaUrlsNative?: (html: string, baseUrl: string) => string[];

  // New v3.1.0 ("FastAnything Hyper-Engine")
  parseVttNative?: (text: string) => NativeCue[];
  loadIptvChannelsNative?: (playlistId: string, channelsJson: string) => number;
  clearIptvChannelsNative?: (playlistId: string) => void;
  queryIptvChannelsNative?: (
    playlistId: string,
    query: string,
    group: string,
    language: string,
    country: string,
    offset: number,
    limit: number
  ) => NativeChannelQueryResult;
  fuzzyScoreBatchNative?: (query: string, candidates: string[], limit?: number) => NativeFuzzyMatch[];

  // New v3.2.0 (Persistent off-V8-heap search corpus)
  loadSearchCorpusNative?: (corpusId: string, itemsJson: string) => number;
  querySearchCorpusNative?: (corpusId: string, query: string, limit?: number) => NativeFuzzyMatch[];
  clearSearchCorpusNative?: (corpusId: string) => boolean;
}

export type NativeAddon = EasyPlayNativeAddon;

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

export function getNativeOps(): string[] {
  const addon = getNativeAddon();
  if (!addon) return [];
  return Object.keys(addon)
    .filter((k) => typeof (addon as unknown as Record<string, unknown>)[k] === 'function')
    .sort();
}

export function loadSearchCorpusNative(corpusId: string, itemsJson: string): number | null {
  const fn = getNativeAddon()?.loadSearchCorpusNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(corpusId, itemsJson);
  } catch {
    return null;
  }
}

export function querySearchCorpusNative(corpusId: string, query: string, limit?: number): NativeFuzzyMatch[] | null {
  const fn = getNativeAddon()?.querySearchCorpusNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(corpusId, query, limit);
  } catch {
    return null;
  }
}

export function clearSearchCorpusNative(corpusId: string): boolean {
  const fn = getNativeAddon()?.clearSearchCorpusNative;
  if (typeof fn !== 'function') return false;
  try {
    return Boolean(fn(corpusId));
  } catch {
    return false;
  }
}
