import { inferHeightFromTextLoose, parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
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
const HLS_BW_ATTR_RE = /(?:^|,\s*)BANDWIDTH=(\d+)/i;
const HLS_AVG_BW_ATTR_RE = /\bAVERAGE-BANDWIDTH=(\d+)/i;
const HLS_CODECS_ATTR_RE = /\bCODECS="([^"]+)"/i;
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
const MPD_SEG_TL_S_T_RE = /<SegmentTimeline\b[\s\S]*?<S\b[^>]*\bt="(\d+)"/i;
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

function inferHlsVariantHeight(attrLine: string, url: string, bw: number): number {
  const rm = HLS_RES_ATTR_RE.exec(attrLine);
  if (rm) return widthTierHeight(Number(rm[1]) || 0, Number(rm[2]) || 0);
  const fromUrl = inferHeightFromTextLoose(url);
  if (fromUrl > 0) return fromUrl;
  const codecs = HLS_CODECS_ATTR_RE.exec(attrLine)?.[1] ?? '';
  const modern = /hev1|hvc1|av01|vp09/i.test(codecs);
  if (bw >= (modern ? 5_500_000 : 9_000_000)) return 2160;
  if (bw >= (modern ? 3_800_000 : 6_000_000)) return 1440;
  if (bw >= 2_500_000) return 1080;
  if (bw >= 1_000_000) return 720;
  return bw > 0 ? 480 : 0;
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
        const attrPart = trimmed.slice(trimmed.indexOf(':') + 1);
        const bm = HLS_BW_ATTR_RE.exec(attrPart) ?? HLS_AVG_BW_ATTR_RE.exec(attrPart);
        const bw = bm ? Number(bm[1]) || 0 : 0;
        const height = inferHlsVariantHeight(attrPart, lines[j].trim(), bw);
        const idx = variants.length;
        variants.push({ lines: block, height, bw, idx });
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
  let pendingAttr = '', pendingBw = 0, pendingGroup = '', expectUri = false;
  for (const rawLine of rawText.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim().replace(/^\uFEFF/, '');
    if (!line) continue;
    if (HLS_STREAM_INF_LINE_RE.test(line)) {
      pendingAttr = line.slice(line.indexOf(':') + 1);
      const bm = HLS_BW_ATTR_RE.exec(pendingAttr) ?? HLS_AVG_BW_ATTR_RE.exec(pendingAttr);
      pendingBw = bm ? Number(bm[1]) || 0 : 0;
      pendingGroup = HLS_AUDIO_ATTR_RE.exec(pendingAttr)?.[1] ?? '';
      expectUri = true;
    } else if (line.charCodeAt(0) !== 35 && expectUri) {
      const abs = resolveAbsUrl(line, baseUrl);
      const pendingH = inferHlsVariantHeight(pendingAttr, abs ?? line, pendingBw);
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
  let groupAuto: string | null = null;
  let groupFallback: string | null = null;
  let anyDefault: string | null = null;
  let anyAuto: string | null = null;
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
      if (isAuto && !groupAuto) groupAuto = abs;
      if (!groupFallback) groupFallback = abs;
    }
    if (isDef && !anyDefault) anyDefault = abs;
    if (isAuto && !anyAuto) anyAuto = abs;
    if (!anyFallback) anyFallback = abs;
  }
  return groupAuto ?? groupFallback ?? anyDefault ?? anyAuto ?? anyFallback;
}

function isVideoAdaptationSet(setBlock: string): boolean {
  const setOpen = setBlock.slice(0, Math.max(0, setBlock.indexOf('>')));
  return /\b(?:mimeType|contentType)="video/i.test(setOpen) || MPD_HEIGHT_ATTR_RE.test(setBlock);
}

function maxRepScoreInSet(setBlock: string): { height: number; bw: number } {
  let maxH = 0, maxBw = 0;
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
    if (height > maxH || (height === maxH && bw > maxBw)) { maxH = height; maxBw = bw; }
  }
  return { height: maxH, bw: maxBw };
}

/** Reorder DASH <Representation> blocks highest-first inside each <AdaptationSet>, and video <AdaptationSet> blocks highest-first inside each <Period>. */
export function sortMpdHighestFirst(text: string): string {
  if (!text || !MPD_TAG_RE.test(text) || !text.includes('<Representation')) return text;
  const repSorted = text.replace(ADAPTATION_SET_RE, (setBlock) => {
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

  const reorderVideoSets = (scope: string): string => {
    const videoSets: Array<{ start: number; end: number; raw: string; height: number; bw: number; idx: number }> = [];
    ADAPTATION_SET_RE.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = ADAPTATION_SET_RE.exec(scope)) !== null) {
      if (!isVideoAdaptationSet(sm[0])) continue;
      const { height, bw } = maxRepScoreInSet(sm[0]);
      videoSets.push({ start: sm.index, end: sm.index + sm[0].length, raw: sm[0], height, bw, idx: videoSets.length });
    }
    if (videoSets.length < 2 || isHighestFirst(videoSets)) return scope;
    const sorted = [...videoSets].sort((a, b) => b.height - a.height || b.bw - a.bw || a.idx - b.idx);
    let out = '', cursor = 0;
    for (let i = 0; i < videoSets.length; i++) {
      out += scope.slice(cursor, videoSets[i].start) + sorted[i].raw;
      cursor = videoSets[i].end;
    }
    return out + scope.slice(cursor);
  };

  if (/<Period\b/i.test(repSorted)) {
    return repSorted.replace(MPD_PERIOD_RE, (periodBlock) => reorderVideoSets(periodBlock));
  }
  return reorderVideoSets(repSorted);
}

function expandDashTemplate(tmpl: string, repId: string, bw: number, num: number, startTime = 0): string | null {
  if (!tmpl) return null;
  const s = tmpl.replace(AMP_RE, '&')
    .replace(/\$RepresentationID\$/g, repId)
    .replace(/\$Bandwidth(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(bw).padStart(Number(pad), '0') : String(bw)))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(num).padStart(Number(pad), '0') : String(num)))
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_m, pad?: string) => (pad ? String(startTime).padStart(Number(pad), '0') : String(startTime)))
    .replace(/\$\$/g, '$');
  return /\$[A-Za-z0-9_%-]+\$/.test(s) ? null : s;
}

const MPD_PERIOD_RE = /<Period\b[^>]*>[\s\S]*?<\/Period>/gi;
const MPD_TOKEN_RE =
  /<!--[\s\S]*?-->|<BaseURL\b([^>]*)>([^<]*)<\/BaseURL>|<\/(MPD|Period|AdaptationSet|Representation)\s*>|<(MPD|Period|AdaptationSet|Representation)\b([^>]*)>|\b(initialization|media|sourceURL|xlink:href)\s*=\s*"([^"]+)"/gi;

function firstHeaderBaseUrl(xml: string, childTagRe: RegExp, parentBase: string): string {
  const cut = childTagRe.exec(xml);
  const header = cut ? xml.slice(0, cut.index) : xml;
  const m = BASE_URL_RE.exec(header);
  if (!m) return parentBase;
  return resolveAbsUrl(m[1].trim().replace(AMP_RE, '&'), parentBase) ?? parentBase;
}

export function extractDashPrimeUrls(rawMpd: string, baseUrl: string): string[] {
  if (!rawMpd || !MPD_TAG_RE.test(rawMpd) || MPD_DYN_RE.test(rawMpd)) return [];
  const mpdBase = firstHeaderBaseUrl(rawMpd, /<(?:Period|AdaptationSet)\b/i, baseUrl);
  const urls: string[] = [];
  const seen = new Set<string>();
  const pushUrl = (raw: string | null, base: string): void => {
    if (!raw || urls.length >= 4) return;
    const abs = resolveAbsUrl(raw.trim().replace(AMP_RE, '&'), base);
    if (abs && !seen.has(abs)) { seen.add(abs); urls.push(abs); }
  };

  const pushSetPrimeUrls = (
    pick: { setBlock: string; repRaw: string; repId: string; bw: number; setBase: string; setTmplAttrs: string }
  ): void => {
    const repTmplAttrs = MPD_SEG_TMPL_RE.exec(pick.repRaw)?.[1] ?? pick.setTmplAttrs;
    const repBaseM = BASE_URL_RE.exec(pick.repRaw);
    const repBase = repBaseM ? (resolveAbsUrl(repBaseM[1].trim().replace(AMP_RE, '&'), pick.setBase) ?? pick.setBase) : pick.setBase;
    if (repTmplAttrs) {
      const initTmpl = MPD_INIT_ATTR_RE.exec(repTmplAttrs)?.[1] ?? '';
      const mediaTmpl = MPD_MEDIA_ATTR_RE.exec(repTmplAttrs)?.[1] ?? '';
      const startNum = Number(MPD_START_NUM_RE.exec(repTmplAttrs)?.[1] ?? 1) || 1;
      const tlMatch = MPD_SEG_TL_S_T_RE.exec(pick.repRaw) ?? MPD_SEG_TL_S_T_RE.exec(pick.setBlock);
      const startTime = tlMatch ? (Number(tlMatch[1]) || 0) : 0;
      if (initTmpl) pushUrl(expandDashTemplate(initTmpl, pick.repId, pick.bw, startNum, startTime), repBase);
      if (mediaTmpl) pushUrl(expandDashTemplate(mediaTmpl, pick.repId, pick.bw, startNum, startTime), repBase);
    } else {
      const initEl = MPD_INIT_EL_RE.exec(pick.repRaw)?.[1] ?? MPD_INIT_EL_RE.exec(pick.setBlock)?.[1] ?? '';
      const segUrl = MPD_SEG_URL_RE.exec(pick.repRaw)?.[1] ?? MPD_SEG_URL_RE.exec(pick.setBlock)?.[1] ?? '';
      if (initEl) pushUrl(initEl, repBase);
      if (segUrl) pushUrl(segUrl, repBase);
    }
  };

  let videoDone = false, audioDone = false;
  MPD_PERIOD_RE.lastIndex = 0;
  const periods: string[] = [];
  let pm: RegExpExecArray | null;
  while ((pm = MPD_PERIOD_RE.exec(rawMpd)) !== null) periods.push(pm[0]);
  if (!periods.length) periods.push(rawMpd);

  for (const periodBlock of periods) {
    if (videoDone && audioDone) break;
    const periodBase = periods.length === 1 && periodBlock === rawMpd
      ? mpdBase
      : firstHeaderBaseUrl(periodBlock, /<AdaptationSet\b/i, mpdBase);

    type SetPick = { setBlock: string; repRaw: string; repId: string; height: number; bw: number; setBase: string; setTmplAttrs: string };
    let bestVideoPick: SetPick | null = null;
    let firstAudioPick: SetPick | null = null;

    ADAPTATION_SET_RE.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = ADAPTATION_SET_RE.exec(periodBlock)) !== null) {
      const setBlock = sm[0];
      const setOpen = setBlock.slice(0, Math.max(0, setBlock.indexOf('>')));
      const isVideo = /\b(?:mimeType|contentType)="video/i.test(setOpen) || MPD_HEIGHT_ATTR_RE.test(setBlock);
      const isAudio = !isVideo && /\b(?:mimeType|contentType)="audio/i.test(setOpen);
      if ((isVideo && videoDone) || (isAudio && (audioDone || firstAudioPick)) || (!isVideo && !isAudio)) continue;

      const setBase = firstHeaderBaseUrl(setBlock, /<Representation\b/i, periodBase);
      const repCut = /<Representation\b/i.exec(setBlock);
      const setHead = repCut ? setBlock.slice(0, repCut.index) : setBlock;
      const setTmplAttrs = MPD_SEG_TMPL_RE.exec(setHead)?.[1] ?? MPD_SEG_TMPL_RE.exec(setBlock)?.[1] ?? '';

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
      const pick: SetPick = { setBlock, repRaw: bestRep.raw, repId: bestRep.id, height: bestRep.height, bw: bestRep.bw, setBase, setTmplAttrs };
      if (isVideo) {
        if (!bestVideoPick || pick.height > bestVideoPick.height || (pick.height === bestVideoPick.height && pick.bw > bestVideoPick.bw)) {
          bestVideoPick = pick;
        }
      } else if (isAudio && !firstAudioPick) {
        firstAudioPick = pick;
      }
    }
    if (!videoDone && bestVideoPick) {
      pushSetPrimeUrls(bestVideoPick);
      videoDone = true;
    }
    if (!audioDone && firstAudioPick) {
      pushSetPrimeUrls(firstAudioPick);
      audioDone = true;
    }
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

const PLAYLIST_VOD_LINE_RE = /^#EXT-X-ENDLIST\b|^#EXT-X-PLAYLIST-TYPE:\s*VOD\s*$/i;
const STREAM_INF_TAG_RE = /^#EXT-X-STREAM-INF\b/i;

export function rewriteAndExtractM3u8Js(
  text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = '', maxSegs = NEXT_SEG_MAX + 8
): NativeRewriteExtractM3u8Result {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const resolveProxyAbs = (raw: string): string => {
    try {
      const u = new URL(raw, baseUrl);
      const href = u.toString();
      if (!HTTP_RE.test(href)) return raw;
      const tail = ck && baseHost && u.hostname.toLowerCase() === baseHost ? tailWithCk : tailNoCk;
      return `/api/proxy?url=${encodeURIComponent(href)}${tail}`;
    } catch { return raw; }
  };

  const lines = text.split(LINE_SPLIT_RE);
  let isVod = false;
  let isMaster = false;
  let initUrl: string | null = null;
  const rawSegs: string[] = [];
  let durSum = 0;
  let durCount = 0;
  let targetDur = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const tagTrimmed = trimmed.charCodeAt(0) === 0xfeff ? trimmed.slice(1) : trimmed;
    if (!tagTrimmed) continue;
    if (tagTrimmed.charCodeAt(0) === 35 /* # */) {
      if (!isMaster && STREAM_INF_TAG_RE.test(tagTrimmed)) isMaster = true;
      if (!isVod && PLAYLIST_VOD_LINE_RE.test(tagTrimmed)) isVod = true;
      if (!initUrl && EXT_X_MAP_RE.test(tagTrimmed)) {
        const m = URI_ATTR_RE.exec(tagTrimmed);
        if (m) initUrl = resolveAbsUrl(m[1], baseUrl);
      } else {
        const em = EXTINF_RE.exec(tagTrimmed);
        if (em) {
          const v = parseFloat(em[1]);
          if (Number.isFinite(v) && v > 0) { durSum += v; durCount += 1; }
        } else if (!targetDur) {
          const tm = TARGET_DUR_RE.exec(tagTrimmed);
          if (tm) targetDur = parseFloat(tm[1]) || 0;
        }
      }
      if (URI_ATTR_RE.test(lines[i])) {
        lines[i] = lines[i].replace(URI_ATTR_G_RE, (_m, uri: string) => `URI="${resolveProxyAbs(uri)}"`);
      }
    } else {
      let resolvedHref = '';
      try {
        const u = new URL(trimmed, baseUrl);
        const href = u.toString();
        if (HTTP_RE.test(href)) {
          resolvedHref = href;
          const tail = ck && baseHost && u.hostname.toLowerCase() === baseHost ? tailWithCk : tailNoCk;
          lines[i] = `/api/proxy?url=${encodeURIComponent(href)}${tail}`;
        }
      } catch {
        // leave unparseable lines unchanged
      }
      if (resolvedHref && (!isMaster || rawSegs.length === 0)) {
        rawSegs.push(resolvedHref);
      }
    }
  }

  const rewritten = lines.join('\n');
  if (isMaster) {
    return { rewritten, initUrl: null, segUrls: [], avgDurMs: 4000, isVod, isMaster };
  }
  const avgSec = durCount > 0 ? durSum / durCount : targetDur > 0 ? targetDur : 4;
  const avgDurMs = Math.max(1000, Math.min(30_000, Math.round(avgSec * 1000)));
  const segUrls = Number.isFinite(maxSegs) && maxSegs >= 0 ? rawSegs.slice(0, maxSegs) : rawSegs;
  return { rewritten, initUrl, segUrls, avgDurMs, isVod, isMaster };
}

export function rewriteAndExtractM3u8(
  text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = '', maxSegs = NEXT_SEG_MAX + 8
): NativeRewriteExtractM3u8Result {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const nativeRes = rewriteAndExtractM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs);
  if (nativeRes) return nativeRes;
  return rewriteAndExtractM3u8Js(text, baseUrl, ua, ref, origin, pin, ck, maxSegs);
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

  const scopes: Array<{ tag: string; parentBase: string; base: string; hasBase: boolean }> = [
    { tag: '__root', parentBase: baseUrl, base: baseUrl, hasBase: false }
  ];
  const rewriteAttrsInSlice = (slice: string, curBase: string): string =>
    slice.replace(DASH_ATTR_RE, (_m, attr: string, val: string) => `${attr}="${proxyDashUrl(val, curBase)}"`);

  let out = '';
  let lastIdx = 0;
  MPD_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MPD_TOKEN_RE.exec(text)) !== null) {
    out += text.slice(lastIdx, m.index);
    lastIdx = MPD_TOKEN_RE.lastIndex;
    const full = m[0];
    const curFrame = scopes[scopes.length - 1];

    if (full.startsWith('<!--')) {
      out += full;
    } else if (m[2] !== undefined || m[1] !== undefined) {
      // <BaseURL attrs>inner</BaseURL>
      const attrs = m[1] ?? '';
      const inner = m[2] ?? '';
      const resolved = resolveAbsUrl(inner.trim().replace(AMP_RE, '&'), curFrame.parentBase);
      if (!resolved) {
        out += full;
      } else {
        if (!curFrame.hasBase) {
          curFrame.base = resolved;
          curFrame.hasBase = true;
        }
        out += resolved.endsWith('/') ? '' : `<BaseURL${attrs}>${proxyDashUrl(inner, curFrame.parentBase)}</BaseURL>`;
      }
    } else if (m[3] !== undefined) {
      // Closing scope tag </MPD|Period|AdaptationSet|Representation>
      const closeTag = m[3].toLowerCase();
      for (let i = scopes.length - 1; i >= 1; i--) {
        if (scopes[i].tag === closeTag) {
          scopes.length = i;
          break;
        }
      }
      out += full;
    } else if (m[4] !== undefined) {
      // Opening scope tag <MPD|Period|AdaptationSet|Representation ...>
      const openTag = m[4].toLowerCase();
      const rawAttrs = m[5] ?? '';
      const selfClosing = rawAttrs.trimEnd().endsWith('/');
      out += DASH_ATTR_RE.test(rawAttrs)
        ? `<${m[4]}${rewriteAttrsInSlice(rawAttrs, curFrame.base)}>`
        : full;
      DASH_ATTR_RE.lastIndex = 0;
      if (!selfClosing) {
        scopes.push({ tag: openTag, parentBase: curFrame.base, base: curFrame.base, hasBase: false });
      }
    } else if (m[6] !== undefined) {
      // DASH_ATTR_RE match
      out += `${m[6]}="${proxyDashUrl(m[7] ?? '', curFrame.base)}"`;
    } else {
      out += full;
    }
  }
  out += text.slice(lastIdx);
  return out;
}

export function rewriteMpd(text: string, baseUrl: string, ua: string, ref: string, origin = '', pin = '', ck = ''): string {
  const baseHost = hostOfUrl(baseUrl);
  const tailNoCk = proxyTail(ua, ref, origin, pin);
  const tailWithCk = ck ? proxyTail(ua, ref, origin, pin, ck) : tailNoCk;
  const firstIdx = text.search(/<BaseURL\b/i);
  const hasMultiBase = firstIdx >= 0 && text.slice(firstIdx + 8).search(/<BaseURL\b/i) >= 0;
  if (!hasMultiBase) {
    const nativeRes = rewriteMpdNative(text, baseUrl, baseHost, tailNoCk, tailWithCk);
    if (nativeRes !== null) return nativeRes;
  }
  return rewriteMpdJs(text, baseUrl, ua, ref, origin, pin, ck);
}
