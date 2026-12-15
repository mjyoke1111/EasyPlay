import { parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
import {
  rewriteAndExtractM3u8Native,
  rewriteM3u8Native,
  rewriteMpdNative,
  type NativeRewriteExtractM3u8Result
} from '../native';

export interface ReqMeta {
  ua: string;
  ref: string;
  origin: string;
  ck: string;
}

export const HTTP_RE = /^https?:\/\//i;
export const LINE_SPLIT_RE = /\r?\n/;
export const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
export const MPD_EXT_RE = /\.mpd(\?|#|$)/i;
export const MPD_TAG_RE = /<MPD\b/i;
export const MPD_DYN_RE = /type\s*=\s*"dynamic"|minimumUpdatePeriod\s*=/i;
export const MPD_HEAD_RE = /^<\?xml[\s\S]*?<MPD\b|^<MPD\b/i;
export const HLS_ENDLIST_RE = /#EXT-X-ENDLIST\b|^\s*\uFEFF?#EXT-X-PLAYLIST-TYPE:\s*VOD\s*$/im;
export const HLS_MASTER_RE = /#EXT-X-STREAM-INF\b/i;
export const NEXT_SEG_MAX = 512;

const EXT_X_MAP_RE = /^#EXT-X-MAP:/i;
const EXT_X_KEY_RE = /^#EXT-X-KEY:/i;
const EXTINF_RE = /^#EXTINF:\s*([0-9.]+)/i;
const TARGET_DUR_RE = /^#EXT-X-TARGETDURATION:\s*([0-9.]+)/i;
const URI_ATTR_RE = /URI="([^"]+)"/i;
const URI_ATTR_G_RE = /URI="([^"]+)"/gi;
const HLS_STREAM_INF_LINE_RE = /^#EXT-X-STREAM-INF:/i;
const HLS_MEDIA_AUDIO_RE = /^#EXT-X-MEDIA:.*TYPE=AUDIO\b/i;
const HLS_RES_ATTR_RE = /\bRESOLUTION=(\d+)x(\d+)/i;
const HLS_BW_ATTR_RE = /\bBANDWIDTH=(\d+)/i;
const HLS_AVG_BW_ATTR_RE = /\bAVERAGE-BANDWIDTH=(\d+)/i;
const HLS_AUDIO_ATTR_RE = /\bAUDIO="([^"]+)"/i;
const HLS_GROUP_ID_RE = /\bGROUP-ID="([^"]+)"/i;

const BASE_URL_RE = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i;
const BASE_URL_G_RE = /<BaseURL\b([^>]*)>([^<]+)<\/BaseURL>/gi;
const DASH_TMPL_RE = /\$[A-Za-z0-9_%-]+\$/g;
const DASH_ATTR_RE = /\b(initialization|media|sourceURL|xlink:href)\s*=\s*"([^"]+)"/gi;
const AMP_RE = /&amp;/gi;
const DATA_RE = /^data:/i;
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

export function hostOfUrl(u: string): string {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
}

export function resolveAbsUrl(raw: string, baseUrl: string): string | null {
  try {
    const abs = new URL(raw, baseUrl).toString();
    return HTTP_RE.test(abs) ? abs : null;
  } catch { return null; }
}

export function sameHostCookie(targetUrl: string, baseHost: string, ck: string): string {
  return ck && baseHost && hostOfUrl(targetUrl) === baseHost ? ck : '';
}

export function deriveOrigin(origin: string, ref: string): string {
  if (origin || !ref) return origin;
  try { return new URL(ref).origin; } catch { return ''; }
}

export function makeChildHeaders(m: ReqMeta, baseHost: string, childUrl: string): Record<string, string> {
  const ck = sameHostCookie(childUrl, baseHost, m.ck);
  return {
    ...(m.ua ? { 'user-agent': m.ua } : {}),
    ...(m.ref ? { referer: m.ref } : {}),
    ...(m.origin ? { origin: m.origin } : {}),
    ...(ck ? { cookie: ck } : {})
  };
}

function widthTierHeight(w: number, h: number): number {
  const tier = w >= 3800 ? 2160 : w >= 2500 ? 1440 : w >= 1900 ? 1080 : w >= 1260 ? 720 : 0;
  return Math.max(h, tier);
}

function isHighestFirst(items: ReadonlyArray<{ height: number; bw: number }>): boolean {
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], cur = items[i];
    if (cur.height > prev.height || (cur.height === prev.height && cur.bw > prev.bw)) return false;
  }
  return true;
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

export function extractVodSegments(rawText: string, baseUrl: string): { initUrl: string | null; segUrls: string[]; avgDurMs: number } {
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

/** Reorder #EXT-X-STREAM-INF variants highest resolution/bitrate first for Frame-1 peak quality. */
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
        const height = rm ? widthTierHeight(Number(rm[1]) || 0, Number(rm[2]) || 0) : 0;
        const bm = HLS_BW_ATTR_RE.exec(trimmed) ?? HLS_AVG_BW_ATTR_RE.exec(trimmed);
        const idx = variants.length;
        variants.push({ lines: block, height, bw: bm ? Number(bm[1]) || 0 : 0, idx });
        slots.push({ kind: 'variant', slotIdx: idx });
        i = j;
        continue;
      }
    }
    slots.push({ kind: 'line', line: lines[i] });
  }

  if (variants.length < 2 || isHighestFirst(variants)) return text;
  const sorted = [...variants].sort((a, b) => b.height - a.height || b.bw - a.bw || a.idx - b.idx);
  const out: string[] = [];
  let vCursor = 0;
  for (const s of slots) {
    if (s.kind === 'line') out.push(s.line);
    else out.push(...sorted[vCursor++].lines);
  }
  return out.join('\n');
}

export function extractHlsKeyUrls(rawText: string, baseUrl: string): string[] {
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

export function pickPeakHlsVariant(rawText: string, baseUrl: string): { url: string; audioGroup: string } | null {
  if (!rawText || !HLS_MASTER_RE.test(rawText)) return null;
  let bestUrl = '', bestGroup = '', bestH = -1, bestBw = -1;
  let pendingH = 0, pendingBw = 0, pendingGroup = '', expectUri = false;
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim().replace(/^\uFEFF/, '');
    if (!line) continue;
    if (HLS_STREAM_INF_LINE_RE.test(line)) {
      const rm = HLS_RES_ATTR_RE.exec(line);
      pendingH = rm ? widthTierHeight(Number(rm[1]) || 0, Number(rm[2]) || 0) : 0;
      const bm = HLS_BW_ATTR_RE.exec(line) ?? HLS_AVG_BW_ATTR_RE.exec(line);
      pendingBw = bm ? Number(bm[1]) || 0 : 0;
      pendingGroup = HLS_AUDIO_ATTR_RE.exec(line)?.[1] ?? '';
      expectUri = true;
    } else if (line.charCodeAt(0) !== 35 && expectUri) {
      const abs = resolveAbsUrl(line, baseUrl);
      if (abs && (pendingH > bestH || (pendingH === bestH && pendingBw > bestBw))) {
        bestH = pendingH; bestBw = pendingBw; bestUrl = abs; bestGroup = pendingGroup;
      }
      expectUri = false;
    }
  }
  if (bestUrl) return { url: bestUrl, audioGroup: bestGroup };
  const fb = pickBestHlsVariant(parseHlsMaster(rawText, baseUrl));
  return fb?.url ? { url: fb.url, audioGroup: '' } : null;
}

export function pickDefaultHlsAudioUrl(rawText: string, baseUrl: string, preferredGroup = ''): string | null {
  if (!rawText || !rawText.includes('#EXT-X-MEDIA:')) return null;
  let groupFallback: string | null = null, anyDefault: string | null = null, anyFallback: string | null = null;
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
      if (!groupFallback && (isAuto || !groupFallback)) groupFallback = abs;
    }
    if (isDef && !anyDefault) anyDefault = abs;
    if (!anyFallback || isAuto) {
      if (!anyFallback || (isAuto && !anyFallback)) anyFallback = abs;
    }
  }
  return groupFallback ?? anyDefault ?? anyFallback;
}

/** Reorder DASH <Representation> blocks highest resolution/bandwidth first inside each <AdaptationSet>. */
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
      const height = widthTierHeight(
        Number(MPD_WIDTH_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0,
        Number(MPD_HEIGHT_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0
      );
      const bw = Number(MPD_BW_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      reps.push({ start: m.index, end: m.index + raw.length, raw, height, bw, idx: reps.length });
    }
    if (reps.length < 2 || isHighestFirst(reps)) return setBlock;
    const sorted = [...reps].sort((a, b) => b.height - a.height || b.bw - a.bw || a.idx - b.idx);
    let out = '', cursor = 0;
    for (let i = 0; i < reps.length; i++) {
      out += setBlock.slice(cursor, reps[i].start) + sorted[i].raw;
      cursor = reps[i].end;
    }
    return out + setBlock.slice(cursor);
  });
}

function expandDashTemplate(tmpl: string, repId: string, bw: number, num: number): string | null {
  if (!tmpl || /\$Time(?:%[^$]+)?\$/i.test(tmpl)) return null;
  const s = tmpl.replace(AMP_RE, '&')
    .replace(/\$RepresentationID\$/g, repId)
    .replace(/\$Bandwidth(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(bw).padStart(Number(pad), '0') : String(bw)))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(num).padStart(Number(pad), '0') : String(num)))
    .replace(/\$\$/g, '$');
  return /\$[A-Za-z0-9_%-]+\$/.test(s) ? null : s;
}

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
    if (abs && !seen.has(abs)) { seen.add(abs); urls.push(abs); }
  };
  let videoDone = false, audioDone = false;
  ADAPTATION_SET_RE.lastIndex = 0;
  let sm: RegExpExecArray | null;
  while ((sm = ADAPTATION_SET_RE.exec(rawMpd)) !== null && (!videoDone || !audioDone)) {
    const setBlock = sm[0];
    const setOpen = setBlock.slice(0, Math.max(0, setBlock.indexOf('>')));
    const isVideo = /\b(?:mimeType|contentType)="video/i.test(setOpen) || MPD_HEIGHT_ATTR_RE.test(setBlock);
    const isAudio = !isVideo && /\b(?:mimeType|contentType)="audio/i.test(setOpen);
    if ((isVideo && videoDone) || (isAudio && audioDone) || (!isVideo && !isAudio)) continue;

    let setBase = rootBase;
    const setBaseM = BASE_URL_RE.exec(setBlock.slice(0, Math.min(setBlock.length, 600)));
    if (setBaseM) setBase = resolveAbsUrl(setBaseM[1].trim().replace(AMP_RE, '&'), rootBase) ?? rootBase;
    const setTmplAttrs = MPD_SEG_TMPL_RE.exec(setBlock)?.[1] ?? '';

    let bestRep: { raw: string; id: string; height: number; bw: number } | null = null;
    REPRESENTATION_RE.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = REPRESENTATION_RE.exec(setBlock)) !== null) {
      const raw = rm[0];
      const openTag = raw.slice(0, Math.max(0, raw.indexOf('>')));
      const height = widthTierHeight(
        Number(MPD_WIDTH_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0,
        Number(MPD_HEIGHT_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0
      );
      const bw = Number(MPD_BW_ATTR_RE.exec(openTag)?.[1] ?? 0) || 0;
      const id = MPD_ID_ATTR_RE.exec(openTag)?.[1] ?? '';
      if (!bestRep || height > bestRep.height || (height === bestRep.height && bw > bestRep.bw)) {
        bestRep = { raw, id, height, bw };
      }
    }
    if (!bestRep) continue;
    const repTmplAttrs = MPD_SEG_TMPL_RE.exec(bestRep.raw)?.[1] ?? setTmplAttrs;
    const repBaseM = BASE_URL_RE.exec(bestRep.raw);
    const repBase = repBaseM ? (resolveAbsUrl(repBaseM[1].trim().replace(AMP_RE, '&'), setBase) ?? setBase) : setBase;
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
    } catch { return raw; }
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
  text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = '', maxSegs = NEXT_SEG_MAX + 8
): NativeRewriteExtractM3u8Result {
  const rewritten = rewriteM3u8Js(text, baseUrl, ua, ref, origin, pin, ck);
  const isVod = HLS_ENDLIST_RE.test(text);
  const isMaster = HLS_MASTER_RE.test(text);
  const extracted = !isMaster ? extractVodSegments(text, baseUrl) : { initUrl: null, segUrls: [], avgDurMs: 4000 };
  const segUrls = Number.isFinite(maxSegs) && maxSegs >= 0 ? extracted.segUrls.slice(0, maxSegs) : extracted.segUrls;
  return { rewritten, initUrl: extracted.initUrl, segUrls, avgDurMs: extracted.avgDurMs, isVod, isMaster };
}

export function rewriteAndExtractM3u8(
  text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = '', maxSegs = NEXT_SEG_MAX + 8
): NativeRewriteExtractM3u8Result {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const nativeRes = rewriteAndExtractM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
  if (nativeRes) return nativeRes;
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
  return rewriteM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk) ?? rewriteM3u8Js(text, baseUrl, ua, ref, origin, pin, ck);
}

export function rewriteMpdJs(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  let effectiveBase = baseUrl;
  const firstBase = BASE_URL_RE.exec(text);
  if (firstBase) effectiveBase = resolveAbsUrl(firstBase[1].trim().replace(AMP_RE, '&'), baseUrl) ?? baseUrl;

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

export function rewriteMpd(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  return rewriteMpdNative(text, baseUrl, baseHost, tailNoCk, tailWithCk) ?? rewriteMpdJs(text, baseUrl, ua, ref, origin, pin, ck);
}
