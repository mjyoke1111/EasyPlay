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

export type OffsetEstimate = NativeAdvancedSyncResult;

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

export interface NativeParsedStremioStream {
  url: string;
  title: string;
  name: string;
  quality: string;
  qualityRank: number;
  codec: string | null;
  hdr: string | null;
  audio: string | null;
  sizeBytes: number | null;
  seeders: number | null;
  source: string | null;
  language: string | null;
  isDebrid: boolean;
  debridProvider: string | null;
  isCached: boolean;
  isDolbyVision: boolean;
  headers: Record<string, string>;
}

export interface NativeRankedStream {
  index: number;
  score: number;
  disqualified: boolean;
  reasons: string[];
}

export interface NativeRewriteExtractM3u8Result {
  rewritten: string;
  initUrl: string | null;
  segUrls: string[];
  avgDurMs: number;
  isVod: boolean;
  isMaster: boolean;
}

export interface NativeEpgProgram {
  channelId: string;
  start: string;
  stop: string;
  title: string;
  desc?: string;
}

export interface NativeLoadEpgResult {
  count: number;
  channels: number;
}

export interface NativeNowNextResult {
  now?: NativeEpgProgram;
  next?: NativeEpgProgram;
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

export interface NativeChannelQueryOptions {
  query?: string;
  q?: string;
  group?: string;
  language?: string;
  country?: string;
  offset?: number;
  limit?: number;
  healthMask?: Buffer | Uint8Array | null;
  healthMode?: number | null;
}

export interface NativeFuzzyMatch {
  index: number;
  score: number;
}

export const NATIVE_OP_NAMES = [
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
  'parseM3uNative',
  'parseStreamMetaNative',
  'parseStremioStreamsBatchNative',
  'parseVttNative',
  'queryIptvChannelsNative',
  'querySearchCorpusNative',
  'rewriteAndExtractM3u8Native',
  'rewriteM3u8Native',
  'rewriteMpdNative',
  'scoreRankStreamsNative',
  'srtToVttNative',
  'unpackPngTs'
] as const;

export interface EasyPlayNativeAddon {
  // Existing v2.9.0
  unpackPngTs(buf: Buffer): Buffer | null;
  estimateOffset(pcm: Buffer, cues: NativeCue[], maxShiftSec?: number): NativeSyncResult;
  rewriteM3u8Native?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  loadBlocklistNative?: (text: string, seedHosts?: string[], minDomains?: number) => number;
  isHostBlockedNative?: (host: string) => boolean;
  blocklistSizeNative?: () => number;

  // Existing v3.0.0
  estimateOffsetAdvanced?: (pcm: Buffer, cues: NativeCue[], maxShiftSec?: number) => NativeAdvancedSyncResult;
  rewriteMpdNative?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  parseM3uNative?: (text: string) => NativeM3uEntry[];
  loadEpgXmltvNative?: (playlistId: string, xmlText: string) => NativeLoadEpgResult;
  clearEpgPlaylistNative?: (playlistId: string) => void;
  epgNowNextNative?: (playlistId: string, channelId: string, nowMs: number) => NativeNowNextResult;
  epgWindowNative?: (playlistId: string, channelIds: string[], startMs: number, endMs: number) => Record<string, NativeEpgProgram[]>;
  epgSearchNative?: (playlistId: string, query: string, limit?: number) => NativeEpgProgram[];
  epgTotalCountNative?: () => number;
  srtToVttNative?: (text: string) => string;
  assToVttNative?: (text: string) => string;
  parseStreamMetaNative?: (name: string, title: string, url?: string) => NativeStreamMeta;
  extractMediaUrlsNative?: (html: string, baseUrl: string) => string[];

  // Existing v3.1.0 ("FastAnything Hyper-Engine")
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
    limit: number,
    healthMask?: Buffer | Uint8Array | null,
    healthMode?: number | null
  ) => NativeChannelQueryResult;
  fuzzyScoreBatchNative?: (query: string, candidates: string[], limit?: number) => NativeFuzzyMatch[];

  // Existing v3.2.0 (Persistent off-V8-heap search corpus)
  loadSearchCorpusNative?: (corpusId: string, itemsJson: string) => number;
  querySearchCorpusNative?: (corpusId: string, query: string, limit?: number) => NativeFuzzyMatch[];
  clearSearchCorpusNative?: (corpusId: string) => boolean;

  // New v3.3.0 (FastAnything 32-op Hyper-Engine)
  parseStremioStreamsBatchNative?: (streamsJson: string, addonHost: string, limit?: number) => string;
  scoreRankStreamsNative?: (candidatesJson: string, profileJson: string) => string;
  rewriteAndExtractM3u8Native?: (
    text: string,
    baseUrl: string,
    baseHost: string,
    tailNoCk: string,
    tailWithCk: string,
    maxSegs?: number
  ) => NativeRewriteExtractM3u8Result;
  epgChannelIdsNative?: (playlistId: string, limit?: number) => string[];
  estimateOffsetFromVttNative?: (pcm: Buffer, vttText: string, maxShiftSec?: number) => NativeAdvancedSyncResult;
}

export type NativeAddon = EasyPlayNativeAddon;

let cached: EasyPlayNativeAddon | null | undefined;
let loadedPath = '';

function isNativeDisabled(): boolean {
  return process.env.EASYPLAY_DISABLE_NATIVE === '1' || process.env.FAST_ANYTHING_DISABLE === '1';
}

function toBuffer(buf: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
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

// ---------------------------------------------------------------------------
// Safe typed wrappers for all 32 FastAnything Hyper-Engine native ops
// ---------------------------------------------------------------------------

export function unpackPngTsNative(buf: Buffer | Uint8Array): Buffer | null {
  const fn = getNativeAddon()?.unpackPngTs;
  if (typeof fn !== 'function') return null;
  try {
    return fn(toBuffer(buf));
  } catch {
    return null;
  }
}

export function estimateOffsetNative(
  pcm: Buffer | Uint8Array,
  cues: NativeCue[],
  maxShiftSec?: number
): NativeSyncResult | null {
  const fn = getNativeAddon()?.estimateOffset;
  if (typeof fn !== 'function') return null;
  try {
    return fn(toBuffer(pcm), cues, maxShiftSec);
  } catch {
    return null;
  }
}

export function estimateOffsetAdvancedNative(
  pcm: Buffer | Uint8Array,
  cues: NativeCue[],
  maxShiftSec?: number
): OffsetEstimate | null {
  const fn = getNativeAddon()?.estimateOffsetAdvanced;
  if (typeof fn !== 'function') return null;
  try {
    return fn(toBuffer(pcm), cues, maxShiftSec);
  } catch {
    return null;
  }
}

export function estimateOffsetFromVttNative(
  pcm: Buffer,
  vttText: string,
  maxShiftSec?: number
): OffsetEstimate | null {
  const fn = getNativeAddon()?.estimateOffsetFromVttNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(toBuffer(pcm), vttText, maxShiftSec);
  } catch {
    return null;
  }
}

export function rewriteM3u8Native(
  text: string,
  baseUrl: string,
  baseHost: string,
  tailNoCk: string,
  tailWithCk: string
): string | null {
  const fn = getNativeAddon()?.rewriteM3u8Native;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text, baseUrl, baseHost, tailNoCk, tailWithCk);
  } catch {
    return null;
  }
}

export function rewriteAndExtractM3u8Native(
  text: string,
  baseUrl: string,
  baseHost: string,
  tailNoCk: string,
  tailWithCk: string,
  maxSegs?: number
): NativeRewriteExtractM3u8Result | null {
  const fn = getNativeAddon()?.rewriteAndExtractM3u8Native;
  if (typeof fn !== 'function') return null;
  try {
    const res = fn(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
    if (!res || typeof res.rewritten !== 'string') return null;
    return {
      rewritten: res.rewritten,
      initUrl: res.initUrl ?? null,
      segUrls: Array.isArray(res.segUrls) ? res.segUrls : [],
      avgDurMs: res.avgDurMs,
      isVod: Boolean(res.isVod),
      isMaster: Boolean(res.isMaster)
    };
  } catch {
    return null;
  }
}

export function rewriteMpdNative(
  text: string,
  baseUrl: string,
  baseHost: string,
  tailNoCk: string,
  tailWithCk: string
): string | null {
  const fn = getNativeAddon()?.rewriteMpdNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text, baseUrl, baseHost, tailNoCk, tailWithCk);
  } catch {
    return null;
  }
}

export function loadBlocklistNative(text: string, minDomains?: number): number | null;
export function loadBlocklistNative(text: string, seedHosts: string[], minDomains?: number): number | null;
export function loadBlocklistNative(
  text: string,
  seedHostsOrMin?: string[] | number,
  minDomains?: number
): number | null {
  const fn = getNativeAddon()?.loadBlocklistNative;
  if (typeof fn !== 'function') return null;
  try {
    if (Array.isArray(seedHostsOrMin)) {
      return fn(text, seedHostsOrMin, minDomains);
    }
    const min = typeof seedHostsOrMin === 'number' ? seedHostsOrMin : minDomains;
    return fn(text, [], min);
  } catch {
    return null;
  }
}

export function isHostBlockedNative(host: string): boolean | null {
  const fn = getNativeAddon()?.isHostBlockedNative;
  if (typeof fn !== 'function') return null;
  try {
    return Boolean(fn(host));
  } catch {
    return null;
  }
}

export function blocklistSizeNative(): number | null {
  const fn = getNativeAddon()?.blocklistSizeNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn();
  } catch {
    return null;
  }
}

export function parseM3uNative(text: string): NativeM3uEntry[] | null {
  const fn = getNativeAddon()?.parseM3uNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text);
  } catch {
    return null;
  }
}

export function loadEpgXmltvNative(playlistId: string, xmlText: string): NativeLoadEpgResult | null {
  const fn = getNativeAddon()?.loadEpgXmltvNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, xmlText);
  } catch {
    return null;
  }
}

export function clearEpgPlaylistNative(playlistId: string): boolean {
  const fn = getNativeAddon()?.clearEpgPlaylistNative;
  if (typeof fn !== 'function') return false;
  try {
    fn(playlistId);
    return true;
  } catch {
    return false;
  }
}

export function epgNowNextNative(
  playlistId: string,
  channelId: string,
  nowMs: number
): NativeNowNextResult | null {
  const fn = getNativeAddon()?.epgNowNextNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, channelId, nowMs);
  } catch {
    return null;
  }
}

export function epgWindowNative(
  playlistId: string,
  channelIds: string[],
  startMs: number,
  endMs: number
): Record<string, NativeEpgProgram[]> | null {
  const fn = getNativeAddon()?.epgWindowNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, channelIds, startMs, endMs);
  } catch {
    return null;
  }
}

export function epgSearchNative(
  playlistId: string,
  query: string,
  limit?: number
): NativeEpgProgram[] | null {
  const fn = getNativeAddon()?.epgSearchNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, query, limit);
  } catch {
    return null;
  }
}

export function epgTotalCountNative(): number | null {
  const fn = getNativeAddon()?.epgTotalCountNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn();
  } catch {
    return null;
  }
}

export function epgChannelIdsNative(playlistId: string, limit?: number): string[] | null {
  const fn = getNativeAddon()?.epgChannelIdsNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, limit);
  } catch {
    return null;
  }
}

export function loadIptvChannelsNative(playlistId: string, channelsJson: string): number | null {
  const fn = getNativeAddon()?.loadIptvChannelsNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(playlistId, channelsJson);
  } catch {
    return null;
  }
}

export function clearIptvChannelsNative(playlistId: string): boolean {
  const fn = getNativeAddon()?.clearIptvChannelsNative;
  if (typeof fn !== 'function') return false;
  try {
    fn(playlistId);
    return true;
  } catch {
    return false;
  }
}

export function queryIptvChannelsNative(
  playlistId: string,
  opts?: NativeChannelQueryOptions
): NativeChannelQueryResult | null;
export function queryIptvChannelsNative(
  playlistId: string,
  query: string,
  group: string,
  language: string,
  country: string,
  offset: number,
  limit: number,
  healthMask?: Buffer | Uint8Array | null,
  healthMode?: number | null
): NativeChannelQueryResult | null;
export function queryIptvChannelsNative(
  playlistId: string,
  queryOrOpts?: string | NativeChannelQueryOptions,
  group?: string,
  language?: string,
  country?: string,
  offset?: number,
  limit?: number,
  healthMask?: Buffer | Uint8Array | null,
  healthMode?: number | null
): NativeChannelQueryResult | null {
  const addon = getNativeAddon();
  const fn = addon?.queryIptvChannelsNative;
  if (!addon || typeof fn !== 'function') return null;
  try {
    if (typeof queryOrOpts === 'string') {
      const maskBuf = healthMask ? toBuffer(healthMask) : undefined;
      const modeVal = typeof healthMode === 'number' ? healthMode : undefined;
      // Older pre-v3.3 binaries accept only 7 args and ignore healthMask/healthMode.
      if (maskBuf && modeVal && modeVal > 0 && typeof addon.epgChannelIdsNative !== 'function') {
        return null;
      }
      return fn(
        playlistId,
        queryOrOpts,
        group ?? '',
        language ?? '',
        country ?? '',
        offset ?? 0,
        limit ?? 500,
        maskBuf,
        modeVal
      );
    }
    const opts = queryOrOpts ?? {};
    const maskBuf = opts.healthMask ? toBuffer(opts.healthMask) : undefined;
    const modeVal = typeof opts.healthMode === 'number' ? opts.healthMode : undefined;
    if (maskBuf && modeVal && modeVal > 0 && typeof addon.epgChannelIdsNative !== 'function') {
      return null;
    }
    return fn(
      playlistId,
      opts.query ?? opts.q ?? '',
      opts.group ?? '',
      opts.language ?? '',
      opts.country ?? '',
      opts.offset ?? 0,
      opts.limit ?? 500,
      maskBuf,
      modeVal
    );
  } catch {
    return null;
  }
}

export function srtToVttNative(text: string): string | null {
  const fn = getNativeAddon()?.srtToVttNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text);
  } catch {
    return null;
  }
}

export function assToVttNative(text: string): string | null {
  const fn = getNativeAddon()?.assToVttNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text);
  } catch {
    return null;
  }
}

export function parseVttNative(text: string): NativeCue[] | null {
  const fn = getNativeAddon()?.parseVttNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(text);
  } catch {
    return null;
  }
}

export function parseStreamMetaNative(name: string, title: string, url?: string): NativeStreamMeta | null {
  const fn = getNativeAddon()?.parseStreamMetaNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(name, title, url);
  } catch {
    return null;
  }
}

export function extractMediaUrlsNative(html: string, baseUrl: string): string[] | null {
  const fn = getNativeAddon()?.extractMediaUrlsNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(html, baseUrl);
  } catch {
    return null;
  }
}

export function parseStremioStreamsBatchNative(
  streamsJson: string,
  addonHost: string,
  limit?: number
): string | null {
  const fn = getNativeAddon()?.parseStremioStreamsBatchNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(streamsJson, addonHost, limit);
  } catch {
    return null;
  }
}

export function scoreRankStreamsNative(candidatesJson: string, profileJson: string): string | null {
  const fn = getNativeAddon()?.scoreRankStreamsNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(candidatesJson, profileJson);
  } catch {
    return null;
  }
}

export function fuzzyScoreBatchNative(
  query: string,
  candidates: string[],
  limit?: number
): NativeFuzzyMatch[] | null {
  const fn = getNativeAddon()?.fuzzyScoreBatchNative;
  if (typeof fn !== 'function') return null;
  try {
    return fn(query, candidates, limit);
  } catch {
    return null;
  }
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
