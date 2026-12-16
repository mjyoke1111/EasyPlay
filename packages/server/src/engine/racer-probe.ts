import {
  cleanHost,
  detectStreamType,
  formatQualityLabel,
  normalizeVideoHeight,
  parseHlsMaster,
  scoreStreamForProfile
} from '@easyplay/core';
import type { AutoPlayProfile, RaceStreamCandidate, StreamMetaTags, StreamType } from '@easyplay/core';
import { isBlockedUrlTarget } from '../ssrf';
import { readStreamBounded, streamRequest, type Dispatcher } from '../util';
import {
  BW_ATTR_RE,
  DASH_URL_RE,
  HLS_URL_RE,
  HTTP_RE,
  H_ATTR_RE,
  MAX_HEIGHT,
  MAX_LATENCY_MS,
  MPD_REP_RE,
  MPD_TAG_RE,
  safeFiniteNonNeg
} from './constants';

const HLS_WXH_RE = /^(\d+)x(\d+)$/;
const W_ATTR_RE = /\bwidth=["'](\d+)["']/i;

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

const PROBE_MAX_BYTES = 256 * 1024;
const QUAL_RES: ReadonlyArray<[RegExp, number]> = [
  [/(?:^|[^\d])(?:2160p?|4k|uhd)(?:[^\da-z]|$)/i, 2160],
  [/(?:^|[^\d])(?:1440p?|2k)(?:[^\da-z]|$)/i, 1440],
  [/(?:^|[^\d])(?:1080p?|fhd)(?:[^\da-z]|$)/i, 1080],
  [/(?:^|[^\d])(?:720p?|\bhd\b)(?:[^\da-z]|$)/i, 720],
  [/(?:^|[^\d])(?:480p?|\bsd\b)(?:[^\da-z]|$)/i, 480],
  [/(?:^|[^\d])360p?(?:[^\da-z]|$)/i, 360]
];

export const siteKey = (s: { host: string; search?: boolean }): string => `${cleanHost(s.host)}|${s.search ? 's' : 'd'}`;

export function inferHeightFromUrl(u: string): number {
  for (const [re, h] of QUAL_RES) if (re.test(u)) return h;
  return 0;
}

export function pickBestVariant(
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
      const text = (await readStreamBounded(res.body, PROBE_MAX_BYTES, 'truncate')).toString('utf8').replace(/^\uFEFF/, '');
      if (!text.trimStart().startsWith('#EXTM3U')) return { ...fail, ttfbMs };
      opts.onManifest?.(url, text);
      const variants = parseHlsMaster(text, url);
      if (variants.length) {
        const best = pickBestVariant(
          variants.map((v) => {
            const rm = HLS_WXH_RE.exec(v.resolution ?? '');
            const parsedH = rm ? normalizeVideoHeight(Number(rm[1]), Number(rm[2])) : 0;
            return {
              height: parsedH || inferHeightFromUrl(`${v.name ?? ''} ${v.url}`),
              bandwidth: v.bandwidth || 0
            };
          }),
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
      const text = (await readStreamBounded(res.body, PROBE_MAX_BYTES, 'truncate')).toString('utf8');
      if (!MPD_TAG_RE.test(text)) return { ...fail, ttfbMs };
      opts.onManifest?.(url, text);
      const reps = [...text.matchAll(MPD_REP_RE)].map((m) => {
        const w = Number(W_ATTR_RE.exec(m[1])?.[1] ?? 0);
        const h = Number(H_ATTR_RE.exec(m[1])?.[1] ?? 0);
        return {
          height: normalizeVideoHeight(w, h),
          bandwidth: Number(BW_ATTR_RE.exec(m[1])?.[1] ?? 0)
        };
      });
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

export function isAutoPlayProfileViolation(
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
  const total = qualPts + bwPts + ttfbPts + elapsedPts + Math.round((winRate - 0.5) * 120) + profilePts * 4;
  return Number.isFinite(total) ? total : 0;
}

export function linkAbort(parent: AbortSignal, child: AbortController): () => void {
  if (parent.aborted) {
    child.abort();
    return () => undefined;
  }
  const onAbort = (): void => child.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

export function pickBackups(ordered: RaceStreamCandidate[], winner: RaceStreamCandidate, cap: number): RaceStreamCandidate[] {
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

export function detectStreamTypeOrMedia(url: string): StreamType {
  return detectStreamType(url);
}
