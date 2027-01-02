import * as os from 'node:os';
import {
  DESKTOP_UA,
  detectStreamType,
  effectiveMaxQuality,
  formatQualityLabel,
  inferHeightFromTextLoose,
  isChallengeHtml,
  isTrailerOrPromoLabel,
  isTrailerOrPromoUrl,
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
import { abortableDelay, readStreamBounded, setBoundedMap, streamRequest, type Dispatcher, type Logger } from '../util';
import type { Blocklist } from '../hagezi';
import type { SiteManager } from './manager';
import type { SiteEvent, SiteSnapshot } from './site';
import { scoreRankStreamsNative } from '../native';
import { Semaphore, isBlockedUrlTarget } from '../ssrf';
import { HTTP_RE } from './constants';
import {
  inferHeightFromUrl,
  isAutoPlayProfileViolation,
  linkAbort,
  pickBackups,
  probeStreamQuality,
  scoreRaceCandidate,
  siteKey,
  type ProbeQualityResult
} from './racer-probe';
import { HostStatsTracker, type HostStats, type HostStatsStore } from './racer-stats';

export { formatQualityLabel, probeStreamQuality, scoreRaceCandidate, type ProbeQualityResult, type HostStats, type HostStatsStore };

const MAX_CONCURRENT_RACES = 4;
const RACE_CACHE_TTL_MS = 8 * 60 * 1000;

function pickTopScored(list: readonly RaceStreamCandidate[]): RaceStreamCandidate | undefined {
  let best = list[0];
  for (let i = 1; i < list.length; i++) {
    if (list[i].score > best.score) best = list[i];
  }
  return best;
}
const RACE_CACHE_FRESH_ZERO_RTT_MS = 180 * 1000;
const RACE_CACHE_MAX = 120;

function raceQualityCap(req: Pick<RaceRequest, 'maxQuality' | 'autoPlayProfile'>): number {
  const profile = req.autoPlayProfile;
  return effectiveMaxQuality(profile?.enabled === false ? 0 : Number(profile?.maxResolution), Number(req.maxQuality));
}

export interface RaceSiteInput {
  url: string;
  host: string;
  search?: boolean;
  query?: string;
  has4k?: boolean;
  maxHeight?: number;
  tags?: string[];
  stable?: boolean;
  directExtract?: boolean;
  feedScore?: number;
  avgMs?: number;
  catalogCoverage?: number;
  dead?: boolean;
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
  expectedRuntimeMin?: number;
  streamAddons?: string[];
  autoPlayProfile?: AutoPlayProfile;
  debridStreams?: RaceDebridStreamInput[];
  cacheKey?: string;
  preferredHost?: string;
  preferredUrl?: string;
  skipSticky?: boolean;
  manualFirst?: boolean;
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
  resolveDebridStreams?: (signal: AbortSignal) => Promise<RaceDebridStreamInput[]>;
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

export interface BrowserRaceSiteOpts {
  title?: string;
  year?: string;
  t0: number;
  maxQuality: number;
  autoPlayProfile?: AutoPlayProfile;
  timeoutMs: number;
  via: RaceStreamCandidate['via'];
  signal: AbortSignal;
  createdSessions: Set<string>;
  mediaType?: 'movie' | 'series';
  expectedRuntimeMin?: number;
  probeAndScore: (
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
    extra?: { pageUrl?: string; siteSession?: string; allowBrowserFallback?: boolean; timeoutMs?: number; rawHeights?: Map<string, number> }
  ) => Promise<RaceStreamCandidate | null>;
  onCandidate?: (c: RaceStreamCandidate) => void;
  onWin?: (cand: RaceStreamCandidate) => void;
  onChallenged?: () => void;
  allowLoopback?: boolean;
}

export interface BrowserRaceDriver {
  isAvailable(): boolean;
  raceSite(item: RaceSiteInput, opts: BrowserRaceSiteOpts): Promise<RaceStreamCandidate | null>;
  promoteSession?(id: string): void;
  closeSession?(id: string): Promise<void> | void;
}

let raceSeq = 0;

export class StreamRacer {
  private cache = new Map<string, { winner: RaceStreamCandidate; backups: RaceStreamCandidate[]; at: number; had4kSites?: boolean }>();
  private active = new Map<string, { ac: AbortController; warm: boolean; keepSessionId?: string }>();
  private activeForegroundRaces = 0;
  private inflight = new Map<
    string,
    {
      raceId: string;
      cacheKey: string;
      state: { warm: boolean; promote?: () => void; onPromote?: () => void };
      promise: Promise<RaceResult>;
      ac: AbortController;
      waiters: Set<symbol>;
      warmOnly: boolean;
    }
  >();
  private progressMap = new Map<string, RaceProgressSnapshot>();
  private readonly stats: HostStatsTracker;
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
    titleHint?: string;
    allowLoopback?: boolean;
    signal?: AbortSignal;
    onItems?: (items: StremioStreamItem[]) => void;
  }) => Promise<StremioStreamItem[]>;
  private hasNuvioPluginsFn: () => boolean = () => false;
  private browserDriver?: BrowserRaceDriver;

  constructor(
    private readonly site: SiteManager,
    private readonly dispatcher: Dispatcher,
    private readonly blocklist: Blocklist,
    private readonly log: Logger,
    private readonly broadcast: (type: string, data: unknown) => void,
    getSiteRules: () => NonNullable<AppSettings['siteRules']>,
    private readonly getAdblock: () => boolean,
    statsStore?: HostStatsStore,
    private readonly getStreamAddons: () => string[] = () => []
  ) {
    this.stats = new HostStatsTracker(getSiteRules, statsStore);
  }

  setBrowserDriver(driver?: BrowserRaceDriver): void {
    this.browserDriver = driver;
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
      if (!cand || !HTTP_RE.test(cand.url) || isBlockedUrlTarget(cand.url, { allowLoopback })) return;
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

  private isBrowserAvailable(): boolean {
    return this.browserDriver ? this.browserDriver.isAvailable() : this.site.available();
  }

  private async closeBrowserSession(id: string): Promise<void> {
    if (!id) return;
    if (this.browserDriver) {
      await Promise.resolve(this.browserDriver.closeSession?.(id)).catch(() => undefined);
      return;
    }
    await this.site.close(id).catch(() => undefined);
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

  getHostStats(): Record<string, HostStats> { return this.stats.getHostStats(); }
  resetHostStats(): void { this.stats.resetHostStats(); }
  recordHostOutcome(host: string, outcome: 'win' | 'fail' | 'challenged', elapsedMs?: number, qualityHeight?: number, ttfbMs?: number): void {
    this.stats.recordHostOutcome(host, outcome, elapsedMs, qualityHeight, ttfbMs);
  }
  recordHostProbe(host: string, ok: boolean, ms: number, challenged = false): void {
    this.stats.recordHostProbe(host, ok, ms, challenged);
  }
  hostPriority(host: string, meta?: RaceSiteInput): number { return this.stats.hostPriority(host, meta); }
  recordHttpAttempt(host: string, hit: boolean): void { this.stats.recordHttpAttempt(host, hit); }
  isKnownBrowserOnly(host: string): boolean { return this.stats.isKnownBrowserOnly(host); }
  isChallenged(host: string): boolean { return this.stats.isChallenged(host); }

  // Unknown sites get an HD chance, not a UHD wait. A measured cap takes
  // precedence over older telemetry; preserve verified widescreen 4K flags.
  private sitePotential(site: RaceSiteInput): number {
    const declared = site.maxHeight ?? 0;
    if (declared > 0) return declared >= 2100 || (site.has4k && declared >= 1600) ? 2160 : declared;
    const peak = Math.max(this.stats.avgHeightFor(site.host), this.stats.maxHeightFor(site.host));
    return site.has4k || peak >= 2100 ? 2160 : peak || 1080;
  }

  private canUpgrade(
    sites: RaceSiteInput[],
    height: number,
    cap: number,
    potentialOf: (site: RaceSiteInput) => number = (site) => this.sitePotential(site)
  ): boolean {
    if (height >= 2160 || (cap > 0 && height >= cap)) return false;
    const minimum =
      height >= 1440 ? 2160 :
      height >= 1080 ? 1440 :
      height >= 720 ? 1080 :
      height >= 480 ? 720 :
      height + 1;
    return sites.some((s) => potentialOf(s) >= minimum && this.hostPriority(s.host, s) > -500);
  }

  /** Probes candidate source hosts in parallel with SSRF checks to warm cold-start RTT/liveness scoring. */
  async probeHosts(
    sites: Array<{ url?: string; host?: string }>,
    opts: { force?: boolean; allowLoopback?: boolean; maxHosts?: number; timeoutMs?: number } = {}
  ): Promise<{ ok: boolean; probed: number; results: Record<string, { ok: boolean; ms: number; status: number; challenged: boolean }> }> {
    const force = Boolean(opts.force);
    if (this.activeForegroundRaces > 0 && !force) {
      return { ok: true, probed: 0, results: {} };
    }
    const allowLoopback = Boolean(opts.allowLoopback);
    const maxHosts = Math.max(1, Math.min(24, Math.floor(opts.maxHosts ?? 16)));
    const timeoutMs = Math.max(800, Math.min(5000, Math.floor(opts.timeoutMs ?? 2200)));
    const targets: Array<{ host: string; url: string }> = [];
    const seen = new Set<string>();
    for (const s of sites) {
      if (targets.length >= maxHosts) break;
      const rawUrl = String(s?.url ?? '').trim();
      const rawHost = String(s?.host ?? '').trim() || rawUrl;
      const clean = cleanHost(rawHost);
      if (!clean || seen.has(clean)) continue;
      const url = HTTP_RE.test(rawUrl) ? rawUrl : `https://${clean}/`;
      if (isBlockedUrlTarget(url, { allowLoopback })) continue;
      if (!this.stats.probeDue(clean, force)) continue;
      seen.add(clean);
      targets.push({ host: clean, url });
    }
    const results: Record<string, { ok: boolean; ms: number; status: number; challenged: boolean }> = {};
    if (!targets.length) return { ok: true, probed: 0, results };

    let cursor = 0;
    const workerCount = Math.min(8, targets.length);
    const runWorker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const target = targets[cursor++];
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        timer.unref?.();
        const t0 = Date.now();
        let ok = false;
        let status = 0;
        let challenged = false;
        try {
          const res = await streamRequest(target.url, {
            headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,*/*' },
            dispatcher: this.dispatcher,
            timeoutMs,
            signal: ac.signal,
            allowLoopback
          });
          status = res.status;
          const head = (await readStreamBounded(res.body, 16_384, 'truncate')).toString('utf8');
          challenged = (status === 403 || status === 429 || status === 503) || isChallengeHtml(head);
          ok = !challenged && status >= 200 && status < 400;
        } catch {
          ok = false;
        } finally {
          clearTimeout(timer);
          ac.abort();
        }
        const ms = Math.max(1, Date.now() - t0);
        this.stats.recordHostProbe(target.host, ok, ms, challenged);
        results[target.host] = { ok, ms, status, challenged };
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return { ok: true, probed: targets.length, results };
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
    const mediaType = req.mediaType ?? (req.season || req.episode ? 'series' : 'movie');
    const minSampleBytes = mediaType === 'series' ? 15 * 1024 * 1024 : 80 * 1024 * 1024;

    for (const d of list) {
      if (!d || typeof d.url !== 'string' || !HTTP_RE.test(d.url) || seen.has(d.url)) continue;
      const provider = cleanHost(d.provider || '') || cleanHost(d.url) || 'debrid';
      const label = typeof d.label === 'string' && d.label.trim() ? d.label.trim() : provider;
      if (isTrailerOrPromoUrl(d.url, req.title) || isTrailerOrPromoLabel(label, req.title)) continue;
      seen.add(d.url);
      const parsedMeta = parseStreamMetaTags(`${label} ${d.url}`);
      const mergedMeta: StreamMetaTags = {
        ...parsedMeta,
        ...(d.meta ?? {}),
        cached: d.meta?.cached !== undefined ? d.meta.cached : true
      };
      if (typeof d.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) && d.sizeBytes > 0) {
        mergedMeta.sizeBytes = d.sizeBytes;
      }
      if (
        typeof mergedMeta.sizeBytes === 'number' &&
        Number.isFinite(mergedMeta.sizeBytes) &&
        mergedMeta.sizeBytes > 0 &&
        mergedMeta.sizeBytes < minSampleBytes
      ) {
        continue;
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
          winRate: this.stats.winRateFor(provider),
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
    onAddonBatchDone?: () => void,
    rawHeights?: Map<string, number>
  ): Promise<RaceStreamCandidate[]> {
    const allowLoopback = Boolean(req.allowLoopback);
    const addonUrls = (req.streamAddons ?? this.getStreamAddons()).filter(
      (u) => HTTP_RE.test(u) && !isBlockedUrlTarget(u, { allowLoopback })
    );
    const runNuvio = Boolean(this.queryNuvioPluginsFn && this.hasNuvioPluginsFn());
    if ((!addonUrls.length && !runNuvio) || (!req.imdb && !req.tmdb) || signal.aborted) return [];
    const canResolveHash = Boolean(this.resolveInfoHashFn && this.hasDebridEnabledFn());

    const profileActive = Boolean(req.autoPlayProfile && req.autoPlayProfile.enabled !== false);
    const profileMaxRes =
      profileActive && req.autoPlayProfile?.maxResolution ? Number(req.autoPlayProfile.maxResolution) || 0 : 0;
    const effMaxQ = maxQuality > 0 && profileMaxRes > 0 ? Math.min(maxQuality, profileMaxRes) : (maxQuality || profileMaxRes);
    const mediaType = req.mediaType ?? (req.season || req.episode ? 'series' : 'movie');
    const minSampleBytes = mediaType === 'series' ? 15 * 1024 * 1024 : 80 * 1024 * 1024;
    const tierOf = (it: { qualityHeight: number; meta?: StreamMetaTags }): number => {
      const rawH = Number(it.qualityHeight ?? 0) || 0;
      if (profileActive && isAutoPlayProfileViolation({ meta: it.meta }, rawH, req.autoPlayProfile)) return -1;
      const h = effMaxQ > 0 && rawH > effMaxQ ? effMaxQ : rawH;
      if (h >= 2160) return 5;
      if (h >= 1440) return 4;
      if (h >= 1080) return 3;
      if (h >= 720) return 2;
      if (h >= 480) return 1;
      return 0;
    };
    const rankBatch = <T extends { url: string; label?: string; qualityLabel: string; qualityHeight: number; addonHost: string; meta?: StreamMetaTags }>(
      items: T[]
    ): T[] => {
      if (items.length <= 1) return items;
      if (!profileActive) {
        return items
          .map((it, idx) => ({ it, idx, tier: tierOf(it) }))
          .sort((a, b) => b.tier - a.tier || a.idx - b.idx)
          .map((x) => x.it);
      }
      let profileOrder = items;
      const profileScoreByIdx = new Map<T, number>();
      let usedNative = false;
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
        const rawOut = scoreRankStreamsNative(JSON.stringify(payload), JSON.stringify(req.autoPlayProfile));
        if (typeof rawOut === 'string' && rawOut.length > 0) {
          const parsed = JSON.parse(rawOut) as Array<{ index?: number; url?: string; score?: number }>;
          if (Array.isArray(parsed) && parsed.length > 0) {
            const mapped: T[] = [];
            const seenIdx = new Set<number>();
            for (const row of parsed) {
              const idx = typeof row?.index === 'number' ? row.index : items.findIndex((it) => it.url === row?.url);
              if (idx >= 0 && idx < items.length && !seenIdx.has(idx)) {
                seenIdx.add(idx);
                mapped.push(items[idx]);
                if (typeof row?.score === 'number') profileScoreByIdx.set(items[idx], row.score);
              }
            }
            if (mapped.length === items.length) {
              profileOrder = mapped;
              usedNative = true;
            }
          }
        }
      } catch { /* fall back to O(N) JS ranking */ }
      if (!usedNative) {
        for (const it of items) {
          profileScoreByIdx.set(
            it,
            scoreStreamForProfile(
              { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: it.qualityHeight, source: it.addonHost, meta: it.meta },
              req.autoPlayProfile
            )
          );
        }
        profileOrder = [...items].sort((a, b) => (profileScoreByIdx.get(b) ?? 0) - (profileScoreByIdx.get(a) ?? 0));
      }
      return profileOrder
        .map((it, idx) => ({
          it,
          idx,
          tier: tierOf(it),
          pScore: profileScoreByIdx.get(it) ?? 0
        }))
        .sort((a, b) => b.tier - a.tier || b.pScore - a.pScore || a.idx - b.idx)
        .map((x) => x.it);
    };

    const verified: RaceStreamCandidate[] = [];
    const totalProbeCap = req.enumerate ? Math.max(4, Math.min(16, req.maxResults ?? 16)) : 6;
    const fourkProbeCap = req.enumerate ? Math.max(6, Math.min(16, req.maxResults ?? 16)) : 6;
    const perAddonCap = req.enumerate ? totalProbeCap : 4;
    const maxHashResolves = req.enumerate ? 6 : 3;
    const probedUrls = new Set<string>();
    let probedNon4kCount = 0;
    let probed4kCount = 0;
    const resolvedHashes = new Set<string>();
    const probeTasks: Array<Promise<void>> = [];

    const enqueueProbe = (
      batchProbes: Array<Promise<void>>,
      task: Promise<RaceStreamCandidate | null>
    ): void => {
      const p = task.then((cand) => {
        if (cand && !signal.aborted) {
          this.recordHostOutcome(cand.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
          verified.push(cand);
          onCandidate?.(cand);
        }
      }).catch(() => undefined);
      batchProbes.push(p);
      probeTasks.push(p);
    };

    const handleBatch = (batch: StremioStreamItem[]): void => {
      if (signal.aborted || !batch.length) return;
      if (probedNon4kCount >= totalProbeCap && probed4kCount >= fourkProbeCap) return;
      const rankedBatch = rankBatch(batch);
      let batchCount = 0;
      const batchProbes: Array<Promise<void>> = [];
      for (const it of rankedBatch) {
        if (signal.aborted || batchCount >= perAddonCap) break;
        const is4k = (Number(it.qualityHeight ?? 0) || 0) >= 2160 && (effMaxQ === 0 || effMaxQ >= 2160);
        if (is4k ? probed4kCount >= fourkProbeCap : probedNon4kCount >= totalProbeCap) continue;

        if (it.infoHash && !HTTP_RE.test(it.url)) {
          if (!canResolveHash || !this.resolveInfoHashFn) continue;
          const hKey = `${it.infoHash}:${it.fileIdx ?? ''}`;
          const attemptCap = Math.max(maxHashResolves * 2 + 2, 8);
          if (resolvedHashes.has(hKey) || resolvedHashes.size >= attemptCap) continue;
          resolvedHashes.add(hKey);
          if (is4k) probed4kCount += 1;
          else probedNon4kCount += 1;
          batchCount += 1;
          enqueueProbe(
            batchProbes,
            this.resolveInfoHashFn(it.infoHash, {
              fileIdx: it.fileIdx,
              filename: it.filename,
              season: req.season,
              episode: req.episode,
              sources: it.sources,
              allowLoopback,
              signal,
              timeoutMs: 4500
            }).then((resolved) => {
              if (!resolved || signal.aborted || probedUrls.has(resolved.url)) return null;
              if (isTrailerOrPromoUrl(resolved.url, req.title)) return null;
              probedUrls.add(resolved.url);
              const provTag = resolved.provider.toUpperCase();
              const label = `${it.label} · ${provTag}`;
              const mergedMeta: StreamMetaTags = {
                ...(it.meta ?? {}),
                cached: true,
                ...(resolved.sizeBytes ? { sizeBytes: resolved.sizeBytes } : {})
              };
              const rawH = Number(it.qualityHeight ?? 0) || inferHeightFromTextLoose(`${resolved.filename ?? ''} ${resolved.url}`) || 0;
              if (typeof resolved.sizeBytes === 'number' && resolved.sizeBytes >= minSampleBytes && rawH > 0) {
                const cap = maxQuality > 0 ? maxQuality : 0;
                const cappedH = cap > 0 && rawH > cap ? cap : rawH;
                const streamType = (resolved.streamType ?? it.type) as StreamType;
                rawHeights?.set(resolved.url, rawH);
                const cand: RaceStreamCandidate = {
                  url: resolved.url,
                  type: streamType === 'unknown' ? 'mp4' : streamType,
                  headers: it.headers,
                  subtitles: it.subtitles,
                  host: it.addonHost,
                  siteUrl: resolved.url,
                  pageUrl: resolved.url,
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
                cand.score = scoreRaceCandidate(cand, {
                  maxQuality,
                  winRate: this.stats.winRateFor(it.addonHost),
                  has4kHint: rawH >= 2160,
                  autoPlayProfile: req.autoPlayProfile,
                  rawQualityHeight: rawH,
                  source: it.addonHost
                });
                this.triggerPrewarm(cand, [], allowLoopback);
                return cand;
              }
              return this.probeAndScore(
                {
                  url: resolved.url,
                  type: resolved.streamType ?? it.type,
                  headers: it.headers,
                  subtitles: it.subtitles,
                  qualityHeight: it.qualityHeight,
                  qualityLabel: it.qualityLabel,
                  label,
                  meta: mergedMeta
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
                  timeoutMs: it.meta?.cached && it.qualityHeight > 0 ? 1600 : 1800,
                  allowLoopback,
                  mediaType,
                  expectedRuntimeMin: req.expectedRuntimeMin,
                  titleHint: req.title,
                  rawHeights
                }
              );
            })
          );
          continue;
        }

        if (!HTTP_RE.test(it.url) || probedUrls.has(it.url)) continue;
        probedUrls.add(it.url);
        if (is4k) probed4kCount += 1;
        else probedNon4kCount += 1;
        batchCount += 1;
        enqueueProbe(
          batchProbes,
          this.probeAndScore(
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
              timeoutMs: it.meta?.cached && it.qualityHeight > 0 ? 1600 : 1800,
              allowLoopback,
              mediaType,
              expectedRuntimeMin: req.expectedRuntimeMin,
              titleHint: req.title,
              rawHeights
            }
          )
        );
      }
      if (batchProbes.length && onAddonBatchDone) {
        void Promise.all(batchProbes).then(() => {
          if (!signal.aborted) onAddonBatchDone();
        });
      }
    };

    const runners: Array<Promise<unknown>> = [];
    if (addonUrls.length) {
      runners.push(
        queryStreamAddons(addonUrls, {
          imdb: req.imdb,
          tmdb: req.tmdb,
          type: mediaType,
          season: req.season,
          episode: req.episode,
          titleHint: req.title,
          dispatcher: this.dispatcher,
          signal,
          timeoutMs: 4500,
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
          titleHint: req.title,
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
      mediaType?: 'movie' | 'series';
      expectedRuntimeMin?: number;
      titleHint?: string;
      rawHeights?: Map<string, number>;
    }
  ): Promise<RaceStreamCandidate | null> {
    if (isTrailerOrPromoUrl(stream.url, meta.titleHint)) return null;
    const type = (stream.type as StreamType | undefined) || detectStreamType(stream.url);
    const browserH = Number(stream.qualityHeight ?? 0) || 0;
    const cap = meta.maxQuality && meta.maxQuality > 0 ? meta.maxQuality : 0;
    const profileActive = Boolean(meta.autoPlayProfile && meta.autoPlayProfile.enabled !== false);
    const profileMaxQ =
      profileActive && meta.autoPlayProfile?.maxResolution ? Number(meta.autoPlayProfile.maxResolution) || 0 : 0;
    const probeMaxQ = cap > 0 && profileMaxQ > 0 ? Math.min(cap, profileMaxQ) : (cap || profileMaxQ);

    const buildCand = (rawH: number, bandwidth: number, ttfbMs: number, fallbackLabel: string, penalty = 0): RaceStreamCandidate => {
      if (rawH > 0) meta.rawHeights?.set(stream.url, rawH);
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
          winRate: this.stats.winRateFor(meta.host),
          has4kHint: meta.has4kHint,
          autoPlayProfile: meta.autoPlayProfile,
          rawQualityHeight: rawH,
          source: meta.host
        }) + penalty;
      return base;
    };

    if (stream.manifestVerified && browserH > 0 && HTTP_RE.test(stream.url)) {
      return buildCand(browserH, Number(stream.bandwidth ?? 0) || 0, Number(stream.ttfbMs ?? 250) || 250, 'Auto');
    }

    const probe = await probeStreamQuality(stream.url, type, stream.headers ?? {}, {
      dispatcher: this.dispatcher,
      maxQuality: probeMaxQ || undefined,
      timeoutMs: meta.timeoutMs ?? 1800,
      signal: meta.signal,
      allowLoopback: meta.allowLoopback,
      mediaType: meta.mediaType,
      expectedRuntimeMin: meta.expectedRuntimeMin,
      titleHint: meta.titleHint,
      onManifest: (u, rawText) => this.seedManifestFn?.(u, rawText, stream.headers ?? {}, { allowLoopback: meta.allowLoopback })
    });
    const fatalDead = probe.htmlRejected || probe.status === 404 || probe.status === 410;
    if (!probe.ok && (probe.trailerRejected || probe.durationRejected || !meta.allowBrowserFallback || (fatalDead && !browserH))) return null;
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

  putCache(
    key: string,
    winner: RaceStreamCandidate,
    backups: RaceStreamCandidate[],
    allowLoopback = false,
    had4kSites = false
  ): void {
    this.triggerPrewarm(winner, backups, allowLoopback);
    if (!key) return;
    setBoundedMap(
      this.cache,
      key,
      { winner: { ...winner }, backups: backups.map((b) => ({ ...b })), at: Date.now(), had4kSites },
      RACE_CACHE_MAX
    );
  }

  private cachedEligible(
    cacheKey: string,
    maxQ: number,
    autoPlayProfile?: AutoPlayProfile
  ): { cached: { winner: RaceStreamCandidate; backups: RaceStreamCandidate[]; at: number; had4kSites?: boolean }; eligible: RaceStreamCandidate[] } | null {
    if (!cacheKey) return null;
    const cached = this.cache.get(cacheKey);
    if (!cached || Date.now() - cached.at >= RACE_CACHE_TTL_MS) return null;
    const eligible = [cached.winner, ...cached.backups].filter(
      (c) => !(maxQ > 0 && c.qualityHeight > maxQ) && !isAutoPlayProfileViolation(c, c.qualityHeight, autoPlayProfile)
    );
    return eligible.length ? { cached, eligible } : null;
  }

  peekCached(
    cacheKey: string,
    opts?: { maxQuality?: number; autoPlayProfile?: AutoPlayProfile }
  ): { winner: RaceStreamCandidate; backups: RaceStreamCandidate[] } | null {
    const hit = this.cachedEligible(cacheKey, raceQualityCap(opts ?? {}), opts?.autoPlayProfile);
    if (!hit) return null;
    return {
      winner: { ...hit.eligible[0], via: 'cache' as const },
      backups: hit.eligible.slice(1).map((b) => ({ ...b }))
    };
  }

  async checkCache(
    cacheKey: string,
    maxQuality: number,
    startedAt: number,
    signal?: AbortSignal,
    allowLoopback = false,
    autoPlayProfile?: AutoPlayProfile,
    hasVerified4kSites = false,
    canUpgradeCached = false
  ): Promise<{ winner: RaceStreamCandidate; backups: RaceStreamCandidate[] } | null> {
    const match = this.cachedEligible(cacheKey, maxQuality, autoPlayProfile);
    if (!match) return null;
    const { cached, eligible } = match;
    const age = Date.now() - cached.at;

    const cacheQ = eligible[0].qualityHeight;
    if (hasVerified4kSites && !cached.had4kSites && cacheQ < 2160 && (!maxQuality || maxQuality >= 2160)) return null;
    if (canUpgradeCached) return null;

    if (age < RACE_CACHE_FRESH_ZERO_RTT_MS) {
      const winner = { ...eligible[0], elapsedMs: Math.max(1, Date.now() - startedAt), via: 'cache' as const };
      const backups = eligible.slice(1);
      this.triggerPrewarm(winner, backups, allowLoopback);
      return { winner, backups };
    }

    const candidates = eligible.slice(0, 2);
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
      if (!signal?.aborted && eligible.length === cached.backups.length + 1) this.cache.delete(cacheKey);
      return null;
    }
    const chosen = candidates[aliveIdx];
    const restBackups = eligible.filter((b) => b.url !== chosen.url);
    const winner: RaceStreamCandidate = {
      ...chosen,
      ttfbMs: probes[aliveIdx].ttfbMs,
      elapsedMs: Math.max(1, Date.now() - startedAt),
      via: 'cache'
    };
    this.cache.set(cacheKey, { winner: { ...winner }, backups: restBackups, at: Date.now(), had4kSites: cached.had4kSites });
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
    allowLoopback = false,
    metaExtra?: { mediaType?: 'movie' | 'series'; expectedRuntimeMin?: number; titleHint?: string; rawHeights?: Map<string, number> }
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
      const top = res.streams
        .map((s) => ({
          s,
          rank: inferHeightFromUrl(s.url) + (s.type === 'hls' ? 20 : s.type === 'dash' ? 10 : 0)
        }))
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 6)
        .map((x) => x.s);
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
              allowLoopback,
              mediaType: metaExtra?.mediaType,
              expectedRuntimeMin: metaExtra?.expectedRuntimeMin,
              titleHint: metaExtra?.titleHint,
              rawHeights: metaExtra?.rawHeights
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
        return fastHit ?? pickTopScored(valid) ?? null;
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
      mediaType?: 'movie' | 'series';
      expectedRuntimeMin?: number;
      rawHeights?: Map<string, number>;
    }
  ): Promise<RaceStreamCandidate | null> {
    if (this.browserDriver) {
      if (!this.browserDriver.isAvailable() || opts.signal.aborted) return null;
      let wasChallenged = false;
      let bestLocal: RaceStreamCandidate | null = null;
      try {
        bestLocal = await this.browserDriver.raceSite(item, {
          ...opts,
          probeAndScore: (st, extra) =>
            this.probeAndScore(st, {
              host: item.host,
              siteUrl: item.url,
              pageUrl: extra?.pageUrl || item.url,
              siteSession: extra?.siteSession,
              via: opts.via,
              startedAt: opts.t0,
              maxQuality: opts.maxQuality,
              autoPlayProfile: opts.autoPlayProfile,
              has4kHint: item.has4k,
              signal: opts.signal,
              timeoutMs: extra?.timeoutMs ?? 1800,
              allowBrowserFallback: extra?.allowBrowserFallback ?? true,
              allowLoopback: opts.allowLoopback,
              mediaType: opts.mediaType,
              expectedRuntimeMin: opts.expectedRuntimeMin,
              titleHint: opts.title,
              rawHeights: extra?.rawHeights ?? opts.rawHeights
            }),
          onCandidate: (cand) => {
            if (!bestLocal || cand.score > bestLocal.score) bestLocal = cand;
            opts.onCandidate?.(cand);
          },
          onWin: (cand) => this.recordHostOutcome(item.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs),
          onChallenged: () => {
            wasChallenged = true;
            this.recordHostOutcome(item.host, 'challenged');
          }
        });
      } catch {
        /* failed site moves on */
      }
      if (!bestLocal && !wasChallenged && !opts.signal.aborted) this.recordHostOutcome(item.host, 'fail');
      return bestLocal;
    }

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
    let tab4kTimer: ReturnType<typeof setTimeout> | null = null;
    const finishWait = (): void => {
      if (settled) return;
      settled = true;
      if (tab4kTimer) { clearTimeout(tab4kTimer); tab4kTimer = null; }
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
      for (const st of snap.streams.slice(0, 4)) {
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
              allowLoopback: opts.allowLoopback,
              mediaType: opts.mediaType,
              expectedRuntimeMin: opts.expectedRuntimeMin,
              titleHint: opts.title,
              rawHeights: opts.rawHeights
            }
          ).then((cand) => {
            if (!cand) return;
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
        const tabPeak = opts.maxQuality > 0 ? Math.min(opts.maxQuality, 2160) : 2160;
        void Promise.allSettled(pendingProbes).then(() => {
          if (settled) return;
          if (item.has4k && tabPeak >= 2160 && (!bestLocal || bestLocal.qualityHeight < 2160)) {
            if (!tab4kTimer) {
              tab4kTimer = setTimeout(finishWait, 1800);
              tab4kTimer.unref?.();
            }
            return;
          }
          if (bestLocal !== null) finishWait();
        });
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
          allowLoopback: opts.allowLoopback,
          mediaType: opts.mediaType,
          expectedRuntimeMin: opts.expectedRuntimeMin,
          has4k: item.has4k
        },
        (ev: SiteEvent) => {
          if (ev.kind === 'state') inspectSnap(ev.site);
          else if (ev.kind === 'close') finishWait();
        },
        opts.signal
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
      timer = setTimeout(finishWait, opts.timeoutMs);
      timer.unref?.();
      inspectSnap(created);
      await waitDone;
      if (!opts.signal.aborted && pendingProbes.length) {
        const probeGrace = abortableDelay(1500, opts.signal);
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
    if (bestLocal) {
      const won = bestLocal as RaceStreamCandidate;
      this.recordHostOutcome(item.host, 'win', won.elapsedMs, won.qualityHeight, won.ttfbMs);
    } else if (!wasChallenged && !opts.signal.aborted) {
      this.recordHostOutcome(item.host, 'fail');
    }
    return bestLocal;
  }

  warmRace(req: RaceRequest): { started: boolean; cached: boolean; raceId?: string } {
    const cacheKey = req.cacheKey ?? '';
    if (cacheKey) {
      // One shared cache decision for the HTTP warm route and the desktop
      // peekWarm caller, so both agree on when a cached winner is final.
      if (this.peekWarm(req).cached) return { started: false, cached: true };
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

  /**
   * Read-only warm decision for callers that launch their OWN race (e.g. the
   * Electron desktop site browser, which races through its own session). Never
   * launches a race. `cached` is true only when the cached winner is still the
   * right answer for these sites (no reachable higher tier).
   */
  peekWarm(req: RaceRequest): { hasCached: boolean; cached: boolean } {
    const cacheKey = req.cacheKey ?? '';
    if (!cacheKey) return { hasCached: false, cached: false };
    const c = this.cache.get(cacheKey);
    if (!c || Date.now() - c.at >= RACE_CACHE_TTL_MS) return { hasCached: false, cached: false };
    const hit = this.peekCached(cacheKey, req);
    if (!hit) return { hasCached: false, cached: false };
    const canUpgrade = this.canUpgrade(req.sites ?? [], hit.winner.qualityHeight, raceQualityCap(req));
    return { hasCached: true, cached: !canUpgrade };
  }

  /** True when a non-expired race cache entry or active inflight race exists for cacheKey (0-RTT fast-path check). */
  hasFreshCache(cacheKey?: string): boolean {
    if (!cacheKey) return false;
    const c = this.cache.get(cacheKey);
    if (c && Date.now() - c.at < RACE_CACHE_TTL_MS) return true;
    const existing = this.inflight.get(cacheKey);
    return Boolean(existing && !existing.ac.signal.aborted);
  }

  private attachRaceWaiter(
    entry: { raceId: string; waiters: Set<symbol>; warmOnly: boolean; promise: Promise<RaceResult>; ac: AbortController },
    signal?: AbortSignal
  ): Promise<RaceResult> {
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, raceId: entry.raceId, backups: [], tried: 0, elapsedMs: 0, error: 'Race canceled' });
    }
    const token = Symbol('waiter');
    entry.waiters.add(token);
    entry.warmOnly = false;
    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters.delete(token);
      });
    }
    return new Promise<RaceResult>((resolve) => {
      let settled = false;
      const t0 = Date.now();
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        entry.waiters.delete(token);
        if (entry.waiters.size === 0 && !entry.warmOnly) {
          entry.ac.abort();
        }
        resolve({
          ok: false,
          raceId: entry.raceId,
          backups: [],
          tried: 0,
          elapsedMs: Math.max(1, Date.now() - t0),
          error: 'Race canceled'
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          entry.waiters.delete(token);
          if (!settled) {
            settled = true;
            resolve(res);
          }
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          entry.waiters.delete(token);
          if (!settled) {
            settled = true;
            resolve({
              ok: false,
              raceId: entry.raceId,
              backups: [],
              tried: 0,
              elapsedMs: Math.max(1, Date.now() - t0),
              error: (err as Error)?.message || 'Race failed'
            });
          }
        }
      );
    });
  }

  race(req: RaceRequest): Promise<RaceResult> {
    if (req.signal?.aborted) {
      return Promise.resolve({ ok: false, raceId: 'aborted', backups: [], tried: 0, elapsedMs: 0, error: 'Race canceled' });
    }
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
      existing.state.onPromote?.();
      existing.state.promote?.();
      return this.attachRaceWaiter(existing, req.signal);
    }
    const launched = this.launchRace(req, { warm: false });
    return this.attachRaceWaiter(launched, req.signal);
  }

  private launchRace(req: RaceRequest, opts: { warm: boolean }): {
    raceId: string;
    cacheKey: string;
    state: { warm: boolean; promote?: () => void; onPromote?: () => void };
    promise: Promise<RaceResult>;
    ac: AbortController;
    waiters: Set<symbol>;
    warmOnly: boolean;
  } {
    const raceId = `race-${++raceSeq}-${Math.random().toString(36).slice(2, 7)}`;
    const ac = new AbortController();
    const state: { warm: boolean; promote?: () => void; onPromote?: () => void } = { warm: opts.warm };
    const cacheKey = req.cacheKey ?? '';
    this.active.set(raceId, { ac, warm: opts.warm });
    const promise = this.raceInternal(raceId, ac, state, req);
    const entry = { raceId, cacheKey, state, promise, ac, waiters: new Set<symbol>(), warmOnly: opts.warm };
    if (cacheKey && !req.enumerate) this.inflight.set(cacheKey, entry);
    return entry;
  }

  private async raceInternal(
    raceId: string,
    ac: AbortController,
    state: { warm: boolean; promote?: () => void; onPromote?: () => void },
    req: RaceRequest
  ): Promise<RaceResult> {
    const t0 = Date.now();
    const allowLoopback = Boolean(req.allowLoopback);
    const cacheKey = req.cacheKey ?? '';
    const createdSessions = new Set<string>();
    let countedFg = false;
    const markForeground = (): void => {
      if (!countedFg) {
        countedFg = true;
        this.activeForegroundRaces += 1;
      }
    };
    state.onPromote = markForeground;
    if (!state.warm) markForeground();
    let releaseRace: (() => void) | null = null;
    try {
      releaseRace = await this.raceSem.acquire(ac.signal);
    } catch {
      if (countedFg) {
        countedFg = false;
        this.activeForegroundRaces = Math.max(0, this.activeForegroundRaces - 1);
      }
      this.active.delete(raceId);
      if (cacheKey && this.inflight.get(cacheKey)?.raceId === raceId) this.inflight.delete(cacheKey);
      return { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0, error: ac.signal.aborted ? 'Race canceled' : 'Server busy: too many concurrent races' };
    }
      const maxQuality = raceQualityCap(req);
      const allow4k = maxQuality === 0 || maxQuality >= 2160;
      const deduped: RaceSiteInput[] = [];
      const sitePotentials = new Map<RaceSiteInput, number>();
      const seenSite = new Set<string>();
      for (const s of req.sites ?? []) {
        if (!s || !HTTP_RE.test(s.url) || isBlockedUrlTarget(s.url, { allowLoopback })) continue;
        const item = { ...s, host: s.host || cleanHost(s.url) };
        const potential = this.sitePotential(item);
        item.has4k = allow4k && potential >= 2160;
        const k = siteKey(item);
        if (!seenSite.has(k)) {
          seenSite.add(k);
          sitePotentials.set(item, potential);
          deduped.push(item);
        }
      }
      const manualFirst = Boolean(req.manualFirst && !req.enumerate && deduped.length > 0);
      const manualChosen = manualFirst ? deduped[0] : undefined;
      const manualHostClean = manualChosen ? cleanHost(manualChosen.host) : '';
      const manualStem = manualHostClean ? siteStem(manualHostClean) : '';
      const isManualMatch = (cand: { host?: string; siteUrl?: string; url?: string }): boolean => {
        if (!manualChosen) return false;
        if (cand.siteUrl && cand.siteUrl === manualChosen.url) return true;
        if (cand.url && cand.url === manualChosen.url) return true;
        const ch = cleanHost(cand.host || '');
        if (!ch) return false;
        return ch === manualHostClean || Boolean(manualStem && siteStem(ch) === manualStem);
      };
    const targetH = maxQuality > 0 ? Math.min(maxQuality, 1080) : 1080;
    const peakH = maxQuality > 0 ? Math.min(maxQuality, 2160) : 2160;
    const sitePotentialOf = (site: RaceSiteInput): number => sitePotentials.get(site) ?? this.sitePotential(site);
    // True when a declared/known-healthy source could still deliver above `height` (capped by maxQuality).
    const siteCanBeat = (height: number, excludeKey?: string): boolean =>
      deduped.some(
        (s) =>
          siteKey(s) !== excludeKey &&
          this.hostPriority(s.host, s) > -500 &&
          Math.min(sitePotentialOf(s), peakH) > height
      );

    let winnerSessionId = '';
    let tried = 0;
    const bgAc = new AbortController();
    const unlinkBg = linkAbort(ac.signal, bgAc);

    const emitProgress = (activeHosts: string[], verified: RaceStreamCandidate[], total: number): void => {
      const sortedStreams = verified.length ? [...verified].sort((a, b) => b.score - a.score).slice(0, 16) : undefined;
      const top = sortedStreams?.[0];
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
        if (this.browserDriver) {
          this.browserDriver.promoteSession?.(winnerSessionId);
        } else {
          const s = this.site.get(winnerSessionId);
          s?.setLightweight(false);
          s?.setSilent(false);
        }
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
      const debridBatch = this.buildDebridCandidates(req, t0, maxQuality);
      const hasDebridTargets = debridBatch.candidates.length > 0;
      const hasDebridResolver = !hasDebridTargets && Boolean(req.resolveDebridStreams);
      if (!deduped.length && !safePreferredUrl && !hasAddonTargets && !hasDebridTargets && !hasDebridResolver) {
        return { ok: false, raceId, backups: [], tried: 0, elapsedMs: Date.now() - t0, error: 'No candidate sites' };
      }

      const isHealthy4kSite = (s: RaceSiteInput): boolean =>
        Boolean(s.has4k) && this.hostPriority(s.host, s) > -500;
      const currentHad4kSites = deduped.some(isHealthy4kSite);

      const interleave4kSlots = (list: RaceSiteInput[], reserveTop?: number, winSize = 4): RaceSiteInput[] => {
        if (list.length <= 1) return list;
        const healthyIndices: number[] = [];
        for (let idx = 0; idx < list.length; idx++) {
          const s = list[idx];
          if (this.hostPriority(s.host, s) > -500 && Math.min(sitePotentialOf(s), peakH) >= 1440) {
            healthyIndices.push(idx);
          }
        }
        if (!healthyIndices.length) return list;
        // 4K first, then 1440p, preserving input order within each tier.
        healthyIndices.sort((a, b) => {
          const ha = Math.min(sitePotentialOf(list[a]), peakH) >= 2160 ? 1 : 0;
          const hb = Math.min(sitePotentialOf(list[b]), peakH) >= 2160 ? 1 : 0;
          return hb - ha || a - b;
        });
        const win = Math.min(winSize, list.length);
        const wantReserve = reserveTop ?? (win >= 4 && healthyIndices.length >= 4 ? 4 : win >= 4 && healthyIndices.length >= 3 ? 3 : 2);
        const target = Math.min(wantReserve, healthyIndices.length);
        if (target === 0) return list;
        const pickedFourk = new Set<number>(healthyIndices.slice(0, target));
        const promotedFourk = healthyIndices.slice(0, target).map((idx) => list[idx]);
        const nonPromoted = list.filter((_, idx) => !pickedFourk.has(idx));
        return [...promotedFourk, ...nonPromoted];
      };

      if (!req.enumerate && cacheKey && !req.forceFresh && !ac.signal.aborted) {
        const cachedMatch = this.cachedEligible(cacheKey, maxQuality, req.autoPlayProfile);
        if (manualChosen) {
          if (cachedMatch) {
            const hitManual = cachedMatch.eligible.find((c) => isManualMatch(c));
            if (hitManual) {
              const backups = cachedMatch.eligible.filter((c) => c.url !== hitManual.url).slice(0, 4);
              const winner = { ...hitManual, elapsedMs: Math.max(1, Date.now() - t0), via: 'cache' as const };
              this.triggerPrewarm(winner, backups, allowLoopback);
              return { ok: true, raceId, winner, backups, tried: 1, elapsedMs: winner.elapsedMs, fromCache: true };
            }
          }
        } else {
          const upgradePotential = cachedMatch
            ? this.canUpgrade(deduped, cachedMatch.eligible[0].qualityHeight, maxQuality, sitePotentialOf)
            : false;
          const hit = await this.checkCache(cacheKey, maxQuality, t0, ac.signal, allowLoopback, req.autoPlayProfile, currentHad4kSites, upgradePotential);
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
      }

      const skippedKeys = new Set<string>();
      const verified: RaceStreamCandidate[] = [];
      const verifiedUrls = new Set<string>();
      const rawHeightByUrl = new Map<string, number>(debridBatch.rawHeights);
      const addVerified = (cand: RaceStreamCandidate): void => {
        if (verifiedUrls.has(cand.url)) return;
        verifiedUrls.add(cand.url);
        verified.push(cand);
      };
      let notifySettle: (() => void) | null = null;
      let onDebridPeakCheck: (() => void) | null = null;
      let addonsPending = hasAddonTargets;
      let debridPending = hasDebridResolver;
      const bgPromises: Array<Promise<void>> = [];
      const enumerate = Boolean(req.enumerate);
      const minQ = Number(req.minQuality ?? 0) || 0;
      const onlyQ = Array.isArray(req.onlyQualities) && req.onlyQualities.length ? req.onlyQualities : null;
      const hasQualityFilter = Boolean(minQ || onlyQ);
      const siteMediaType = req.mediaType ?? (req.season || req.episode ? 'series' : 'movie');

      // Manual provider tap: launch chosen provider IMMEDIATELY (HTTP + browser in parallel with 0ms wait).
      // Fall back to the remaining ranked chain only if the chosen provider fails/challenges or stalls past 1.8s.
      if (manualChosen && !ac.signal.aborted) {
        const browserCapableManual = this.isBrowserAvailable();
        const manualFallbacks = deduped.slice(1);
        const manualAc = new AbortController();
        const unlinkManual = linkAbort(ac.signal, manualAc);
        let manualWinner: RaceStreamCandidate | null = null;
        let manualFailed = false;
        let manualChallenged = false;
        let manualSettled = false;
        let manualResolve!: () => void;
        const manualDoneP = new Promise<void>((r) => { manualResolve = r; });
        const settleManual = (): void => {
          if (manualSettled) return;
          manualSettled = true;
          manualResolve();
        };
        const recordManualCand = (cand: RaceStreamCandidate | null): void => {
          if (!cand || ac.signal.aborted) return;
          addVerified(cand);
          if (cand.qualityHeight >= targetH) this.triggerPrewarm(cand, [], allowLoopback);
          if (isManualMatch(cand)) {
            if (!manualWinner || cand.score > manualWinner.score) manualWinner = cand;
            settleManual();
          }
        };
        emitProgress([manualChosen.host], verified, Math.max(1, deduped.length));
        const manualJobs: Array<Promise<void>> = [];
        let manualHttpDone = manualChosen.search ? true : false;
        let manualBrowserDone = !browserCapableManual || manualChosen.directExtract === true;
        const checkManualExhausted = (): void => {
          if (manualHttpDone && manualBrowserDone && !manualWinner) {
            manualFailed = true;
            settleManual();
          }
        };
        if (!manualChosen.search) {
          tried += 1;
          manualJobs.push(
            this.tryHttpSite(
              manualChosen, t0, maxQuality, manualAc.signal,
              () => { manualChallenged = true; },
              req.autoPlayProfile, allowLoopback,
              { mediaType: siteMediaType, expectedRuntimeMin: req.expectedRuntimeMin, titleHint: req.title, rawHeights: rawHeightByUrl }
            )
              .then((cand) => {
                if (cand) {
                  this.recordHostOutcome(cand.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
                  recordManualCand(cand);
                }
              }, () => undefined)
              .finally(() => { manualHttpDone = true; checkManualExhausted(); })
          );
        }
        if (browserCapableManual && manualChosen.directExtract !== true) {
          tried += 1;
          manualJobs.push(
            this.tryBrowserSite(manualChosen, {
              title: req.title, year: req.year, t0, maxQuality, autoPlayProfile: req.autoPlayProfile,
              timeoutMs: req.perSiteTimeoutMs ?? (manualChosen.search ? 7_500 : 5_500),
              via: 'browser', signal: manualAc.signal, createdSessions, allowLoopback,
              mediaType: siteMediaType, expectedRuntimeMin: req.expectedRuntimeMin, rawHeights: rawHeightByUrl,
              onCandidate: (cand) => recordManualCand(cand)
            })
              .then((cand) => { if (cand) recordManualCand(cand); }, () => undefined)
              .finally(() => { manualBrowserDone = true; checkManualExhausted(); })
          );
        }
        const manualHedge = abortableDelay(manualChallenged ? 0 : 1800, ac.signal);
        try {
          if (manualJobs.length > 0 && !manualChallenged) {
            await Promise.race([manualDoneP, manualHedge.promise]);
          }
        } finally {
          manualHedge.cancel();
        }
        if (manualWinner && !ac.signal.aborted) {
          manualAc.abort();
          unlinkManual();
          const finalManual = promoteWinnerSession(manualWinner);
          this.triggerPrewarm(finalManual, [], allowLoopback);
          return { ok: true, raceId, winner: finalManual, backups: [], tried, elapsedMs: Date.now() - t0 };
        }
        if (manualFailed || manualFallbacks.length === 0) {
          manualAc.abort();
          unlinkManual();
          if (manualFallbacks.length === 0 && !hasAddonTargets && !hasDebridTargets && !hasDebridResolver) {
            return {
              ok: false, raceId, backups: [], tried, elapsedMs: Date.now() - t0,
              error: ac.signal.aborted ? 'Race canceled' : `${manualChosen.host} did not return a playable stream`
            };
          }
        } else {
          // Chosen provider is still running past hedge window; keep it alive in background while fallbacks start.
          bgPromises.push(...manualJobs.map((p) => p.finally(() => unlinkManual())));
        }
      }

      if (hasDebridResolver && !ac.signal.aborted) {
        const debridResolver = req.resolveDebridStreams!;
        const debridP = debridResolver(bgAc.signal)
          .then((resolvedDebrid) => {
            if (ac.signal.aborted || !resolvedDebrid?.length) return;
            const resolvedBatch = this.buildDebridCandidates(
              { ...req, debridStreams: resolvedDebrid },
              t0,
              maxQuality
            );
            if (!resolvedBatch.candidates.length) return;
            tried += resolvedBatch.candidates.length;
            for (const [u, h] of resolvedBatch.rawHeights) rawHeightByUrl.set(u, h);
            for (const u of resolvedBatch.instantEligibleUrls) debridBatch.instantEligibleUrls.add(u);
            for (const cand of resolvedBatch.candidates) addVerified(cand);
            onDebridPeakCheck?.();
            notifySettle?.();
          }, () => undefined)
          .finally(() => {
            debridPending = false;
            notifySettle?.();
          });
        bgPromises.push(debridP);
      }

      const maybeInstantWin = (): RaceResult | null => {
        if (enumerate || hasQualityFilter || ac.signal.aborted) return null;
        let instant: RaceStreamCandidate | undefined;
        for (const v of verified) {
          const rawH = rawHeightByUrl.get(v.url) ?? v.qualityHeight;
          if (isAutoPlayProfileViolation(v, rawH, req.autoPlayProfile)) continue;
          const isInstantSource =
            v.via === 'http' || v.via === 'cache' || v.via === 'sticky' || this.stats.isDirectPlay(v.host);
          const isPeak = v.qualityHeight >= peakH;
          // Only short-circuit when no still-pending source could deliver a higher tier above this candidate.
          const canInstantHd =
            !addonsPending &&
            !(debridPending && peakH > v.qualityHeight) &&
            !siteCanBeat(v.qualityHeight);
          const ok = isPeak
            ? true
            : debridBatch.instantEligibleUrls.has(v.url)
              ? (canInstantHd && (v.qualityHeight >= targetH || v.qualityHeight === 0))
              : isInstantSource
                ? (!req.hdSettleMs && canInstantHd && v.qualityHeight >= targetH)
                : (canInstantHd && v.qualityHeight >= targetH);
          if (ok && (!instant || v.score > instant.score)) instant = v;
        }
        if (!instant) return null;
        // A higher-quality verified candidate (even if not instant-eligible) must never lose to a lower instant tier.
        for (const cand of verified) {
          if (cand === instant || cand.qualityHeight <= instant.qualityHeight) continue;
          const candRawH = rawHeightByUrl.get(cand.url) ?? cand.qualityHeight;
          if (!isAutoPlayProfileViolation(cand, candRawH, req.autoPlayProfile)) return null;
        }
        const ordered = [...verified].sort((a, b) => b.score - a.score);
        const backups = ordered.filter((v) => v.url !== instant.url).slice(0, 4);
        this.putCache(cacheKey, instant, backups, allowLoopback, currentHad4kSites);
        return { ok: true, raceId, winner: instant, backups, tried, elapsedMs: Date.now() - t0 };
      };

      // Manual provider tap was already launched and handled above; skip duplicate site-level addons/debrid waits when manualFirst is active.
      if (hasDebridTargets && !ac.signal.aborted && !manualChosen) {
        tried += debridBatch.candidates.length;
        for (const cand of debridBatch.candidates) addVerified(cand);
        emitProgress(
          ['Debrid Cloud'],
          verified,
          Math.max(1, deduped.length + configuredAddons.length + debridBatch.candidates.length)
        );
        const fastDebrid = maybeInstantWin();
        if (fastDebrid) return fastDebrid;
      }

      const stickyPrefMatch = (() => {
        if (enumerate || req.skipSticky || (!safePreferredUrl && !req.preferredHost)) return undefined;
        const prefClean = cleanHost(req.preferredHost ?? '');
        const prefStem = siteStem(prefClean);
        return (
          deduped.find((s) => safePreferredUrl && s.url === safePreferredUrl) ??
          deduped.find((s) => {
            const h = cleanHost(s.host);
            return Boolean(prefClean && (h === prefClean || (prefStem && siteStem(h) === prefStem)));
          }) ??
          (safePreferredUrl
            ? { url: safePreferredUrl, host: prefClean || cleanHost(safePreferredUrl) }
            : undefined)
        );
      })();
      const stickySpeedCheck = stickyPrefMatch ? this.stats.speedMsFor(stickyPrefMatch.host) : 0;
      const willRunSticky = Boolean(
        stickyPrefMatch &&
        !this.isChallenged(stickyPrefMatch.host) &&
        this.hostPriority(stickyPrefMatch.host) >= 0 &&
        (stickySpeedCheck === 0 || stickySpeedCheck <= 5500)
      );

      let earlyHttpLaunched = false;
      let earlyHttpTargets: RaceSiteInput[] = [];
      const httpHitHosts = new Set<string>();
      const httpChallengedHosts = new Set<string>();
      const pendingSites = new Set<RaceSiteInput>();
      const finishedSites = new Set<RaceSiteInput>();
      const browserCapable = this.isBrowserAvailable();
      let httpPs: Array<Promise<void>> = [];
      const launchHttpTargets = (targets: RaceSiteInput[], totalCount: number): void => {
        if (!targets.length || ac.signal.aborted) return;
        for (const item of targets) pendingSites.add(item);
        tried += targets.length;
        emitProgress(targets.slice(0, 4).map((s) => s.host), verified, totalCount);
        const started = targets.map((item) => {
          return this.tryHttpSite(
            item,
            t0,
            maxQuality,
            bgAc.signal,
            (chHost) => httpChallengedHosts.add(cleanHost(chHost)),
            req.autoPlayProfile,
            allowLoopback,
            { mediaType: siteMediaType, expectedRuntimeMin: req.expectedRuntimeMin, titleHint: req.title, rawHeights: rawHeightByUrl }
          )
            .then((r) => {
              if (!r || ac.signal.aborted) return;
              this.recordHostOutcome(r.host, 'win', r.elapsedMs, r.qualityHeight, r.ttfbMs);
              addVerified(r);
              httpHitHosts.add(cleanHost(r.host));
            }, () => undefined)
            .finally(() => {
              pendingSites.delete(item);
              const ch = cleanHost(item.host);
              if (!browserCapable || httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) finishedSites.add(item);
              notifySettle?.();
            });
        });
        httpPs.push(...started);
        bgPromises.push(...started);
      };

      if (hasAddonTargets && !ac.signal.aborted && !manualChosen) {
        if (deduped.length > 0) {
          const stickySkipKey = willRunSticky && stickyPrefMatch ? siteKey(stickyPrefMatch) : '';
          earlyHttpTargets = interleave4kSlots(
            deduped
              .filter((s) => !s.search && !this.isKnownBrowserOnly(s.host) && (!stickySkipKey || siteKey(s) !== stickySkipKey))
              .map((s, idx) => ({ s, idx, prio: this.hostPriority(s.host, s) }))
              .sort((a, b) => b.prio - a.prio || this.stats.httpWinsFor(b.s.host) - this.stats.httpWinsFor(a.s.host) || a.idx - b.idx)
              .map((x) => x.s)
          ).slice(0, 8);
          if (earlyHttpTargets.length > 0) {
            earlyHttpLaunched = true;
            launchHttpTargets(earlyHttpTargets, deduped.length + configuredAddons.length);
          }
        }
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
        const checkAddonFastReady = (): void => {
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
              addonSettleTimer = setTimeout(() => { addonSettleTimer = null; resolveFastAddon?.(); }, 100);
              addonSettleTimer.unref?.();
            }
          }
        };
        onDebridPeakCheck = checkAddonFastReady;
        const addonP = this.tryStreamAddons(
          req,
          t0,
          maxQuality,
          bgAc.signal,
          (cand) => {
            addVerified(cand);
            if (enumerate) {
              emitProgress(
                ['Stream Addons'],
                verified,
                Math.max(1, deduped.length + configuredAddons.length + debridBatch.candidates.length)
              );
            }
            notifySettle?.();
          },
          checkAddonFastReady,
          rawHeightByUrl
        ).then(() => undefined, () => undefined).finally(() => {
          addonsPending = false;
          onDebridPeakCheck = null;
          notifySettle?.();
        });
        bgPromises.push(addonP);
        const addonWait = abortableDelay(deduped.length > 0 || hasDebridTargets ? 80 : (enumerate ? 6500 : 4500), ac.signal);
        try {
          await Promise.race([addonP, fastAddonReady, addonWait.promise]);
        } finally {
          onDebridPeakCheck = null;
          if (addonSettleTimer) { clearTimeout(addonSettleTimer); addonSettleTimer = null; }
          addonWait.cancel();
        }
      }

      if (hasDebridTargets || hasAddonTargets) {
        const fast = maybeInstantWin();
        if (fast) return fast;
      }

      if (!enumerate && !req.skipSticky && stickyPrefMatch) {
        const match = stickyPrefMatch;
        const stickySpeed = this.stats.speedMsFor(match.host);
        if (!this.isChallenged(match.host) && this.hostPriority(match.host) >= 0 && (stickySpeed === 0 || stickySpeed <= 5500)) {
          tried += 1;
          const mKey = siteKey(match);
          skippedKeys.add(mKey);
          emitProgress([match.host], [], Math.max(1, deduped.length));
          const stickyPromise = (async (): Promise<RaceStreamCandidate | null> => {
            const skipStickyHttp =
              this.isKnownBrowserOnly(match.host) ||
              match.directExtract === false;
            let cand = skipStickyHttp
              ? null
              : await this.tryHttpSite(match, t0, maxQuality, bgAc.signal, undefined, req.autoPlayProfile, allowLoopback, {
                  mediaType: req.mediaType ?? (req.season || req.episode ? 'series' : 'movie'),
                  expectedRuntimeMin: req.expectedRuntimeMin,
                  titleHint: req.title,
                  rawHeights: rawHeightByUrl
                });
            if (!cand && !bgAc.signal.aborted) {
              cand = await this.tryBrowserSite(match, {
                title: req.title,
                year: req.year,
                t0,
                maxQuality,
                autoPlayProfile: req.autoPlayProfile,
                timeoutMs: req.perSiteTimeoutMs ?? (match.search ? 7_500 : 5_500),
                via: 'sticky',
                signal: bgAc.signal,
                createdSessions,
                allowLoopback,
                mediaType: req.mediaType ?? (req.season || req.episode ? 'series' : 'movie'),
                expectedRuntimeMin: req.expectedRuntimeMin,
                rawHeights: rawHeightByUrl
              });
            } else if (cand) {
              cand.via = 'sticky';
            }
            return cand;
          })();

          const hasOthers = deduped.some((s) => siteKey(s) !== mKey);
          let stickyRace: { done: boolean; cand: RaceStreamCandidate | null };
          if (hasOthers) {
            const hedgeWait = abortableDelay(Math.max(80, req.stickyHedgeMs ?? 90), ac.signal);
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
            const stickyH = stickyRace.cand.qualityHeight;
            const pendingCanBeatSticky = peakH > stickyH && (addonsPending || debridPending);
            // Accept the sticky winner only when no pending/peer source could still deliver a higher tier.
            const stickyTooLow =
              (hasOthers && stickyH < targetH) ||
              pendingCanBeatSticky ||
              (hasOthers && siteCanBeat(stickyH, mKey));
            if (!stickyBlocked && !stickyTooLow) {
              const finalSticky = promoteWinnerSession(stickyRace.cand);
              this.putCache(cacheKey, finalSticky, [], allowLoopback, currentHad4kSites);
              return { ok: true, raceId, winner: finalSticky, backups: [], tried, elapsedMs: Date.now() - t0, stickyHit: true };
            }
            addVerified(stickyRace.cand);
          }
          if (!stickyRace.done) {
            pendingSites.add(match);
            bgPromises.push(
              stickyPromise.then((cand) => {
                if (cand && !ac.signal.aborted) {
                  this.recordHostOutcome(match.host, 'win', cand.elapsedMs, cand.qualityHeight, cand.ttfbMs);
                  addVerified(cand);
                }
              }, () => undefined).finally(() => {
                pendingSites.delete(match);
                notifySettle?.();
              })
            );
          } else {
            const keepStickyId = stickyRace.cand?.siteSession ?? '';
            for (const id of [...createdSessions]) {
              if (id === keepStickyId) continue;
              createdSessions.delete(id);
              await this.closeBrowserSession(id);
            }
          }
        }
      }

      const sortedRemaining = deduped
        .filter((s) => !skippedKeys.has(siteKey(s)) && (!manualChosen || siteKey(s) !== siteKey(manualChosen)))
        .map((s, idx) => ({ s, idx, prio: this.hostPriority(s.host, s) }))
        .sort((a, b) => b.prio - a.prio || a.idx - b.idx)
        .map((x) => x.s);

      const remaining = interleave4kSlots(sortedRemaining);

      const httpTargets = earlyHttpLaunched
        ? earlyHttpTargets
        : interleave4kSlots(
            remaining
              .filter((s) => !s.search && !this.isKnownBrowserOnly(s.host))
              .map((s, idx) => ({ s, idx, prio: this.hostPriority(s.host, s) }))
              .sort((a, b) => this.stats.httpWinsFor(b.s.host) - this.stats.httpWinsFor(a.s.host) || b.prio - a.prio || a.idx - b.idx)
              .map((x) => x.s)
          ).slice(0, 8);
      if (!earlyHttpLaunched && httpTargets.length && !ac.signal.aborted) {
        launchHttpTargets(httpTargets, remaining.length + skippedKeys.size);
      }

      const browserCap = enumerate ? 10 : 12;

      // Give fast HTTP extraction a brief head-start so instant HTTP winners avoid opening
      // Chromium tabs; any unresolved or SPA targets remain at the head of browserQueue in priority order.
      if (browserCapable && httpPs.length > 0 && !ac.signal.aborted) {
        const topBrowser = remaining.slice(0, 4);
        const topAreBrowserOnly =
          topBrowser.length > 0 &&
          topBrowser.every((s) => this.isKnownBrowserOnly(s.host) || !s.directExtract);
        const hasFastHttp = httpTargets.slice(0, 4).some((s) => this.stats.httpWinsFor(s.host) > 0);
        const httpWait = abortableDelay(topAreBrowserOnly ? 20 : hasFastHttp ? 40 : 30, ac.signal);
        try {
          await Promise.race([Promise.allSettled(httpPs), httpWait.promise]);
        } finally {
          httpWait.cancel();
        }
        const fast = maybeInstantWin();
        if (fast) return fast;
      }

      const browserQueue = browserCapable
        ? remaining.filter((s) => {
            const ch = cleanHost(s.host);
            return !httpHitHosts.has(ch) && !httpChallengedHosts.has(ch);
          }).slice(0, browserCap)
        : [];

      const launchableHigherSites = new Set<RaceSiteInput>();
      for (const s of httpTargets) launchableHigherSites.add(s);
      for (const s of browserQueue) launchableHigherSites.add(s);
      for (const s of pendingSites) launchableHigherSites.add(s);

      if ((browserCapable && (browserQueue.length > 0 || httpPs.length > 0)) || (!enumerate && bgPromises.length > 0)) {
        const raceT0 = Date.now();
        const memGb = Math.max(1, Math.floor(os.totalmem() / 1024 ** 3));
        const safeConc = memGb >= 8 ? 5 : memGb >= 4 ? 3 : 2;
        const fgConcurrency = Math.max(1, Math.min(5, req.concurrency && !state.warm ? req.concurrency : safeConc));
        const initialConcurrency = Math.max(1, Math.min(5, state.warm ? (req.concurrency ?? 3) : (req.concurrency ?? fgConcurrency)));
        const graceMs = req.graceMs ?? 220;
        const raceAc = new AbortController();
        const unlinkRace = linkAbort(ac.signal, raceAc);

        let raceDone = false;
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        let budgetTimer: ReturnType<typeof setTimeout> | null = null;
        let settleMode: 'none' | 'grace' | 'hd' = 'none';
        let graceForHeight = 0;
        let resolveRace!: () => void;
        const racePromise = new Promise<void>((r) => {
          resolveRace = r;
        });
        const finishRace = (): void => {
          if (raceDone) return;
          raceDone = true;
          if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
          if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = null; }
          raceAc.abort();
          resolveRace();
        };
        const onStep3Abort = (): void => finishRace();
        if (ac.signal.aborted) finishRace();
        else ac.signal.addEventListener('abort', onStep3Abort, { once: true });

        const budget = enumerate
          ? Math.max(3_000, Math.min(30_000, req.enumerateBudgetMs ?? 16_000))
          : Math.max(6_000, Math.min(45_000, req.raceBudgetMs ?? 28_000));
        budgetTimer = setTimeout(finishRace, budget);
        budgetTimer.unref?.();

        let cursor = 0;
        const activeSites = new Set<RaceSiteInput>();
        const hasPending4kOrHd = (minRes: number): boolean => {
          if (minRes > peakH) return false;
          if ((addonsPending || debridPending) && minRes <= 2160) return true;
          for (const site of pendingSites) if (sitePotentialOf(site) >= minRes) return true;
          for (const site of activeSites) if (sitePotentialOf(site) >= minRes) return true;
          for (let i = cursor; i < browserQueue.length; i++) {
            const bItem = browserQueue[i];
            const ch = cleanHost(bItem.host);
            if (httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) continue;
            if (sitePotentialOf(bItem) >= minRes) return true;
          }
          // Check actually-launched/queued sites so unlaunched low-tier tail entries never stall settle.
          for (const site of launchableHigherSites) {
            if (finishedSites.has(site)) continue;
            const ch = cleanHost(site.host);
            if (httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) continue;
            if (Math.min(sitePotentialOf(site), peakH) >= minRes) return true;
          }
          // Unlaunched healthy >=1440p tail sites keep a bounded grace window active.
          for (const site of remaining) {
            if (finishedSites.has(site)) continue;
            const ch = cleanHost(site.host);
            if (httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) continue;
            if (this.hostPriority(site.host, site) > -500 && Math.min(sitePotentialOf(site), peakH) >= Math.max(minRes, 1440)) return true;
          }
          return false;
        };

        const enumTarget = Math.min(Math.max(1, req.maxResults ?? 16), 6);
        const evaluateSettle = (): void => {
          if (raceDone || !verified.length) return;
          if (enumerate) {
            const enumTop = pickTopScored(verified);
            const pendingHigher = hasPending4kOrHd((enumTop?.qualityHeight ?? 0) + 1);
            if (verified.length >= enumTarget && !pendingHigher) {
              finishRace();
              return;
            }
            if (verified.length >= 2 && !pendingHigher && settleMode === 'none') {
              settleMode = 'grace';
              graceTimer = setTimeout(() => {
                graceTimer = null;
                settleMode = 'none';
                const t = pickTopScored(verified);
                if (hasPending4kOrHd((t?.qualityHeight ?? 0) + 1)) return;
                finishRace();
              }, 3_000);
              graceTimer.unref?.();
            }
            return;
          }
          const top = pickTopScored(verified);
          if (!top) return;
          // A better tier arrived while a lower-quality grace timer is pending:
          // drop the old deadline and let the new top re-evaluate its own wait.
          if (graceTimer && top.qualityHeight > graceForHeight) {
            clearTimeout(graceTimer);
            graceTimer = null;
            settleMode = 'none';
            graceForHeight = 0;
          }
          const topViolatesProfile = isAutoPlayProfileViolation(
            top,
            rawHeightByUrl.get(top.url) ?? top.qualityHeight,
            req.autoPlayProfile
          );
          const topH = top.qualityHeight;
          // Any still-pending source could deliver a tier above the current top (bounded by maxQuality)?
          const pendingHigher = hasPending4kOrHd(topH + 1);
          if (!topViolatesProfile && topH >= peakH) {
            this.triggerPrewarm(top, [], allowLoopback);
            finishRace();
            return;
          }
          const isInstantFast =
            top.via === 'http' || top.via === 'cache' || top.via === 'sticky' || this.stats.isDirectPlay(top.host);
          if (!topViolatesProfile && topH >= targetH && (isInstantFast || top.ttfbMs <= 2500)) {
            if (!pendingHigher && req.hdSettleMs === undefined) {
              this.triggerPrewarm(top, [], allowLoopback);
              finishRace();
              return;
            }
            if (settleMode !== 'hd') {
              if (graceTimer) clearTimeout(graceTimer);
              settleMode = 'hd';
              graceForHeight = topH;
              this.triggerPrewarm(top, [], allowLoopback);
              const elapsed = Date.now() - t0;
              const waitMs = req.hdSettleMs !== undefined ? req.hdSettleMs : Math.min(1800, Math.max(700, 4500 - elapsed));
              if (waitMs <= 0) finishRace();
              else {
                graceTimer = setTimeout(finishRace, waitMs);
                graceTimer.unref?.();
              }
            }
            return;
          }
          if (!topViolatesProfile && topH >= 720 && req.graceMs === undefined) {
            if (!pendingHigher) {
              this.triggerPrewarm(top, [], allowLoopback);
              finishRace();
              return;
            }
            if (settleMode === 'none') {
              settleMode = 'grace';
              graceForHeight = topH;
              this.triggerPrewarm(top, [], allowLoopback);
              const elapsed = Date.now() - t0;
              const waitMs = Math.min(1600, Math.max(600, 4000 - elapsed));
              if (waitMs <= 0) finishRace();
              else {
                graceTimer = setTimeout(finishRace, waitMs);
                graceTimer.unref?.();
              }
            }
            return;
          }
          if (!topViolatesProfile && !pendingHigher && req.graceMs === undefined) {
            finishRace();
            return;
          }
          if (settleMode === 'none') {
            settleMode = 'grace';
            graceForHeight = topH;
            const elapsed = Date.now() - t0;
            const dynGrace =
              req.graceMs !== undefined
                ? graceMs
                : hasPending4kOrHd(peakH)
                  ? Math.min(2000, Math.max(800, 5500 - elapsed))
                  : Math.min(2800, Math.max(1000, 6500 - elapsed));
            graceTimer = setTimeout(finishRace, dynGrace);
            graceTimer.unref?.();
          }
        };
        notifySettle = evaluateSettle;
        if (verified.length > 0) evaluateSettle();

        const workerList: Array<Promise<void>> = [];
        let activeWorkers = 0;
        const spawnWorker = (): void => {
          if (!browserCapable || raceDone || raceAc.signal.aborted || cursor >= browserQueue.length) return;
          activeWorkers += 1;
          workerList.push((async () => {
            try {
              while (!raceDone && !raceAc.signal.aborted) {
                const idx = cursor++;
                if (idx >= browserQueue.length) break;
                const item = browserQueue[idx];
                const ch = cleanHost(item.host);
                if (httpHitHosts.has(ch) || httpChallengedHosts.has(ch)) continue;
                tried += 1;
                activeSites.add(item);
                emitProgress([...activeSites].map((s) => s.host), verified, remaining.length + skippedKeys.size);
                try {
                  await this.tryBrowserSite(item, {
                    title: req.title,
                    year: req.year,
                    t0,
                    maxQuality,
                    autoPlayProfile: req.autoPlayProfile,
                    timeoutMs: req.perSiteTimeoutMs ?? (enumerate ? (item.search ? 11_000 : 8_000) : (item.search ? 7_500 : 5_500)),
                    via: 'browser',
                    signal: raceAc.signal,
                    createdSessions,
                    allowLoopback,
                    mediaType: siteMediaType,
                    expectedRuntimeMin: req.expectedRuntimeMin,
                    rawHeights: rawHeightByUrl,
                    onCandidate: (cand) => {
                      addVerified(cand);
                      emitProgress([...activeSites].map((s) => s.host), verified, remaining.length + skippedKeys.size);
                      evaluateSettle();
                    }
                  });
                } finally {
                  activeSites.delete(item);
                  finishedSites.add(item);
                  evaluateSettle();
                }
              }
            } finally {
              activeWorkers = Math.max(0, activeWorkers - 1);
              if (!raceDone && !enumerate) {
                if (settleMode === 'hd' && req.hdSettleMs === undefined && !hasPending4kOrHd(graceForHeight + 1)) finishRace();
                else if (settleMode === 'grace' && req.graceMs === undefined && !hasPending4kOrHd(graceForHeight + 1)) finishRace();
              }
            }
          })());
        };
        const fillWorkers = (targetConc: number): void => {
          const remainingWork = Math.max(0, browserQueue.length - cursor);
          const extra = Math.max(0, Math.min(targetConc, remainingWork) - activeWorkers);
          for (let i = 0; i < extra; i++) spawnWorker();
        };
        if (browserCapable) {
          fillWorkers(initialConcurrency);
          state.promote = () => fillWorkers(fgConcurrency);
        }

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
      if (!enumerate) this.putCache(cacheKey, winner, backups, allowLoopback, currentHad4kSites);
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
      if (countedFg) {
        countedFg = false;
        this.activeForegroundRaces = Math.max(0, this.activeForegroundRaces - 1);
      }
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
      if (toClose.length) await Promise.allSettled(toClose.map((id) => this.closeBrowserSession(id)));
    }
  }
}
