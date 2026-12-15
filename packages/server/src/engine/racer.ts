import * as os from 'node:os';
import {
  parseHlsMaster,
  detectStreamType,
  localMediaStreamType,
  parseStreamMetaTags,
  scoreStreamForProfile,
  siteStem,
  cleanHost
} from '@easyplay/core';
import type {
  AppSettings,
  AutoPlayProfile,
  RaceStreamCandidate,
  SiteSubtitle,
  StreamMetaTags,
  StreamType,
  StremioStreamItem
} from '@easyplay/core';
import type { DebridInfoHashResolveOptions, DebridInfoHashResolveResult } from '../debrid';
import { extractFromPage } from '../extract';
import { queryStreamAddons } from '../streamaddon';
import { streamRequest, type Dispatcher, type Logger } from '../util';
import type { Blocklist } from '../hagezi';
import { isLowProcEnv } from './browser';
import type { SiteManager } from './manager';
import type { SiteEvent, SiteSnapshot } from './site';
import * as nativeMod from '../native';
import { getNativeAddon } from '../native';
import { Semaphore, isBlockedUrlTarget } from '../ssrf';

type ExtendedNativeMod = typeof nativeMod & {
  scoreRankStreamsNative?: (candidatesJson: string, profileJson: string) => string | null;
};

type ExtendedNativeAddon = NonNullable<ReturnType<typeof getNativeAddon>> & {
  scoreRankStreamsNative?: (candidatesJson: string, profileJson: string) => string | null;
};

const MAX_CONCURRENT_RACES = 4;

export interface RaceSiteInput {
  url: string;
  host: string;
  search?: boolean;
  query?: string;
  has4k?: boolean;
}

export interface RaceDebridStreamInput {
  url: string;
  label: string;
  provider: string;
  sizeBytes?: number;
  meta?: StreamMetaTags;
}

export interface RaceRequest {
  sites: RaceSiteInput[];
  title?: string;
  year?: string;
  imdb?: string;
  tmdb?: string;
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  streamAddons?: string[];
  autoPlayProfile?: AutoPlayProfile;
  debridStreams?: RaceDebridStreamInput[];
  cacheKey?: string;
  preferredHost?: string;
  preferredUrl?: string;
  skipSticky?: boolean;
  forceFresh?: boolean;
  maxQuality?: number;
  concurrency?: number;
  perSiteTimeoutMs?: number;
  graceMs?: number;
  hdSettleMs?: number;
  stickyHedgeMs?: number;
  enumerate?: boolean;
  minQuality?: number;
  onlyQualities?: number[];
  maxResults?: number;
  enumerateBudgetMs?: number;
  raceBudgetMs?: number;
  signal?: AbortSignal;
  allowLoopback?: boolean;
}

export interface RaceResult {
  ok: boolean;
  raceId: string;
  winner?: RaceStreamCandidate;
  backups: RaceStreamCandidate[];
  tried: number;
  elapsedMs: number;
  fromCache?: boolean;
  stickyHit?: boolean;
  error?: string;
}

export interface ProbeQualityResult {
  ok: boolean;
  height: number;
  nativeHeight?: number;
  qualityLabel: string;
  bandwidth: number;
  ttfbMs: number;
  isMaster?: boolean;
  status?: number;
  htmlRejected?: boolean;
}

export interface HostStats {
  wins: number;
  fails: number;
  avgMs: number;
  avgHeight: number;
  cooldownUntil: number;
  challengedUntil: number;
  httpWins?: number;
  httpMisses?: number;
  ewmaTtfbMs?: number;
  lastSeenAt?: number;
}

export interface RaceProgressSnapshot {
  raceId: string;
  cacheKey: string;
  active: boolean;
  activeHosts: string[];
  tried: number;
  total: number;
  bestQuality: string;
  bestHost: string;
  elapsedMs: number;
  updatedAt: number;
  streams?: RaceStreamCandidate[];
}

export interface HostStatsStore {
  get(): Record<string, HostStats>;
  set(v: Record<string, HostStats>): void;
}

const RACE_CACHE_TTL_MS = 8 * 60 * 1000;
const RACE_CACHE_FRESH_ZERO_RTT_MS = 45 * 1000;
const RACE_CACHE_MAX = 60;
const MAX_HOST_STATS = 512;
const MAX_TRIAL_COUNT = 1_000_000;
const MAX_LATENCY_MS = 120_000;
const MAX_HEIGHT = 8640;
const PROBE_MAX_BYTES = 256 * 1024;
const HTTP_RE = /^https?:\/\//i;
const HLS_URL_RE = /\.m3u8(\?|#|$)/i;
const DASH_URL_RE = /\.mpd(\?|#|$)/i;
const RES_H_RE = /^\d+x(\d+)$/;
const MPD_TAG_RE = /<MPD\b/i;
const MPD_REP_RE = /<Representation\b([^>]+)>/gi;
const H_ATTR_RE = /\bheight="(\d+)"/i;
const BW_ATTR_RE = /\bbandwidth="(\d+)"/i;
const QUAL_RES: ReadonlyArray<[RegExp, number]> = [
  [/(?:^|[^\d])(?:2160p?|4k|uhd)(?:[^\da-z]|$)/i, 2160],
  [/(?:^|[^\d])(?:1440p?|2k)(?:[^\da-z]|$)/i, 1440],
  [/(?:^|[^\d])(?:1080p?|fhd)(?:[^\da-z]|$)/i, 1080],
  [/(?:^|[^\d])(?:720p?|\bhd\b)(?:[^\da-z]|$)/i, 720],
  [/(?:^|[^\d])(?:480p?|\bsd\b)(?:[^\da-z]|$)/i, 480],
  [/(?:^|[^\d])360p?(?:[^\da-z]|$)/i, 360]
];
let raceSeq = 0;

function safeFiniteNonNeg(v: unknown, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > max ? max : n;
}

/** Cancellable & abort-aware delay helper so Promise.race never leaks timers or hangs on cancel. */
function raceDelay(ms: number, signal?: AbortSignal): { promise: Promise<void>; cancel: () => void } {
  if (signal?.aborted) return { promise: Promise.resolve(), cancel: () => undefined };
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveFn!: () => void;
  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = (): void => {
    if (done) return;
    done = true;
    cleanup();
    resolveFn();
  };
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    }, Math.max(0, Number.isFinite(ms) ? ms : 0));
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  return { promise, cancel: onAbort };
}

const siteKey = (s: { host: string; search?: boolean }): string => `${cleanHost(s.host)}|${s.search ? 's' : 'd'}`;

function inferHeightFromUrl(u: string): number {
  for (const [re, h] of QUAL_RES) if (re.test(u)) return h;
  return 0;
}

export function formatQualityLabel(height: number): string {
  return height >= 2160 ? '4K' : height > 0 ? `${height}p` : 'Auto';
}

function pickBestVariant(
  items: Array<{ height: number; bandwidth: number }>,
  maxQuality?: number
): { height: number; nativeHeight: number; bandwidth: number } {
  if (!items.length) return { height: 0, nativeHeight: 0, bandwidth: 0 };
  const cap = maxQuality && maxQuality > 0 ? maxQuality : 0;
  const within = cap > 0 ? items.filter((v) => v.height > 0 && v.height <= cap) : [];
  const pool = within.length ? within : items;
  const best = pool.reduce((a, b) =>
    b.height !== a.height ? (b.height > a.height ? b : a) : b.bandwidth > a.bandwidth ? b : a
  );
  return {
    height: cap > 0 && best.height > cap ? cap : best.height,
    nativeHeight: best.height,
    bandwidth: best.bandwidth
  };
}

async function readUpTo(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = maxBytes - total;
      chunks.push(value.length > room ? value.subarray(0, room) : value);
      total += Math.min(value.length, room);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total);
}

/** Fast quality + TTFB probe verifying HLS/DASH manifests or MP4 range support. */
export async function probeStreamQuality(
  url: string,
  type: StreamType,
  headers: Record<string, string> = {},
  opts: {
    dispatcher?: Dispatcher;
    maxQuality?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    allowLoopback?: boolean;
    onManifest?: (manifestUrl: string, rawText: string) => void;
  } = {}
): Promise<ProbeQualityResult> {
  const fail: ProbeQualityResult = { ok: false, height: 0, qualityLabel: 'Auto', bandwidth: 0, ttfbMs: 9999 };
  if (!HTTP_RE.test(url) || isBlockedUrlTarget(url, { allowLoopback: opts.allowLoopback })) return fail;

  const isHls = type === 'hls' || (HLS_URL_RE.test(url) && type !== 'dash');
  const isDash = type === 'dash' || DASH_URL_RE.test(url);
  const reqHeaders: Record<string, string> = {};
  for (const k of ['user-agent', 'referer', 'origin', 'cookie'] as const) if (headers[k]) reqHeaders[k] = headers[k];
  if (!isHls && !isDash) reqHeaders.range = 'bytes=0-0';

  const t0 = Date.now();
  try {
    const res = await streamRequest(url, {
      headers: reqHeaders,
      dispatcher: opts.dispatcher,
      timeoutMs: opts.timeoutMs ?? 1800,
      signal: opts.signal,
      allowLoopback: opts.allowLoopback
    });
    const ttfbMs = Math.max(1, Date.now() - t0);
    if (res.status >= 400) {
      await res.body?.cancel().catch(() => undefined);
      return { ...fail, ttfbMs, status: res.status };
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (ct.includes('text/html')) {
      await res.body?.cancel().catch(() => undefined);
      return { ...fail, ttfbMs, htmlRejected: true };
    }

    if (isHls || (type === 'unknown' && ct.includes('mpegurl'))) {
      const text = (await readUpTo(res.body, PROBE_MAX_BYTES)).toString('utf8').replace(/^\uFEFF/, '');
      if (!text.trimStart().startsWith('#EXTM3U')) return { ...fail, ttfbMs };
      opts.onManifest?.(url, text);
      const variants = parseHlsMaster(text, url);
      if (variants.length) {
        const best = pickBestVariant(
          variants.map((v) => ({
            height: Number(RES_H_RE.exec(v.resolution ?? '')?.[1] ?? 0) || inferHeightFromUrl(`${v.name ?? ''} ${v.url}`),
            bandwidth: v.bandwidth || 0
          })),
          opts.maxQuality
        );
        return {
          ok: true,
          height: best.height,
          nativeHeight: best.nativeHeight,
          qualityLabel: formatQualityLabel(best.height),
          bandwidth: best.bandwidth,
          ttfbMs,
          isMaster: true
        };
      }
      const h = inferHeightFromUrl(url);
      return { ok: true, height: h, qualityLabel: formatQualityLabel(h), bandwidth: 0, ttfbMs, isMaster: false };
    }

    if (isDash || ct.includes('dash+xml')) {
      const text = (await readUpTo(res.body, PROBE_MAX_BYTES)).toString('utf8');
      if (!MPD_TAG_RE.test(text)) return { ...fail, ttfbMs };
      opts.onManifest?.(url, text);
      const reps = [...text.matchAll(MPD_REP_RE)].map((m) => ({
        height: Number(H_ATTR_RE.exec(m[1])?.[1] ?? 0),
        bandwidth: Number(BW_ATTR_RE.exec(m[1])?.[1] ?? 0)
      }));
      const best = pickBestVariant(reps, opts.maxQuality);
      return {
        ok: true,
        height: best.height,
        nativeHeight: best.nativeHeight,
        qualityLabel: formatQualityLabel(best.height),
        bandwidth: best.bandwidth,
        ttfbMs,
        isMaster: reps.length > 1
      };
    }

    await res.body?.cancel().catch(() => undefined);
    const h = inferHeightFromUrl(url);
    return { ok: true, height: h, qualityLabel: formatQualityLabel(h), bandwidth: 0, ttfbMs, isMaster: false };
  } catch {
    return { ...fail, ttfbMs: Math.max(1, Date.now() - t0) };
  }
}

function isAutoPlayProfileViolation(
  cand: Pick<RaceStreamCandidate, 'meta'>,
  rawH: number,
  profile?: AutoPlayProfile
): boolean {
  if (!profile || profile.enabled === false) return false;
  if (profile.maxResolution && rawH > profile.maxResolution) return true;
  if (profile.avoidDolbyVision && cand.meta?.hdr === 'DV') return true;
  const maxGb =
    typeof profile.maxSizeGb === 'number' && Number.isFinite(profile.maxSizeGb) && profile.maxSizeGb > 0
      ? profile.maxSizeGb
      : 0;
  if (maxGb > 0 && cand.meta?.sizeBytes && cand.meta.sizeBytes > maxGb * 1024 * 1024 * 1024) return true;
  return false;
}

/** Composite candidate ranking: quality tier first (capped by maxQuality), bitrate, TTFB, elapsed, reliability, and optional Auto-Play profile. */
export function scoreRaceCandidate(
  c: Pick<RaceStreamCandidate, 'qualityHeight' | 'bandwidth' | 'ttfbMs' | 'elapsedMs'> & {
    url?: string;
    label?: string;
    host?: string;
    via?: RaceStreamCandidate['via'];
    meta?: StreamMetaTags;
  },
  opts?: {
    maxQuality?: number;
    winRate?: number;
    has4kHint?: boolean;
    autoPlayProfile?: AutoPlayProfile;
    rawQualityHeight?: number;
    source?: string;
  }
): number {
  const profileActive = Boolean(opts?.autoPlayProfile && opts.autoPlayProfile.enabled !== false);
  const maxQ = safeFiniteNonNeg(opts?.maxQuality, MAX_HEIGHT);
  const profileMaxRes =
    profileActive && opts?.autoPlayProfile?.maxResolution
      ? safeFiniteNonNeg(opts.autoPlayProfile.maxResolution, MAX_HEIGHT)
      : 0;
  const effMaxQ = maxQ > 0 && profileMaxRes > 0 ? Math.min(maxQ, profileMaxRes) : (maxQ || profileMaxRes);
  const rawH = safeFiniteNonNeg(opts?.rawQualityHeight ?? c.qualityHeight, MAX_HEIGHT);
  const cappedOver = effMaxQ > 0 && rawH > effMaxQ;
  const h = cappedOver ? effMaxQ : rawH;
  // Quality tier dominates so a slower 4K source still beats a fast 720p/1080p one; speed only
  // decides between candidates of the same tier (profile constraints scale separately below).
  const qualPts =
    h >= 2160 ? 4000 : h >= 1440 ? 3000 : h >= 1080 ? 2200 : h >= 720 ? 1200 : h >= 480 ? 500 : h > 0 ? 300 : 1700 + (opts?.has4kHint ? 200 : 0);
  const rawBw = safeFiniteNonNeg(c.bandwidth, 1_000_000_000);
  const effBw = cappedOver ? Math.min(rawBw, 4_000_000) : rawBw;
  const bwPts = Math.min(80, Math.round(effBw / 100_000));
  const ttfbMs = safeFiniteNonNeg(c.ttfbMs, MAX_LATENCY_MS);
  const elapsedMs = safeFiniteNonNeg(c.elapsedMs, MAX_LATENCY_MS);
  const ttfbPts = Math.max(0, Math.round(220 - ttfbMs / 10));
  const elapsedPts = Math.max(0, Math.round(180 - elapsedMs / 40));
  const rawWr = opts?.winRate;
  const winRate = typeof rawWr === 'number' && Number.isFinite(rawWr) ? Math.max(0, Math.min(1, rawWr)) : 0.5;
  const profilePts = profileActive
    ? scoreStreamForProfile(
        {
          url: c.url,
          label: c.label,
          qualityHeight: rawH,
          source: opts?.source ?? c.host ?? c.via,
          meta: c.meta
        },
        opts!.autoPlayProfile
      )
    : 0;
  // Profile prefs (avoid Dolby Vision, max resolution, max size, preferred audio, cached/debrid)
  // must be able to override a quality-tier gain, so their score is weighted above the tier step.
  const total = qualPts + bwPts + ttfbPts + elapsedPts + Math.round((winRate - 0.5) * 120) + profilePts * 4;
  return Number.isFinite(total) ? total : 0;
}

function linkAbort(parent: AbortSignal, child: AbortController): () => void {
  if (parent.aborted) {
    child.abort();
    return () => undefined;
  }
  const onAbort = (): void => child.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

function pickBackups(ordered: RaceStreamCandidate[], winner: RaceStreamCandidate, cap: number): RaceStreamCandidate[] {
  const backups: RaceStreamCandidate[] = [];
  const seenHost = new Set<string>([cleanHost(winner.host)]);
  const rest = ordered.filter((c) => c.url !== winner.url);
  for (const c of rest) {
    const ch = cleanHost(c.host);
    if (!seenHost.has(ch)) {
      seenHost.add(ch);
      backups.push({ ...c, siteSession: undefined });
      if (backups.length >= cap) return backups;
    }
  }
  for (const c of rest) {
    if (!backups.some((b) => b.url === c.url)) {
      backups.push({ ...c, siteSession: undefined });
      if (backups.length >= cap) break;
    }
  }
  return backups;
}

export class StreamRacer {
  private cache = new Map<string, { winner: RaceStreamCandidate; backups: RaceStreamCandidate[]; at: number }>();
  private active = new Map<string, { ac: AbortController; warm: boolean; keepSessionId?: string }>();
  private inflight = new Map<
    string,
    { raceId: string; cacheKey: string; state: { warm: boolean; promote?: () => void }; promise: Promise<RaceResult>; ac: AbortController }
  >();
  private progressMap = new Map<string, RaceProgressSnapshot>();
  private hostStats = new Map<string, HostStats>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly raceSem = new Semaphore(MAX_CONCURRENT_RACES, 24);
  private prewarmFn?: (url: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => void;
  private prewarmStreamFn?: (url: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => Promise<boolean> | void;
  private seedManifestFn?: (url: string, rawText: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => void;
  private resolveInfoHashFn?: (hash: string, opts?: DebridInfoHashResolveOptions) => Promise<DebridInfoHashResolveResult | null>;
  private hasDebridEnabledFn: () => boolean = () => false;
  private queryNuvioPluginsFn?: (opts: {
    tmdb?: string;
    imdb?: string;
    mediaType: 'movie' | 'series';
    season?: number;
    episode?: number;
    allowLoopback?: boolean;
    signal?: AbortSignal;
    onItems?: (items: StremioStreamItem[]) => void;
  }) => Promise<StremioStreamItem[]>;
  private hasNuvioPluginsFn: () => boolean = () => false;

  constructor(
    private readonly site: SiteManager,
    private readonly dispatcher: Dispatcher,
    private readonly blocklist: Blocklist,
    private readonly log: Logger,
    private readonly broadcast: (type: string, data: unknown) => void,
    private readonly getSiteRules: () => NonNullable<AppSettings['siteRules']>,
    private readonly getAdblock: () => boolean,
    private readonly statsStore?: HostStatsStore,
    private readonly getStreamAddons: () => string[] = () => []
  ) {
    if (!statsStore) return;
    const now = Date.now();
    for (const [k, raw] of Object.entries(statsStore.get() ?? {})) {
      if (!raw || typeof raw !== 'object') continue;
      const h = cleanHost(k);
      if (!h) continue;
      if (this.hostStats.size >= MAX_HOST_STATS) break;
      const cd = Number(raw.cooldownUntil);
      const ch = Number(raw.challengedUntil);
      const ewma = safeFiniteNonNeg(raw.ewmaTtfbMs, MAX_LATENCY_MS);
      const seen = Number(raw.lastSeenAt);
      this.hostStats.set(h, {
        wins: Math.floor(safeFiniteNonNeg(raw.wins, MAX_TRIAL_COUNT)),
        fails: Math.floor(safeFiniteNonNeg(raw.fails, MAX_TRIAL_COUNT)),
        avgMs: Math.round(safeFiniteNonNeg(raw.avgMs, MAX_LATENCY_MS)),
        avgHeight: Math.round(safeFiniteNonNeg(raw.avgHeight, MAX_HEIGHT)),
        cooldownUntil: Number.isFinite(cd) && cd > now ? cd : 0,
        challengedUntil: Number.isFinite(ch) && ch > now ? ch : 0,
        httpWins: Math.floor(safeFiniteNonNeg(raw.httpWins, MAX_TRIAL_COUNT)),
        httpMisses: Math.floor(safeFiniteNonNeg(raw.httpMisses, MAX_TRIAL_COUNT)),
        ...(ewma > 0 ? { ewmaTtfbMs: Math.round(ewma) } : {}),
        ...(Number.isFinite(seen) && seen > 0 ? { lastSeenAt: seen } : {})
      });
    }
  }

  setPrewarm(fn: (url: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => void): void {
    this.prewarmFn = fn;
  }

  setPrewarmStream(fn: (url: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => Promise<boolean> | void): void {
    this.prewarmStreamFn = fn;
  }

  setSeedManifest(fn: (url: string, rawText: string, headers?: Record<string, string>, opts?: { allowLoopback?: boolean }) => void): void {
    this.seedManifestFn = fn;
  }

  setInfoHashResolver(
    fn: (hash: string, opts?: DebridInfoHashResolveOptions) => Promise<DebridInfoHashResolveResult | null>,
    hasEnabled: () => boolean
  ): void {
    this.resolveInfoHashFn = fn;
    this.hasDebridEnabledFn = hasEnabled;
  }

  setNuvioPluginRunner(
    fn: NonNullable<StreamRacer['queryNuvioPluginsFn']>,
    hasEnabled: () => boolean
  ): void {
    this.queryNuvioPluginsFn = fn;
    this.hasNuvioPluginsFn = hasEnabled;
  }

  private triggerPrewarm(
    winner: RaceStreamCandidate,
    backups: RaceStreamCandidate[] = [],
    allowLoopback = false
  ): void {
    const fire = (cand?: RaceStreamCandidate): void => {
      if (!cand || !HTTP_RE.test(cand.url)) return;
      if (isBlockedUrlTarget(cand.url, { allowLoopback })) return;
      try {
        if (this.prewarmStreamFn) {
          const out = this.prewarmStreamFn(cand.url, cand.headers, { allowLoopback });
          if (out && typeof (out as Promise<unknown>).catch === 'function') {
            void (out as Promise<unknown>).catch(() => undefined);
          }
        } else {
          this.prewarmFn?.(cand.url, cand.headers, { allowLoopback });
        }
      } catch {
        /* ignore fire-and-forget prewarm failure */
      }
    };
    fire(winner);
    const topBackup = backups.find((b) => b && b.url !== winner.url && HTTP_RE.test(b.url));
    if (topBackup) fire(topBackup);
  }

  private schedulePersistStats(): void {
    if (!this.statsStore || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        this.statsStore?.set(this.getHostStats());
      } catch {
        /* ignore store write failure */
      }
    }, 1500);
    this.persistTimer.unref?.();
  }

  private ensureStats(host: string): { h: string; st: HostStats } | null {
    const h = cleanHost(host);
    if (!h) return null;
    const st = this.hostStats.get(h) ?? {
      wins: 0,
      fails: 0,
      avgMs: 0,
      avgHeight: 0,
      cooldownUntil: 0,
      challengedUntil: 0,
      httpWins: 0,
      httpMisses: 0
    };
    return { h, st };
  }

  cancel(raceId: string, keepSessionId?: string): boolean {
    const entry = this.active.get(raceId);
    if (!entry) return false;
    if (keepSessionId) entry.keepSessionId = keepSessionId;
    entry.ac.abort();
    return true;
  }

  cancelWarm(): boolean {
    let canceled = false;
    for (const entry of this.active.values()) {
      if (entry.warm) {
        entry.ac.abort();
        canceled = true;
      }
    }
    return canceled;
  }

  activeProgress(cacheKey?: string): RaceProgressSnapshot | null {
    let snap = this.progressMap.get(cacheKey || '__latest__') ?? null;
    if (!snap && cacheKey) {
      const latest = this.progressMap.get('__latest__');
      if (latest?.cacheKey === cacheKey) snap = latest;
    }
    if (!snap || !snap.active || Date.now() - snap.updatedAt > 15_000) return null;
    return { ...snap, activeHosts: [...snap.activeHosts] };
  }

  getHostStats(): Record<string, HostStats> {
    const out: Record<string, HostStats> = {};
    for (const [h, st] of this.hostStats) out[h] = { ...st };
    return out;
  }

  resetHostStats(): void {
    this.hostStats.clear();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      this.statsStore?.set({});
    } catch {
      /* ignore store write failure */
    }
  }

  recordHostOutcome(
    host: string,
    outcome: 'win' | 'fail' | 'challenged',
    elapsedMs?: number,
    qualityHeight?: number,
    ttfbMs?: number
  ): void {
    const entry = this.ensureStats(host);
    if (!entry) return;
    const { h, st } = entry;
    const now = Date.now();
    st.lastSeenAt = now;
    const alpha = 0.35;
    if (outcome === 'win') {
      st.wins = Math.min(MAX_TRIAL_COUNT, Math.floor(safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT)) + 1);
      st.cooldownUntil = 0;
      st.challengedUntil = 0;
      const safeElapsed = safeFiniteNonNeg(elapsedMs, MAX_LATENCY_MS);
      if (safeElapsed > 0) {
        const curAvg = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
        st.avgMs = curAvg > 0 ? Math.round(curAvg * (1 - alpha) + safeElapsed * alpha) : Math.round(safeElapsed);
      }
      const safeTtfb = safeFiniteNonNeg(ttfbMs, MAX_LATENCY_MS);
      if (safeTtfb > 0) {
        const curTtfb = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
        st.ewmaTtfbMs = curTtfb > 0 ? Math.round(curTtfb * (1 - alpha) + safeTtfb * alpha) : Math.round(safeTtfb);
      }
      const safeHeight = safeFiniteNonNeg(qualityHeight, MAX_HEIGHT);
      if (safeHeight > 0) {
        const curHeight = safeFiniteNonNeg(st.avgHeight, MAX_HEIGHT);
        st.avgHeight = curHeight > 0 ? Math.round(curHeight * (1 - alpha) + safeHeight * alpha) : Math.round(safeHeight);
      }
    } else if (outcome === 'challenged') {
      st.challengedUntil = now + 30 * 60_000;
    } else {
      st.fails = Math.min(MAX_TRIAL_COUNT, Math.floor(safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT)) + 1);
      const exp = Math.min(4, Math.max(0, st.fails - 1));
      st.cooldownUntil = now + Math.min(30, 2 * Math.pow(2, exp)) * 60_000;
    }
    if (!this.hostStats.has(h) && this.hostStats.size >= MAX_HOST_STATS) {
      let oldestKey: string | undefined;
      let oldestSeen = Infinity;
      for (const [k, v] of this.hostStats) {
        const seen = v.lastSeenAt ?? 0;
        if (seen < oldestSeen) {
          oldestSeen = seen;
          oldestKey = k;
        }
      }
      if (oldestKey !== undefined) this.hostStats.delete(oldestKey);
    }
    this.hostStats.set(h, st);
    this.schedulePersistStats();
  }

  /** UCB1 + EWMA adaptive host priority combining win rate, verified quality, EWMA TTFB, and exploration bonus. */
  hostPriority(host: string): number {
    const h = cleanHost(host);
    const now = Date.now();
    const st = this.hostStats.get(h);
    if (this.isChallenged(host) || (st && (st.challengedUntil > now || st.cooldownUntil > now))) return -1000;

    let totalTrials = 0;
    for (const s of this.hostStats.values()) {
      totalTrials += safeFiniteNonNeg(s.wins, MAX_TRIAL_COUNT) + safeFiniteNonNeg(s.fails, MAX_TRIAL_COUNT);
      if (totalTrials > Number.MAX_SAFE_INTEGER / 2) {
        totalTrials = Math.floor(Number.MAX_SAFE_INTEGER / 2);
        break;
      }
    }
    const logTerm = Math.log(Math.max(2, totalTrials + 2));

    const wins = st ? safeFiniteNonNeg(st.wins, MAX_TRIAL_COUNT) : 0;
    const fails = st ? safeFiniteNonNeg(st.fails, MAX_TRIAL_COUNT) : 0;
    const trials = wins + fails;

    if (!st || trials === 0) {
      // Uncooled untried mirror receives UCB1 exploration bonus so new fast mirrors are discovered
      const bonus = Math.min(45, Math.round(28 * Math.sqrt(Math.max(0, logTerm))));
      return Number.isFinite(bonus) ? bonus : 0;
    }

    const winRate = (wins + 1) / (trials + 2);
    const winScore = Math.round((winRate - 0.5) * 160) + Math.min(60, Math.round(wins * 15));
    const avgHeight = safeFiniteNonNeg(st.avgHeight, MAX_HEIGHT);
    const qualScore =
      avgHeight >= 2160 ? 65 : avgHeight >= 1440 ? 50 : avgHeight >= 1080 ? 40 : avgHeight >= 720 ? 15 : 0;
    const ewmaTtfb = safeFiniteNonNeg(st.ewmaTtfbMs, MAX_LATENCY_MS);
    const avgMs = safeFiniteNonNeg(st.avgMs, MAX_LATENCY_MS);
    const speedMs = ewmaTtfb > 0 ? ewmaTtfb : avgMs;
    const speedScore = speedMs > 0 ? Math.max(-25, Math.round(45 - speedMs / 150)) : 0;
    const ucbBonus = Math.min(40, Math.round(26 * Math.sqrt(Math.max(0, logTerm) / (trials + 1))));
    const staleDecay = fails > 0 && st.lastSeenAt && Number.isFinite(st.lastSeenAt) && now - st.lastSeenAt > 3600_000 ? 0.5 : 1;
    const failPenalty = Math.min(600, Math.round(fails * 12 * staleDecay));
    const total = winScore + qualScore + speedScore + ucbBonus - failPenalty;
    return Number.isFinite(total) ? total : 0;
  }

  private winRateFor(host: string): number {
    const rules = this.getSiteRules();
    const clean = cleanHost(host);
    const stem = siteStem(clean);
    const rule = rules[clean] ?? Object.entries(rules).find(([k]) => siteStem(k) === stem)?.[1];
    const st = this.hostStats.get(clean);
    const wins = safeFiniteNonNeg(rule?.wins, MAX_TRIAL_COUNT) + safeFiniteNonNeg(st?.wins, MAX_TRIAL_COUNT);
    const fails = safeFiniteNonNeg(rule?.fails, MAX_TRIAL_COUNT) + safeFiniteNonNeg(st?.fails, MAX_TRIAL_COUNT);
    if (wins + fails <= 0) return 0.5;
    const wr = (wins + 1) / (wins + fails + 2);
    return Number.isFinite(wr) ? Math.max(0, Math.min(1, wr)) : 0.5;
  }

  recordHttpAttempt(host: string, hit: boolean): void {
    const entry = this.ensureStats(host);
    if (!entry) return;
    if (hit) entry.st.httpWins = (entry.st.httpWins ?? 0) + 1;
    else entry.st.httpMisses = (entry.st.httpMisses ?? 0) + 1;
    this.hostStats.set(entry.h, entry.st);
    this.schedulePersistStats();
  }

  isKnownBrowserOnly(host: string): boolean {
    const st = this.hostStats.get(cleanHost(host));
    return Boolean(st && (st.httpMisses ?? 0) >= 2 && (st.httpWins ?? 0) === 0);
  }

  isChallenged(host: string): boolean {
    const clean = cleanHost(host);
    const st = this.hostStats.get(clean);
    return Boolean(this.getSiteRules()[clean]?.challenged) || Boolean(st && st.challengedUntil > Date.now());
  }

  private buildDebridCandidates(
    req: RaceRequest,
    t0: number,
    explicitMaxQuality: number
  ): {
    candidates: RaceStreamCandidate[];
    instantEligibleUrls: Set<string>;
    rawHeights: Map<string, number>;
  } {
    const candidates: RaceStreamCandidate[] = [];
    const instantEligibleUrls = new Set<string>();
    const rawHeights = new Map<string, number>();
    const list = Array.isArray(req.debridStreams) ? req.debridStreams : [];
    if (!list.length) return { candidates, instantEligibleUrls, rawHeights };

    const seen = new Set<string>();
    const profileActive = Boolean(req.autoPlayProfile && req.autoPlayProfile.enabled !== false);
    const cap = explicitMaxQuality > 0 ? explicitMaxQuality : 0;

    for (const d of list) {
      if (!d || typeof d.url !== 'string' || !HTTP_RE.test(d.url) || seen.has(d.url)) continue;
      seen.add(d.url);
      const provider = cleanHost(d.provider || '') || cleanHost(d.url) || 'debrid';
      const label = typeof d.label === 'string' && d.label.trim() ? d.label.trim() : provider;
      const parsedMeta = parseStreamMetaTags(`${label} ${d.url}`);
      const mergedMeta: StreamMetaTags = {
        ...parsedMeta,
        ...(d.meta ?? {}),
        cached: d.meta?.cached !== undefined ? d.meta.cached : true
      };
      if (typeof d.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) && d.sizeBytes > 0 && !mergedMeta.sizeBytes) {
        mergedMeta.sizeBytes = d.sizeBytes;
      }
      const detected = detectStreamType(d.url);
      const streamType: StreamType = detected !== 'unknown' ? detected : localMediaStreamType(label || d.url);
      const rawH = inferHeightFromUrl(`${label} ${d.url}`);
      const cappedH = cap > 0 && rawH > cap ? cap : rawH;
      const cand: RaceStreamCandidate = {
        url: d.url,
        type: streamType,
        host: provider,
        siteUrl: d.url,
        pageUrl: d.url,
        qualityHeight: cappedH,
        qualityLabel: formatQualityLabel(cappedH),
        bandwidth: 0,
        ttfbMs: 1,
        elapsedMs: Math.max(1, Date.now() - t0),
        score: 0,
        via: 'addon',
        label,
        meta: mergedMeta
      };
      const tier0Bonus = profileActive ? 0 : 260;
      cand.score =
        scoreRaceCandidate(cand, {
          maxQuality: explicitMaxQuality,
          winRate: this.winRateFor(provider),
          has4kHint: rawH >= 2160,
          autoPlayProfile: req.autoPlayProfile,
          rawQualityHeight: rawH,
          source: provider
        }) + tier0Bonus;
      rawHeights.set(cand.url, rawH);
      if (!isAutoPlayProfileViolation(cand, rawH, req.autoPlayProfile)) {
        instantEligibleUrls.add(cand.url);
      }
      candidates.push(cand);
    }

    candidates.sort((a, b) => b.score - a.score);
    return { candidates, instantEligibleUrls, rawHeights };
  }

  async tryStreamAddons(
    req: RaceRequest,
    t0: number,
    maxQuality: number,
    signal: AbortSignal,
    onCandidate?: (c: RaceStreamCandidate) => void,
    onAddonBatchDone?: () => void
  ): Promise<RaceStreamCandidate[]> {
    const allowLoopback = Boolean(req.allowLoopback);
    const addonUrls = (req.streamAddons ?? this.getStreamAddons()).filter(
      (u) => HTTP_RE.test(u) && !isBlockedUrlTarget(u, { allowLoopback })
    );
    const runNuvio = Boolean(this.queryNuvioPluginsFn && this.hasNuvioPluginsFn());
    if ((!addonUrls.length && !runNuvio) || (!req.imdb && !req.tmdb) || signal.aborted) return [];
    const canResolveHash = Boolean(this.resolveInfoHashFn && this.hasDebridEnabledFn());

    const profileActive = Boolean(req.autoPlayProfile && req.autoPlayProfile.enabled !== false);
    const rankBatch = <T extends { url: string; label?: string; qualityLabel: string; qualityHeight: number; addonHost: string; meta?: StreamMetaTags }>(
      items: T[]
    ): T[] => {
      if (!profileActive || items.length <= 1) return items;
      const modScore = (nativeMod as ExtendedNativeMod).scoreRankStreamsNative;
      const addonScore = (getNativeAddon() as ExtendedNativeAddon | null)?.scoreRankStreamsNative;
      const scoreFn = typeof modScore === 'function' ? modScore : typeof addonScore === 'function' ? addonScore : null;
      if (scoreFn) {
        try {
          const payload = items.map((a, idx) => ({
            index: idx,
            url: a.url,
            label: a.label,
            quality: a.qualityLabel,
            qualityHeight: a.qualityHeight,
            source: a.addonHost,
            meta: a.meta
          }));
          const rawOut = scoreFn(JSON.stringify(payload), JSON.stringify(req.autoPlayProfile));
          if (typeof rawOut === 'string' && rawOut.length > 0) {
            const parsed = JSON.parse(rawOut) as Array<{ index?: number; url?: string }>;
            if (Array.isArray(parsed) && parsed.length > 0) {
              const mapped: T[] = [];
              const seenIdx = new Set<number>();
              for (const row of parsed) {
                const idx = typeof row?.index === 'number' ? row.index : items.findIndex((it) => it.url === row?.url);
                if (idx >= 0 && idx < items.length && !seenIdx.has(idx)) {
                  seenIdx.add(idx);
                  mapped.push(items[idx]);
                }
              }
              if (mapped.length === items.length) return mapped;
            }
          }
        } catch { /* fall back to O(N) JS ranking */ }
      }
      // O(N) precomputed Schwartzian transform (avoids O(N log N) scoreStreamForProfile calls)
      return items
        .map((it, idx) => ({
          it,
          idx,
          score: scoreStreamForProfile(
            { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: it.qualityHeight, source: it.addonHost, meta: it.meta },
            req.autoPlayProfile
          )
        }))
        .sort((a, b) => b.score - a.score || a.idx - b.idx)
        .map((x) => x.it);
    };

    const verified: RaceStreamCandidate[] = [];
    const totalProbeCap = req.enumerate ? Math.max(4, Math.min(16, req.maxResults ?? 16)) : 6;
    const perAddonCap = req.enumerate ? totalProbeCap : 4;
    const maxHashResolves = req.enumerate ? 6 : 3;
    const probedUrls = new Set<string>();
    const resolvedHashes = new Set<string>();
    const probeTasks: Array<Promise<void>> = [];

    const handleBatch = (batch: StremioStreamItem[]): void => {
      if (signal.aborted || !batch.length || probedUrls.size >= totalProbeCap) return;
      const rankedBatch = rankBatch(batch);
      let batchCount = 0;
      const batchProbes: Array<Promise<void>> = [];
      for (const it of rankedBatch) {
        if (signal.aborted || probedUrls.size >= totalProbeCap || batchCount >= perAddonCap) break;

        if (it.infoHash && !HTTP_RE.test(it.url)) {
          if (!canResolveHash || !this.resolveInfoHashFn) continue;
          const hKey = `${it.infoHash}:${it.fileIdx ?? ''}`;
          if (resolvedHashes.has(hKey) || resolvedHashes.size >= maxHashResolves) continue;
          resolvedHashes.add(hKey);
          batchCount += 1;
          const p = this.resolveInfoHashFn(it.infoHash, {
            fileIdx: it.fileIdx,
            filename: it.filename,
            season: req.season,
            episode: req.episode,
            sources: it.sources,
            allowLoopback,
            signal,
            timeoutMs: 3500
          }).then(async (resolved) => {
            if (!resolved || signal.aborted || probedUrls.has(resolved.url)) return;
            probedUrls.add(resolved.url);
            const provTag = resolved.provider.toUpperCase();
            const cand = await this.probeAndScore(
              {
                url: resolved.url,
                type: resolved.streamType ?? it.type,
                headers: it.headers,
                subtitles: it.subtitles,
                qualityHeight: it.qualityHeight,
                qualityLabel: it.qualityLabel,
                label: `${it.label} · ${provTag}`,
                meta: { ...(it.meta ?? {}), cached: true, ...(resolved.sizeBytes && !it.meta?.sizeBytes ? { sizeBytes: resolved.sizeBytes } : {}) }
              },
              {
                host: it.addonHost,
                siteUrl: resolved.url,
                pageUrl: resolved.url,
                via: 'addon',
                startedAt: t0,
                maxQuality,
                autoPlayProfile: req.autoPlayProfile,
                has4kHint: it.qualityHeight >= 2160,
                signal,
                timeoutMs: 2200,
                allowLoopback
              }
            );
            if (cand && !signal.aborted) {
              this.recordHostOutcome(cand.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
              verified.push(cand);
              onCandidate?.(cand);
            }
          }).catch(() => undefined);
          batchProbes.push(p);
          probeTasks.push(p);
          continue;
        }

        if (!HTTP_RE.test(it.url) || probedUrls.has(it.url)) continue;
        probedUrls.add(it.url);
        batchCount += 1;
        const p = this.probeAndScore(
          { url: it.url, type: it.type, headers: it.headers, subtitles: it.subtitles, qualityHeight: it.qualityHeight, qualityLabel: it.qualityLabel, label: it.label, meta: it.meta },
          {
            host: it.addonHost,
            siteUrl: it.url,
            pageUrl: it.url,
            via: 'addon',
            startedAt: t0,
            maxQuality,
            autoPlayProfile: req.autoPlayProfile,
            has4kHint: it.qualityHeight >= 2160,
            signal,
            timeoutMs: 1800,
            allowLoopback
          }
        ).then((cand) => {
          if (cand && !signal.aborted) {
            this.recordHostOutcome(cand.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
            verified.push(cand);
            onCandidate?.(cand);
          }
        }).catch(() => undefined);
        batchProbes.push(p);
        probeTasks.push(p);
      }
      if (batchProbes.length && onAddonBatchDone) {
        void Promise.all(batchProbes).then(() => {
          if (!signal.aborted) onAddonBatchDone();
        });
      }
    };

    const mediaType = req.mediaType ?? (req.season || req.episode ? 'series' : 'movie');
    const runners: Array<Promise<unknown>> = [];
    if (addonUrls.length) {
      // Streaming fan-in: start probing each addon's streams the moment it responds so one slow/dead addon never stalls fast addons.
      runners.push(
        queryStreamAddons(addonUrls, {
          imdb: req.imdb,
          tmdb: req.tmdb,
          type: mediaType,
          season: req.season,
          episode: req.episode,
          dispatcher: this.dispatcher,
          signal,
          timeoutMs: 2500,
          allowLoopback,
          includeInfoHash: canResolveHash,
          onItems: handleBatch
        })
      );
    }
    if (runNuvio && this.queryNuvioPluginsFn) {
      runners.push(
        this.queryNuvioPluginsFn({
          tmdb: req.tmdb,
          imdb: req.imdb,
          mediaType,
          season: req.season,
          episode: req.episode,
          allowLoopback,
          signal,
          onItems: handleBatch
        }).catch(() => [])
      );
    }
    if (runners.length) await Promise.all(runners);
    if (probeTasks.length) await Promise.all(probeTasks);
    return verified.sort((a, b) => b.score - a.score);
  }

  async probeAndScore(
    stream: {
      url: string;
      type?: string;
      headers?: Record<string, string>;
      subtitles?: SiteSubtitle[];
      qualityHeight?: number;
      qualityLabel?: string;
      bandwidth?: number;
      manifestVerified?: boolean;
      ttfbMs?: number;
      label?: string;
      meta?: StreamMetaTags;
    },
    meta: {
      host: string;
      siteUrl: string;
      pageUrl: string;
      siteSession?: string;
      via: RaceStreamCandidate['via'];
      startedAt: number;
      maxQuality?: number;
      autoPlayProfile?: AutoPlayProfile;
      has4kHint?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
      allowBrowserFallback?: boolean;
      allowLoopback?: boolean;
    }
  ): Promise<RaceStreamCandidate | null> {
    const type = (stream.type as StreamType | undefined) || detectStreamType(stream.url);
    const browserH = Number(stream.qualityHeight ?? 0) || 0;
    const cap = meta.maxQuality && meta.maxQuality > 0 ? meta.maxQuality : 0;
    const profileActive = Boolean(meta.autoPlayProfile && meta.autoPlayProfile.enabled !== false);
    const profileMaxQ =
      profileActive && meta.autoPlayProfile?.maxResolution ? Number(meta.autoPlayProfile.maxResolution) || 0 : 0;
    const probeMaxQ = cap > 0 && profileMaxQ > 0 ? Math.min(cap, profileMaxQ) : (cap || profileMaxQ);

    const buildCand = (rawH: number, bandwidth: number, ttfbMs: number, fallbackLabel: string, penalty = 0): RaceStreamCandidate => {
      const cappedH = cap > 0 && rawH > cap ? cap : rawH;
      const fmt = formatQualityLabel(cappedH);
      const base: RaceStreamCandidate = {
        url: stream.url,
        type: type === 'unknown' ? 'hls' : type,
        headers: stream.headers,
        subtitles: stream.subtitles,
        host: meta.host,
        siteUrl: meta.siteUrl,
        pageUrl: meta.pageUrl,
        ...(meta.siteSession ? { siteSession: meta.siteSession } : {}),
        qualityHeight: cappedH,
        qualityLabel: fmt !== 'Auto' ? fmt : (stream.qualityLabel || fallbackLabel),
        bandwidth,
        ttfbMs: Math.max(1, ttfbMs),
        elapsedMs: Math.max(1, Date.now() - meta.startedAt),
        score: 0,
        via: meta.via,
        ...(stream.label ? { label: stream.label } : {}),
        ...(stream.meta ? { meta: stream.meta } : {})
      };
      base.score =
        scoreRaceCandidate(base, {
          maxQuality: meta.maxQuality,
          winRate: this.winRateFor(meta.host),
          has4kHint: meta.has4kHint,
          autoPlayProfile: meta.autoPlayProfile,
          rawQualityHeight: rawH,
          source: meta.host
        }) + penalty;
      return base;
    };

    // Zero-RTT fast-path: Chromium already verified HTTP 200 manifest and parsed height/bitrate.
    if (stream.manifestVerified && browserH > 0 && HTTP_RE.test(stream.url)) {
      return buildCand(browserH, Number(stream.bandwidth ?? 0) || 0, Number(stream.ttfbMs ?? 250) || 250, 'Auto');
    }

    const probe = await probeStreamQuality(stream.url, type, stream.headers ?? {}, {
      dispatcher: this.dispatcher,
      maxQuality: probeMaxQ || undefined,
      timeoutMs: meta.timeoutMs ?? 1800,
      signal: meta.signal,
      allowLoopback: meta.allowLoopback,
      onManifest: (u, rawText) => this.seedManifestFn?.(u, rawText, stream.headers ?? {}, { allowLoopback: meta.allowLoopback })
    });
    const fatalDead = probe.htmlRejected || probe.status === 404 || probe.status === 410;
    if (!probe.ok && (!meta.allowBrowserFallback || (fatalDead && !browserH))) return null;
    const rawH = probe.ok
      ? (probe.nativeHeight || probe.height || browserH || inferHeightFromUrl(stream.url))
      : (browserH || inferHeightFromUrl(stream.url));
    return buildCand(
      rawH,
      probe.bandwidth || Number(stream.bandwidth ?? 0) || 0,
      probe.ok ? probe.ttfbMs : (browserH > 0 ? 450 : 1200),
      probe.qualityLabel,
      !probe.ok && browserH === 0 ? -150 : 0
    );
  }

  putCache(key: string, winner: RaceStreamCandidate, backups: RaceStreamCandidate[], allowLoopback = false): void {
    this.triggerPrewarm(winner, backups, allowLoopback);
    if (!key) return;
    this.cache.delete(key);
    if (this.cache.size >= RACE_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(key, { winner: { ...winner }, backups: backups.map((b) => ({ ...b })), at: Date.now() });
  }

  async checkCache(
    cacheKey: string,
    maxQuality: number,
    startedAt: number,
    signal?: AbortSignal,
    allowLoopback = false
  ): Promise<{ winner: RaceStreamCandidate; backups: RaceStreamCandidate[] } | null> {
    if (!cacheKey) return null;
    const cached = this.cache.get(cacheKey);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (!cached || age >= RACE_CACHE_TTL_MS) return null;

    if (age < RACE_CACHE_FRESH_ZERO_RTT_MS) {
      this.triggerPrewarm(cached.winner, cached.backups, allowLoopback);
      return {
        winner: { ...cached.winner, elapsedMs: Math.max(1, Date.now() - startedAt), via: 'cache' },
        backups: cached.backups
      };
    }

    const candidates = [cached.winner, ...cached.backups.slice(0, 1)];
    const probes = await Promise.all(
      candidates.map((c) =>
        probeStreamQuality(c.url, c.type, c.headers ?? {}, {
          dispatcher: this.dispatcher,
          maxQuality,
          timeoutMs: 1100,
          signal,
          allowLoopback,
          onManifest: (u, rawText) => this.seedManifestFn?.(u, rawText, c.headers ?? {}, { allowLoopback })
        })
      )
    );
    const aliveIdx = probes.findIndex((p) => p.ok);
    if (aliveIdx < 0) {
      this.cache.delete(cacheKey);
      return null;
    }
    const chosen = candidates[aliveIdx];
    const restBackups = [cached.winner, ...cached.backups].filter((b) => b.url !== chosen.url);
    const winner: RaceStreamCandidate = {
      ...chosen,
      ttfbMs: probes[aliveIdx].ttfbMs,
      elapsedMs: Math.max(1, Date.now() - startedAt),
      via: 'cache'
    };
    this.cache.set(cacheKey, { winner: { ...winner }, backups: restBackups, at: Date.now() });
    this.triggerPrewarm(winner, restBackups, allowLoopback);
    return { winner, backups: restBackups };
  }

  async tryHttpSite(
    item: RaceSiteInput,
    t0: number,
    maxQuality: number,
    signal: AbortSignal,
    onChallenged?: (host: string) => void,
    autoPlayProfile?: AutoPlayProfile,
    allowLoopback = false
  ): Promise<RaceStreamCandidate | null> {
    if (item.search || !HTTP_RE.test(item.url) || signal.aborted) return null;
    const localAc = new AbortController();
    const unlink = linkAbort(signal, localAc);
    const timer = setTimeout(() => localAc.abort(), 2400);
    timer.unref?.();
    try {
      const res = await extractFromPage(item.url, {
        adblock: this.getAdblock(),
        dispatcher: this.dispatcher,
        log: this.log,
        blocked: (h) => this.blocklist.blocked(h),
        timeoutMs: 2200,
        signal: localAc.signal,
        followIframes: true,
        allowLoopback
      });
      if (res.challenged) {
        this.recordHostOutcome(item.host, 'challenged');
        onChallenged?.(item.host);
        return null;
      }
      if (!res?.streams.length || signal.aborted) {
        if (res?.needsBrowser && !res.error && !signal.aborted) this.recordHttpAttempt(item.host, false);
        return null;
      }
      this.recordHttpAttempt(item.host, true);
      const top = [...res.streams]
        .sort((a, b) => {
          const ha = inferHeightFromUrl(a.url) + (a.type === 'hls' ? 20 : a.type === 'dash' ? 10 : 0);
          const hb = inferHeightFromUrl(b.url) + (b.type === 'hls' ? 20 : b.type === 'dash' ? 10 : 0);
          return hb - ha;
        })
        .slice(0, 3);
      const instantH = maxQuality > 0 ? Math.min(maxQuality, 2160) : 2160;
      const probeAc = new AbortController();
      const unlinkProbe = linkAbort(signal, probeAc);
      try {
        const valid: RaceStreamCandidate[] = [];
        let fastHit: RaceStreamCandidate | null = null;
        await new Promise<void>((resolve) => {
          let pending = top.length;
          for (const s of top) {
            void this.probeAndScore(s, {
              host: item.host,
              siteUrl: item.url,
              pageUrl: res.pageUrl || item.url,
              via: 'http',
              startedAt: t0,
              maxQuality,
              autoPlayProfile,
              has4kHint: item.has4k,
              signal: probeAc.signal,
              timeoutMs: 1500,
              allowLoopback
            })
              .then((cand) => {
                if (!cand) return;
                valid.push(cand);
                if (!fastHit && cand.qualityHeight >= instantH) {
                  fastHit = cand;
                  probeAc.abort();
                  resolve();
                }
              })
              .catch(() => undefined)
              .finally(() => {
                if (--pending <= 0) resolve();
              });
          }
        });
        return fastHit ?? (valid.length ? valid.sort((a, b) => b.score - a.score)[0] : null);
      } finally {
        probeAc.abort();
        unlinkProbe();
      }
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      localAc.abort();
      unlink();
    }
  }

  private async tryBrowserSite(
    item: RaceSiteInput,
    opts: {
      title?: string;
      year?: string;
      t0: number;
      maxQuality: number;
      autoPlayProfile?: AutoPlayProfile;
      timeoutMs: number;
      via: RaceStreamCandidate['via'];
      signal: AbortSignal;
      createdSessions: Set<string>;
      onCandidate?: (c: RaceStreamCandidate) => void;
      allowLoopback?: boolean;
    }
  ): Promise<RaceStreamCandidate | null> {
    if (!this.site.available() || opts.signal.aborted) return null;
    let sessionId = '';
    let wasChallenged = false;
    const probedUrls = new Set<string>();
    const pendingProbes: Array<Promise<void>> = [];
    let bestLocal: RaceStreamCandidate | null = null;
    let settled = false;
    let resolveWait!: () => void;
    const waitDone = new Promise<void>((r) => {
      resolveWait = r;
    });
    const finishWait = (): void => {
      if (settled) return;
      settled = true;
      resolveWait();
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => finishWait();
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const inspectSnap = (snap: SiteSnapshot): void => {
      if (snap.id) {
        sessionId = snap.id;
        opts.createdSessions.add(snap.id);
      }
      if (snap.challenged) {
        wasChallenged = true;
        this.recordHostOutcome(item.host, 'challenged');
        finishWait();
        return;
      }
      if (snap.step === 'failed') {
        finishWait();
        return;
      }
      for (const st of snap.streams.slice(0, 2)) {
        if (!st?.url || probedUrls.has(st.url)) continue;
        probedUrls.add(st.url);
        pendingProbes.push(
          this.probeAndScore(
            { ...st, subtitles: snap.subtitles },
            {
              host: item.host,
              siteUrl: item.url,
              pageUrl: snap.url || item.url,
              siteSession: snap.id || sessionId,
              via: opts.via,
              startedAt: opts.t0,
              maxQuality: opts.maxQuality,
              autoPlayProfile: opts.autoPlayProfile,
              has4kHint: item.has4k,
              signal: opts.signal,
              timeoutMs: 1800,
              allowBrowserFallback: true,
              allowLoopback: opts.allowLoopback
            }
          ).then((cand) => {
            if (!cand) return;
            this.recordHostOutcome(item.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
            if (!bestLocal || cand.score > bestLocal.score) bestLocal = cand;
            opts.onCandidate?.(cand);
            const tabPeak = opts.maxQuality > 0 ? Math.min(opts.maxQuality, 2160) : 2160;
            const hitTabTarget = item.has4k && tabPeak >= 2160
              ? cand.qualityHeight >= 2160
              : cand.qualityHeight >= Math.min(tabPeak, 1080);
            if (hitTabTarget || (snap.step === 'ready' && probedUrls.size >= 1 && !item.has4k)) finishWait();
          }).catch(() => undefined)
        );
      }
      if (snap.step === 'ready' && snap.streams.length > 0 && pendingProbes.length > 0) {
        void Promise.allSettled(pendingProbes).then(finishWait);
      }
    };

    try {
      const created = await this.site.open(
        {
          url: item.url,
          title: opts.title ? `${opts.title} · ${item.host}` : item.host,
          search: item.search ? (item.query ?? opts.title) : undefined,
          year: opts.year,
          autoPlay: true,
          lightweight: true,
          silent: true,
          allowLoopback: opts.allowLoopback
        },
        (ev: SiteEvent) => {
          if (ev.kind === 'state') inspectSnap(ev.site);
          else if (ev.kind === 'close') finishWait();
        }
      );
      if (created.id) {
        sessionId = created.id;
        opts.createdSessions.add(created.id);
      }
      if (opts.signal.aborted) {
        if (created.id) {
          opts.createdSessions.delete(created.id);
          await this.site.close(created.id).catch(() => undefined);
        }
        return null;
      }
      // Arm per-site timeout after browser/page creation so cold Chromium startup never starves the site.
      timer = setTimeout(finishWait, opts.timeoutMs);
      timer.unref?.();
      inspectSnap(created);
      await waitDone;
      if (!opts.signal.aborted && pendingProbes.length) {
        const probeGrace = raceDelay(900, opts.signal);
        try {
          await Promise.race([Promise.allSettled(pendingProbes), probeGrace.promise]);
        } finally {
          probeGrace.cancel();
        }
      }
    } catch {
      /* failed site moves on */
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (!bestLocal && sessionId) {
        opts.createdSessions.delete(sessionId);
        void this.site.close(sessionId).catch(() => undefined);
      }
    }
    if (!bestLocal && !wasChallenged && !opts.signal.aborted) this.recordHostOutcome(item.host, 'fail');
    return bestLocal;
  }

  warmRace(req: RaceRequest): { started: boolean; cached: boolean; raceId?: string } {
    const cacheKey = req.cacheKey ?? '';
    if (cacheKey) {
      const c = this.cache.get(cacheKey);
      if (c && Date.now() - c.at < RACE_CACHE_TTL_MS) return { started: false, cached: true };
      const existing = this.inflight.get(cacheKey);
      if (existing && !existing.ac.signal.aborted) return { started: false, cached: false, raceId: existing.raceId };
    }
    if ([...this.active.values()].some((v) => !v.warm)) return { started: false, cached: false };
    this.cancelWarm();
    const warmConc = req.concurrency ?? (os.totalmem() >= 4 * 1024 ** 3 ? 3 : 2);
    const { raceId, promise } = this.launchRace({ ...req, concurrency: warmConc }, { warm: true });
    void promise.catch(() => undefined);
    return { started: true, cached: false, raceId };
  }

  /** True when a non-expired race cache entry or active inflight race exists for cacheKey (0-RTT fast-path check). */
  hasFreshCache(cacheKey?: string): boolean {
    if (!cacheKey) return false;
    const c = this.cache.get(cacheKey);
    if (c && Date.now() - c.at < RACE_CACHE_TTL_MS) return true;
    const existing = this.inflight.get(cacheKey);
    return Boolean(existing && !existing.ac.signal.aborted);
  }

  race(req: RaceRequest): Promise<RaceResult> {
    const cacheKey = req.cacheKey ?? '';
    const existing = !req.forceFresh && !req.enumerate && cacheKey ? this.inflight.get(cacheKey) : undefined;
    const keepRaceId = existing && !existing.ac.signal.aborted ? existing.raceId : '';
    for (const [id, entry] of this.active) {
      if (entry.warm && id !== keepRaceId) entry.ac.abort();
    }
    if (existing && !existing.ac.signal.aborted) {
      existing.state.warm = false;
      const activeEntry = this.active.get(existing.raceId);
      if (activeEntry) activeEntry.warm = false;
      existing.state.promote?.();
      return existing.promise;
    }
    return this.launchRace(req, { warm: false }).promise;
  }

  private launchRace(req: RaceRequest, opts: { warm: boolean }): { raceId: string; promise: Promise<RaceResult> } {
    const raceId = `race-${++raceSeq}-${Math.random().toString(36).slice(2, 7)}`;
    const ac = new AbortController();
    const unlinkReq = req.signal ? linkAbort(req.signal, ac) : () => undefined;
    const state: { warm: boolean; promote?: () => void } = { warm: opts.warm };
    const cacheKey = req.cacheKey ?? '';
    this.active.set(raceId, { ac, warm: opts.warm });
    const promise = this.raceInternal(raceId, ac, state, req).finally(unlinkReq);
    if (cacheKey && !req.enumerate) this.inflight.set(cacheKey, { raceId, cacheKey, state, promise, ac });
    return { raceId, promise };
  }

  private async raceInternal(
    raceId: string,
    ac: AbortController,
    state: { warm: boolean; promote?: () => void },
    req: RaceRequest
  ): Promise<RaceResult> {
    const t0 = Date.now();
    const allowLoopback = Boolean(req.allowLoopback);
    const cacheKey = req.cacheKey ?? '';
    const createdSessions = new Set<string>();
    let releaseRace: (() => void) | null = null;
    try {
      releaseRace = await this.raceSem.acquire(ac.signal);
    } catch {
      this.active.delete(raceId);
      if (cacheKey && this.inflight.get(cacheKey)?.raceId === raceId) this.inflight.delete(cacheKey);
      return { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0, error: ac.signal.aborted ? 'Race canceled' : 'Server busy: too many concurrent races' };
    }
    const reqMaxQuality = Number(req.maxQuality ?? 0) || 0;
    const profileActive = Boolean(req.autoPlayProfile && req.autoPlayProfile.enabled !== false);
    const profileMaxQuality =
      profileActive && req.autoPlayProfile?.maxResolution ? Number(req.autoPlayProfile.maxResolution) || 0 : 0;
    const maxQuality =
      reqMaxQuality > 0 && profileMaxQuality > 0
        ? Math.min(reqMaxQuality, profileMaxQuality)
        : (reqMaxQuality || profileMaxQuality);
    const deduped: RaceSiteInput[] = [];
    const seenSite = new Set<string>();
    for (const s of req.sites ?? []) {
      if (!s || !HTTP_RE.test(s.url) || isBlockedUrlTarget(s.url, { allowLoopback })) continue;
      const item = { ...s, host: s.host || cleanHost(s.url) };
      const k = siteKey(item);
      if (!seenSite.has(k)) {
        seenSite.add(k);
        deduped.push(item);
      }
    }

    let winnerSessionId = '';
    let tried = 0;
    const bgAc = new AbortController();
    const unlinkBg = linkAbort(ac.signal, bgAc);

    const emitProgress = (activeHosts: string[], verified: RaceStreamCandidate[], total: number): void => {
      const top = verified.reduce<RaceStreamCandidate | null>((best, c) => (!best || c.score > best.score ? c : best), null);
      const sortedStreams = verified.length ? [...verified].sort((a, b) => b.score - a.score).slice(0, 16) : undefined;
      const payload: RaceProgressSnapshot = {
        raceId,
        cacheKey,
        active: !ac.signal.aborted,
        activeHosts,
        tried,
        total,
        bestQuality: top?.qualityLabel ?? '',
        bestHost: top?.host ?? '',
        elapsedMs: Date.now() - t0,
        updatedAt: Date.now(),
        ...(sortedStreams ? { streams: sortedStreams } : {})
      };
      if (this.progressMap.size > 32) {
        const now = Date.now();
        for (const [k, v] of this.progressMap) {
          if (now - v.updatedAt > 60_000) this.progressMap.delete(k);
        }
      }
      if (cacheKey) this.progressMap.set(cacheKey, payload);
      this.progressMap.set('__latest__', payload);
      this.broadcast('race:progress', {
        raceId,
        activeHosts,
        tried,
        total,
        bestQuality: payload.bestQuality,
        bestHost: payload.bestHost,
        elapsedMs: payload.elapsedMs,
        ...(sortedStreams ? { streams: sortedStreams } : {})
      });
    };

    const promoteWinnerSession = (cand: RaceStreamCandidate): RaceStreamCandidate => {
      winnerSessionId = state.warm ? '' : (cand.siteSession ?? '');
      if (winnerSessionId) {
        const s = this.site.get(winnerSessionId);
        s?.setLightweight(false);
        s?.setSilent(false);
      }
      return state.warm && cand.siteSession ? { ...cand, siteSession: undefined } : cand;
    };

    try {
      const configuredAddons = (req.streamAddons ?? this.getStreamAddons()).filter(
        (u) => HTTP_RE.test(u) && !isBlockedUrlTarget(u, { allowLoopback })
      );
      const hasAddonTargets = (configuredAddons.length > 0 || this.hasNuvioPluginsFn()) && Boolean(req.imdb || req.tmdb);
      const safePreferredUrl =
        req.preferredUrl && HTTP_RE.test(req.preferredUrl) && !isBlockedUrlTarget(req.preferredUrl, { allowLoopback })
          ? req.preferredUrl
          : undefined;
      const debridBatch = this.buildDebridCandidates(req, t0, reqMaxQuality);
      const hasDebridTargets = debridBatch.candidates.length > 0;
      if (!deduped.length && !safePreferredUrl && !hasAddonTargets && !hasDebridTargets) {
        return { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0, error: 'No candidate sites' };
      }

      // Step 0: Short-TTL race cache (checked before sticky so warm pre-races return in 0-RTT).
      if (!req.enumerate && cacheKey && !req.forceFresh && !ac.signal.aborted) {
        const hit = await this.checkCache(cacheKey, maxQuality, t0, ac.signal, allowLoopback);
        if (hit) {
          return {
            ok: true,
            raceId,
            winner: hit.winner,
            backups: hit.backups,
            tried: Math.max(tried, 1),
            elapsedMs: hit.winner.elapsedMs,
            fromCache: true
          };
        }
      }

      const skippedKeys = new Set<string>();
      const verified: RaceStreamCandidate[] = [];
      const rawHeightByUrl = new Map<string, number>(debridBatch.rawHeights);
      const addVerified = (cand: RaceStreamCandidate): void => {
        if (!verified.some((v) => v.url === cand.url)) verified.push(cand);
      };
      let notifySettle: (() => void) | null = null;
      const bgPromises: Array<Promise<void>> = [];
      const targetH = maxQuality > 0 ? Math.min(maxQuality, 1080) : 1080;
      const peakH = maxQuality > 0 ? Math.min(maxQuality, 2160) : 2160;
      const has4kPotential = (maxQuality === 0 || maxQuality >= 2160) && deduped.some((s) => Boolean(s.has4k));
      const instantTargetH = has4kPotential ? peakH : targetH;
      const enumerate = Boolean(req.enumerate);
      const minQ = Number(req.minQuality ?? 0) || 0;
      const onlyQ = Array.isArray(req.onlyQualities) && req.onlyQualities.length ? req.onlyQualities : null;
      const hasQualityFilter = Boolean(minQ || onlyQ);

      const maybeInstantWin = (): RaceResult | null => {
        if (enumerate || hasQualityFilter || ac.signal.aborted) return null;
        const instant = verified
          .filter((v) => {
            const rawH = rawHeightByUrl.get(v.url) ?? v.qualityHeight;
            if (isAutoPlayProfileViolation(v, rawH, req.autoPlayProfile)) return false;
            if (debridBatch.instantEligibleUrls.has(v.url)) {
              return !has4kPotential || v.qualityHeight >= peakH || v.qualityHeight === 0;
            }
            return v.qualityHeight >= instantTargetH;
          })
          .sort((a, b) => b.score - a.score)[0];
        if (!instant) return null;
        const ordered = [...verified].sort((a, b) => b.score - a.score);
        const backups = ordered.filter((v) => v.url !== instant.url).slice(0, 4);
        this.putCache(cacheKey, instant, backups, allowLoopback);
        return { ok: true, raceId, winner: instant, backups, tried, elapsedMs: Date.now() - t0 };
      };

      // Step 0.5: Tier-0 personal Debrid cloud matches + direct Stremio stream addons.
      if (hasDebridTargets && !ac.signal.aborted) {
        tried += debridBatch.candidates.length;
        for (const cand of debridBatch.candidates) addVerified(cand);
        emitProgress(
          ['Debrid Cloud'],
          verified,
          Math.max(1, deduped.length + configuredAddons.length + debridBatch.candidates.length)
        );
      }

      if (hasAddonTargets && !ac.signal.aborted) {
        tried += configuredAddons.length;
        emitProgress(
          hasDebridTargets ? ['Debrid Cloud', 'Stream Addons'] : ['Stream Addons'],
          verified,
          Math.max(1, deduped.length + configuredAddons.length + debridBatch.candidates.length)
        );
        let resolveFastAddon: (() => void) | null = null;
        let addonSettleTimer: ReturnType<typeof setTimeout> | null = null;
        const fastAddonReady = new Promise<void>((r) => {
          resolveFastAddon = r;
        });
        const addonP = this.tryStreamAddons(
          req,
          t0,
          reqMaxQuality,
          bgAc.signal,
          (cand) => {
            addVerified(cand);
            notifySettle?.();
          },
          () => {
            if (!enumerate && !hasQualityFilter) {
              const hasPeakWin = verified.some((v) => {
                const rawH = rawHeightByUrl.get(v.url) ?? v.qualityHeight;
                return !isAutoPlayProfileViolation(v, rawH, req.autoPlayProfile) && v.qualityHeight >= peakH;
              });
              if (hasPeakWin) {
                if (addonSettleTimer) { clearTimeout(addonSettleTimer); addonSettleTimer = null; }
                resolveFastAddon?.();
                return;
              }
              const hasTargetWin = verified.some((v) => {
                const rawH = rawHeightByUrl.get(v.url) ?? v.qualityHeight;
                return !isAutoPlayProfileViolation(v, rawH, req.autoPlayProfile) && v.qualityHeight >= targetH;
              });
              if (hasTargetWin && !addonSettleTimer) {
                // Brief 140ms window lets a parallel 4K addon finish right behind a 1080p addon
                addonSettleTimer = setTimeout(() => { addonSettleTimer = null; resolveFastAddon?.(); }, 140);
                addonSettleTimer.unref?.();
              }
            }
          }
        ).then(() => undefined, () => undefined);
        bgPromises.push(addonP);
        const addonWait = raceDelay(deduped.length > 0 || hasDebridTargets ? 350 : (enumerate ? 6500 : 4500), ac.signal);
        try {
          await Promise.race([addonP, fastAddonReady, addonWait.promise]);
        } finally {
          if (addonSettleTimer) { clearTimeout(addonSettleTimer); addonSettleTimer = null; }
          addonWait.cancel();
        }
      }

      if (hasDebridTargets || hasAddonTargets) {
        const fast = maybeInstantWin();
        if (fast) return fast;
      }

      // Step 1: Hedged sticky remembered source fast-path.
      if (!enumerate && !req.skipSticky && (safePreferredUrl || req.preferredHost)) {
        const prefClean = cleanHost(req.preferredHost ?? '');
        const prefStem = siteStem(prefClean);
        const match =
          deduped.find((s) => safePreferredUrl && s.url === safePreferredUrl) ??
          deduped.find((s) => {
            const h = cleanHost(s.host);
            return Boolean(prefClean && (h === prefClean || (prefStem && siteStem(h) === prefStem)));
          }) ??
          (safePreferredUrl
            ? { url: safePreferredUrl, host: prefClean || cleanHost(safePreferredUrl) }
            : undefined);

        if (match && !this.isChallenged(match.host) && this.hostPriority(match.host) >= 0) {
          tried += 1;
          const mKey = siteKey(match);
          skippedKeys.add(mKey);
          emitProgress([match.host], [], Math.max(1, deduped.length));
          const stickyPromise = (async (): Promise<RaceStreamCandidate | null> => {
            let cand = this.isKnownBrowserOnly(match.host)
              ? null
              : await this.tryHttpSite(match, t0, reqMaxQuality, bgAc.signal, undefined, req.autoPlayProfile, allowLoopback);
            if (!cand && !bgAc.signal.aborted) {
              cand = await this.tryBrowserSite(match, {
                title: req.title,
                year: req.year,
                t0,
                maxQuality: reqMaxQuality,
                autoPlayProfile: req.autoPlayProfile,
                timeoutMs: req.perSiteTimeoutMs ?? (match.search ? 11_000 : 9_000),
                via: 'sticky',
                signal: bgAc.signal,
                createdSessions,
                allowLoopback
              });
            } else if (cand) {
              cand.via = 'sticky';
            }
            return cand;
          })();

          const hasOthers = deduped.some((s) => siteKey(s) !== mKey);
          let stickyRace: { done: boolean; cand: RaceStreamCandidate | null };
          if (hasOthers) {
            const hedgeWait = raceDelay(Math.max(200, req.stickyHedgeMs ?? 750), ac.signal);
            try {
              stickyRace = await Promise.race([
                stickyPromise.then((cand) => ({ done: true as const, cand })),
                hedgeWait.promise.then(() => ({ done: false as const, cand: null }))
              ]);
            } finally {
              hedgeWait.cancel();
            }
          } else {
            stickyRace = { done: true as const, cand: await stickyPromise };
          }

          if (stickyRace.done && stickyRace.cand && !ac.signal.aborted) {
            this.recordHostOutcome(match.host, 'win', stickyRace.cand.elapsedMs, stickyRace.cand.qualityHeight, stickyRace.cand.ttfbMs);
            const stickyRawH = rawHeightByUrl.get(stickyRace.cand.url) ?? stickyRace.cand.qualityHeight;
            const stickyBlocked = isAutoPlayProfileViolation(stickyRace.cand, stickyRawH, req.autoPlayProfile);
            const stickyBelow4k = has4kPotential && hasOthers && stickyRace.cand.qualityHeight > 0 && stickyRace.cand.qualityHeight < peakH;
            if (!stickyBlocked && !stickyBelow4k) {
              const finalSticky = promoteWinnerSession(stickyRace.cand);
              this.putCache(cacheKey, finalSticky, [], allowLoopback);
              return { ok: true, raceId, winner: finalSticky, backups: [], tried, elapsedMs: Date.now() - t0, stickyHit: true };
            }
            addVerified(stickyRace.cand);
          }
          if (!stickyRace.done) {
            bgPromises.push(
              stickyPromise.then((cand) => {
                if (cand && !ac.signal.aborted) {
                  this.recordHostOutcome(match.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
                  addVerified(cand);
                  notifySettle?.();
                }
              }, () => undefined)
            );
          } else {
            for (const id of [...createdSessions]) {
              createdSessions.delete(id);
              await this.site.close(id).catch(() => undefined);
            }
          }
        }
      }

      // Precompute hostPriority once O(N) before sorting instead of O(N log N) inside comparator
      const remaining = deduped
        .filter((s) => !skippedKeys.has(siteKey(s)))
        .map((s, idx) => ({ s, idx, prio: this.hostPriority(s.host) }))
        .sort((a, b) => b.prio - a.prio || a.idx - b.idx)
        .map((x) => x.s);

      // Step 2: Parallel Tier-1 HTTP + 2-hop iframe pre-scrape.
      const httpTargets = remaining
        .filter((s) => !s.search && !this.isKnownBrowserOnly(s.host))
        .sort((a, b) => (this.hostStats.get(cleanHost(b.host))?.httpWins ?? 0) - (this.hostStats.get(cleanHost(a.host))?.httpWins ?? 0))
        .slice(0, 8);
      const httpHitHosts = new Set<string>();
      const httpChallengedHosts = new Set<string>();
      if (httpTargets.length && !ac.signal.aborted) {
        tried += httpTargets.length;
        emitProgress(httpTargets.slice(0, 4).map((s) => s.host), verified, remaining.length + skippedKeys.size);
        const httpPs = httpTargets.map((item) =>
          this.tryHttpSite(
            item,
            t0,
            reqMaxQuality,
            bgAc.signal,
            (chHost) => httpChallengedHosts.add(cleanHost(chHost)),
            req.autoPlayProfile,
            allowLoopback
          )
            .then((r) => {
              if (!r || ac.signal.aborted) return;
              this.recordHostOutcome(r.host, 'win', r.elapsedMs, r.qualityHeight, r.ttfbMs);
              addVerified(r);
              httpHitHosts.add(cleanHost(r.host));
              notifySettle?.();
            }, () => undefined)
        );
        bgPromises.push(...httpPs);
        const httpWait = raceDelay(180, ac.signal);
        try {
          await Promise.race([Promise.allSettled(httpPs), httpWait.promise]);
        } finally {
          httpWait.cancel();
        }
        const fast = maybeInstantWin();
        if (fast) return fast;
      }

      // Step 3: Bounded concurrent Playwright browser racing.
      const browserQueue = remaining
        .filter((s) => {
          const ch = cleanHost(s.host);
          return !httpHitHosts.has(ch) && !httpChallengedHosts.has(ch);
        })
        .slice(0, enumerate ? 10 : 12);
      const has4kContender = (maxQuality === 0 || maxQuality >= 1440) && browserQueue.some((s) => Boolean(s.has4k));

      if (this.site.available() && browserQueue.length > 0 && !ac.signal.aborted) {
        const browserT0 = Date.now();
        const memGb = Math.max(1, Math.floor(os.totalmem() / 1024 ** 3));
        const safeConc = memGb >= 8 ? 4 : memGb >= 4 ? 3 : 2;
        const fgConcurrency = Math.max(1, Math.min(4, req.concurrency && !state.warm ? req.concurrency : safeConc));
        const initialConcurrency = Math.max(1, Math.min(4, state.warm ? (req.concurrency ?? 2) : (req.concurrency ?? fgConcurrency)));
        const graceMs = req.graceMs ?? 450;
        const hdSettleMs = req.hdSettleMs ?? 500;
        const raceAc = new AbortController();
        const unlinkRace = linkAbort(ac.signal, raceAc);

        let raceDone = false;
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        let budgetTimer: ReturnType<typeof setTimeout> | null = null;
        let settleMode: 'none' | 'grace' | 'hd' = 'none';
        let resolveRace!: () => void;
        const racePromise = new Promise<void>((r) => {
          resolveRace = r;
        });
        const finishRace = (): void => {
          if (raceDone) return;
          raceDone = true;
          if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          if (budgetTimer) {
            clearTimeout(budgetTimer);
            budgetTimer = null;
          }
          raceAc.abort();
          resolveRace();
        };
        const onStep3Abort = (): void => finishRace();
        if (ac.signal.aborted) finishRace();
        else ac.signal.addEventListener('abort', onStep3Abort, { once: true });

        const armBudget = (): void => {
          if (budgetTimer || raceDone) return;
          const budget = enumerate
            ? Math.max(3_000, Math.min(30_000, req.enumerateBudgetMs ?? 16_000))
            : Math.max(6_000, Math.min(45_000, req.raceBudgetMs ?? 28_000));
          budgetTimer = setTimeout(finishRace, budget);
          budgetTimer.unref?.();
        };
        armBudget();

        const enumTarget = Math.min(Math.max(1, req.maxResults ?? 16), 6);
        const evaluateSettle = (): void => {
          if (raceDone || !verified.length) return;
          if (enumerate) {
            if (verified.length >= enumTarget) { finishRace(); return; }
            if (verified.length >= 2 && settleMode === 'none') {
              settleMode = 'grace';
              graceTimer = setTimeout(finishRace, 3_000);
              graceTimer.unref?.();
            }
            return;
          }
          const top = [...verified].sort((a, b) => b.score - a.score)[0];
          const topViolatesProfile = isAutoPlayProfileViolation(
            top,
            rawHeightByUrl.get(top.url) ?? top.qualityHeight,
            req.autoPlayProfile
          );
          if (!topViolatesProfile && (top.qualityHeight >= 2160 || (maxQuality > 0 && top.qualityHeight >= maxQuality))) {
            finishRace();
            return;
          }
          if (!topViolatesProfile && top.qualityHeight >= 1080 && top.ttfbMs <= 1200) {
            if (!req.hdSettleMs && !has4kContender && (verified.length >= 2 || browserQueue.length <= 1)) {
              finishRace();
              return;
            }
            if (settleMode !== 'hd') {
              if (graceTimer) clearTimeout(graceTimer);
              settleMode = 'hd';
              graceTimer = setTimeout(finishRace, req.hdSettleMs ?? (has4kContender ? hdSettleMs : 80));
              graceTimer.unref?.();
            }
            return;
          }
          if (settleMode === 'none') {
            settleMode = 'grace';
            const dynGrace = req.graceMs !== undefined ? graceMs : (Date.now() - browserT0 > 2500 ? Math.min(graceMs, 400) : graceMs);
            graceTimer = setTimeout(finishRace, dynGrace);
            graceTimer.unref?.();
          }
        };
        notifySettle = evaluateSettle;
        if (verified.length > 0) evaluateSettle();

        let cursor = 0;
        const activeHosts = new Set<string>();
        const workerList: Array<Promise<void>> = [];
        const spawnWorker = (): void => {
          if (raceDone || raceAc.signal.aborted || cursor >= browserQueue.length) return;
          workerList.push((async () => {
            while (!raceDone && !raceAc.signal.aborted) {
              const idx = cursor++;
              if (idx >= browserQueue.length) break;
              const item = browserQueue[idx];
              const ch = cleanHost(item.host);
              if (httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) continue;
              tried += 1;
              activeHosts.add(item.host);
              emitProgress([...activeHosts], verified, remaining.length + skippedKeys.size);
              await this.tryBrowserSite(item, {
                title: req.title,
                year: req.year,
                t0,
                maxQuality: reqMaxQuality,
                autoPlayProfile: req.autoPlayProfile,
                timeoutMs: req.perSiteTimeoutMs ?? (item.search ? 11_000 : 9_000),
                via: 'browser',
                signal: raceAc.signal,
                createdSessions,
                allowLoopback,
                onCandidate: (cand) => {
                  addVerified(cand);
                  emitProgress([...activeHosts], verified, remaining.length + skippedKeys.size);
                  evaluateSettle();
                }
              });
              activeHosts.delete(item.host);
            }
          })());
        };
        const initialCount = Math.min(initialConcurrency, browserQueue.length);
        for (let i = 0; i < initialCount; i++) spawnWorker();
        state.promote = () => {
          const extra = Math.max(0, Math.min(fgConcurrency, browserQueue.length) - workerList.length);
          for (let i = 0; i < extra; i++) spawnWorker();
        };

        const waitAllWorkers = async (): Promise<void> => {
          let checked = 0;
          while (checked < workerList.length) {
            const batch = workerList.slice(checked);
            checked = workerList.length;
            await Promise.allSettled(batch);
          }
          await Promise.allSettled(bgPromises);
          finishRace();
        };

        try {
          await Promise.race([waitAllWorkers(), racePromise]);
        } finally {
          finishRace();
          notifySettle = null;
          state.promote = undefined;
          ac.signal.removeEventListener('abort', onStep3Abort);
          unlinkRace();
        }
      } else if (bgPromises.length && !ac.signal.aborted) {
        await Promise.allSettled(bgPromises);
      }

      if (ac.signal.aborted || !verified.length) {
        return {
          ok: false,
          raceId,
          backups: [],
          tried,
          elapsedMs: Date.now() - t0,
          error: ac.signal.aborted ? 'Race canceled' : 'No working stream found across sites'
        };
      }

      const filtered = verified.filter((c) => (!minQ || c.qualityHeight >= minQ) && (!onlyQ || onlyQ.includes(c.qualityHeight)));
      if (!filtered.length) {
        return {
          ok: false,
          raceId,
          backups: [],
          tried,
          elapsedMs: Date.now() - t0,
          error: hasQualityFilter ? 'No stream matched the selected quality filter' : 'No working stream found across sites'
        };
      }

      const ordered = [...filtered].sort((a, b) => b.score - a.score);
      const winner = promoteWinnerSession(ordered[0]);
      const backups = pickBackups(ordered, winner, enumerate ? Math.max(1, Math.min(60, req.maxResults ?? 30)) : 4);
      if (!enumerate) this.putCache(cacheKey, winner, backups, allowLoopback);
      else this.triggerPrewarm(winner, backups, allowLoopback);
      return {
        ok: true,
        raceId,
        winner,
        backups,
        tried,
        elapsedMs: Date.now() - t0,
        ...(winner.via === 'sticky' ? { stickyHit: true } : {})
      };
    } finally {
      releaseRace?.();
      const callerAborted = ac.signal.aborted;
      const preservedSession = this.active.get(raceId)?.keepSessionId ?? '';
      unlinkBg();
      bgAc.abort();
      this.active.delete(raceId);
      if (cacheKey && this.inflight.get(cacheKey)?.raceId === raceId) this.inflight.delete(cacheKey);
      if (cacheKey && this.progressMap.get(cacheKey)?.raceId === raceId) this.progressMap.delete(cacheKey);
      if (this.progressMap.get('__latest__')?.raceId === raceId) this.progressMap.delete('__latest__');
      const keepId = preservedSession || (callerAborted || state.warm ? '' : winnerSessionId);
      const toClose = [...createdSessions].filter((id) => id && id !== keepId);
      if (toClose.length) await Promise.allSettled(toClose.map((id) => this.site.close(id)));
    }
  }
}
