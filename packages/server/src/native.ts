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
  channels?: string;
  cached: boolean;
  sizeBytes?: number;
  seeders?: number;
  languages: string[];
  score: number;
}

export interface NativeStremioSubtitle {
  url: string;
  label: string;
  lang?: string;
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
  channels?: string | null;
  sizeBytes: number | null;
  seeders: number | null;
  source: string | null;
  language: string | null;
  isDebrid: boolean;
  debridProvider: string | null;
  isCached: boolean;
  isDolbyVision: boolean;
  headers: Record<string, string>;
  subtitles?: NativeStremioSubtitle[];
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
] as const;

export interface NativeManifestProbe {
  kind: string;
  isMaster: boolean;
  isVod: boolean;
  maxHeight: number;
  maxWidth: number;
  bandwidth: number;
  totalDurationSec: number;
  segmentCount: number;
  bestVariantUrl: string | null;
}

export interface EasyPlayNativeAddon {
  unpackPngTs(buf: Buffer): Buffer | null;
  estimateOffset(pcm: Buffer, cues: NativeCue[], maxShiftSec?: number): NativeSyncResult;
  rewriteM3u8Native?: (text: string, baseUrl: string, baseHost: string, tailNoCk: string, tailWithCk: string) => string;
  loadBlocklistNative?: (text: string, seedHosts?: string[], minDomains?: number) => number;
  isHostBlockedNative?: (host: string) => boolean;
  blocklistSizeNative?: () => number;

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

  parseVttNative?: (text: string) => NativeCue[];
  probeManifestNative?: (text: string, baseUrl: string) => NativeManifestProbe;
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

  loadSearchCorpusNative?: (corpusId: string, itemsJson: string) => number;
  querySearchCorpusNative?: (corpusId: string, query: string, limit?: number) => NativeFuzzyMatch[];
  clearSearchCorpusNative?: (corpusId: string) => boolean;

  parseStremioStreamsBatchNative?: (streamsJson: string, addonHost: string, limit?: number, titleHint?: string) => string;
  scoreRankStreamsNative?: (candidatesJson: string, profileJson: string) => string;
  matchDebridCloudBatchNative?: (itemsJson: string, title: string, season?: number, episode?: number) => number[];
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
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) out.push(path.join(resourcesPath, 'server', 'native', filename));
  const localDist = path.join(__dirname, '..', 'native', filename);
  if (!/\.asar(?:[\\/]|$)/i.test(localDist)) out.push(localDist);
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
    } catch { /* incompatible ABI or missing binary */ }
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

type NativeOpKey = keyof EasyPlayNativeAddon;
type NativeFn<K extends NativeOpKey> = NonNullable<EasyPlayNativeAddon[K]>;
type NativeArgs<K extends NativeOpKey> = NativeFn<K> extends (...a: infer A) => unknown ? A : never;
type NativeRet<K extends NativeOpKey> = NativeFn<K> extends (...a: never[]) => infer R ? R : never;

function invokeNative<K extends NativeOpKey>(op: K, ...args: NativeArgs<K>): NativeRet<K> | null {
  const fn = getNativeAddon()?.[op] as ((...a: NativeArgs<K>) => NativeRet<K>) | undefined;
  if (typeof fn !== 'function') return null;
  try {
    return fn(...args);
  } catch {
    return null;
  }
}

const wrapOp = <K extends NativeOpKey>(op: K) =>
  (...args: NativeArgs<K>): NativeRet<K> | null => invokeNative(op, ...args);

const wrapVoidOp = <K extends NativeOpKey>(op: K) =>
  (...args: NativeArgs<K>): boolean => {
    const fn = getNativeAddon()?.[op] as ((...a: NativeArgs<K>) => unknown) | undefined;
    if (typeof fn !== 'function') return false;
    try { fn(...args); return true; } catch { return false; }
  };

const wrapBufOp = <K extends NativeOpKey>(op: K) =>
  (buf: Buffer | Uint8Array, ...rest: NativeArgs<K> extends [Buffer, ...infer R] ? R : never): NativeRet<K> | null =>
    invokeNative(op, ...([toBuffer(buf), ...rest] as unknown as NativeArgs<K>));

// ---------------------------------------------------------------------------
// Safe typed wrappers for all 34 FastAnything Hyper-Engine native ops
// ---------------------------------------------------------------------------

export function nativeOpsCount(): number {
  return NATIVE_OP_NAMES.length;
}

export const unpackPngTsNative = wrapBufOp('unpackPngTs');
export const estimateOffsetNative = wrapBufOp('estimateOffset');
export const estimateOffsetAdvancedNative = wrapBufOp('estimateOffsetAdvanced');
export const estimateOffsetFromVttNative = wrapBufOp('estimateOffsetFromVttNative');

export const rewriteM3u8Native = wrapOp('rewriteM3u8Native');

export function rewriteAndExtractM3u8Native(
  text: string,
  baseUrl: string,
  baseHost: string,
  tailNoCk: string,
  tailWithCk: string,
  maxSegs?: number
): NativeRewriteExtractM3u8Result | null {
  const res = invokeNative('rewriteAndExtractM3u8Native', text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
  if (!res || typeof res.rewritten !== 'string') return null;
  return {
    rewritten: res.rewritten,
    initUrl: res.initUrl ?? null,
    segUrls: Array.isArray(res.segUrls) ? res.segUrls : [],
    avgDurMs: res.avgDurMs,
    isVod: Boolean(res.isVod),
    isMaster: Boolean(res.isMaster)
  };
}

export const rewriteMpdNative = wrapOp('rewriteMpdNative');

export function loadBlocklistNative(text: string, minDomains?: number): number | null;
export function loadBlocklistNative(text: string, seedHosts: string[], minDomains?: number): number | null;
export function loadBlocklistNative(
  text: string,
  seedHostsOrMin?: string[] | number,
  minDomains?: number
): number | null {
  if (Array.isArray(seedHostsOrMin)) return invokeNative('loadBlocklistNative', text, seedHostsOrMin, minDomains);
  return invokeNative('loadBlocklistNative', text, [], typeof seedHostsOrMin === 'number' ? seedHostsOrMin : minDomains);
}

export function isHostBlockedNative(host: string): boolean | null {
  const res = invokeNative('isHostBlockedNative', host);
  return res === null ? null : Boolean(res);
}

export const blocklistSizeNative = wrapOp('blocklistSizeNative');
export const parseM3uNative = wrapOp('parseM3uNative');
export const loadEpgXmltvNative = wrapOp('loadEpgXmltvNative');
export const clearEpgPlaylistNative = wrapVoidOp('clearEpgPlaylistNative');
export const epgNowNextNative = wrapOp('epgNowNextNative');
export const epgWindowNative = wrapOp('epgWindowNative');
export const epgSearchNative = wrapOp('epgSearchNative');
export const epgTotalCountNative = wrapOp('epgTotalCountNative');
export const epgChannelIdsNative = wrapOp('epgChannelIdsNative');
export const loadIptvChannelsNative = wrapOp('loadIptvChannelsNative');
export const clearIptvChannelsNative = wrapVoidOp('clearIptvChannelsNative');

export function queryIptvChannelsNative(playlistId: string, opts?: NativeChannelQueryOptions): NativeChannelQueryResult | null;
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
  const opts: NativeChannelQueryOptions =
    typeof queryOrOpts === 'string'
      ? { query: queryOrOpts, group, language, country, offset, limit, healthMask, healthMode }
      : (queryOrOpts ?? {});
  const maskBuf = opts.healthMask ? toBuffer(opts.healthMask) : undefined;
  const modeVal = typeof opts.healthMode === 'number' ? opts.healthMode : undefined;
  // Older pre-v3.3 binaries accept only 7 args and ignore healthMask/healthMode.
  if (maskBuf && modeVal && modeVal > 0 && typeof addon.epgChannelIdsNative !== 'function') return null;
  try {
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

export const srtToVttNative = wrapOp('srtToVttNative');
export function probeManifestNative(text: string, baseUrl: string): NativeManifestProbe | null {
  const res = invokeNative('probeManifestNative', text, baseUrl);
  if (!res || typeof res.kind !== 'string') return null;
  return {
    kind: res.kind,
    isMaster: Boolean(res.isMaster),
    isVod: Boolean(res.isVod),
    maxHeight: Number(res.maxHeight) || 0,
    maxWidth: Number(res.maxWidth) || 0,
    bandwidth: Number(res.bandwidth) || 0,
    totalDurationSec: Number(res.totalDurationSec) || 0,
    segmentCount: Number(res.segmentCount) || 0,
    bestVariantUrl: res.bestVariantUrl ?? null
  };
}
export const assToVttNative = wrapOp('assToVttNative');
export const parseVttNative = wrapOp('parseVttNative');
export const parseStreamMetaNative = wrapOp('parseStreamMetaNative');
export const extractMediaUrlsNative = wrapOp('extractMediaUrlsNative');
export const parseStremioStreamsBatchNative = wrapOp('parseStremioStreamsBatchNative');
export const scoreRankStreamsNative = wrapOp('scoreRankStreamsNative');
export const matchDebridCloudBatchNative = wrapOp('matchDebridCloudBatchNative');
export const fuzzyScoreBatchNative = wrapOp('fuzzyScoreBatchNative');
export const loadSearchCorpusNative = wrapOp('loadSearchCorpusNative');
export const querySearchCorpusNative = wrapOp('querySearchCorpusNative');

export function clearSearchCorpusNative(corpusId: string): boolean {
  return Boolean(invokeNative('clearSearchCorpusNative', corpusId));
}
