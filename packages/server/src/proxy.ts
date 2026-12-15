import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import { request as undiciRequest } from 'undici';
import { parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
import { applyCorsHeaders, CORS_EXPOSE_HEADERS, isSafeDirectDispatcher } from './util';
import type { Dispatcher, Logger } from './util';
import { isImageStreamUrl, isPngBytes, unpackPngTs, UNPNG_MAX_BYTES, findTsSyncOffset, isIsoBmffBytes } from './unpng';
import * as nativeMod from './native';
import { getNativeAddon } from './native';
import {
  SsrfError,
  assertSafeUrlAsync,
  getSharedSafeDispatcher,
  hopSsrfOptions,
  isBlockedProxyTarget,
  isBlockedUrlTarget,
  isCrossHostOrDowngrade,
  isDirectLoopbackRequest,
  stripCrossHostAuthHeaders
} from './ssrf';

export { isBlockedProxyTarget } from './ssrf';

interface RewriteAndExtractM3u8Result {
  rewritten: string;
  initUrl: string | null;
  segUrls: string[];
  avgDurMs: number;
  isVod: boolean;
  isMaster: boolean;
}

type ExtendedNativeMod = typeof nativeMod & {
  rewriteAndExtractM3u8Native?: (
    text: string,
    baseUrl: string,
    baseHost: string,
    tailNoCk: string,
    tailWithCk: string,
    maxSegs?: number
  ) => RewriteAndExtractM3u8Result | null;
};

type ExtendedNativeAddon = NonNullable<ReturnType<typeof getNativeAddon>> & {
  rewriteAndExtractM3u8Native?: (
    text: string,
    baseUrl: string,
    baseHost: string,
    tailNoCk: string,
    tailWithCk: string,
    maxSegs?: number
  ) => RewriteAndExtractM3u8Result | null;
};

/**
 * Streaming proxy: relays media URLs (Range, Referer/UA/Cookie), unpacks
 * PNG-disguised MPEG-TS streams (`unpng`), rewrites HLS/DASH manifests, and
 * prewarms/prefetches upcoming VOD segments into bounded RAM caches.
 */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const M3U8_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_CACHE_TTL = 60_000;
const MANIFEST_CACHE_MAX = 64;
const MANIFEST_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PREWARM_INFLIGHT_MAX = 16;
const PREWARM_MAX_DEPTH = 2;
const SEG_CACHE_TTL = 90_000;
const SEG_CACHE_MAX_ITEMS = 28;
const SEG_CACHE_MAX_BYTES = 72 * 1024 * 1024;
const SEG_MAX_SINGLE = 12 * 1024 * 1024;
const NEXT_SEG_MAX = 512;

// Infuse/VidHub-grade parallel multi-connection read-ahead ring cache for large ranged binary media
const RANGE_CHUNK_SIZE = 2 * 1024 * 1024;
const RANGE_MIN_FILE_BYTES = 4 * 1024 * 1024;
const RANGE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const RANGE_CACHE_TTL_MS = 120_000;
const RANGE_PREFETCH_CHUNKS = 6;
const RANGE_META_MAX = 64;
const RANGE_INFLIGHT_MAX = 16;
const MOOV_ATOM_BYTES = Buffer.from('moov', 'ascii');
const LIVE_PREWARM_MANIFEST_TTL = 3_000;
const PREWARM_TIMEOUT_MS = 6_000;

const HTTP_RE = /^https?:\/\//i;
const LINE_SPLIT_RE = /\r?\n/;
const EXT_X_MAP_RE = /^#EXT-X-MAP:/i;
const EXTINF_RE = /^#EXTINF:\s*([0-9.]+)/i;
const TARGET_DUR_RE = /^#EXT-X-TARGETDURATION:\s*([0-9.]+)/i;
const URI_ATTR_RE = /URI="([^"]+)"/i;
const URI_ATTR_G_RE = /URI="([^"]+)"/gi;
const BASE_URL_RE = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i;
const BASE_URL_G_RE = /<BaseURL\b([^>]*)>([^<]+)<\/BaseURL>/gi;
const DASH_TMPL_RE = /\$[A-Za-z0-9_%-]+\$/g;
const DASH_ATTR_RE = /\b(initialization|media|sourceURL|xlink:href)\s*=\s*"([^"]+)"/gi;
const AMP_RE = /&amp;/gi;
const DATA_RE = /^data:/i;
const RANGE_RE = /^bytes=(\d*)-(\d*)$/i;
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;
const BYTES_PREFIX_RE = /^bytes=/i;
const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
const MPD_EXT_RE = /\.mpd(\?|#|$)/i;
const MPD_TAG_RE = /<MPD\b/i;
const MPD_DYN_RE = /type\s*=\s*"dynamic"|minimumUpdatePeriod\s*=/i;
const MPD_HEAD_RE = /^<\?xml[\s\S]*?<MPD\b|^<MPD\b/i;
const HLS_CACHEABLE_RE = /#EXT-X-(?:ENDLIST|STREAM-INF)\b|^\s*\uFEFF?#EXT-X-PLAYLIST-TYPE:\s*VOD\s*$/im;
const HLS_ENDLIST_RE = /#EXT-X-ENDLIST\b|^\s*\uFEFF?#EXT-X-PLAYLIST-TYPE:\s*VOD\s*$/im;
const HLS_MASTER_RE = /#EXT-X-STREAM-INF\b/i;
const HLS_STREAM_INF_LINE_RE = /^#EXT-X-STREAM-INF:/i;
const HLS_MEDIA_AUDIO_RE = /^#EXT-X-MEDIA:.*TYPE=AUDIO\b/i;
const HLS_RES_ATTR_RE = /\bRESOLUTION=(\d+)x(\d+)/i;
const HLS_BW_ATTR_RE = /\bBANDWIDTH=(\d+)/i;
const HLS_AVG_BW_ATTR_RE = /\bAVERAGE-BANDWIDTH=(\d+)/i;
const HLS_AUDIO_ATTR_RE = /\bAUDIO="([^"]+)"/i;
const HLS_GROUP_ID_RE = /\bGROUP-ID="([^"]+)"/i;
const EXT_X_KEY_RE = /^#EXT-X-KEY:/i;
const ADAPTATION_SET_RE = /<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/gi;
const REPRESENTATION_RE = /<Representation\b[^>]*?(?:\/>|>[\s\S]*?<\/Representation>)/gi;
const MPD_HEIGHT_ATTR_RE = /\bheight="(\d+)"/i;
const MPD_WIDTH_ATTR_RE = /\bwidth="(\d+)"/i;
const MPD_BW_ATTR_RE = /\bbandwidth="(\d+)"/i;
const MPD_ID_ATTR_RE = /\bid="([^"]+)"/i;
const MPD_SEG_TMPL_RE = /<SegmentTemplate\b([^>]*)>/i;
const MPD_INIT_ATTR_RE = /\binitialization="([^"]+)"/i;
const MPD_MEDIA_ATTR_RE = /\bmedia="([^"]+)"/i;
const MPD_START_NUM_RE = /\bstartNumber="(\d+)"/i;
const MPD_INIT_EL_RE = /<Initialization\b[^>]*\bsourceURL="([^"]+)"/i;
const MPD_SEG_URL_RE = /<SegmentURL\b[^>]*\bmedia="([^"]+)"/i;
const HEAD_RANGE_RE = /^bytes\s+0-0\/(\d+)$/i;
const IMMUTABLE_SEG_RE = /\.(ts|m4s|mp4|m4v|aac|m4a|vtt|srt)(\?|#|$)/i;
const VIDEO_MP2T_RE = /^video\/mp2t/i;
const ACTIVE_DOC_MIME_RE =
  /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|application\/x-javascript|application\/ecmascript|text\/ecmascript|text\/xsl|application\/xslt\+xml|application\/mathml\+xml|multipart\/x-mixed-replace)$/i;

class ProxyBlockedError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'ProxyBlockedError';
  }
}

function isLoopbackClient(req: Request): boolean {
  if (process.env.EASYPLAY_ALLOW_LOOPBACK_PROXY === '1') return true;
  return isDirectLoopbackRequest(req);
}

/** C2 defense: isolate proxied bytes so upstream active documents can never execute in EasyPlay's origin. */
function applyProxySecurityHeaders(res: Response): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
}

function sanitizeProxyContentType(
  rawContentType: string | undefined,
  opts?: { isDashMpd?: boolean }
): { contentType: string; attachment: boolean } {
  const ct = (rawContentType ?? '').trim();
  if (!ct) return { contentType: 'application/octet-stream', attachment: false };
  const mime = ct.split(';')[0].trim().toLowerCase();
  if (opts?.isDashMpd && (mime === 'application/dash+xml' || mime === 'application/xml' || mime === 'text/xml')) {
    return { contentType: 'application/dash+xml; charset=utf-8', attachment: false };
  }
  if (ACTIVE_DOC_MIME_RE.test(mime)) {
    return { contentType: 'application/octet-stream', attachment: true };
  }
  return { contentType: ct, attachment: false };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface SegEntry {
  body: Buffer;
  contentType: string;
  at: number;
  prewarmed?: boolean;
}

interface ReqMeta {
  ua: string;
  ref: string;
  origin: string;
  ck: string;
}

function hostOfUrl(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function resolveAbsUrl(raw: string, baseUrl: string): string | null {
  try {
    const abs = new URL(raw, baseUrl).toString();
    return HTTP_RE.test(abs) ? abs : null;
  } catch {
    return null;
  }
}

function sameHostCookie(targetUrl: string, baseHost: string, ck: string): string {
  return ck && baseHost && hostOfUrl(targetUrl) === baseHost ? ck : '';
}

function deriveOrigin(origin: string, ref: string): string {
  if (origin || !ref) return origin;
  try {
    return new URL(ref).origin;
  } catch {
    return '';
  }
}

function buildReqHeaders(m: ReqMeta, range?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (range) h.range = range;
  if (m.ua) h['user-agent'] = m.ua;
  if (m.ref) h.referer = m.ref;
  if (m.origin) h.origin = m.origin;
  if (m.ck) h.cookie = m.ck;
  return h;
}

function proxyTail(ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const p = new URLSearchParams();
  if (ua) p.set('ua', ua);
  if (ref) p.set('ref', ref);
  if (origin) p.set('origin', origin);
  if (pin) p.set('pin', pin);
  if (ck) p.set('ck', ck);
  const s = p.toString();
  return s ? `&${s}` : '';
}

function extractVodSegments(rawText: string, baseUrl: string): { initUrl: string | null; segUrls: string[]; avgDurMs: number } {
  let initUrl: string | null = null;
  const segUrls: string[] = [];
  let durSum = 0;
  let durCount = 0;
  let targetDur = 0;
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.charCodeAt(0) === 35 /* # */) {
      if (!initUrl && EXT_X_MAP_RE.test(line)) {
        const m = URI_ATTR_RE.exec(line);
        if (m) initUrl = resolveAbsUrl(m[1], baseUrl);
      } else {
        const em = EXTINF_RE.exec(line);
        if (em) {
          const v = parseFloat(em[1]);
          if (Number.isFinite(v) && v > 0) { durSum += v; durCount += 1; }
        } else if (!targetDur) {
          const tm = TARGET_DUR_RE.exec(line);
          if (tm) targetDur = parseFloat(tm[1]) || 0;
        }
      }
      continue;
    }
    const abs = resolveAbsUrl(line, baseUrl);
    if (abs) segUrls.push(abs);
  }
  const avgSec = durCount > 0 ? durSum / durCount : targetDur > 0 ? targetDur : 4;
  return { initUrl, segUrls, avgDurMs: Math.max(1000, Math.min(30_000, Math.round(avgSec * 1000))) };
}

/**
 * Reorder #EXT-X-STREAM-INF variants in an HLS master playlist from highest resolution/bitrate to
 * lowest so native HLS players (iOS AVPlayer, Safari, Smart TVs) and ABR engines start at peak
 * quality on Frame 1 instead of ramping up from 360p/480p.
 */
export function sortHlsMasterHighestFirst(text: string): string {
  if (!text || !HLS_MASTER_RE.test(text)) return text;
  const lines = text.split(LINE_SPLIT_RE);
  type VariantBlock = { lines: string[]; height: number; bw: number; idx: number };
  const slots: Array<{ kind: 'line'; line: string } | { kind: 'variant'; slotIdx: number }> = [];
  const variants: VariantBlock[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim().replace(/^\uFEFF/, '');
    if (HLS_STREAM_INF_LINE_RE.test(trimmed)) {
      const block = [lines[i]];
      let j = i + 1;
      while (j < lines.length) {
        const nextTrim = lines[j].trim();
        block.push(lines[j]);
        if (nextTrim && nextTrim.charCodeAt(0) !== 35 /* # */) break;
        j++;
      }
      if (j < lines.length) {
        const rm = HLS_RES_ATTR_RE.exec(trimmed);
        let height = 0;
        if (rm) {
          const w = Number(rm[1]) || 0;
          const h = Number(rm[2]) || 0;
          const widthTier = w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0;
          height = Math.max(h, widthTier);
        }
        const bm = HLS_BW_ATTR_RE.exec(trimmed) ?? HLS_AVG_BW_ATTR_RE.exec(trimmed);
        const bw = bm ? Number(bm[1]) || 0 : 0;
        const idx = variants.length;
        variants.push({ lines: block, height, bw, idx });
        slots.push({ kind: 'variant', slotIdx: idx });
        i = j;
        continue;
      }
    }
    slots.push({ kind: 'line', line: lines[i] });
  }

  if (variants.length < 2) return text;
  let alreadySorted = true;
  for (let i = 1; i < variants.length; i++) {
    const prev = variants[i - 1];
    const cur = variants[i];
    if (cur.height > prev.height || (cur.height === prev.height && cur.bw > prev.bw)) {
      alreadySorted = false;
      break;
    }
  }
  if (alreadySorted) return text;

  const sorted = [...variants].sort((a, b) => b.height - a.height || b.bw - a.bw || a.idx - b.idx);
  const out: string[] = [];
  let vCursor = 0;
  for (const s of slots) {
    if (s.kind === 'line') out.push(s.line);
    else out.push(...sorted[vCursor++].lines);
  }
  return out.join('\n');
}

/** Extract unique #EXT-X-KEY URI="..." values (AES-128 decryption keys) so encrypted HLS starts without an extra key RTT. */
function extractHlsKeyUrls(rawText: string, baseUrl: string): string[] {
  if (!rawText || !rawText.includes('#EXT-X-KEY')) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim();
    if (!EXT_X_KEY_RE.test(line) || /\bMETHOD=NONE\b/i.test(line)) continue;
    const m = URI_ATTR_RE.exec(line);
    if (!m) continue;
    const abs = resolveAbsUrl(m[1], baseUrl);
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
      if (out.length >= 2) break;
    }
  }
  return out;
}

/** Pick peak HLS variant height-first then bandwidth (matching sortHlsMasterHighestFirst & player.tsx) plus its AUDIO group-id. */
function pickPeakHlsVariant(rawText: string, baseUrl: string): { url: string; audioGroup: string } | null {
  if (!rawText || !HLS_MASTER_RE.test(rawText)) return null;
  let bestUrl = '';
  let bestGroup = '';
  let bestH = -1;
  let bestBw = -1;
  let pendingH = 0;
  let pendingBw = 0;
  let pendingGroup = '';
  let expectUri = false;
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim().replace(/^\uFEFF/, '');
    if (!line) continue;
    if (HLS_STREAM_INF_LINE_RE.test(line)) {
      const rm = HLS_RES_ATTR_RE.exec(line);
      let height = 0;
      if (rm) {
        const w = Number(rm[1]) || 0;
        const h = Number(rm[2]) || 0;
        const widthTier = w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0;
        height = Math.max(h, widthTier);
      }
      const bm = HLS_BW_ATTR_RE.exec(line) ?? HLS_AVG_BW_ATTR_RE.exec(line);
      pendingH = height;
      pendingBw = bm ? Number(bm[1]) || 0 : 0;
      pendingGroup = HLS_AUDIO_ATTR_RE.exec(line)?.[1] ?? '';
      expectUri = true;
    } else if (line.charCodeAt(0) !== 35 && expectUri) {
      const abs = resolveAbsUrl(line, baseUrl);
      if (abs && (pendingH > bestH || (pendingH === bestH && pendingBw > bestBw))) {
        bestH = pendingH;
        bestBw = pendingBw;
        bestUrl = abs;
        bestGroup = pendingGroup;
      }
      expectUri = false;
    }
  }
  if (bestUrl) return { url: bestUrl, audioGroup: bestGroup };
  const fb = pickBestHlsVariant(parseHlsMaster(rawText, baseUrl));
  return fb?.url ? { url: fb.url, audioGroup: '' } : null;
}

/** Pick the default (or first) separate #EXT-X-MEDIA TYPE=AUDIO rendition URI from an HLS master playlist. */
export function pickDefaultHlsAudioUrl(rawText: string, baseUrl: string, preferredGroup = ''): string | null {
  if (!rawText || !rawText.includes('#EXT-X-MEDIA:')) return null;
  let groupFallback: string | null = null;
  let anyDefault: string | null = null;
  let anyFallback: string | null = null;
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim();
    if (!HLS_MEDIA_AUDIO_RE.test(line)) continue;
    const m = URI_ATTR_RE.exec(line);
    if (!m) continue;
    const abs = resolveAbsUrl(m[1], baseUrl);
    if (!abs) continue;
    const isDef = /\bDEFAULT=YES\b/i.test(line);
    const isAuto = /\bAUTOSELECT=YES\b/i.test(line);
    const gid = HLS_GROUP_ID_RE.exec(line)?.[1] ?? '';
    if (preferredGroup && gid === preferredGroup) {
      if (isDef) return abs;
      if (!groupFallback && isAuto) groupFallback = abs;
      else if (!groupFallback) groupFallback = abs;
    }
    if (isDef && !anyDefault) anyDefault = abs;
    if (!anyFallback && isAuto) anyFallback = abs;
    else if (!anyFallback) anyFallback = abs;
  }
  return groupFallback ?? anyDefault ?? anyFallback;
}

/**
 * Reorder DASH <Representation> blocks highest resolution/bandwidth first inside each <AdaptationSet>
 * so dash.js, ExoPlayer, and Smart TV players pick 4K/1080p immediately on Frame 1.
 */
export function sortMpdHighestFirst(text: string): string {
  if (!text || !MPD_TAG_RE.test(text) || !text.includes('<Representation')) return text;
  return text.replace(ADAPTATION_SET_RE, (setBlock) => {
    const reps: Array<{ start: number; end: number; raw: string; height: number; bw: number; idx: number }> = [];
    REPRESENTATION_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REPRESENTATION_RE.exec(setBlock)) !== null) {
      const raw = m[0];
      const openEnd = raw.indexOf('>');
      const openTag = openEnd > 0 ? raw.slice(0, openEnd) : raw;
      const w = Number(MPD_WIDTH_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const h = Number(MPD_HEIGHT_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const widthTier = w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0;
      const height = Math.max(h, widthTier);
      const bw = Number(MPD_BW_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      reps.push({ start: m.index, end: m.index + raw.length, raw, height, bw, idx: reps.length });
    }
    if (reps.length < 2) return setBlock;
    let alreadySorted = true;
    for (let i = 1; i < reps.length; i++) {
      const prev = reps[i - 1];
      const cur = reps[i];
      if (cur.height > prev.height || (cur.height === prev.height && cur.bw > prev.bw)) {
        alreadySorted = false;
        break;
      }
    }
    if (alreadySorted) return setBlock;
    const sorted = [...reps].sort((a, b) => b.height - a.height || b.bw - a.bw || a.idx - b.idx);
    let out = '';
    let cursor = 0;
    for (let i = 0; i < reps.length; i++) {
      out += setBlock.slice(cursor, reps[i].start);
      out += sorted[i].raw;
      cursor = reps[i].end;
    }
    out += setBlock.slice(cursor);
    return out;
  });
}

function expandDashTemplate(tmpl: string, repId: string, bw: number, num: number): string | null {
  if (!tmpl || /\$Time(?:%[^$]+)?\$/i.test(tmpl)) return null;
  let s = tmpl.replace(AMP_RE, '&')
    .replace(/\$RepresentationID\$/g, repId)
    .replace(/\$Bandwidth(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(bw).padStart(Number(pad), '0') : String(bw)))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(num).padStart(Number(pad), '0') : String(num)))
    .replace(/\$\$/g, '$');
  if (/\$[A-Za-z0-9_%-]+\$/.test(s)) return null;
  return s;
}

/** Extract top-tier video + default audio init & first media segment URLs from a static DASH MPD for Frame-1 prewarm. */
export function extractDashPrimeUrls(rawMpd: string, baseUrl: string): string[] {
  if (!rawMpd || !MPD_TAG_RE.test(rawMpd) || MPD_DYN_RE.test(rawMpd)) return [];
  let rootBase = baseUrl;
  const firstBase = BASE_URL_RE.exec(rawMpd);
  if (firstBase) {
    const abs = resolveAbsUrl(firstBase[1].trim().replace(AMP_RE, '&'), baseUrl);
    if (abs) rootBase = abs;
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  const pushUrl = (raw: string | null, base: string): void => {
    if (!raw || urls.length >= 4) return;
    const abs = resolveAbsUrl(raw.trim().replace(AMP_RE, '&'), base);
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      urls.push(abs);
    }
  };
  let videoDone = false;
  let audioDone = false;
  ADAPTATION_SET_RE.lastIndex = 0;
  let sm: RegExpExecArray | null;
  while ((sm = ADAPTATION_SET_RE.exec(rawMpd)) !== null && (!videoDone || !audioDone)) {
    const setBlock = sm[0];
    const setOpen = setBlock.slice(0, Math.max(0, setBlock.indexOf('>')));
    const isVideo = /\b(?:mimeType|contentType)="video/i.test(setOpen) || MPD_HEIGHT_ATTR_RE.test(setBlock);
    const isAudio = !isVideo && /\b(?:mimeType|contentType)="audio/i.test(setOpen);
    if (isVideo && videoDone) continue;
    if (isAudio && audioDone) continue;
    if (!isVideo && !isAudio) continue;

    let setBase = rootBase;
    const setBaseM = BASE_URL_RE.exec(setBlock.slice(0, Math.min(setBlock.length, 600)));
    if (setBaseM) {
      const abs = resolveAbsUrl(setBaseM[1].trim().replace(AMP_RE, '&'), rootBase);
      if (abs) setBase = abs;
    }
    const setTmplAttrs = MPD_SEG_TMPL_RE.exec(setBlock)?.[1] ?? '';

    let bestRep: { raw: string; id: string; height: number; bw: number } | null = null;
    REPRESENTATION_RE.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = REPRESENTATION_RE.exec(setBlock)) !== null) {
      const raw = rm[0];
      const openTag = raw.slice(0, Math.max(0, raw.indexOf('>')));
      const w = Number(MPD_WIDTH_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const h = Number(MPD_HEIGHT_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const widthTier = w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0;
      const height = Math.max(h, widthTier);
      const bw = Number(MPD_BW_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const id = MPD_ID_ATTR_RE.exec(openTag)?.[1] ?? '';
      if (!bestRep || height > bestRep.height || (height === bestRep.height && bw > bestRep.bw)) {
        bestRep = { raw, id, height, bw };
      }
    }
    if (!bestRep) continue;
    const repTmplAttrs = MPD_SEG_TMPL_RE.exec(bestRep.raw)?.[1] ?? setTmplAttrs;
    let repBase = setBase;
    const repBaseM = BASE_URL_RE.exec(bestRep.raw);
    if (repBaseM) {
      const abs = resolveAbsUrl(repBaseM[1].trim().replace(AMP_RE, '&'), setBase);
      if (abs) repBase = abs;
    }
    if (repTmplAttrs) {
      const initTmpl = MPD_INIT_ATTR_RE.exec(repTmplAttrs)?.[1] ?? '';
      const mediaTmpl = MPD_MEDIA_ATTR_RE.exec(repTmplAttrs)?.[1] ?? '';
      const startNum = Number(MPD_START_NUM_RE.exec(repTmplAttrs)?.[1] ?? 1) || 1;
      if (initTmpl) pushUrl(expandDashTemplate(initTmpl, bestRep.id, bestRep.bw, startNum), repBase);
      if (mediaTmpl) pushUrl(expandDashTemplate(mediaTmpl, bestRep.id, bestRep.bw, startNum), repBase);
    } else {
      const initEl = MPD_INIT_EL_RE.exec(bestRep.raw)?.[1] ?? MPD_INIT_EL_RE.exec(setBlock)?.[1] ?? '';
      const segUrl = MPD_SEG_URL_RE.exec(bestRep.raw)?.[1] ?? MPD_SEG_URL_RE.exec(setBlock)?.[1] ?? '';
      if (initEl) pushUrl(initEl, repBase);
      if (segUrl) pushUrl(segUrl, repBase);
    }
    if (isVideo) videoDone = true;
    else if (isAudio) audioDone = true;
  }
  return urls;
}

export function rewriteM3u8Js(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const resolveAbs = (raw: string): string => {
    try {
      const u = new URL(raw, baseUrl);
      const href = u.toString();
      if (!HTTP_RE.test(href)) return raw;
      const tail = ck && baseHost && u.hostname.toLowerCase() === baseHost ? tailWithCk : tailNoCk;
      return `/api/proxy?url=${encodeURIComponent(href)}${tail}`;
    } catch {
      return raw;
    }
  };
  const lines = text.split(LINE_SPLIT_RE);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const tagTrimmed = trimmed.charCodeAt(0) === 0xfeff ? trimmed.slice(1) : trimmed;
    if (!tagTrimmed) continue;
    if (tagTrimmed.charCodeAt(0) === 35 /* # */) {
      if (URI_ATTR_RE.test(lines[i])) {
        lines[i] = lines[i].replace(URI_ATTR_G_RE, (_m, uri: string) => `URI="${resolveAbs(uri)}"`);
      }
    } else {
      lines[i] = resolveAbs(trimmed);
    }
  }
  return lines.join('\n');
}

export function rewriteAndExtractM3u8Js(
  text: string,
  baseUrl: string,
  ua: string,
  ref: string,
  origin = '',
  pin = '',
  ck = '',
  maxSegs = NEXT_SEG_MAX + 8
): RewriteAndExtractM3u8Result {
  const rewritten = rewriteM3u8Js(text, baseUrl, ua, ref, origin, pin, ck);
  const isVod = HLS_ENDLIST_RE.test(text);
  const isMaster = HLS_MASTER_RE.test(text);
  const extracted = !isMaster ? extractVodSegments(text, baseUrl) : { initUrl: null, segUrls: [], avgDurMs: 4000 };
  const segUrls = Number.isFinite(maxSegs) && maxSegs >= 0 ? extracted.segUrls.slice(0, maxSegs) : extracted.segUrls;
  return { rewritten, initUrl: extracted.initUrl, segUrls, avgDurMs: extracted.avgDurMs, isVod, isMaster };
}

function rewriteAndExtractM3u8(
  text: string,
  baseUrl: string,
  ua: string,
  ref: string,
  origin = '',
  pin = '',
  ck = '',
  maxSegs = NEXT_SEG_MAX + 8
): RewriteAndExtractM3u8Result {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const modFn = (nativeMod as ExtendedNativeMod).rewriteAndExtractM3u8Native;
  if (typeof modFn === 'function') {
    try {
      const res = modFn(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
      if (res && typeof res.rewritten === 'string') return res;
    } catch { /* fall back to JS */ }
  }
  const addonFn = (getNativeAddon() as ExtendedNativeAddon | null)?.rewriteAndExtractM3u8Native;
  if (typeof addonFn === 'function') {
    try {
      const res = addonFn(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
      if (res && typeof res.rewritten === 'string') return res;
    } catch { /* fall back to JS */ }
  }
  const rewritten = rewriteM3u8(text, baseUrl, ua, ref, origin, pin, ck);
  const isVod = HLS_ENDLIST_RE.test(text);
  const isMaster = HLS_MASTER_RE.test(text);
  const extracted = !isMaster ? extractVodSegments(text, baseUrl) : { initUrl: null, segUrls: [], avgDurMs: 4000 };
  const segUrls = Number.isFinite(maxSegs) && maxSegs >= 0 ? extracted.segUrls.slice(0, maxSegs) : extracted.segUrls;
  return { rewritten, initUrl: extracted.initUrl, segUrls, avgDurMs: extracted.avgDurMs, isVod, isMaster };
}

export function rewriteM3u8(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const nativeFn = getNativeAddon()?.rewriteM3u8Native;
  if (nativeFn) {
    try {
      return nativeFn(text, baseUrl, baseHost, tailNoCk, tailWithCk);
    } catch { /* fall back to JS */ }
  }
  return rewriteM3u8Js(text, baseUrl, ua, ref, origin, pin, ck);
}

export function rewriteMpdJs(
  text: string,
  baseUrl: string,
  ua: string,
  ref: string,
  origin = '',
  pin = '',
  ck = ''
): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  let effectiveBase = baseUrl;
  const firstBase = BASE_URL_RE.exec(text);
  if (firstBase) {
    const absBase = resolveAbsUrl(firstBase[1].trim().replace(AMP_RE, '&'), baseUrl);
    if (absBase) effectiveBase = absBase;
  }

  const proxyDashUrl = (raw: string, baseForUrl: string): string => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('/api/proxy') || trimmed.startsWith('#') || DATA_RE.test(trimmed)) return raw;
    const tokens: string[] = [];
    const masked = trimmed.replace(AMP_RE, '&').replace(DASH_TMPL_RE, (m) => {
      const id = `EPDASHTMPL${tokens.length}EP`;
      tokens.push(m);
      return id;
    });
    const abs = resolveAbsUrl(masked, baseForUrl);
    if (!abs) return raw;
    const tail = ck && baseHost && hostOfUrl(abs) === baseHost ? tailWithCk : tailNoCk;
    let proxied = `/api/proxy?url=${encodeURIComponent(abs)}${tail}`;
    for (let i = 0; i < tokens.length; i++) proxied = proxied.split(`EPDASHTMPL${i}EP`).join(tokens[i]);
    return proxied.replace(/&/g, '&amp;');
  };

  return text
    .replace(BASE_URL_G_RE, (full, attrs: string, inner: string) => {
      const resolved = resolveAbsUrl(inner.trim().replace(AMP_RE, '&'), baseUrl);
      if (!resolved) return full;
      return resolved.endsWith('/') ? '' : `<BaseURL${attrs}>${proxyDashUrl(inner, baseUrl)}</BaseURL>`;
    })
    .replace(DASH_ATTR_RE, (_m, attr: string, val: string) => `${attr}="${proxyDashUrl(val, effectiveBase)}"`);
}

export function rewriteMpd(
  text: string,
  baseUrl: string,
  ua: string,
  ref: string,
  origin = '',
  pin = '',
  ck = ''
): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const nativeFn = getNativeAddon()?.rewriteMpdNative;
  if (nativeFn) {
    try {
      return nativeFn(text, baseUrl, baseHost, tailNoCk, tailWithCk);
    } catch { /* fall back to JS */ }
  }
  return rewriteMpdJs(text, baseUrl, ua, ref, origin, pin, ck);
}

function parseContentRange(header: string | undefined): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = CONTENT_RANGE_RE.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) return null;
  if (start < 0 || end < start || total <= end) return null;
  return { start, end, total };
}

function parseByteRange(rangeHeader: string | undefined, totalLength: number): { start: number; end: number } | null {
  if (!rangeHeader || totalLength <= 0) return null;
  const m = RANGE_RE.exec(rangeHeader.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1] && m[2]) {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(totalLength - 1, Number(m[2])) : totalLength - 1;
  }
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < totalLength
    ? { start, end }
    : null;
}

function readNodePrefix(
  body: Readable,
  minBytes: number
): Promise<{ buf: Buffer; ended: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let len = 0;
    let settled = false;
    const cleanup = (): void => {
      body.off('data', onData);
      body.off('end', onEnd);
      body.off('error', onErr);
      body.off('close', onEnd);
    };
    const finish = (ended: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, len);
      resolve({ buf, ended });
    };
    const onData = (chunk: Buffer | Uint8Array): void => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (b.length) {
        chunks.push(b);
        len += b.length;
      }
      if (len >= minBytes) {
        body.pause();
        finish(false);
      }
    };
    const onEnd = (): void => finish(true);
    const onErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    body.on('data', onData);
    body.once('end', onEnd);
    body.once('error', onErr);
    body.once('close', onEnd);
  });
}

function discardBody(body: Readable): void {
  if (body.listenerCount('error') === 0) body.on('error', () => undefined);
  body.resume();
  if (!body.destroyed) body.destroy();
}

async function readNodeCapped(
  body: Readable,
  maxBytes: number,
  prefix?: Buffer,
  alreadyEnded = false
): Promise<Buffer | null> {
  const parts: Buffer[] = prefix && prefix.length ? [prefix] : [];
  let total = prefix?.length ?? 0;
  if (total > maxBytes) {
    discardBody(body);
    return null;
  }
  if (alreadyEnded || body.readableEnded) {
    return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
  }
  body.resume();
  try {
    for await (const raw of body) {
      const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      if (!b.length) continue;
      total += b.length;
      if (total > maxBytes) {
        discardBody(body);
        return null;
      }
      parts.push(b);
    }
  } catch {
    return null;
  }
  return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
}

export function resolveProxyAcceptRanges(
  status: number,
  clientRange: string | undefined,
  upstreamAcceptRanges: string | undefined,
  contentRange: string | undefined,
  contentLength: string | number | undefined
): string {
  const ar = (upstreamAcceptRanges ?? '').trim().toLowerCase();
  if (ar === 'none') return 'none';
  const hasContentRange = Boolean(contentRange && contentRange.trim());
  if (status === 206 || hasContentRange) return 'bytes';
  if (clientRange && clientRange.trim() && status === 200) return 'none';
  if (ar === 'bytes') return 'bytes';
  const clNum = typeof contentLength === 'number' ? contentLength : Number(contentLength ?? -1);
  if (!Number.isFinite(clNum) || clNum <= 0) return 'none';
  return 'none';
}

function sendRangePayload(
  res: Response,
  body: Buffer,
  contentType: string,
  clientRange: string | undefined,
  cacheControl: string | null,
  isHead: boolean
): void {
  const slice = parseByteRange(clientRange, body.length);
  const safeCt = sanitizeProxyContentType(contentType);
  applyProxySecurityHeaders(res);
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
  res.setHeader('accept-ranges', 'bytes');
  if (cacheControl) res.setHeader('cache-control', cacheControl);
  res.setHeader('content-type', safeCt.contentType);
  if (safeCt.attachment) res.setHeader('content-disposition', 'attachment');
  if (clientRange && BYTES_PREFIX_RE.test(clientRange.trim()) && !slice) {
    res.status(416).setHeader('content-range', `bytes */${body.length}`).end();
    return;
  }
  if (slice) {
    const part = body.subarray(slice.start, slice.end + 1);
    res
      .status(206)
      .setHeader('content-range', `bytes ${slice.start}-${slice.end}/${body.length}`)
      .setHeader('content-length', String(part.length));
    if (isHead) res.end();
    else res.end(part);
    return;
  }
  res.status(200).setHeader('content-length', String(body.length));
  if (isHead) res.end();
  else res.end(body);
}

export interface ProxyStats {
  hits: number;
  misses: number;
  hitRate: number;
  segCacheBytes: number;
  rangeCacheBytes: number;
  rangeHits: number;
  rangeCoalesced: number;
  prewarmHits: number;
}

export type ProxyHandler = ((req: Request, res: Response) => Promise<void>) & {
  /** Pre-warm an HLS/DASH manifest (and top HLS variant + first 2 segments) into RAM before the Player opens. */
  prewarm: (targetUrl: string, reqHeaders?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => void;
  /** Pre-warm an HLS/DASH manifest (+ first VOD/init segment) or direct MP4/MKV/WEBM/TS chunk 0 into RAM for 0-RTT TTFF. */
  prewarmStream: (url: string, headers?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => Promise<boolean>;
  /** Seed manifestCache directly from a manifest body already downloaded by Chromium (0ms double-fetch elimination). */
  seedManifest: (targetUrl: string, rawText: string, reqHeaders?: Record<string, string>, pin?: string, opts?: { allowLoopback?: boolean }) => void;
  /** Live telemetry snapshot for GET /api/perf. */
  stats: () => ProxyStats;
};

interface RangeMeta {
  totalSize: number;
  contentType: string;
  acceptRanges: boolean;
  at: number;
  prewarmed?: boolean;
}

interface RangeChunkEntry {
  body: Buffer;
  at: number;
  prewarmed?: boolean;
}

/** dispatcherFor lets a site opt out of WARP (per-host rule). */
export function proxyHandler(log: Logger, dispatcherFor?: (host: string) => Dispatcher | undefined): ProxyHandler {
  const manifestCache = new Map<string, { body: string; bytes: number; contentType: string; at: number; ttlMs?: number; prewarmed?: boolean }>();
  let manifestCacheBytes = 0;
  const manifestInflight = new Map<string, Promise<{ body: string; contentType: string; status: number } | null>>();
  const segCache = new Map<string, SegEntry>();
  let segCacheBytes = 0;
  const segInflight = new Map<string, Promise<SegEntry | null>>();
  const nextSegMap = new Map<string, { url: string; meta: ReqMeta; durMs: number }>();
  const prewarmInflight = new Map<string, Promise<boolean>>();
  const prewarmManifestReady = new Map<string, { promise: Promise<void>; resolve: () => void }>();

  // Multi-connection parallel byte-range read-ahead ring cache
  const rangeMetaCache = new Map<string, RangeMeta>();
  const rangeRingCache = new Map<string, RangeChunkEntry>();
  let rangeCacheBytes = 0;
  const rangeInflight = new Map<string, { promise: Promise<Buffer | null>; ac: AbortController; waiters: number; background: boolean }>();

  // Live proxy telemetry + adaptive HLS/DASH lookahead state
  let proxyHits = 0;
  let proxyMisses = 0;
  let rangeHits = 0;
  let rangeCoalesced = 0;
  let prewarmHits = 0;
  let avgSegFetchMs = 0;

  /** SSRF-validated streaming request with DNS-rebinding-proof lookup, redirect hop validation, and cross-host/downgrade credential stripping. */
  const proxyStreamRequest = async (
    url: string,
    opts: {
      method?: 'GET' | 'HEAD' | 'POST';
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      allowLoopback?: boolean;
    } = {}
  ): Promise<{ status: number; url: string; headers: Record<string, string>; body: Readable }> => {
    let current = url;
    let method: 'GET' | 'HEAD' | 'POST' = opts.method ?? 'GET';
    const allowLoopback = Boolean(opts.allowLoopback);
    const initialBlock = isBlockedUrlTarget(current, { allowLoopback });
    if (initialBlock) throw new ProxyBlockedError(initialBlock);

    const baseHeaders: Record<string, string> = { ...(opts.headers ?? {}) };

    for (let hop = 0; hop <= 5; hop++) {
      const curHost = hostOfUrl(current);
      const curSsrf = hop === 0 ? { allowLoopback } : hopSsrfOptions(url, { allowLoopback });
      const rawDisp = dispatcherFor?.(curHost);
      const useSafeDirect = isSafeDirectDispatcher(rawDisp);
      if (!useSafeDirect) {
        try {
          await assertSafeUrlAsync(current, curSsrf);
        } catch (err) {
          if (err instanceof SsrfError) throw new ProxyBlockedError(err.message);
          throw err;
        }
      }
      const dispatcher = useSafeDirect ? getSharedSafeDispatcher(curSsrf) : rawDisp;

      let res: Awaited<ReturnType<typeof undiciRequest>>;
      try {
        res = await undiciRequest(current, {
          method,
          headers: { ...baseHeaders },
          dispatcher,
          headersTimeout: opts.timeoutMs ?? 15000,
          bodyTimeout: 0,
          signal: opts.signal
        });
      } catch (err) {
        if (err instanceof SsrfError) throw new ProxyBlockedError(err.message);
        const cause = (err as { cause?: unknown } | null)?.cause;
        if (cause instanceof SsrfError) throw new ProxyBlockedError(cause.message);
        throw err;
      }

      const normHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) normHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      const loc = normHeaders.location;
      if (
        loc &&
        (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307 || res.statusCode === 308)
      ) {
        if (hop >= 5) {
          discardBody(res.body);
          throw new Error('too many redirects');
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(loc, current).toString();
        } catch {
          return { status: res.statusCode, url: current, headers: normHeaders, body: res.body };
        }
        discardBody(res.body);
        const hopBlock = isBlockedUrlTarget(nextUrl, hopSsrfOptions(url, { allowLoopback }));
        if (hopBlock) throw new ProxyBlockedError(hopBlock);
        if (isCrossHostOrDowngrade(current, nextUrl)) {
          stripCrossHostAuthHeaders(baseHeaders);
        }
        current = nextUrl;
        if (res.statusCode === 303 && method !== 'HEAD') method = 'GET';
        continue;
      }
      return { status: res.statusCode, url: current, headers: normHeaders, body: res.body };
    }
    throw new Error('too many redirects');
  };

  const segKeyOf = (u: string, m: ReqMeta): string => `${u}\0${m.ua}\0${m.ref}\0${m.origin}\0${m.ck}`;
  const manifestKeyOf = (u: string, m: ReqMeta, pin: string): string =>
    `${u}\0${m.ua}\0${m.ref}\0${m.origin}\0${pin}\0${m.ck}`;
  const seedKeyOf = (u: string, pin: string, ck: string): string => `seed:${u}\0${pin}\0${ck}`;
  const rangeChunkKeyOf = (streamKey: string, chunkIdx: number): string => `${streamKey}#${chunkIdx}`;

  const putRangeMeta = (streamKey: string, meta: RangeMeta): void => {
    rangeMetaCache.delete(streamKey);
    while (rangeMetaCache.size >= RANGE_META_MAX) {
      const oldest = rangeMetaCache.keys().next().value;
      if (oldest === undefined) break;
      rangeMetaCache.delete(oldest);
    }
    rangeMetaCache.set(streamKey, meta);
  };

  const getRangeMeta = (streamKey: string): RangeMeta | null => {
    const hit = rangeMetaCache.get(streamKey);
    if (!hit) return null;
    if (Date.now() - hit.at >= RANGE_CACHE_TTL_MS) {
      rangeMetaCache.delete(streamKey);
      return null;
    }
    return hit;
  };

  const putRangeChunk = (key: string, body: Buffer, prewarmed = false): void => {
    if (body.length > RANGE_CHUNK_SIZE || body.length === 0) return;
    const prev = rangeRingCache.get(key);
    if (prev) {
      rangeCacheBytes -= prev.body.length;
      rangeRingCache.delete(key);
    }
    while (rangeCacheBytes + body.length > RANGE_CACHE_MAX_BYTES) {
      const oldest = rangeRingCache.keys().next().value;
      if (oldest === undefined) break;
      const old = rangeRingCache.get(oldest);
      rangeRingCache.delete(oldest);
      if (old) rangeCacheBytes -= old.body.length;
    }
    rangeRingCache.set(key, { body, at: Date.now(), ...(prewarmed ? { prewarmed: true } : {}) });
    rangeCacheBytes += body.length;
  };

  const getRangeChunkEntry = (key: string): RangeChunkEntry | null => {
    const hit = rangeRingCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at >= RANGE_CACHE_TTL_MS) {
      rangeRingCache.delete(key);
      rangeCacheBytes -= hit.body.length;
      return null;
    }
    rangeRingCache.delete(key);
    rangeRingCache.set(key, hit);
    return hit;
  };

  const fetchRangeChunk = (
    streamKey: string,
    target: string,
    m: ReqMeta,
    chunkIdx: number,
    totalSize: number,
    allowLoopback = false,
    signal?: AbortSignal,
    background = false
  ): Promise<{ buf: Buffer; source: 'cache' | 'coalesced' | 'origin'; prewarmed: boolean } | null> => {
    const start = chunkIdx * RANGE_CHUNK_SIZE;
    const end = Math.min(totalSize - 1, start + RANGE_CHUNK_SIZE - 1);
    const expectedLen = end - start + 1;
    if (chunkIdx < 0 || start >= totalSize || expectedLen <= 0 || signal?.aborted) return Promise.resolve(null);
    const key = rangeChunkKeyOf(streamKey, chunkIdx);
    const cached = getRangeChunkEntry(key);
    if (cached) return Promise.resolve({ buf: cached.body, source: 'cache', prewarmed: Boolean(cached.prewarmed) });

    const awaitEntry = (
      entry: { promise: Promise<Buffer | null>; ac: AbortController; waiters: number; background: boolean },
      source: 'coalesced' | 'origin'
    ): Promise<{ buf: Buffer; source: 'coalesced' | 'origin'; prewarmed: boolean } | null> => {
      if (!signal) {
        return entry.promise.then((buf) =>
          buf ? { buf, source, prewarmed: Boolean(rangeRingCache.get(key)?.prewarmed) } : null
        );
      }
      entry.waiters += 1;
      const onAbort = (): void => {
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0 && !entry.background) entry.ac.abort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      return waitWithSignal(entry.promise, signal).then((buf) => {
        signal.removeEventListener('abort', onAbort);
        if (!signal.aborted) entry.waiters = Math.max(0, entry.waiters - 1);
        return buf ? { buf, source, prewarmed: Boolean(rangeRingCache.get(key)?.prewarmed) } : null;
      });
    };

    const existing = rangeInflight.get(key);
    if (existing) {
      rangeCoalesced += 1;
      if (background) existing.background = true;
      return awaitEntry(existing, 'coalesced');
    }

    const chunkAc = new AbortController();
    const job = (async (): Promise<Buffer | null> => {
      try {
        if (!hostOfUrl(target)) return null;
        const upstream = await proxyStreamRequest(target, {
          method: 'GET',
          headers: buildReqHeaders(m, `bytes=${start}-${end}`),
          timeoutMs: 15_000,
          signal: chunkAc.signal,
          allowLoopback
        });
        if (upstream.status !== 206) {
          discardBody(upstream.body);
          if (upstream.status === 200 || upstream.status === 416) {
            rangeMetaCache.delete(streamKey);
          }
          return null;
        }
        const cr = parseContentRange(upstream.headers['content-range']);
        if (!cr || cr.start !== start || cr.end !== end || cr.total !== totalSize) {
          discardBody(upstream.body);
          rangeMetaCache.delete(streamKey);
          return null;
        }
        const buf = await readNodeCapped(upstream.body, expectedLen);
        if (!buf || buf.length !== expectedLen) return null;
        putRangeChunk(key, buf, false);
        return buf;
      } catch {
        return null;
      } finally {
        rangeInflight.delete(key);
      }
    })();
    const entry = { promise: job, ac: chunkAc, waiters: 0, background };
    rangeInflight.set(key, entry);
    return awaitEntry(entry, 'origin');
  };

  const prefetchRangeAhead = (
    streamKey: string,
    target: string,
    m: ReqMeta,
    startChunk: number,
    totalSize: number,
    count = RANGE_PREFETCH_CHUNKS,
    allowLoopback = false
  ): void => {
    const maxChunk = Math.floor((totalSize - 1) / RANGE_CHUNK_SIZE);
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      const idx = startChunk + i;
      if (idx < 0 || idx > maxChunk) break;
      const key = rangeChunkKeyOf(streamKey, idx);
      const cached = rangeRingCache.get(key);
      if ((cached && now - cached.at < RANGE_CACHE_TTL_MS) || rangeInflight.has(key)) continue;
      if (rangeInflight.size >= RANGE_INFLIGHT_MAX) break;
      void fetchRangeChunk(streamKey, target, m, idx, totalSize, allowLoopback, undefined, true).catch(() => undefined);
    }
  };

  const isRangedBinaryEligible = (target: string, ctype: string, maybeImage: boolean): boolean =>
    !maybeImage &&
    !M3U8_EXT_RE.test(target) &&
    !MPD_EXT_RE.test(target) &&
    !ctype.includes('mpegurl') &&
    !ctype.includes('dash+xml') &&
    !ctype.startsWith('image/') &&
    !ctype.startsWith('text/html');

  const deleteManifestKey = (key: string): void => {
    const prev = manifestCache.get(key);
    if (!prev) return;
    manifestCacheBytes -= prev.bytes;
    manifestCache.delete(key);
  };

  const putManifestCache = (
    key: string,
    body: string,
    contentType: string,
    opts?: { ttlMs?: number; prewarmed?: boolean }
  ): void => {
    const bytes = Buffer.byteLength(body);
    if (bytes > M3U8_MAX_BYTES) return;
    deleteManifestKey(key);
    while (manifestCache.size >= MANIFEST_CACHE_MAX || manifestCacheBytes + bytes > MANIFEST_CACHE_MAX_BYTES) {
      const oldest = manifestCache.keys().next().value;
      if (!oldest) break;
      deleteManifestKey(oldest);
    }
    manifestCache.set(key, {
      body,
      bytes,
      contentType,
      at: Date.now(),
      ...(opts?.ttlMs ? { ttlMs: opts.ttlMs } : {}),
      ...(opts?.prewarmed ? { prewarmed: true } : {})
    });
    manifestCacheBytes += bytes;
  };

  const putSegCache = (key: string, entry: SegEntry): void => {
    if (entry.body.length > SEG_MAX_SINGLE) return;
    const prev = segCache.get(key);
    if (prev) {
      segCacheBytes -= prev.body.length;
      segCache.delete(key);
    }
    while (segCache.size >= SEG_CACHE_MAX_ITEMS || segCacheBytes + entry.body.length > SEG_CACHE_MAX_BYTES) {
      const oldest = segCache.keys().next().value;
      if (!oldest) break;
      const old = segCache.get(oldest);
      segCache.delete(oldest);
      if (old) segCacheBytes -= old.body.length;
    }
    segCache.set(key, entry);
    segCacheBytes += entry.body.length;
  };

  const getSegCache = (key: string): SegEntry | null => {
    const hit = segCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at >= SEG_CACHE_TTL) {
      segCache.delete(key);
      segCacheBytes -= hit.body.length;
      return null;
    }
    segCache.delete(key);
    segCache.set(key, hit);
    return hit;
  };

  const waitWithSignal = <T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> => {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      const onAbort = (): void => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        }
      );
    });
  };

  const prefetchSegment = (
    segUrl: string,
    m: ReqMeta,
    allowLoopback = false,
    opts?: { prewarmed?: boolean; signal?: AbortSignal }
  ): Promise<SegEntry | null> => {
    const key = segKeyOf(segUrl, m);
    const cached = getSegCache(key);
    if (cached) return Promise.resolve(cached);
    const existing = segInflight.get(key);
    if (existing) return opts?.signal ? waitWithSignal(existing, opts.signal) : existing;
    if (opts?.signal?.aborted || !hostOfUrl(segUrl) || isBlockedProxyTarget(segUrl, { allowLoopback })) {
      return Promise.resolve(null);
    }
    const runSeg = async (): Promise<SegEntry | null> => {
      let activeSegBody: Readable | null = null;
      const onAbort = (): void => {
        if (activeSegBody) discardBody(activeSegBody);
      };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const t0 = Date.now();
        const upstream = await proxyStreamRequest(segUrl, {
          headers: buildReqHeaders(m),
          timeoutMs: opts?.signal ? PREWARM_TIMEOUT_MS : 12_000,
          signal: opts?.signal,
          allowLoopback
        });
        activeSegBody = upstream.body;
        const clen = Number(upstream.headers['content-length'] ?? 0) || 0;
        if (upstream.status >= 400 || clen > SEG_MAX_SINGLE) {
          discardBody(upstream.body);
          return null;
        }
        const buf = await readNodeCapped(upstream.body, SEG_MAX_SINGLE);
        if (opts?.signal?.aborted || !buf || !buf.length) return null;
        const fetchMs = Math.max(1, Date.now() - t0);
        avgSegFetchMs = avgSegFetchMs > 0 ? avgSegFetchMs * 0.7 + fetchMs * 0.3 : fetchMs;
        const ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
        const maybeImg = (isImageStreamUrl(segUrl) || (ctype.startsWith('image/') && !ctype.includes('svg')) || isPngBytes(buf));
        const ts = maybeImg && isPngBytes(buf) ? unpackPngTs(buf) : null;
        const safeCt = sanitizeProxyContentType(upstream.headers['content-type']).contentType;
        const entry: SegEntry = ts
          ? { body: ts, contentType: 'video/mp2t', at: Date.now(), ...(opts?.prewarmed ? { prewarmed: true } : {}) }
          : {
              body: buf,
              contentType: safeCt,
              at: Date.now(),
              ...(opts?.prewarmed ? { prewarmed: true } : {})
            };
        putSegCache(key, entry);
        return entry;
      } catch {
        return null;
      } finally {
        opts?.signal?.removeEventListener('abort', onAbort);
        if (activeSegBody && !activeSegBody.destroyed && !activeSegBody.readableEnded) discardBody(activeSegBody);
      }
    };
    let job!: Promise<SegEntry | null>;
    job = runSeg().finally(() => {
      if (segInflight.get(key) === job) segInflight.delete(key);
    });
    segInflight.set(key, job);
    return job;
  };

  /** Adaptive HLS/DASH segment lookahead: dynamically scales 3 -> 6 based on fetch speed vs segment duration. */
  const adaptiveLookaheadDepth = (durMs: number): number => {
    if (avgSegFetchMs <= 0) return 4;
    const ratio = avgSegFetchMs / Math.max(1000, durMs);
    if (ratio < 0.15) return 3;
    if (ratio < 0.35) return 4;
    if (ratio < 0.65) return 5;
    return 6;
  };

  const triggerLookahead = (key: string, allowLoopback = false): void => {
    let cur = nextSegMap.get(key);
    if (!cur) return;
    const depth = adaptiveLookaheadDepth(cur.durMs);
    for (let i = 0; i < depth && cur; i++) {
      void prefetchSegment(cur.url, cur.meta, allowLoopback);
      cur = nextSegMap.get(segKeyOf(cur.url, cur.meta));
    }
  };

  const primeExtractedSegments = (
    extracted: { initUrl: string | null; segUrls: string[]; avgDurMs: number; keyUrls?: string[] },
    finalUrl: string,
    m: ReqMeta,
    count = 3,
    allowLoopback = false,
    opts?: { prewarmed?: boolean; signal?: AbortSignal; isLive?: boolean }
  ): Promise<void> => {
    const { initUrl, segUrls, avgDurMs, keyUrls } = extracted;
    const baseHost = hostOfUrl(finalUrl);
    const metaFor = (u: string): ReqMeta => ({ ...m, ck: sameHostCookie(u, baseHost, m.ck) });
    const limit = Math.min(segUrls.length - 1, NEXT_SEG_MAX);
    for (let i = 0; i < limit; i++) {
      const k = segKeyOf(segUrls[i], metaFor(segUrls[i]));
      if (nextSegMap.size >= NEXT_SEG_MAX && !nextSegMap.has(k)) {
        const oldest = nextSegMap.keys().next().value;
        if (oldest) nextSegMap.delete(oldest);
      }
      nextSegMap.set(k, { url: segUrls[i + 1], meta: metaFor(segUrls[i + 1]), durMs: avgDurMs });
    }
    const criticalTasks: Array<Promise<SegEntry | null>> = [];
    if (keyUrls?.length) {
      for (const ku of keyUrls) criticalTasks.push(prefetchSegment(ku, metaFor(ku), allowLoopback, opts));
    }
    if (initUrl) criticalTasks.push(prefetchSegment(initUrl, metaFor(initUrl), allowLoopback, opts));
    const initialCount = Math.max(count, adaptiveLookaheadDepth(avgDurMs));
    // Live sliding-window playlists start near the live edge (last 3 segments), not at expired index 0.
    const toPrime = opts?.isLive
      ? segUrls.slice(Math.max(0, segUrls.length - Math.min(3, Math.max(1, count))))
      : segUrls.slice(0, Math.min(initialCount, segUrls.length));
    for (let i = 0; i < toPrime.length; i++) {
      const segTask = prefetchSegment(
        toPrime[i],
        metaFor(toPrime[i]),
        allowLoopback,
        i === 0 ? opts : opts?.prewarmed ? { prewarmed: true } : undefined
      );
      if (i === 0) criticalTasks.push(segTask);
    }
    return criticalTasks.length ? Promise.allSettled(criticalTasks).then(() => undefined) : Promise.resolve();
  };

  const primeDashUrls = (
    rawMpd: string,
    finalUrl: string,
    m: ReqMeta,
    allowLoopback = false,
    opts?: { prewarmed?: boolean; signal?: AbortSignal }
  ): Promise<void> => {
    const primeUrls = extractDashPrimeUrls(rawMpd, finalUrl);
    if (!primeUrls.length) return Promise.resolve();
    const baseHost = hostOfUrl(finalUrl);
    const metaFor = (u: string): ReqMeta => ({ ...m, ck: sameHostCookie(u, baseHost, m.ck) });
    return Promise.allSettled(primeUrls.map((u) => prefetchSegment(u, metaFor(u), allowLoopback, opts))).then(() => undefined);
  };

  const cacheAndPrimeManifest = (
    targetUrl: string,
    finalUrl: string,
    rawText: string,
    m: ReqMeta,
    pin: string,
    alsoSeedKey: boolean,
    depth: number,
    allowLoopback = false,
    prewarmed = false,
    signal?: AbortSignal,
    onManifestCached?: () => void
  ): Promise<boolean> => {
    const clean = rawText.replace(/^\uFEFF/, '');
    const cacheKey = manifestKeyOf(targetUrl, m, pin);
    const seedKey = alsoSeedKey ? seedKeyOf(targetUrl, pin, m.ck) : '';
    if (clean.trimStart().startsWith('#EXTM3U')) {
      const combined = rewriteAndExtractM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
      const keyUrls = extractHlsKeyUrls(rawText, finalUrl);
      const rewrittenText = combined.isMaster ? sortHlsMasterHighestFirst(combined.rewritten) : combined.rewritten;
      const cacheOpts = combined.isVod || combined.isMaster
        ? { prewarmed }
        : prewarmed
          ? { ttlMs: LIVE_PREWARM_MANIFEST_TTL, prewarmed: true }
          : null;
      if (cacheOpts) {
        putManifestCache(cacheKey, rewrittenText, 'application/vnd.apple.mpegurl; charset=utf-8', cacheOpts);
        if (seedKey) putManifestCache(seedKey, rewrittenText, 'application/vnd.apple.mpegurl; charset=utf-8', cacheOpts);
      }
      onManifestCached?.();
      if (combined.isVod) {
        return primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 3, allowLoopback, { prewarmed, signal }).then(() => true);
      }
      if (combined.isMaster) {
        const bestVar = pickPeakHlsVariant(rawText, finalUrl);
        const audioUrl = pickDefaultHlsAudioUrl(rawText, finalUrl, bestVar?.audioGroup ?? '');
        const childTasks: Array<Promise<unknown>> = [];
        const makeChildHeaders = (childUrl: string): Record<string, string> => {
          const varCk = sameHostCookie(childUrl, hostOfUrl(finalUrl), m.ck);
          return {
            ...(m.ua ? { 'user-agent': m.ua } : {}),
            ...(m.ref ? { referer: m.ref } : {}),
            ...(m.origin ? { origin: m.origin } : {}),
            ...(varCk ? { cookie: varCk } : {})
          };
        };
        if (bestVar?.url && bestVar.url !== targetUrl) {
          childTasks.push(prewarmStreamInternal(bestVar.url, makeChildHeaders(bestVar.url), pin, depth + 1, signal, allowLoopback));
        }
        if (audioUrl && audioUrl !== targetUrl && audioUrl !== bestVar?.url) {
          childTasks.push(prewarmStreamInternal(audioUrl, makeChildHeaders(audioUrl), pin, depth + 1, signal, allowLoopback));
        }
        return childTasks.length ? Promise.allSettled(childTasks).then(() => true) : Promise.resolve(true);
      }
      if (prewarmed) {
        return primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 3, allowLoopback, { prewarmed: true, signal, isLive: true }).then(() => true);
      }
      return Promise.resolve(Boolean(cacheOpts));
    }
    if (MPD_TAG_RE.test(clean)) {
      const isDynamic = MPD_DYN_RE.test(clean);
      const cacheOpts = !isDynamic
        ? { prewarmed }
        : prewarmed
          ? { ttlMs: LIVE_PREWARM_MANIFEST_TTL, prewarmed: true }
          : null;
      if (cacheOpts) {
        const rewrittenMpd = sortMpdHighestFirst(rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck));
        putManifestCache(cacheKey, rewrittenMpd, 'application/dash+xml; charset=utf-8', cacheOpts);
        if (seedKey) putManifestCache(seedKey, rewrittenMpd, 'application/dash+xml; charset=utf-8', cacheOpts);
        onManifestCached?.();
        if (!isDynamic) {
          return primeDashUrls(rawText, finalUrl, m, allowLoopback, { prewarmed, signal }).then(() => true);
        }
        return Promise.resolve(true);
      }
    }
    onManifestCached?.();
    return Promise.resolve(false);
  };

  const metaFromHeaders = (h: Record<string, string>): ReqMeta => {
    let ua = '';
    let ref = '';
    let origin = '';
    let ck = '';
    for (const [k, v] of Object.entries(h)) {
      if (typeof v !== 'string' || !v) continue;
      const lk = k.toLowerCase();
      if (lk === 'user-agent') ua = v;
      else if (lk === 'referer' || lk === 'referrer') ref = v;
      else if (lk === 'origin') origin = v;
      else if (lk === 'cookie') ck = v;
    }
    return { ua, ref, origin: deriveOrigin(origin, ref), ck };
  };

  const prewarmStreamInternal = (
    targetUrl: string,
    reqHeaders: Record<string, string> = {},
    pin = '',
    depth = 0,
    parentSignal?: AbortSignal,
    allowLoopback = false
  ): Promise<boolean> => {
    if (depth > PREWARM_MAX_DEPTH || !HTTP_RE.test(targetUrl)) return Promise.resolve(false);
    if (isBlockedProxyTarget(targetUrl, { allowLoopback })) return Promise.resolve(false);
    if (!hostOfUrl(targetUrl)) return Promise.resolve(false);

    const m = metaFromHeaders(reqHeaders);
    const cacheKey = manifestKeyOf(targetUrl, m, pin);
    const segKey = segKeyOf(targetUrl, m);
    const chunk0Key = rangeChunkKeyOf(segKey, 0);

    const existingManifest = manifestCache.get(cacheKey);
    if (existingManifest && Date.now() - existingManifest.at < (existingManifest.ttlMs ?? MANIFEST_CACHE_TTL)) {
      return Promise.resolve(true);
    }
    if (getRangeMeta(segKey) && getRangeChunkEntry(chunk0Key)) {
      return Promise.resolve(true);
    }
    if (getSegCache(segKey)) {
      return Promise.resolve(true);
    }

    const activeWarm = prewarmInflight.get(cacheKey);
    if (activeWarm) return activeWarm;
    if (prewarmInflight.size >= PREWARM_INFLIGHT_MAX) return Promise.resolve(false);

    if (parentSignal?.aborted) return Promise.resolve(false);

    const isManifestUrl = M3U8_EXT_RE.test(targetUrl) || MPD_EXT_RE.test(targetUrl);
    let resolveManifestReady!: () => void;
    const manifestReadyEntry = {
      promise: new Promise<void>((r) => {
        resolveManifestReady = r;
      }),
      resolve: () => {
        resolveManifestReady();
      }
    };
    prewarmManifestReady.set(cacheKey, manifestReadyEntry);

    const runPrewarm = async (): Promise<boolean> => {
      const ac = new AbortController();
      let activeBody: Readable | null = null;
      const onAbort = (): void => {
        if (activeBody) discardBody(activeBody);
      };
      const onParentAbort = (): void => ac.abort();
      ac.signal.addEventListener('abort', onAbort, { once: true });
      if (parentSignal) {
        if (parentSignal.aborted) ac.abort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ac.abort(), PREWARM_TIMEOUT_MS);
      timer.unref?.();

      try {
        if (ac.signal.aborted) return false;

        if (isManifestUrl) {
          const upstream = await proxyStreamRequest(targetUrl, {
            headers: buildReqHeaders(m),
            timeoutMs: PREWARM_TIMEOUT_MS,
            signal: ac.signal,
            allowLoopback
          });
          activeBody = upstream.body;
          if (upstream.status >= 400) {
            discardBody(upstream.body);
            return false;
          }
          const ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
          const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : targetUrl;
          const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
          if (ac.signal.aborted || !firstBuf.length) return false;
          const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
          const looksManifest =
            ctype.includes('mpegurl') ||
            ctype.includes('dash+xml') ||
            M3U8_EXT_RE.test(targetUrl) ||
            M3U8_EXT_RE.test(finalUrl) ||
            MPD_EXT_RE.test(targetUrl) ||
            MPD_EXT_RE.test(finalUrl) ||
            headText.startsWith('#EXTM3U') ||
            MPD_HEAD_RE.test(headText);
          if (!looksManifest) {
            discardBody(upstream.body);
            return false;
          }
          const buf = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
          if (ac.signal.aborted || !buf || !buf.length) return false;
          return await cacheAndPrimeManifest(
            targetUrl,
            finalUrl,
            buf.toString('utf8'),
            m,
            pin,
            false,
            depth,
            allowLoopback,
            true,
            ac.signal,
            manifestReadyEntry.resolve
          );
        }

        // Direct MP4/MKV/WEBM/TS (or non-HLS): fetch first 2 MB chunk (bytes=0-2097151) coalesced through rangeInflight
        const existingRange = rangeInflight.get(chunk0Key);
        if (existingRange) {
          rangeCoalesced += 1;
          existingRange.background = true;
          const buf = await waitWithSignal(existingRange.promise, ac.signal);
          if (buf && buf.length > 0) {
            const curChunk = rangeRingCache.get(chunk0Key);
            if (curChunk) curChunk.prewarmed = true;
            const curMeta = rangeMetaCache.get(segKey);
            if (curMeta) curMeta.prewarmed = true;
            return true;
          }
          return false;
        }

        let manifestWarmed = false;
        let segWarmed = false;
        const runChunk0 = async (): Promise<Buffer | null> => {
          try {
            const upstream = await proxyStreamRequest(targetUrl, {
              method: 'GET',
              headers: buildReqHeaders(m, `bytes=0-${RANGE_CHUNK_SIZE - 1}`),
              timeoutMs: PREWARM_TIMEOUT_MS,
              signal: ac.signal,
              allowLoopback
            });
            activeBody = upstream.body;
            if (upstream.status >= 400) {
              discardBody(upstream.body);
              return null;
            }
            const ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
            const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : targetUrl;
            const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
            if (ac.signal.aborted || !firstBuf.length) return null;
            const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
            const looksM3u8 =
              ctype.includes('mpegurl') || M3U8_EXT_RE.test(finalUrl) || headText.startsWith('#EXTM3U');
            const looksMpd =
              !looksM3u8 && (ctype.includes('dash+xml') || MPD_EXT_RE.test(finalUrl) || MPD_HEAD_RE.test(headText));

            if (looksM3u8 || looksMpd) {
              const cr = upstream.status === 206 ? parseContentRange(upstream.headers['content-range']) : null;
              if (upstream.status === 200 || (cr && cr.start === 0 && cr.end === cr.total - 1)) {
                const full = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
                if (!ac.signal.aborted && full && full.length) {
                  manifestWarmed = await cacheAndPrimeManifest(
                    targetUrl,
                    finalUrl,
                    full.toString('utf8'),
                    m,
                    pin,
                    false,
                    depth,
                    allowLoopback,
                    true,
                    ac.signal,
                    manifestReadyEntry.resolve
                  );
                }
              } else {
                discardBody(upstream.body);
                manifestReadyEntry.resolve();
              }
              return null;
            }
            manifestReadyEntry.resolve();

            if (upstream.status === 206) {
              const cr = parseContentRange(upstream.headers['content-range']);
              if (!cr || cr.start !== 0) {
                discardBody(upstream.body);
                return null;
              }
              const expectedLen = cr.end - cr.start + 1;
              const isValidChunk0 =
                expectedLen > 0 &&
                expectedLen <= RANGE_CHUNK_SIZE &&
                (cr.end === RANGE_CHUNK_SIZE - 1 || cr.end === cr.total - 1);
              if (!isValidChunk0) {
                discardBody(upstream.body);
                return null;
              }
              const buf = await readNodeCapped(upstream.body, expectedLen, firstBuf, prefixEnded);
              if (ac.signal.aborted || !buf || buf.length !== expectedLen) return null;
              const ar = (upstream.headers['accept-ranges'] ?? 'bytes').toLowerCase();
              putRangeMeta(segKey, {
                totalSize: cr.total,
                contentType: sanitizeProxyContentType(upstream.headers['content-type']).contentType,
                acceptRanges: ar !== 'none',
                at: Date.now(),
                prewarmed: true
              });
              putRangeChunk(chunk0Key, buf, true);
              // Prewarm EOF moov atom on non-faststart MP4s right during prewarm so Frame 1 needs 0 tail-seek RTT.
              if (cr.total > RANGE_CHUNK_SIZE * 2 && isIsoBmffBytes(buf) && buf.indexOf(MOOV_ATOM_BYTES) < 0) {
                const tailChunk = Math.floor((cr.total - 1) / RANGE_CHUNK_SIZE);
                prefetchRangeAhead(segKey, targetUrl, m, tailChunk, cr.total, 1, allowLoopback);
              }
              return buf;
            }

            if (upstream.status === 200) {
              const clen = Number(upstream.headers['content-length'] ?? 0) || 0;
              if (clen > RANGE_CHUNK_SIZE) {
                discardBody(upstream.body);
                return null;
              }
              const buf = await readNodeCapped(upstream.body, RANGE_CHUNK_SIZE, firstBuf, prefixEnded);
              if (ac.signal.aborted || !buf || !buf.length) return null;
              const maybeImg = (isImageStreamUrl(targetUrl) || (ctype.startsWith('image/') && !ctype.includes('svg')) || isPngBytes(buf));
              const ts = maybeImg && isPngBytes(buf) ? unpackPngTs(buf) : null;
              putSegCache(
                segKey,
                ts
                  ? { body: ts, contentType: 'video/mp2t', at: Date.now(), prewarmed: true }
                  : {
                      body: buf,
                      contentType: sanitizeProxyContentType(upstream.headers['content-type']).contentType,
                      at: Date.now(),
                      prewarmed: true
                    }
              );
              segWarmed = true;
              return null;
            }

            discardBody(upstream.body);
            return null;
          } catch {
            return null;
          }
        };

        let chunk0Entry!: { promise: Promise<Buffer | null>; ac: AbortController; waiters: number; background: boolean };
        const chunk0Job = runChunk0().finally(() => {
          if (rangeInflight.get(chunk0Key) === chunk0Entry) rangeInflight.delete(chunk0Key);
        });
        chunk0Entry = { promise: chunk0Job, ac, waiters: 0, background: true };
        rangeInflight.set(chunk0Key, chunk0Entry);
        const chunk0Buf = await chunk0Job;
        return Boolean((chunk0Buf && chunk0Buf.length > 0) || manifestWarmed || segWarmed);
      } catch {
        return false;
      } finally {
        manifestReadyEntry.resolve();
        clearTimeout(timer);
        ac.signal.removeEventListener('abort', onAbort);
        parentSignal?.removeEventListener('abort', onParentAbort);
        if (activeBody && !activeBody.destroyed && !activeBody.readableEnded) {
          discardBody(activeBody);
          activeBody = null;
        }
      }
    };

    let job!: Promise<boolean>;
    job = runPrewarm().finally(() => {
      manifestReadyEntry.resolve();
      if (prewarmInflight.get(cacheKey) === job) prewarmInflight.delete(cacheKey);
      if (prewarmManifestReady.get(cacheKey) === manifestReadyEntry) prewarmManifestReady.delete(cacheKey);
    });
    prewarmInflight.set(cacheKey, job);
    return job;
  };

  const prewarmStream = (
    url: string,
    headers: Record<string, string> = {},
    pin = '',
    opts?: { allowLoopback?: boolean }
  ): Promise<boolean> =>
    prewarmStreamInternal(url, headers, pin, 0, undefined, Boolean(opts?.allowLoopback));

  const prewarm = (
    targetUrl: string,
    reqHeaders: Record<string, string> = {},
    pin = '',
    opts?: { allowLoopback?: boolean }
  ): void => {
    void prewarmStreamInternal(targetUrl, reqHeaders, pin, 0, undefined, Boolean(opts?.allowLoopback));
  };

  const seedManifest = (
    targetUrl: string,
    rawText: string,
    reqHeaders: Record<string, string> = {},
    pin = '',
    opts?: { allowLoopback?: boolean }
  ): void => {
    const allowLoopback = Boolean(opts?.allowLoopback);
    if (!HTTP_RE.test(targetUrl) || !rawText || rawText.length > M3U8_MAX_BYTES) return;
    if (isBlockedProxyTarget(targetUrl, { allowLoopback })) return;
    void cacheAndPrimeManifest(targetUrl, targetUrl, rawText, metaFromHeaders(reqHeaders), pin, true, 0, allowLoopback, true);
  };

  const handler = async (req: Request, res: Response): Promise<void> => {
    applyCorsHeaders(req, res);
    applyProxySecurityHeaders(res);
    const target = String(req.query.url ?? '');
    if (!HTTP_RE.test(target)) {
      res.status(400).json({ error: 'missing or invalid url' });
      return;
    }
    const allowLoopback = isLoopbackClient(req);
    const blockedReason = isBlockedProxyTarget(target, { allowLoopback });
    if (blockedReason) {
      res.status(403).json({ error: blockedReason });
      return;
    }
    const isHead = req.method === 'HEAD';
    const ref = String(req.query.ref ?? req.query.referer ?? '');
    const m: ReqMeta = {
      ua: String(req.query.ua ?? req.query.UA ?? ''),
      ref,
      origin: deriveOrigin(String(req.query.origin ?? ''), ref),
      ck: String(req.query.ck ?? '')
    };
    const pin = String(req.query.pin ?? '');
    const cacheKey = manifestKeyOf(target, m, pin);
    const segKey = segKeyOf(target, m);

    if (req.method === 'GET' || isHead) {
      const seedKey = seedKeyOf(target, pin, m.ck);
      const tryServeCachedManifest = (): boolean => {
        if (res.destroyed || res.writableEnded) return true;
        const hit = manifestCache.get(cacheKey) ?? manifestCache.get(seedKey);
        if (hit && Date.now() - hit.at < (hit.ttlMs ?? MANIFEST_CACHE_TTL)) {
          proxyHits += 1;
          if (hit.prewarmed) prewarmHits += 1;
          res
            .status(200)
            .setHeader('access-control-allow-origin', '*')
            .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('cache-control', 'no-store')
            .setHeader('content-type', hit.contentType)
            .setHeader('content-length', String(hit.bytes));
          if (isHead) res.end();
          else res.send(hit.body);
          return true;
        }
        if (hit) {
          deleteManifestKey(cacheKey);
          deleteManifestKey(seedKey);
        }
        return false;
      };
      // Serve already-cached manifests immediately (0ms) without waiting on recursive variant/segment prewarming.
      if (tryServeCachedManifest()) return;
      if (!req.header('range')) {
        const pendingWarmReady = prewarmManifestReady.get(cacheKey);
        if (pendingWarmReady) {
          await pendingWarmReady.promise.catch(() => undefined);
          if (tryServeCachedManifest()) return;
        }
      }
      const pendingManifest = manifestInflight.get(cacheKey);
      if (pendingManifest) {
        const coalesced = await pendingManifest.catch(() => null);
        if (res.destroyed || res.writableEnded) return;
        if (coalesced) {
          proxyHits += 1;
          res
            .status(coalesced.status)
            .setHeader('access-control-allow-origin', '*')
            .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('cache-control', 'no-store')
            .setHeader('content-type', coalesced.contentType)
            .setHeader('content-length', String(Buffer.byteLength(coalesced.body)));
          if (isHead) res.end();
          else res.send(coalesced.body);
          return;
        }
      }
      if (tryServeCachedManifest()) return;

      let segHit = getSegCache(segKey);
      if (!segHit && !isHead) {
        const pending = segInflight.get(segKey);
        if (pending) segHit = await pending;
      }
      if (res.destroyed || res.writableEnded) return;
      if (segHit) {
        proxyHits += 1;
        if (segHit.prewarmed) prewarmHits += 1;
        if (!isHead) triggerLookahead(segKey, allowLoopback);
        sendRangePayload(res, segHit.body, segHit.contentType, req.header('range'), 'private, max-age=300', isHead);
        return;
      }

      // Serve HEAD directly from warm rangeMetaCache (0 ms — skips 1-2 upstream RTTs for ExoPlayer/AVPlayer/TVs)
      if (isHead) {
        let rMeta = getRangeMeta(segKey);
        if (!rMeta) {
          const pendingChunk0 = rangeInflight.get(rangeChunkKeyOf(segKey, 0));
          if (pendingChunk0) {
            await pendingChunk0.promise.catch(() => undefined);
            if (res.destroyed || res.writableEnded) return;
            rMeta = getRangeMeta(segKey);
          }
        }
        if (rMeta && rMeta.totalSize > 0) {
          const safeHeadCt = sanitizeProxyContentType(rMeta.contentType, { isDashMpd: MPD_EXT_RE.test(target) });
          res
            .status(200)
            .setHeader('access-control-allow-origin', '*')
            .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
            .setHeader('accept-ranges', rMeta.acceptRanges ? 'bytes' : 'none')
            .setHeader('cache-control', 'private, max-age=300')
            .setHeader('content-type', safeHeadCt.contentType)
            .setHeader('content-length', String(rMeta.totalSize));
          if (safeHeadCt.attachment) res.setHeader('content-disposition', 'attachment');
          res.end();
          return;
        }
      }

      // Parallel multi-connection byte-range read-ahead ring cache fast path for large ranged binary streams
      const incomingRange = req.header('range');
      if (!isHead && incomingRange && BYTES_PREFIX_RE.test(incomingRange.trim())) {
        let rMeta = getRangeMeta(segKey);
        if (!rMeta) {
          const pendingChunk0 = rangeInflight.get(rangeChunkKeyOf(segKey, 0));
          if (pendingChunk0) {
            await pendingChunk0.promise.catch(() => undefined);
            if (res.destroyed || res.writableEnded) return;
            rMeta = getRangeMeta(segKey);
          }
        }
        if (rMeta && rMeta.acceptRanges && (rMeta.totalSize >= RANGE_MIN_FILE_BYTES || rMeta.prewarmed)) {
          const slice = parseByteRange(incomingRange, rMeta.totalSize);
          if (!slice) {
            res
              .status(416)
              .setHeader('access-control-allow-origin', '*')
              .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
              .setHeader('content-range', `bytes */${rMeta.totalSize}`)
              .end();
            return;
          }
          const rangeAc = new AbortController();
          const onRangeClientClose = (): void => {
            if (!res.writableEnded) rangeAc.abort();
          };
          res.on('close', onRangeClientClose);
          try {
            const startChunk = Math.floor(slice.start / RANGE_CHUNK_SIZE);
            const endChunk = Math.floor(slice.end / RANGE_CHUNK_SIZE);
            prefetchRangeAhead(segKey, target, m, startChunk + 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, allowLoopback);
            const firstRes = await fetchRangeChunk(segKey, target, m, startChunk, rMeta.totalSize, allowLoopback, rangeAc.signal);
            if (res.destroyed || res.writableEnded || rangeAc.signal.aborted) return;
            if (firstRes) {
              // Speculatively prefetch tail chunk for non-faststart MP4s (moov atom at EOF)
              if (
                startChunk === 0 &&
                rMeta.totalSize > RANGE_CHUNK_SIZE * 2 &&
                isIsoBmffBytes(firstRes.buf) &&
                firstRes.buf.indexOf(MOOV_ATOM_BYTES) < 0
              ) {
                const tailChunk = Math.floor((rMeta.totalSize - 1) / RANGE_CHUNK_SIZE);
                prefetchRangeAhead(segKey, target, m, tailChunk, rMeta.totalSize, 1, allowLoopback);
              }
              if (firstRes.source !== 'origin') {
                proxyHits += 1;
                rangeHits += 1;
                if (firstRes.prewarmed) prewarmHits += 1;
              } else {
                proxyMisses += 1;
              }
              const safeRangeCt = sanitizeProxyContentType(rMeta.contentType);
              res.socket?.setNoDelay?.(true);
              res
                .status(206)
                .setHeader('access-control-allow-origin', '*')
                .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
                .setHeader('accept-ranges', 'bytes')
                .setHeader('cache-control', 'private, max-age=300')
                .setHeader('content-type', safeRangeCt.contentType)
                .setHeader('content-range', `bytes ${slice.start}-${slice.end}/${rMeta.totalSize}`)
                .setHeader('content-length', String(slice.end - slice.start + 1));
              if (safeRangeCt.attachment) res.setHeader('content-disposition', 'attachment');

              if (startChunk === endChunk) {
                const chunkOrigin = startChunk * RANGE_CHUNK_SIZE;
                const localStart = Math.max(0, slice.start - chunkOrigin);
                const localEnd = Math.min(firstRes.buf.length, slice.end - chunkOrigin + 1);
                res.end(firstRes.buf.subarray(localStart, localEnd));
                return;
              }

              for (let c = startChunk; c <= endChunk; c++) {
                if (rangeAc.signal.aborted || res.destroyed || res.writableEnded) break;
                let chunkBuf: Buffer | null;
                if (c === startChunk) {
                  chunkBuf = firstRes.buf;
                } else {
                  prefetchRangeAhead(segKey, target, m, c + 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, allowLoopback);
                  const chunkRes = await fetchRangeChunk(segKey, target, m, c, rMeta.totalSize, allowLoopback, rangeAc.signal);
                  if (rangeAc.signal.aborted || res.destroyed || res.writableEnded) break;
                  chunkBuf = chunkRes?.buf ?? null;
                  if (chunkRes) {
                    if (chunkRes.source !== 'origin') {
                      proxyHits += 1;
                      rangeHits += 1;
                      if (chunkRes.prewarmed) prewarmHits += 1;
                    } else {
                      proxyMisses += 1;
                    }
                  }
                }
                if (!chunkBuf) {
                  if (!res.writableEnded) res.end();
                  return;
                }
                const chunkOrigin = c * RANGE_CHUNK_SIZE;
                const localStart = Math.max(0, slice.start - chunkOrigin);
                const localEnd = Math.min(chunkBuf.length, slice.end - chunkOrigin + 1);
                const part = chunkBuf.subarray(localStart, localEnd);
                if (c === endChunk) {
                  res.end(part);
                  return;
                }
                if (!res.write(part)) {
                  await new Promise<void>((resolve) => {
                    const done = (): void => {
                      res.off('drain', done);
                      res.off('close', done);
                      resolve();
                    };
                    res.once('drain', done);
                    res.once('close', done);
                  });
                }
              }
              if (!res.writableEnded) res.end();
              return;
            }
          } finally {
            res.off('close', onRangeClientClose);
          }
        }
      } else if (!incomingRange) {
        let rMeta = getRangeMeta(segKey);
        if (!rMeta) {
          const pendingChunk0 = rangeInflight.get(rangeChunkKeyOf(segKey, 0));
          if (pendingChunk0) {
            await pendingChunk0.promise.catch(() => undefined);
            if (res.destroyed || res.writableEnded) return;
            rMeta = getRangeMeta(segKey);
          }
        }
        if (rMeta && rMeta.prewarmed && rMeta.totalSize <= RANGE_CHUNK_SIZE) {
          const c0 = getRangeChunkEntry(rangeChunkKeyOf(segKey, 0));
          if (c0 && c0.body.length === rMeta.totalSize) {
            proxyHits += 1;
            rangeHits += 1;
            if (c0.prewarmed) prewarmHits += 1;
            sendRangePayload(res, c0.body, rMeta.contentType, undefined, 'private, max-age=300', isHead);
            return;
          }
        } else if (!isHead && rMeta && rMeta.acceptRanges && rMeta.totalSize > RANGE_CHUNK_SIZE) {
          // Non-Range GET on a large prewarmed/cached file: serve chunk 0 from RAM and stream remaining chunks via ring cache
          const c0 = getRangeChunkEntry(rangeChunkKeyOf(segKey, 0));
          if (c0 && c0.body.length === RANGE_CHUNK_SIZE) {
            const fullAc = new AbortController();
            const onFullClose = (): void => { if (!res.writableEnded) fullAc.abort(); };
            res.on('close', onFullClose);
            try {
              proxyHits += 1;
              rangeHits += 1;
              if (c0.prewarmed) prewarmHits += 1;
              const safeCt = sanitizeProxyContentType(rMeta.contentType);
              res.socket?.setNoDelay?.(true);
              res
                .status(200)
                .setHeader('access-control-allow-origin', '*')
                .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
                .setHeader('accept-ranges', 'bytes')
                .setHeader('cache-control', 'private, max-age=300')
                .setHeader('content-type', safeCt.contentType)
                .setHeader('content-length', String(rMeta.totalSize));
              if (safeCt.attachment) res.setHeader('content-disposition', 'attachment');
              const endChunk = Math.floor((rMeta.totalSize - 1) / RANGE_CHUNK_SIZE);
              prefetchRangeAhead(segKey, target, m, 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, allowLoopback);
              for (let c = 0; c <= endChunk; c++) {
                if (fullAc.signal.aborted || res.destroyed || res.writableEnded) break;
                let chunkBuf: Buffer | null;
                if (c === 0) {
                  chunkBuf = c0.body;
                } else {
                  prefetchRangeAhead(segKey, target, m, c + 1, rMeta.totalSize, RANGE_PREFETCH_CHUNKS, allowLoopback);
                  const cr = await fetchRangeChunk(segKey, target, m, c, rMeta.totalSize, allowLoopback, fullAc.signal);
                  if (fullAc.signal.aborted || res.destroyed || res.writableEnded) break;
                  chunkBuf = cr?.buf ?? null;
                }
                if (!chunkBuf) {
                  if (!res.writableEnded) res.end();
                  return;
                }
                if (c === endChunk) { res.end(chunkBuf); return; }
                if (!res.write(chunkBuf)) {
                  await new Promise<void>((resolve) => {
                    const done = (): void => { res.off('drain', done); res.off('close', done); resolve(); };
                    res.once('drain', done);
                    res.once('close', done);
                  });
                }
              }
              if (!res.writableEnded) res.end();
              return;
            } finally {
              res.off('close', onFullClose);
            }
          }
        }
      }
    }

    if (!isHead) proxyMisses += 1;

    const clientRange = req.header('range');
    const maybeImage = isImageStreamUrl(target);
    const headers = buildReqHeaders(m, clientRange && !maybeImage ? clientRange : undefined);
    const ac = new AbortController();
    let activeBody: Readable | null = null;
    const onResClose = (): void => {
      if (!res.writableEnded) {
        ac.abort();
        if (activeBody) discardBody(activeBody);
      }
    };
    res.on('close', onResClose);
    res.socket?.setNoDelay(true);

    try {
      const fetchUpstream = async (reqHeaders: Record<string, string>, method: 'GET' | 'HEAD' = 'GET') => {
        const maxAttempts = req.method === 'GET' || isHead ? 3 : 1;
        const backoffs = [110, 260];
        for (let attempt = 0; ; attempt++) {
          try {
            const resUp = await proxyStreamRequest(target, {
              method,
              headers: reqHeaders,
              timeoutMs: 15000,
              signal: ac.signal,
              allowLoopback
            });
            const retryable =
              resUp.status === 429 || resUp.status === 500 || resUp.status === 502 || resUp.status === 503 || resUp.status === 504;
            if (attempt + 1 < maxAttempts && retryable) {
              discardBody(resUp.body);
              await abortableDelay(backoffs[attempt] ?? 250, ac.signal);
              if (ac.signal.aborted) return resUp;
              continue;
            }
            return resUp;
          } catch (err) {
            if (err instanceof ProxyBlockedError) throw err;
            if (attempt + 1 < maxAttempts && !ac.signal.aborted) {
              await abortableDelay(backoffs[attempt] ?? 250, ac.signal);
              if (!ac.signal.aborted) continue;
            }
            throw err;
          }
        }
      };

      if (isHead) {
        let headUp = await fetchUpstream(headers, 'HEAD');
        let usedRangeFallback = false;
        if (headUp.status === 405 || headUp.status === 501) {
          discardBody(headUp.body);
          usedRangeFallback = !headers.range;
          headUp = await fetchUpstream(headers.range ? headers : { ...headers, range: 'bytes=0-0' }, 'GET');
        }
        discardBody(headUp.body);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        const cr = headUp.headers['content-range'];
        const fallbackMatch = usedRangeFallback && headUp.status === 206 && cr ? HEAD_RANGE_RE.exec(cr.trim()) : null;
        res.status(fallbackMatch ? 200 : headUp.status);
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
        res.setHeader(
          'accept-ranges',
          resolveProxyAcceptRanges(
            fallbackMatch ? 206 : headUp.status,
            headers.range,
            headUp.headers['accept-ranges'],
            cr,
            fallbackMatch ? fallbackMatch[1] : headUp.headers['content-length']
          )
        );
        const ct = headUp.headers['content-type'];
        if (ct) {
          const safeHeadCt = sanitizeProxyContentType(ct, { isDashMpd: MPD_EXT_RE.test(target) });
          res.setHeader('content-type', safeHeadCt.contentType);
          if (safeHeadCt.attachment) res.setHeader('content-disposition', 'attachment');
        }
        if (fallbackMatch) {
          res.setHeader('content-length', fallbackMatch[1]);
        } else {
          for (const h of ['content-length', 'content-range']) {
            const v = headUp.headers[h];
            if (v) res.setHeader(h, v);
          }
        }
        res.end();
        return;
      }

      const isManifestCandidate = req.method === 'GET' && !clientRange && (M3U8_EXT_RE.test(target) || MPD_EXT_RE.test(target));
      let resolveManifestInflight: ((v: { body: string; contentType: string; status: number } | null) => void) | null = null;
      let manifestPromise: Promise<{ body: string; contentType: string; status: number } | null> | null = null;
      if (isManifestCandidate && !manifestInflight.has(cacheKey)) {
        manifestPromise = new Promise((r) => { resolveManifestInflight = r; });
        manifestInflight.set(cacheKey, manifestPromise);
      }
      const finishManifestInflight = (val: { body: string; contentType: string; status: number } | null): void => {
        if (resolveManifestInflight) {
          const fn = resolveManifestInflight;
          resolveManifestInflight = null;
          if (manifestInflight.get(cacheKey) === manifestPromise) manifestInflight.delete(cacheKey);
          fn(val);
        }
      };

      try {
      let upstream = await fetchUpstream(headers, 'GET');
      let ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
      if (upstream.status === 206 && ctype.startsWith('image/') && !ctype.includes('svg') && headers.range) {
        discardBody(upstream.body);
        const retryHeaders = { ...headers };
        delete retryHeaders.range;
        upstream = await proxyStreamRequest(target, {
          headers: retryHeaders,
          timeoutMs: 15000,
          signal: ac.signal,
          allowLoopback
        });
        ctype = (upstream.headers['content-type'] ?? '').toLowerCase();
      }
      activeBody = upstream.body;
      if (ac.signal.aborted || res.destroyed || res.writableEnded) {
        discardBody(upstream.body);
        return;
      }

      // Sniff >= 8 leading bytes to detect HLS/DASH manifests and PNG-disguised TS without destroying stream.
      const { buf: firstBuf, ended: prefixEnded } = await readNodePrefix(upstream.body, 8);
      if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
      if (!firstBuf.length) {
        res.status(upstream.status).setHeader('access-control-allow-origin', '*').end();
        return;
      }
      const finalUrl = upstream.url && HTTP_RE.test(upstream.url) ? upstream.url : target;
      const headText = firstBuf.subarray(0, Math.min(firstBuf.length, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      const looksM3u8 =
        upstream.status < 400 &&
        (ctype.includes('mpegurl') || M3U8_EXT_RE.test(target) || M3U8_EXT_RE.test(finalUrl) || headText.startsWith('#EXTM3U'));
      const looksMpd =
        !looksM3u8 &&
        upstream.status < 400 &&
        (ctype.includes('dash+xml') || MPD_EXT_RE.test(target) || MPD_EXT_RE.test(finalUrl) || MPD_HEAD_RE.test(headText));

      if (looksMpd || looksM3u8) {
        const full = await readNodeCapped(upstream.body, M3U8_MAX_BYTES, firstBuf, prefixEnded);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (full === null) {
          res.status(502).json({ error: looksMpd ? 'proxied manifest too large' : 'proxied playlist too large' });
          return;
        }
        const rawText = full.toString('utf8');
        let rewritten: string;
        const outType = looksMpd ? 'application/dash+xml; charset=utf-8' : 'application/vnd.apple.mpegurl; charset=utf-8';
        if (looksMpd) {
          rewritten = sortMpdHighestFirst(rewriteMpd(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck));
          if (req.method === 'GET' && !MPD_DYN_RE.test(rawText)) {
            putManifestCache(cacheKey, rewritten, outType);
            void primeDashUrls(rawText, finalUrl, m, allowLoopback);
          }
        } else {
          const combined = rewriteAndExtractM3u8(rawText, finalUrl, m.ua, m.ref, m.origin, pin, m.ck);
          const keyUrls = extractHlsKeyUrls(rawText, finalUrl);
          rewritten = combined.isMaster ? sortHlsMasterHighestFirst(combined.rewritten) : combined.rewritten;
          if (req.method === 'GET') {
            if (combined.isVod || combined.isMaster) putManifestCache(cacheKey, rewritten, outType);
            if (combined.isVod) {
              void primeExtractedSegments({ ...combined, keyUrls }, finalUrl, m, 4, allowLoopback);
            } else if (combined.isMaster) {
              const bestVar = pickPeakHlsVariant(rawText, finalUrl);
              const audioUrl = pickDefaultHlsAudioUrl(rawText, finalUrl, bestVar?.audioGroup ?? '');
              const baseHost = hostOfUrl(finalUrl);
              const makeHeaders = (u: string): Record<string, string> => {
                const ck = sameHostCookie(u, baseHost, m.ck);
                return {
                  ...(m.ua ? { 'user-agent': m.ua } : {}),
                  ...(m.ref ? { referer: m.ref } : {}),
                  ...(m.origin ? { origin: m.origin } : {}),
                  ...(ck ? { cookie: ck } : {})
                };
              };
              if (bestVar?.url && bestVar.url !== target) {
                void prewarmStreamInternal(bestVar.url, makeHeaders(bestVar.url), pin, 1, undefined, allowLoopback);
              }
              if (audioUrl && audioUrl !== target && audioUrl !== bestVar?.url) {
                void prewarmStreamInternal(audioUrl, makeHeaders(audioUrl), pin, 1, undefined, allowLoopback);
              }
            }
          }
        }
        finishManifestInflight({ body: rewritten, contentType: outType, status: upstream.status });
        res
          .status(upstream.status)
          .setHeader('access-control-allow-origin', '*')
          .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('cache-control', 'no-store')
          .setHeader('content-type', outType)
          .setHeader('content-length', String(Buffer.byteLength(rewritten)))
          .send(rewritten);
        return;
      }
      finishManifestInflight(null);

      const looksPng =
        ((ctype.startsWith('image/') && !ctype.includes('svg')) || maybeImage || (firstBuf.length >= 8 && firstBuf.subarray(0, 8).equals(PNG_SIG)));
      if (looksPng && upstream.status < 400) {
        triggerLookahead(segKey, allowLoopback);
        const full = await readNodeCapped(upstream.body, UNPNG_MAX_BYTES, firstBuf, prefixEnded);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (full === null) {
          res.status(502).json({ error: 'proxied image payload too large' });
          return;
        }
        let ts = isPngBytes(full) ? unpackPngTs(full) : null;
        if (!ts && !isIsoBmffBytes(full)) {
          // JPEG/GIF/BMP or junk-prefixed MPEG-TS (fragParsingError in hls.js without this)
          const off = findTsSyncOffset(full);
          if (off > 0) ts = full.subarray(off);
        }
        if (ts) {
          sendRangePayload(res, ts, 'video/mp2t', clientRange, null, false);
          return;
        }
        const safeImgCt = sanitizeProxyContentType(upstream.headers['content-type']);
        res
          .status(upstream.status)
          .setHeader('access-control-allow-origin', '*')
          .setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS)
          .setHeader('content-type', safeImgCt.contentType)
          .setHeader('content-length', String(full.length));
        if (safeImgCt.attachment) res.setHeader('content-disposition', 'attachment');
        res.end(full);
        return;
      }

      // .ts / octet-stream segment that does not start on a TS sync byte: buffer and trim the junk prefix
      if (
        upstream.status === 200 && !clientRange &&
        firstBuf.length > 0 && firstBuf[0] !== 0x47 && !isIsoBmffBytes(firstBuf) &&
        /\.ts(\?|#|$)/i.test(target) &&
        (VIDEO_MP2T_RE.test(ctype) || !ctype || /octet-stream|text\/plain|text\/html/i.test(ctype))
      ) {
        const full = await readNodeCapped(upstream.body, UNPNG_MAX_BYTES, firstBuf, prefixEnded);
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (full === null) { res.status(502).json({ error: 'proxied segment too large' }); return; }
        const off = findTsSyncOffset(full);
        const payload = off > 0 ? full.subarray(off) : full;
        sendRangePayload(res, payload, off > 0 ? 'video/mp2t' : sanitizeProxyContentType(upstream.headers['content-type']).contentType, clientRange, 'private, max-age=300', false);
        return;
      }

      const isImmutableSegment =
        (upstream.status === 200 || upstream.status === 206) && (IMMUTABLE_SEG_RE.test(target) || VIDEO_MP2T_RE.test(ctype));
      if (isImmutableSegment) triggerLookahead(segKey, allowLoopback);

      // Activate parallel 2 MB byte-range ring cache on large ranged binary streams (>= 4 MB)
      if (upstream.status === 206 && isRangedBinaryEligible(target, ctype, maybeImage)) {
        const cr = parseContentRange(upstream.headers['content-range']);
        const ar = (upstream.headers['accept-ranges'] ?? 'bytes').toLowerCase();
        if (cr && cr.total >= RANGE_MIN_FILE_BYTES && ar !== 'none') {
          putRangeMeta(segKey, {
            totalSize: cr.total,
            contentType: sanitizeProxyContentType(upstream.headers['content-type']).contentType,
            acceptRanges: true,
            at: Date.now()
          });
          const curChunk = Math.floor(cr.start / RANGE_CHUNK_SIZE);
          const spanLen = cr.end - cr.start + 1;
          const prefetchFrom = spanLen < RANGE_CHUNK_SIZE ? curChunk : curChunk + 1;
          prefetchRangeAhead(segKey, target, m, prefetchFrom, cr.total, RANGE_PREFETCH_CHUNKS, allowLoopback);
        }
      }

      res.status(upstream.status);
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-expose-headers', CORS_EXPOSE_HEADERS);
      res.setHeader(
        'accept-ranges',
        resolveProxyAcceptRanges(
          upstream.status,
          clientRange,
          upstream.headers['accept-ranges'],
          upstream.headers['content-range'],
          upstream.headers['content-length']
        )
      );
      res.setHeader('cache-control', isImmutableSegment ? 'private, max-age=300' : 'no-store');
      const safeStreamCt = sanitizeProxyContentType(upstream.headers['content-type']);
      if (upstream.headers['content-type']) {
        res.setHeader('content-type', safeStreamCt.contentType);
        if (safeStreamCt.attachment) res.setHeader('content-disposition', 'attachment');
      }
      for (const h of ['content-length', 'content-range']) {
        const v = upstream.headers[h];
        if (v) res.setHeader(h, v);
      }
      res.socket?.setNoDelay?.(true);
      res.flushHeaders();

      if (res.writableEnded || ac.signal.aborted) {
        discardBody(upstream.body);
        return;
      }
      if (prefixEnded) {
        res.end(firstBuf);
        return;
      }
      res.write(firstBuf);
      // Zero-copy native Node stream pipe (3x–5x faster than WHATWG ReadableStream loop)
      await new Promise<void>((resolve) => {
        const body = upstream.body;
        const done = (): void => {
          body.off('error', onErr);
          res.off('finish', done);
          res.off('close', done);
          body.unpipe(res);
          resolve();
        };
        const onErr = (err: Error): void => {
          log.debug({ err }, 'proxy stream error');
          if (!res.writableEnded) res.end();
          done();
        };
        body.once('error', onErr);
        res.once('finish', done);
        res.once('close', done);
        body.pipe(res);
      });
      } finally {
        finishManifestInflight(null);
      }
    } catch (err) {
      if (err instanceof ProxyBlockedError) {
        if (!res.headersSent) res.status(403).json({ error: err.message });
        else if (!res.writableEnded) res.end();
        return;
      }
      if (ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      log.warn({ err, target }, 'proxy request failed');
      if (!res.headersSent) res.status(502).json({ error: 'upstream failed' });
      else res.end();
    } finally {
      res.off('close', onResClose);
      if (activeBody) {
        if (!activeBody.destroyed && !activeBody.readableEnded) discardBody(activeBody);
        activeBody = null;
      }
    }
  };
  const stats = (): ProxyStats => {
    const total = proxyHits + proxyMisses;
    return {
      hits: proxyHits,
      misses: proxyMisses,
      hitRate: total > 0 ? Number((proxyHits / total).toFixed(4)) : 0,
      segCacheBytes,
      rangeCacheBytes,
      rangeHits,
      rangeCoalesced,
      prewarmHits
    };
  };

  return Object.assign(handler, { prewarm, prewarmStream, seedManifest, stats });
}
