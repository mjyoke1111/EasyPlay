import {
  cleanHost,
  formatQualityLabel,
  inferHeightFromTextLoose,
  isTrailerOrPromoUrl,
  normalizeVideoHeight,
  scoreStreamForProfile
} from '@easyplay/core';
import type { AutoPlayProfile, RaceStreamCandidate, StreamMetaTags, StreamType } from '@easyplay/core';
import { probeManifestNative, type NativeManifestProbe } from '../native';
import { isBlockedUrlTarget } from '../ssrf';
import { readStreamBounded, streamRequest, type Dispatcher } from '../util';
import {
  DASH_URL_RE,
  HLS_URL_RE,
  HTTP_RE,
  MAX_HEIGHT,
  MAX_LATENCY_MS,
  MPD_TAG_RE,
  safeFiniteNonNeg
} from './constants';

const PROBE_CHILD_MAX_BYTES = 192 * 1024;
const PROBE_CHILD_TIMEOUT_MS = 1100;

export interface ProbeQualityResult {
  ok: boolean;
  height: number;
  nativeHeight?: number;
  qualityLabel: string;
  bandwidth: number;
  ttfbMs: number;
  isMaster?: boolean;
  isVod?: boolean;
  totalDurationSec?: number;
  status?: number;
  htmlRejected?: boolean;
  trailerRejected?: boolean;
  durationRejected?: boolean;
}

const PROBE_MAX_BYTES = 256 * 1024;
const MODERN_CODEC_RE = /hev1|hvc1|av01|vp09/i;
const RESOLUTION_ATTR_RE = /^"?(\d+)\s*[xX]\s*(\d+)/;
const STREAM_INF_LINE_RE = /^#ext-x-stream-inf(?::|$)/i;
const ENDLIST_LINE_RE = /^#ext-x-endlist\b/i;
const PLAYLIST_VOD_LINE_RE = /^#ext-x-playlist-type:\s*vod\b/i;
const EXTINF_PREFIX_RE = /^#extinf:/i;
const EXTINF_DUR_RE = /^#extinf:\s*([0-9]+(?:\.[0-9]+)?)/i;
const XML_DECL_RE = /^<\?xml/i;
const MPD_ROOT_RE = /^<mpd(?:\s|>|$)/i;
const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const MPD_OPEN_TAG_RE = /<mpd\b([^>]*)>/i;
const MPD_TYPE_ATTR_RE = /\btype\s*=\s*["']([^"']+)["']/i;
const MPD_DURATION_ATTR_RE = /\bmediaPresentationDuration\s*=\s*["']([^"']+)["']/i;
const ATTR_WIDTH_RE = /\bwidth\s*=\s*["'](\d+)["']/i;
const ATTR_HEIGHT_RE = /\bheight\s*=\s*["'](\d+)["']/i;
const ATTR_CODECS_RE = /\bcodecs\s*=\s*["']([^"']+)["']/i;
const ATTR_BANDWIDTH_RE = /\bbandwidth\s*=\s*["'](\d+)["']/i;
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

function containsModern4kCodec(codecs: string): boolean {
  return MODERN_CODEC_RE.test(codecs);
}

function inferHeightFromBitrate(bandwidth: number, modernCodec: boolean): number {
  if (bandwidth >= (modernCodec ? 5_500_000 : 9_000_000)) return 2160;
  if (bandwidth >= (modernCodec ? 3_800_000 : 6_000_000)) return 1440;
  if (bandwidth >= 2_500_000) return 1080;
  if (bandwidth >= 1_000_000) return 720;
  if (bandwidth > 0) return 480;
  return 0;
}

export function computeMinVodSec(mediaType?: 'movie' | 'series', expectedRuntimeMin?: number): number {
  if (typeof expectedRuntimeMin === 'number' && Number.isFinite(expectedRuntimeMin) && expectedRuntimeMin > 0) {
    return Math.max(240, Math.min(1500, Math.round(expectedRuntimeMin * 60 * 0.45)));
  }
  return mediaType === 'movie' ? 1500 : 360;
}

function parseStreamInfAttrsJs(attrs: string): { height: number; width: number; bandwidth: number } {
  let width = 0;
  let height = 0;
  let peakBw = 0;
  let avgBw = 0;
  let modernCodec = false;
  let i = 0;
  const len = attrs.length;
  while (i < len) {
    while (i < len && (attrs[i] === ' ' || attrs[i] === '\t' || attrs[i] === ',')) i++;
    if (i >= len) break;
    const ks = i;
    while (i < len && attrs[i] !== '=' && attrs[i] !== ',') i++;
    if (i >= len || attrs[i] !== '=') {
      while (i < len && attrs[i] !== ',') i++;
      continue;
    }
    const key = attrs.slice(ks, i).trim().toUpperCase();
    i++;
    while (i < len && (attrs[i] === ' ' || attrs[i] === '\t')) i++;
    let val = '';
    if (i < len && attrs[i] === '"') {
      i++;
      const vs = i;
      while (i < len && attrs[i] !== '"') i++;
      val = attrs.slice(vs, i);
      if (i < len && attrs[i] === '"') i++;
    } else {
      const vs = i;
      while (i < len && attrs[i] !== ',') i++;
      val = attrs.slice(vs, i).trim();
    }
    if (key === 'RESOLUTION') {
      const rm = RESOLUTION_ATTR_RE.exec(val);
      if (rm) {
        const w = Number(rm[1]) || 0;
        const h = Number(rm[2]) || 0;
        if (w > 0 || h > 0) {
          width = w;
          height = h;
        }
      }
    } else if (key === 'BANDWIDTH') {
      const v = Number(val);
      if (Number.isFinite(v) && v > 0) peakBw = v;
    } else if (key === 'AVERAGE-BANDWIDTH') {
      const v = Number(val);
      if (Number.isFinite(v) && v > 0) avgBw = v;
    } else if (key === 'CODECS' && containsModern4kCodec(val)) {
      modernCodec = true;
    }
  }
  const bw = Math.max(peakBw, avgBw);
  const normH = width > 0 || height > 0 ? normalizeVideoHeight(width, height) : inferHeightFromBitrate(bw, modernCodec);
  return { height: normH, width, bandwidth: bw };
}

function resolveMaybeUrl(raw: string, baseUrl: string): string {
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
}

export function parseIso8601DurationSec(raw: string): number {
  const s = raw.trim();
  if (!s || (s[0] !== 'P' && s[0] !== 'p')) return 0;
  let i = 1;
  let inTime = false;
  let total = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === 'T' || ch === 't') {
      inTime = true;
      i++;
      continue;
    }
    const ns = i;
    let hasDigit = false;
    while (i < s.length && ((s[i] >= '0' && s[i] <= '9') || s[i] === '.' || s[i] === ',')) {
      if (s[i] >= '0' && s[i] <= '9') hasDigit = true;
      i++;
    }
    if (!hasDigit || i >= s.length) break;
    const val = Number(s.slice(ns, i).replace(',', '.'));
    const unit = s[i].toLowerCase();
    i++;
    if (!Number.isFinite(val) || val < 0) continue;
    if (!inTime && unit === 'd') total += val * 86_400;
    else if (!inTime && unit === 'w') total += val * 604_800;
    else if (inTime && unit === 'h') total += val * 3600;
    else if (inTime && unit === 'm') total += val * 60;
    else if (inTime && unit === 's') total += val;
  }
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function parseHlsMasterVariantsJs(
  text: string,
  baseUrl: string
): Array<{ height: number; width: number; bandwidth: number; url: string }> {
  const variants: Array<{ height: number; width: number; bandwidth: number; url: string }> = [];
  let pending: { height: number; width: number; bandwidth: number } | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line[0] === '#') {
      if (STREAM_INF_LINE_RE.test(line)) {
        pending = parseStreamInfAttrsJs(line.length > 18 ? line.slice(18) : '');
      }
      continue;
    }
    if (pending) {
      variants.push({ ...pending, url: resolveMaybeUrl(line, baseUrl) });
      pending = null;
    }
  }
  return variants;
}

/** Pure-JS fallback mirror of Op #33 `probeManifestNative`. */
function parseDashRepresentationsJs(
  cleanedDash: string
): Array<{ width: number; height: number; bandwidth: number }> {
  const reps: Array<{ width: number; height: number; bandwidth: number }> = [];
  let asetW = 0;
  let asetH = 0;
  let asetModern = false;
  const tagRe = /<(\/?)(AdaptationSet|Representation)\b([^>]*)>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(cleanedDash)) !== null) {
    const closing = tm[1] === '/';
    const tagName = tm[2].toLowerCase();
    const body = tm[3] || '';
    if (tagName === 'adaptationset') {
      if (closing) {
        asetW = 0;
        asetH = 0;
        asetModern = false;
      } else {
        const wm = ATTR_WIDTH_RE.exec(body);
        const hm = ATTR_HEIGHT_RE.exec(body);
        const cm = ATTR_CODECS_RE.exec(body);
        asetW = wm ? Number(wm[1]) || 0 : 0;
        asetH = hm ? Number(hm[1]) || 0 : 0;
        asetModern = Boolean(cm && containsModern4kCodec(cm[1]));
        if (body.trimEnd().endsWith('/')) {
          asetW = 0;
          asetH = 0;
          asetModern = false;
        }
      }
    } else if (tagName === 'representation' && !closing) {
      const wm = ATTR_WIDTH_RE.exec(body);
      const hm = ATTR_HEIGHT_RE.exec(body);
      const bm = ATTR_BANDWIDTH_RE.exec(body);
      const cm = ATTR_CODECS_RE.exec(body);
      const rw = wm ? Number(wm[1]) || 0 : asetW;
      const rh = hm ? Number(hm[1]) || 0 : asetH;
      const rbw = bm ? Number(bm[1]) || 0 : 0;
      const rmodern = asetModern || Boolean(cm && containsModern4kCodec(cm[1]));
      const normH = rw > 0 || rh > 0 ? normalizeVideoHeight(rw, rh) : inferHeightFromBitrate(rbw, rmodern);
      reps.push({ width: rw, height: normH, bandwidth: rbw });
    }
  }
  return reps;
}

export function parseManifestProbeJs(text: string, baseUrl: string): NativeManifestProbe {
  const trimmedBom = text.replace(/^\uFEFF/, '').trimStart();
  if (/^#extm3u/i.test(trimmedBom)) {
    let isMaster = false;
    let isVod = false;
    let maxHeight = 0;
    let maxWidth = 0;
    let bandwidth = 0;
    let totalDurationSec = 0;
    let segmentCount = 0;
    let bestVariantUrl: string | null = null;
    let pending: { height: number; width: number; bandwidth: number } | null = null;

    for (const rawLine of trimmedBom.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line[0] === '#') {
        if (STREAM_INF_LINE_RE.test(line)) {
          isMaster = true;
          pending = parseStreamInfAttrsJs(line.length > 18 ? line.slice(18) : '');
        } else if (ENDLIST_LINE_RE.test(line)) {
          isVod = true;
        } else if (PLAYLIST_VOD_LINE_RE.test(line)) {
          isVod = true;
        } else if (EXTINF_PREFIX_RE.test(line)) {
          const dm = EXTINF_DUR_RE.exec(line);
          if (dm) {
            const d = Number(dm[1]);
            if (Number.isFinite(d) && d > 0) totalDurationSec += d;
          }
        }
        continue;
      }
      if (pending) {
        const resolved = resolveMaybeUrl(line, baseUrl);
        if (
          pending.height > maxHeight ||
          (pending.height === maxHeight && pending.bandwidth > bandwidth) ||
          bestVariantUrl === null
        ) {
          maxHeight = pending.height;
          maxWidth = pending.width;
          bandwidth = pending.bandwidth;
          bestVariantUrl = resolved;
        }
        pending = null;
      } else if (!isMaster) {
        segmentCount += 1;
      }
    }
    if (pending) {
      if (pending.height > maxHeight || (pending.height === maxHeight && pending.bandwidth > bandwidth)) {
        maxHeight = pending.height;
        maxWidth = pending.width;
        bandwidth = pending.bandwidth;
      }
    }
    return { kind: 'hls', isMaster, isVod, maxHeight, maxWidth, bandwidth, totalDurationSec, segmentCount, bestVariantUrl };
  }

  let dashBody = trimmedBom;
  if (XML_DECL_RE.test(dashBody)) {
    const endIdx = dashBody.indexOf('?>');
    if (endIdx >= 0) dashBody = dashBody.slice(endIdx + 2).trimStart();
  }
  if (MPD_ROOT_RE.test(dashBody)) {
    const cleanedDash = dashBody.replace(XML_COMMENT_RE, '');
    const mpdOpen = MPD_OPEN_TAG_RE.exec(cleanedDash);
    let isVod = false;
    let totalDurationSec = 0;
    if (mpdOpen) {
      const attrs = mpdOpen[1];
      const tm = MPD_TYPE_ATTR_RE.exec(attrs);
      const dm = MPD_DURATION_ATTR_RE.exec(attrs);
      if (dm) totalDurationSec = parseIso8601DurationSec(dm[1]);
      const typeLow = tm ? tm[1].trim().toLowerCase() : '';
      if (typeLow === 'static') isVod = true;
      else if (!typeLow && totalDurationSec > 0) isVod = true;
      else if (typeLow === 'dynamic') isVod = false;
    }

    let maxHeight = 0;
    let maxWidth = 0;
    let bandwidth = 0;
    const reps = parseDashRepresentationsJs(cleanedDash);
    for (const r of reps) {
      if (r.height > maxHeight || (r.height === maxHeight && r.bandwidth > bandwidth)) {
        maxHeight = r.height;
        maxWidth = r.width;
        bandwidth = r.bandwidth;
      }
    }

    return {
      kind: 'dash',
      isMaster: reps.length > 1,
      isVod,
      maxHeight,
      maxWidth,
      bandwidth,
      totalDurationSec,
      segmentCount: 0,
      bestVariantUrl: null
    };
  }

  return {
    kind: 'unknown',
    isMaster: false,
    isVod: false,
    maxHeight: 0,
    maxWidth: 0,
    bandwidth: 0,
    totalDurationSec: 0,
    segmentCount: 0,
    bestVariantUrl: null
  };
}

/** Run Op #33 probeManifestNative when available, falling back seamlessly to identical JS parser. */
export function probeManifestText(text: string, baseUrl: string): NativeManifestProbe {
  return probeManifestNative(text, baseUrl) ?? parseManifestProbeJs(text, baseUrl);
}

export function pickBestVariant<T extends { height: number; bandwidth: number }>(
  items: T[],
  maxQuality?: number
): { height: number; nativeHeight: number; bandwidth: number; variant?: T } {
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
    bandwidth: best.bandwidth,
    variant: best
  };
}

/** Fast quality + TTFB + VOD duration probe verifying HLS/DASH manifests or MP4 byte size. */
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
    mediaType?: 'movie' | 'series';
    expectedRuntimeMin?: number;
    enforceMinDuration?: boolean;
    titleHint?: string;
    onManifest?: (manifestUrl: string, rawText: string) => void;
  } = {}
): Promise<ProbeQualityResult> {
  const fail: ProbeQualityResult = { ok: false, height: 0, qualityLabel: 'Auto', bandwidth: 0, ttfbMs: 9999 };
  if (isTrailerOrPromoUrl(url, opts.titleHint)) return { ...fail, ttfbMs: 1, trailerRejected: true };
  if (!HTTP_RE.test(url) || isBlockedUrlTarget(url, { allowLoopback: opts.allowLoopback })) return fail;

  const enforceGate = !opts.allowLoopback || Boolean(opts.enforceMinDuration);
  const minVodSec = computeMinVodSec(opts.mediaType, opts.expectedRuntimeMin);
  const minBytes = opts.mediaType === 'series' ? 15_000_000 : 80_000_000;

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
      timeoutMs: opts.timeoutMs ?? 1400,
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
      const bodyBuf = await readStreamBounded(res.body, PROBE_MAX_BYTES, 'truncate');
      const text = bodyBuf.toString('utf8').replace(/^\uFEFF/, '');
      const truncatedVod = bodyBuf.length >= PROBE_MAX_BYTES - 256 && !/#EXT-X-ENDLIST\b/i.test(text);
      const probe = probeManifestText(text, url);
      if (probe.kind !== 'hls') return { ...fail, ttfbMs };
      if (probe.isMaster) {
        let bestHeight = probe.maxHeight;
        let nativeHeight = probe.maxHeight;
        let bandwidth = probe.bandwidth;
        let checkUrl = probe.bestVariantUrl;

        const cap = opts.maxQuality && opts.maxQuality > 0 ? opts.maxQuality : 0;
        const rawVariants = parseHlsMasterVariantsJs(text, url).map((v) => ({
          ...v,
          height: v.height || inferHeightFromTextLoose(v.url)
        }));
        if (rawVariants.length) {
          const best = pickBestVariant(rawVariants, opts.maxQuality);
          if ((cap > 0 && probe.maxHeight > cap) || probe.maxHeight === 0 || best.nativeHeight > probe.maxHeight) {
            bestHeight = best.height;
            nativeHeight = best.nativeHeight;
            bandwidth = best.bandwidth;
            if (best.variant?.url) checkUrl = best.variant.url;
          } else if (cap > 0 && bestHeight > cap) {
            bestHeight = cap;
          }
        } else if (cap > 0 && bestHeight > cap) {
          bestHeight = cap;
        }

        let isVod = probe.isVod;
        let totalDurationSec = probe.totalDurationSec;
        let validChildText = '';
        if (enforceGate && checkUrl && HTTP_RE.test(checkUrl)) {
          if (isTrailerOrPromoUrl(checkUrl, opts.titleHint)) {
            return { ...fail, ttfbMs, isMaster: true, trailerRejected: true };
          }
          if (!isBlockedUrlTarget(checkUrl, { allowLoopback: opts.allowLoopback })) {
            try {
              const childRes = await streamRequest(checkUrl, {
                headers: reqHeaders,
                dispatcher: opts.dispatcher,
                timeoutMs: Math.min(PROBE_CHILD_TIMEOUT_MS, opts.timeoutMs ?? PROBE_CHILD_TIMEOUT_MS),
                signal: opts.signal,
                allowLoopback: opts.allowLoopback
              });
              if (childRes.status >= 400) {
                await childRes.body?.cancel().catch(() => undefined);
                return { ...fail, ttfbMs, isMaster: true, status: childRes.status };
              }
              const childBuf = await readStreamBounded(childRes.body, PROBE_CHILD_MAX_BYTES, 'truncate');
              const childText = childBuf.toString('utf8').replace(/^\uFEFF/, '');
              const childTruncatedVod =
                childBuf.length >= PROBE_CHILD_MAX_BYTES - 256 && !/#EXT-X-ENDLIST\b/i.test(childText);
              const childProbe = probeManifestText(childText, checkUrl);
              if (childProbe.kind === 'hls') {
                isVod = childProbe.isVod;
                totalDurationSec = childProbe.totalDurationSec;
                if (
                  !childTruncatedVod &&
                  childProbe.isVod &&
                  childProbe.totalDurationSec > 0 &&
                  childProbe.totalDurationSec < minVodSec
                ) {
                  return {
                    ...fail,
                    ttfbMs,
                    isMaster: true,
                    isVod: true,
                    totalDurationSec: childProbe.totalDurationSec,
                    trailerRejected: true,
                    durationRejected: true
                  };
                }
                validChildText = childText;
              }
            } catch { /* best-effort child playlist check */ }
          }
        }

        if (validChildText && checkUrl) opts.onManifest?.(checkUrl, validChildText);
        opts.onManifest?.(url, text);
        return {
          ok: true,
          height: bestHeight,
          nativeHeight,
          qualityLabel: formatQualityLabel(bestHeight),
          bandwidth,
          ttfbMs,
          isMaster: true,
          ...(isVod ? { isVod } : {}),
          ...(totalDurationSec > 0 ? { totalDurationSec } : {})
        };
      }

      if (enforceGate && !truncatedVod && probe.isVod && probe.totalDurationSec > 0 && probe.totalDurationSec < minVodSec) {
        return {
          ...fail,
          ttfbMs,
          isMaster: false,
          isVod: true,
          totalDurationSec: probe.totalDurationSec,
          trailerRejected: true,
          durationRejected: true
        };
      }
      opts.onManifest?.(url, text);
      const h = probe.maxHeight || inferHeightFromUrl(url);
      return {
        ok: true,
        height: h,
        qualityLabel: formatQualityLabel(h),
        bandwidth: probe.bandwidth,
        ttfbMs,
        isMaster: false,
        ...(probe.isVod ? { isVod: true } : {}),
        ...(probe.totalDurationSec > 0 ? { totalDurationSec: probe.totalDurationSec } : {})
      };
    }

    if (isDash || ct.includes('dash+xml')) {
      const text = (await readStreamBounded(res.body, PROBE_MAX_BYTES, 'truncate')).toString('utf8').replace(/^\uFEFF/, '');
      if (!MPD_TAG_RE.test(text)) return { ...fail, ttfbMs };
      const probe = probeManifestText(text, url);
      if (enforceGate && probe.isVod && probe.totalDurationSec > 0 && probe.totalDurationSec < minVodSec) {
        return {
          ...fail,
          ttfbMs,
          isMaster: probe.isMaster,
          isVod: true,
          totalDurationSec: probe.totalDurationSec,
          trailerRejected: true,
          durationRejected: true
        };
      }
      const cap = opts.maxQuality && opts.maxQuality > 0 ? opts.maxQuality : 0;
      let best: { height: number; nativeHeight: number; bandwidth: number };
      let repCount = probe.isMaster ? 2 : 0;
      if (cap > 0 && probe.maxHeight > cap) {
        const reps = parseDashRepresentationsJs(text.replace(XML_COMMENT_RE, ''));
        repCount = reps.length;
        best = reps.length
          ? pickBestVariant(reps, cap)
          : { height: cap, nativeHeight: probe.maxHeight, bandwidth: probe.bandwidth };
      } else {
        best = {
          height: cap > 0 && probe.maxHeight > cap ? cap : probe.maxHeight,
          nativeHeight: probe.maxHeight,
          bandwidth: probe.bandwidth
        };
      }
      opts.onManifest?.(url, text);
      return {
        ok: true,
        height: best.height,
        nativeHeight: best.nativeHeight,
        qualityLabel: formatQualityLabel(best.height),
        bandwidth: best.bandwidth,
        ttfbMs,
        isMaster: probe.isMaster || repCount > 1,
        ...(probe.isVod ? { isVod: true } : {}),
        ...(probe.totalDurationSec > 0 ? { totalDurationSec: probe.totalDurationSec } : {})
      };
    }

    let totalBytes = 0;
    const rangeHdr = res.headers.get('content-range');
    if (rangeHdr && rangeHdr.includes('/')) {
      const afterSlash = rangeHdr.slice(rangeHdr.lastIndexOf('/') + 1).trim();
      if (afterSlash !== '*') {
        const parsed = Number(afterSlash);
        if (Number.isFinite(parsed) && parsed > 0) totalBytes = parsed;
      }
    } else if (res.status !== 206) {
      const cl = Number(res.headers.get('content-length') ?? 0);
      if (Number.isFinite(cl) && cl > 0) totalBytes = cl;
    }
    await res.body?.cancel().catch(() => undefined);
    if (enforceGate && totalBytes > 0 && totalBytes < minBytes) {
      return { ...fail, ttfbMs, isMaster: false, trailerRejected: true, durationRejected: true };
    }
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
  // Quality tier dominates so a slower 4K source still beats a fast 720p/1080p one (and cached 1080p HDR/Atmos);
  // speed and profile tags decide within the same tier while profile violations lose cleanly to compliant streams.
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
  // Strictly tier-dominant scoring: 4K (600k) > 1440p (500k) > 1080p (400k) > 720p (300k) > 480p (200k) > Auto/0 (50k)
  const tier = h >= 2160 ? 6 : h >= 1440 ? 5 : h >= 1000 ? 4 : h >= 700 ? 3 : h >= 480 ? 2 : h > 0 ? 1 : 0;
  const qualPts = tier > 0 ? tier * 100_000 : 50_000 + (opts?.has4kHint ? 15_000 : 0);
  const rawBw = safeFiniteNonNeg(c.bandwidth, 1_000_000_000);
  const effBw = cappedOver ? Math.min(rawBw, 4_000_000) : rawBw;
  const bwPts = Math.min(4_000, Math.round(effBw / 10_000));
  const ttfbMs = safeFiniteNonNeg(c.ttfbMs, MAX_LATENCY_MS);
  const elapsedMs = safeFiniteNonNeg(c.elapsedMs, MAX_LATENCY_MS);
  const ttfbPts = Math.max(0, Math.round(3_500 - ttfbMs * 0.5));
  const elapsedPts = Math.max(0, Math.round(2_000 - elapsedMs * 0.2));
  const rawWr = opts?.winRate;
  const winRate = typeof rawWr === 'number' && Number.isFinite(rawWr) ? Math.max(0, Math.min(1, rawWr)) : 0.5;
  const bonus = Math.max(-40_000, Math.min(40_000, bwPts + ttfbPts + elapsedPts + Math.round((winRate - 0.5) * 1_600) + Math.max(-8_000, Math.min(8_000, profilePts * 12))));
  const violationPenalty = profileActive && isAutoPlayProfileViolation(c, rawH, opts?.autoPlayProfile) ? 700_000 : 0;
  const total = qualPts + bonus - violationPenalty;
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
