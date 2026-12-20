import { decodeHtmlEntities, inferHeightFromTextLoose, normalizeVideoHeight, stripQueryHash } from './format';
import type { EpgProgram, StreamType } from './types';

const HLS_BW_RE = /(?:^|,\s*)BANDWIDTH=(\d+)/i;
const HLS_AVG_BW_RE = /(?:^|,\s*)AVERAGE-BANDWIDTH=(\d+)/i;
const HLS_RES_RE = /RESOLUTION\s*=\s*"?(\d+)\s*[xX]\s*(\d+)"?/i;
const HLS_CODECS_RE = /CODECS="([^"]+)"/i;
const HLS_NAME_RE = /NAME="([^"]+)"/i;
const MODERN_4K_CODEC_RE = /(?:hev1|hvc1|av01|vp09)/i;
const ASS_CLEAN_RE = /\\[Nn]|\\h|\{[^}]*\}/g;
const ASS_MULTI_NL_RE = /\n{2,}/g;
const ASS_DETECT_RE = /^\s*(?:\[Script Info\]|\[Events\]|Dialogue\s*:)/im;
const WEBVTT_HEAD_RE = /^WEBVTT(?:\s|$)/;
const LEADING_WS_RE = /^\s+/;
const CR_NL_RE = /\r\n?/g;
const TRAILING_SLASH_RE = /\/+$/;
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isDigitCode = (c: number): boolean => c >= 48 && c <= 57;

export function parseHlsMaster(
  text: string,
  baseUrl: string
): Array<{ url: string; bandwidth: number; resolution?: string; codecs?: string; name?: string }> {
  const out: Array<{ url: string; bandwidth: number; resolution?: string; codecs?: string; name?: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const attrs = line.slice(line.indexOf(':') + 1);
    const peakBw = Number(HLS_BW_RE.exec(attrs)?.[1] ?? 0);
    const avgBw = Number(HLS_AVG_BW_RE.exec(attrs)?.[1] ?? 0);
    const bandwidth = peakBw >= avgBw ? peakBw : avgBw;
    const rm = HLS_RES_RE.exec(attrs);
    const resolution = rm ? `${rm[1]}x${rm[2]}` : undefined;
    const codecs = HLS_CODECS_RE.exec(attrs)?.[1], name = HLS_NAME_RE.exec(attrs)?.[1];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#EXT-X-STREAM-INF')) { i = j - 1; break; }
      if (next.startsWith('#')) continue;
      out.push({ url: resolveUrl(next, baseUrl), bandwidth, resolution, codecs, name });
      i = j;
      break;
    }
  }
  return out;
}

export function inferHeightFromBandwidth(bw: number, codecs?: string): number {
  const b = Number(bw) || 0;
  if (b <= 0) return 0;
  const modern = Boolean(codecs && MODERN_4K_CODEC_RE.test(codecs));
  if (b >= (modern ? 5_500_000 : 9_000_000)) return 2160;
  if (b >= (modern ? 3_800_000 : 6_000_000)) return 1440;
  if (b >= (modern ? 2_200_000 : 3_800_000)) return 1080;
  if (b >= 1_500_000) return 720;
  return b >= 700_000 ? 480 : 360;
}

export function computeMinVodSec(mediaType?: string, runtimeMin?: number): number {
  if (typeof runtimeMin === 'number' && Number.isFinite(runtimeMin) && runtimeMin > 0) {
    return Math.max(120, Math.min(900, Math.round(runtimeMin * 60 * 0.35)));
  }
  return mediaType === 'series' ? 300 : 600;
}

export function parseIso8601DurationSec(raw: string): number {
  const m = /P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?/i.exec(String(raw || '').trim());
  if (!m) return 0;
  const d = m[1] ? parseInt(m[1], 10) : 0;
  const h = m[2] ? parseInt(m[2], 10) : 0;
  const min = m[3] ? parseInt(m[3], 10) : 0;
  const s = m[4] ? parseFloat(m[4]) : 0;
  const total = d * 86400 + h * 3600 + min * 60 + s;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function hlsVariantHeight(v: { url?: string; bandwidth: number; resolution?: string; codecs?: string }): number {
  if (v.resolution) {
    const m = /^(\d+)\s*[xX]\s*(\d+)$/.exec(v.resolution.trim());
    if (m) {
      const h = normalizeVideoHeight(parseInt(m[1], 10), parseInt(m[2], 10));
      if (h > 0) return h;
    }
  }
  if (v.url) {
    const urlH = inferHeightFromTextLoose(v.url);
    if (urlH > 0) return urlH;
  }
  return inferHeightFromBandwidth(v.bandwidth || 0, v.codecs);
}

/** Inspect an HLS master or media playlist and return variants ordered highest quality first. */
export function inspectHlsPlaylist(
  text: string,
  baseUrl: string
): {
  isMaster: boolean;
  isLive: boolean;
  durationSec: number;
  maxHeight: number;
  bestVariantUrl: string;
  variants: Array<{ url: string; bandwidth: number; resolution?: string; codecs?: string; name?: string; height: number }>;
} {
  const raw = String(text || '');
  const isMaster = /#EXT-X-STREAM-INF/i.test(raw);
  if (isMaster) {
    const parsed = parseHlsMaster(raw, baseUrl);
    const variants = parsed.map((v) => ({ ...v, height: hlsVariantHeight(v) }));
    variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    return {
      isMaster: true,
      isLive: false,
      durationSec: 0,
      maxHeight: variants.length ? variants[0].height : 0,
      bestVariantUrl: variants.length ? variants[0].url : '',
      variants
    };
  }
  let durationSec = 0;
  const infRe = /#EXTINF:(\d+(?:\.\d+)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = infRe.exec(raw)) !== null) {
    const d = parseFloat(m[1]);
    if (Number.isFinite(d) && d > 0) durationSec += d;
  }
  const hasEnd = /#EXT-X-ENDLIST/i.test(raw);
  const typeVod = /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(raw);
  return {
    isMaster: false,
    isLive: !hasEnd && !typeVod && durationSec < 60,
    durationSec,
    maxHeight: inferHeightFromTextLoose(baseUrl),
    bestVariantUrl: '',
    variants: []
  };
}

export function pickBestHlsVariant(
  variants: Array<{ url: string; bandwidth: number; resolution?: string; codecs?: string }>
): { url: string; bandwidth: number; resolution?: string; codecs?: string } | undefined {
  if (!variants.length) return undefined;
  let best = variants[0];
  let bestH = hlsVariantHeight(best);
  for (let i = 1; i < variants.length; i++) {
    const v = variants[i];
    const vh = hlsVariantHeight(v);
    if (vh > bestH || (vh === bestH && v.bandwidth > best.bandwidth)) {
      best = v;
      bestH = vh;
    }
  }
  return best;
}

export interface RawM3uEntry {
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

export const IPTV_CATEGORY_ORDER = [
  'Movies', 'Series', 'Entertainment', 'Kids', 'News', 'Documentary', 'Sports', 'Music', 'Lifestyle'
] as const;

const IPTV_ORDER_MAP = new Map<string, number>(IPTV_CATEGORY_ORDER.map((g, i) => [g, i]));
const IPTV_CATEGORY_MERGES: Record<string, string> = {
  movies: 'Movies', movie: 'Movies', film: 'Movies', films: 'Movies', cinema: 'Movies',
  series: 'Series', tvshows: 'Series', 'tv shows': 'Series',
  entertainment: 'Entertainment', general: 'Entertainment', comedy: 'Entertainment',
  classic: 'Entertainment', culture: 'Entertainment', public: 'Entertainment',
  kids: 'Kids', animation: 'Kids', family: 'Kids', cartoons: 'Kids', cartoon: 'Kids', children: 'Kids',
  news: 'News', weather: 'News', business: 'News', legislative: 'News',
  documentary: 'Documentary', science: 'Documentary', education: 'Documentary', educational: 'Documentary',
  sports: 'Sports', sport: 'Sports', music: 'Music',
  lifestyle: 'Lifestyle', cooking: 'Lifestyle', travel: 'Lifestyle', outdoor: 'Lifestyle',
  relax: 'Lifestyle', auto: 'Lifestyle', other: 'Other', undefined: 'Other', interactive: 'Other'
};

export function mergeIptvCategory(raw: string): string {
  const s = (raw ?? '').trim();
  if (!s) return 'Other';
  const key = s.toLowerCase();
  return Object.prototype.hasOwnProperty.call(IPTV_CATEGORY_MERGES, key) ? IPTV_CATEGORY_MERGES[key] : s;
}

export function mergeIptvCategories(raw?: string): string {
  if (!raw || !raw.trim()) return 'Other';
  const seen = new Set<string>(), out: string[] = [];
  for (const part of raw.split(';')) {
    if (!part.trim()) continue;
    const merged = mergeIptvCategory(part);
    if (!seen.has(merged)) { seen.add(merged); out.push(merged); }
  }
  return out.length ? out.join('; ') : 'Other';
}

export function sortIptvCategories(groups: string[]): string[] {
  return [...groups].sort((a, b) => {
    if (a === 'Other' && b !== 'Other') return 1;
    if (b === 'Other' && a !== 'Other') return -1;
    const ia = IPTV_ORDER_MAP.get(a), ib = IPTV_ORDER_MAP.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    return ia !== undefined ? -1 : ib !== undefined ? 1 : a.localeCompare(b);
  });
}

/** Parse an IPTV M3U playlist (#EXTINF attributes + #EXTVLCOPT headers) via zero-split, zero-slice-attr scan. */
export function parseM3U(text: string): RawM3uEntry[] {
  const out: RawM3uEntry[] = [];
  const len = text.length;
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let cur: RawM3uEntry | null = null;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let a = pos, b = nl;
    pos = nl + 1;
    while (a < b && text.charCodeAt(a) <= 32) a++;
    while (b > a && text.charCodeAt(b - 1) <= 32) b--;
    if (a === b) continue;
    if (text.charCodeAt(a) === 35) {
      if (b - a >= 7 && text.charCodeAt(a + 4) === 73 && text.startsWith('#EXTINF', a)) {
        let quoted = false, comma = -1;
        for (let i = a + 7; i < b; i++) {
          const ch = text.charCodeAt(i);
          if (ch === 34) quoted = !quoted;
          else if (ch === 44 && !quoted) { comma = i; break; }
        }
        const aStart = a + 7;
        const aEnd = comma >= 0 ? comma : b;
        let logo: string | undefined, group: string | undefined, language: string | undefined;
        let country: string | undefined, epgId: string | undefined, epgName: string | undefined;
        if (aEnd - aStart >= 9) {
          const attrs = text.slice(aStart, aEnd);
          const aLen = attrs.length;
          for (let p = 0; p < aLen; ) {
            const eq = attrs.indexOf('="', p);
            if (eq === -1) break;
            const qEnd = attrs.indexOf('"', eq + 2);
            if (qEnd === -1) break;
            if (qEnd > eq + 2) {
              let ks = eq;
              while (ks > p && attrs.charCodeAt(ks - 1) > 32) ks--;
              const kLen = eq - ks;
              if (kLen === 6 && attrs.charCodeAt(ks) === 116 && attrs.startsWith('tvg-id', ks)) epgId = attrs.slice(eq + 2, qEnd);
              else if (kLen === 8 && attrs.charCodeAt(ks + 4) === 108 && attrs.startsWith('tvg-logo', ks)) logo = attrs.slice(eq + 2, qEnd);
              else if (kLen === 8 && attrs.charCodeAt(ks + 4) === 110 && attrs.startsWith('tvg-name', ks)) epgName = attrs.slice(eq + 2, qEnd);
              else if (kLen === 11 && attrs.charCodeAt(ks) === 103 && attrs.startsWith('group-title', ks)) group = attrs.slice(eq + 2, qEnd);
              else if (kLen === 11 && attrs.charCodeAt(ks) === 116 && attrs.startsWith('tvg-country', ks)) country = attrs.slice(eq + 2, qEnd);
              else if (kLen === 12 && attrs.charCodeAt(ks) === 116 && attrs.startsWith('tvg-language', ks)) language = attrs.slice(eq + 2, qEnd);
            }
            p = qEnd + 1;
          }
        }
        let name = 'Unknown channel';
        if (comma >= 0) {
          let ns = comma + 1, ne = b;
          while (ns < ne && text.charCodeAt(ns) <= 32) ns++;
          while (ne > ns && text.charCodeAt(ne - 1) <= 32) ne--;
          name = ns < ne ? text.slice(ns, ne) : '';
        }
        if (!country && epgId) {
          // iptv-org style tvg-id "Channel.us@HD" carries an ISO-3166 country suffix
          const at = epgId.indexOf('@');
          const base = at >= 0 ? epgId.slice(0, at) : epgId;
          const dot = base.lastIndexOf('.');
          if (dot > 0 && base.length - dot === 3) {
            const cc = base.slice(dot + 1);
            if (/^[a-z]{2}$/i.test(cc)) country = cc.toUpperCase();
          }
        }
        cur = { name, url: '', logo, group, language, country, epgId, epgName };
      } else if (cur && b - a >= 11 && text.charCodeAt(a + 4) === 86 && text.startsWith('#EXTVLCOPT:', a)) {
        if (text.startsWith('#EXTVLCOPT:http-user-agent=', a)) cur.userAgent = text.slice(a + 27, b).trim();
        else if (text.startsWith('#EXTVLCOPT:http-referrer=', a)) cur.referrer = text.slice(a + 25, b).trim();
        else if (text.startsWith('#EXTVLCOPT:http-referer=', a)) cur.referrer = text.slice(a + 24, b).trim();
      }
    } else if (cur) { cur.url = text.slice(a, b); out.push(cur); cur = null; }
  }
  return out;
}

function xmlAttr(head: string, name: string, eqQuote: string): string | undefined {
  const eqLen = eqQuote.length;
  for (let p = head.indexOf(eqQuote); p !== -1; p = head.indexOf(eqQuote, p + eqLen)) {
    if (p === 0 || head.charCodeAt(p - 1) <= 32) {
      const end = head.indexOf('"', p + eqLen);
      return end !== -1 ? head.slice(p + eqLen, end) : undefined;
    }
  }
  const len = head.length;
  const nLen = name.length;
  for (let p = head.indexOf(name); p !== -1; p = head.indexOf(name, p + nLen)) {
    if (p > 0 && head.charCodeAt(p - 1) > 32) continue;
    let i = p + nLen;
    while (i < len && head.charCodeAt(i) <= 32) i++;
    if (i >= len || head.charCodeAt(i++) !== 61) continue;
    while (i < len && head.charCodeAt(i) <= 32) i++;
    const q = i < len ? head.charCodeAt(i) : 0;
    if (q !== 34 && q !== 39) continue;
    const end = head.indexOf(q === 34 ? '"' : "'", i + 1);
    if (end !== -1) return head.slice(i + 1, end);
  }
  return undefined;
}

function xmlTagText(body: string, plainOpen: string, prefix: string, close: string): string | undefined {
  const fast = body.indexOf(plainOpen);
  if (fast !== -1) {
    const vStart = fast + plainOpen.length;
    const end = body.indexOf(close, vStart);
    if (end !== -1) {
      let a = vStart, b = end;
      while (a < b && body.charCodeAt(a) <= 32) a++;
      while (b > a && body.charCodeAt(b - 1) <= 32) b--;
      return a < b ? body.slice(a, b) : undefined;
    }
  }
  const pLen = prefix.length;
  for (let p = body.indexOf(prefix); p !== -1; p = body.indexOf(prefix, p + pLen)) {
    const ch = body.charCodeAt(p + pLen);
    if (ch !== 62 && ch > 32) continue;
    const gt = body.indexOf('>', p + pLen);
    if (gt === -1) return undefined;
    const end = body.indexOf(close, gt + 1);
    if (end === -1) return undefined;
    let a = gt + 1, b = end;
    while (a < b && body.charCodeAt(a) <= 32) a++;
    while (b > a && body.charCodeAt(b - 1) <= 32) b--;
    return a < b ? body.slice(a, b) : undefined;
  }
  return undefined;
}

const stripCdata = (s: string): string =>
  s.charCodeAt(0) === 60 && s.startsWith('<![CDATA[') && s.endsWith(']]>') ? s.slice(9, -3) : s;

/** Parse an XMLTV EPG document into programs using bounded-slice scanning and timestamp caching. */
export function parseXmltv(text: string): EpgProgram[] {
  const out: EpgProgram[] = [];
  const dateCache = new Map<string, string>();
  const plus1hCache = new Map<string, string>();
  const cachedDate = (raw: string): string => {
    let iso = dateCache.get(raw);
    if (iso === undefined) {
      iso = xmltvDate(raw);
      if (dateCache.size < 4096) dateCache.set(raw, iso);
    }
    return iso;
  };
  const cachedPlus1h = (startIso: string): string => {
    let stopIso = plus1hCache.get(startIso);
    if (stopIso === undefined) {
      stopIso = new Date(Date.parse(startIso) + 3600_000).toISOString();
      if (plus1hCache.size < 4096) plus1hCache.set(startIso, stopIso);
    }
    return stopIso;
  };

  for (let pos = text.indexOf('<programme'); pos !== -1; pos = text.indexOf('<programme', pos)) {
    const after = text.charCodeAt(pos + 10);
    if (after > 32 && after !== 62) { pos += 10; continue; }
    const gt = text.indexOf('>', pos + 10);
    if (gt === -1) break;
    const end = text.indexOf('</programme>', gt + 1);
    if (end === -1) break;
    const head = text.slice(pos + 10, gt);
    const start = xmlAttr(head, 'start', 'start="');
    const channel = xmlAttr(head, 'channel', 'channel="');
    if (start && channel) {
      const body = text.slice(gt + 1, end);
      const title = xmlTagText(body, '<title>', '<title', '</title>');
      if (title) {
        const stop = xmlAttr(head, 'stop', 'stop="');
        const desc = xmlTagText(body, '<desc>', '<desc', '</desc>');
        const startIso = cachedDate(start);
        out.push({
          channelId: channel,
          start: startIso,
          stop: stop ? cachedDate(stop) : cachedPlus1h(startIso),
          title: decodeEntities(stripCdata(title)),
          desc: desc ? decodeEntities(stripCdata(desc)) : undefined
        });
      }
    }
    pos = end + 12;
  }
  return out;
}

const d2 = (s: string, i: number): number => {
  const a = s.charCodeAt(i) - 48, b = s.charCodeAt(i + 1) - 48;
  return a >= 0 && a <= 9 && b >= 0 && b <= 9 ? a * 10 + b : -1;
};
const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n));

/** Convert XMLTV date "20240101120000 +0000" (offset optional) to ISO 8601. */
export function xmltvDate(s: string): string {
  const len = s.length;
  let start = len >= 8 && d2(s, 0) >= 0 && d2(s, 2) >= 0 && d2(s, 4) >= 0 && d2(s, 6) >= 0 ? 0 : -1;
  if (start < 0) {
    for (let i = 0, run = 0; i < len; i++) {
      const c = s.charCodeAt(i);
      if (c >= 48 && c <= 57) { if (++run === 8) { start = i - 7; break; } } else run = 0;
    }
    if (start < 0) return EPOCH_ISO;
  }
  const y = d2(s, start) * 100 + d2(s, start + 2), mo = d2(s, start + 4), d = d2(s, start + 6);
  let p = start + 8, h = 0, mi = 0, se = 0;
  const h2 = p + 2 <= len ? d2(s, p) : -1;
  if (h2 >= 0) {
    h = h2; p += 2;
    const m2 = p + 2 <= len ? d2(s, p) : -1;
    if (m2 >= 0) { mi = m2; p += 2; const s2 = p + 2 <= len ? d2(s, p) : -1; if (s2 >= 0) { se = s2; p += 2; } }
  }
  while (p < len && s.charCodeAt(p) <= 32) p++;
  let offsetMs = 0;
  if (p + 5 <= len && (s.charCodeAt(p) === 43 || s.charCodeAt(p) === 45)) {
    const oh = d2(s, p + 1), om = d2(s, p + 3);
    if (oh >= 0 && om >= 0) offsetMs = (s.charCodeAt(p) === 45 ? -1 : 1) * (oh * 60 + om) * 60000;
  }
  if (offsetMs === 0 && y >= 1000 && mo >= 1 && mo <= 12 && h <= 23 && mi <= 59 && se <= 59) {
    const maxD = mo === 2 && y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : MONTH_DAYS[mo];
    if (d >= 1 && d <= maxD) {
      return p >= start + 14
        ? `${s.slice(start, start + 4)}-${s.slice(start + 4, start + 6)}-${s.slice(start + 6, start + 8)}T${s.slice(start + 8, start + 10)}:${s.slice(start + 10, start + 12)}:${s.slice(start + 12, start + 14)}.000Z`
        : `${y}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}:${pad2(se)}.000Z`;
    }
  }
  return new Date(Date.UTC(y, mo - 1, d, h, mi, se) - offsetMs).toISOString();
}

export const decodeEntities = decodeHtmlEntities;

function isBareDigitsRange(s: string, a: number, b: number): boolean {
  let i = a;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  const ds = i;
  while (i < b) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) break;
    i++;
  }
  if (i === ds) return false;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  return i === b;
}

function isSrtTimingRange(s: string, a: number, b: number): boolean {
  let i = a;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  if (i + 15 > b) return false;
  const sep = s.charCodeAt(i + 8);
  if (!(
    s.charCodeAt(i + 2) === 58 && s.charCodeAt(i + 5) === 58 && (sep === 44 || sep === 46) &&
    isDigitCode(s.charCodeAt(i)) && isDigitCode(s.charCodeAt(i + 1)) &&
    isDigitCode(s.charCodeAt(i + 3)) && isDigitCode(s.charCodeAt(i + 4)) &&
    isDigitCode(s.charCodeAt(i + 6)) && isDigitCode(s.charCodeAt(i + 7)) &&
    isDigitCode(s.charCodeAt(i + 9)) && isDigitCode(s.charCodeAt(i + 10)) && isDigitCode(s.charCodeAt(i + 11))
  )) return false;
  i += 12;
  while (i < b && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
  return i + 3 <= b && s.charCodeAt(i) === 45 && s.charCodeAt(i + 1) === 45 && s.charCodeAt(i + 2) === 62;
}

function convertSrtTsLine(s: string, a: number, b: number): string {
  const line = s.slice(a, b);
  const len = line.length;
  if (len < 12) return line;
  let comma = line.indexOf(',', 8);
  if (comma === -1 || line.indexOf(':') === -1) return line;
  let out = '';
  let copyFrom = 0;
  while (comma !== -1 && comma + 3 < len) {
    const i = comma - 8;
    if (
      i >= copyFrom &&
      line.charCodeAt(i + 2) === 58 && line.charCodeAt(i + 5) === 58 &&
      isDigitCode(line.charCodeAt(i)) && isDigitCode(line.charCodeAt(i + 1)) &&
      isDigitCode(line.charCodeAt(i + 3)) && isDigitCode(line.charCodeAt(i + 4)) &&
      isDigitCode(line.charCodeAt(i + 6)) && isDigitCode(line.charCodeAt(i + 7)) &&
      isDigitCode(line.charCodeAt(comma + 1)) && isDigitCode(line.charCodeAt(comma + 2)) && isDigitCode(line.charCodeAt(comma + 3))
    ) {
      out += line.slice(copyFrom, comma) + '.' + line.slice(comma + 1, comma + 4);
      copyFrom = comma + 4;
      comma = line.indexOf(',', copyFrom + 8);
    } else {
      comma = line.indexOf(',', comma + 1);
    }
  }
  return copyFrom === 0 ? line : out + line.slice(copyFrom);
}

/** Single-pass zero-regex SRT to WebVTT converter (ES2017 compliant). */
export function srtToVtt(srt: string): string {
  const len = srt.length;
  let pos = len > 0 && srt.charCodeAt(0) === 0xfeff ? 1 : 0;
  const parts: string[] = [];
  let emittedAny = false;
  let pendingNewlines = 0;
  let nextCr = srt.indexOf('\r', pos);
  let nextNl = srt.indexOf('\n', pos);

  const lineEnd = (from: number): number => {
    if (nextCr !== -1 && nextCr < from) nextCr = srt.indexOf('\r', from);
    if (nextNl !== -1 && nextNl < from) nextNl = srt.indexOf('\n', from);
    if (nextCr === -1) return nextNl === -1 ? len : nextNl;
    if (nextNl === -1) return nextCr;
    return nextCr < nextNl ? nextCr : nextNl;
  };

  while (pos <= len) {
    const e = lineEnd(pos);
    const nextPos = e >= len ? len + 1 : srt.charCodeAt(e) === 13 && e + 1 < len && srt.charCodeAt(e + 1) === 10 ? e + 2 : e + 1;

    if (nextPos <= len && isBareDigitsRange(srt, pos, e)) {
      const ne = lineEnd(nextPos);
      if (isSrtTimingRange(srt, nextPos, ne)) {
        pos = nextPos;
        continue;
      }
    }

    if (e === pos) {
      if (emittedAny) pendingNewlines++;
    } else {
      if (emittedAny) parts.push(pendingNewlines >= 2 ? '\n\n' : '\n');
      parts.push(convertSrtTsLine(srt, pos, e));
      emittedAny = true;
      pendingNewlines = 1;
    }
    pos = nextPos;
  }

  return 'WEBVTT\n\n' + parts.join('').trim();
}

function assTimeFast(s: string): string {
  let start = 0, len = s.length;
  while (start < len && s.charCodeAt(start) <= 32) start++;
  while (len > start && s.charCodeAt(len - 1) <= 32) len--;
  let i = start;
  while (i < len && isDigitCode(s.charCodeAt(i))) i++;
  const hLen = i - start;
  if (hLen === 0 || i >= len || s.charCodeAt(i) !== 58) return '';
  const hEnd = i++;
  const mStart = i;
  while (i < len && isDigitCode(s.charCodeAt(i))) i++;
  const mLen = i - mStart;
  if (mLen < 1 || mLen > 2 || i >= len || s.charCodeAt(i) !== 58) return '';
  const mEnd = i++;
  const sStart = i;
  while (i < len && isDigitCode(s.charCodeAt(i))) i++;
  const sLen = i - sStart;
  const sep = i < len ? s.charCodeAt(i) : 0;
  if (sLen < 1 || sLen > 2 || (sep !== 46 && sep !== 58)) return '';
  const sEnd = i++;
  const fStart = i;
  while (i < len && isDigitCode(s.charCodeAt(i))) i++;
  const fLen = i - fStart;
  if (fLen < 1 || fLen > 3 || i !== len) return '';
  const hh = hLen === 1 ? '0' + s.slice(start, hEnd) : s.slice(start, hEnd);
  const mm = mLen === 1 ? '0' + s.slice(mStart, mEnd) : s.slice(mStart, mEnd);
  const ss = sLen === 1 ? '0' + s.slice(sStart, sEnd) : s.slice(sStart, sEnd);
  const frac = s.slice(fStart, len);
  const ff = fLen === 3 ? frac : fLen === 2 ? frac + '0' : frac + '00';
  return `${hh}:${mm}:${ss}.${ff}`;
}

function keywordColonIdx(line: string, kwLower: string): number {
  const kLen = kwLower.length;
  if (line.length <= kLen) return -1;
  for (let i = 0; i < kLen; i++) {
    if ((line.charCodeAt(i) | 32) !== kwLower.charCodeAt(i)) return -1;
  }
  let i = kLen;
  while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
  return i < line.length && line.charCodeAt(i) === 58 ? i : -1;
}

/** Zero-split single-pass ASS/SSA to WebVTT converter (ES2017 compliant). */
export function assToVtt(ass: string): string {
  const len = ass.length;
  let pos = len > 0 && ass.charCodeAt(0) === 0xfeff ? 1 : 0;
  let startIdx = 1, endIdx = 2, textIdx = 9;
  const cues: string[] = [];
  let nextCr = ass.indexOf('\r', pos);
  let nextNl = ass.indexOf('\n', pos);

  while (pos < len) {
    if (nextCr !== -1 && nextCr < pos) nextCr = ass.indexOf('\r', pos);
    if (nextNl !== -1 && nextNl < pos) nextNl = ass.indexOf('\n', pos);
    const e = nextCr === -1 ? (nextNl === -1 ? len : nextNl) : nextNl === -1 ? nextCr : nextCr < nextNl ? nextCr : nextNl;
    const nextPos = e >= len ? len : ass.charCodeAt(e) === 13 && e + 1 < len && ass.charCodeAt(e + 1) === 10 ? e + 2 : e + 1;
    let a = pos, b = e;
    pos = nextPos;
    while (a < b && ass.charCodeAt(a) <= 32) a++;
    while (b > a && ass.charCodeAt(b - 1) <= 32) b--;
    if (a === b) continue;

    const first = ass.charCodeAt(a);
    if (first === 91 /* [ */ && ass.charCodeAt(b - 1) === 93 /* ] */ && b - a >= 3) {
      const closeIn = ass.indexOf(']', a + 1);
      if (closeIn === b - 1) { startIdx = 1; endIdx = 2; textIdx = 9; continue; }
    }

    const fl = first | 32;
    if (fl === 102 /* f */ && b - a > 6 && (ass.charCodeAt(a + 1) | 32) === 111 /* o */) {
      const line = ass.slice(a, b);
      const colon = keywordColonIdx(line, 'format');
      if (colon >= 0) {
        const fields = line.slice(colon + 1).split(',');
        startIdx = -1; endIdx = -1; textIdx = -1;
        for (let i = 0; i < fields.length; i++) {
          const f = fields[i].trim().toLowerCase();
          if (startIdx < 0 && f === 'start') startIdx = i;
          else if (endIdx < 0 && f === 'end') endIdx = i;
          else if (textIdx < 0 && f === 'text') textIdx = i;
        }
        continue;
      }
    }

    if (fl !== 100 /* d */ || b - a <= 8 || (ass.charCodeAt(a + 1) | 32) !== 105 /* i */) continue;
    const line = ass.slice(a, b);
    const colon = keywordColonIdx(line, 'dialogue');
    if (colon < 0 || startIdx < 0 || endIdx < 0 || textIdx < 0) continue;

    const maxIdx = startIdx > endIdx ? (startIdx > textIdx ? startIdx : textIdx) : (endIdx > textIdx ? endIdx : textIdx);
    let cursor = colon + 1;
    let startRaw = '', endRaw = '', textRaw = '';
    let idx = 0;
    for (; idx < maxIdx; idx++) {
      const comma = line.indexOf(',', cursor);
      if (comma < 0) break;
      if (idx === startIdx) startRaw = line.slice(cursor, comma);
      else if (idx === endIdx) endRaw = line.slice(cursor, comma);
      else if (idx === textIdx) textRaw = line.slice(cursor, comma);
      cursor = comma + 1;
    }
    const rest = line.slice(cursor);
    if (idx === startIdx) startRaw = rest;
    else if (idx === endIdx) endRaw = rest;
    else if (idx === textIdx) textRaw = rest;

    const start = assTimeFast(startRaw), end = assTimeFast(endRaw);
    if (!start || !end) continue;
    const text =
      textRaw.indexOf('\\') === -1 && textRaw.indexOf('{') === -1
        ? textRaw.trim()
        : textRaw
            .replace(ASS_CLEAN_RE, (m) => (m === '\\h' ? ' ' : m.charCodeAt(0) === 92 ? '\n' : ''))
            .replace(ASS_MULTI_NL_RE, '\n')
            .trim();
    if (text) cues.push(`${start} --> ${end}\n${text}`);
  }

  return 'WEBVTT\n\n' + cues.join('\n\n');
}

function isSrtHead(trimmed: string): boolean {
  const len = trimmed.length;
  if (len < 15) return false;
  let e1 = 0;
  while (e1 < len) {
    const c = trimmed.charCodeAt(e1);
    if (c === 10 || c === 13) break;
    e1++;
  }
  if (isSrtTimingRange(trimmed, 0, e1)) return true;
  if (!isBareDigitsRange(trimmed, 0, e1) || e1 >= len) return false;
  const line2 = trimmed.charCodeAt(e1) === 13 && e1 + 1 < len && trimmed.charCodeAt(e1 + 1) === 10 ? e1 + 2 : e1 + 1;
  let e2 = line2;
  while (e2 < len) {
    const c = trimmed.charCodeAt(e2);
    if (c === 10 || c === 13) break;
    e2++;
  }
  return isSrtTimingRange(trimmed, line2, e2);
}

/** ES2017-safe universal subtitle converter: BOM strip, normalized WebVTT passthrough, ASS/SSA, or SRT. */
export function convertSubtitleTextToVtt(raw: string): string {
  const src = typeof raw === 'string' ? raw : '';
  let start = 0;
  while (start < src.length && src.charCodeAt(start) === 0xfeff) start++;
  const body = start > 0 ? src.slice(start) : src;
  const c0 = body.length > 0 ? body.charCodeAt(0) : 0;
  const trimmed = body.length > 0 && (c0 <= 32 || c0 >= 0x80) ? body.replace(LEADING_WS_RE, '') : body;
  if (WEBVTT_HEAD_RE.test(trimmed)) {
    return trimmed.indexOf('\r') === -1 ? trimmed : trimmed.replace(CR_NL_RE, '\n');
  }
  if (!isSrtHead(trimmed)) {
    const head = body.length > 16384 ? body.slice(0, 16384) : body;
    if (ASS_DETECT_RE.test(head)) return assToVtt(body);
  }
  return srtToVtt(body);
}

export function subtitleToVtt(text: string): string {
  return convertSubtitleTextToVtt(text);
}

/** Normalize a local media file extension or filename/path to its canonical easyPLAY StreamType. */
export function localMediaStreamType(extOrName: string): StreamType {
  const raw = String(extOrName ?? '').trim().toLowerCase();
  if (!raw) return 'mp4';
  const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  const base = slash >= 0 ? raw.slice(slash + 1) : raw;
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : base;
  switch (ext) {
    case 'm3u8': return 'hls';
    case 'mpd': return 'dash';
    case 'webm': return 'webm';
    case 'ts':
    case 'm2ts': return 'ts';
    default: return 'mp4';
  }
}

export function detectStreamType(url: string): StreamType {
  const clean = stripQueryHash(url).toLowerCase();
  if (clean.indexOf('.m3u8') !== -1) return 'hls';
  if (clean.indexOf('.mpd') !== -1) return 'dash';
  if (clean.endsWith('.mp4')) return 'mp4';
  if (clean.endsWith('.webm')) return 'webm';
  return clean.endsWith('.ts') ? 'ts' : 'unknown';
}

export const resolveUrl = (uri: string, base: string): string => { try { return new URL(uri, base).toString(); } catch { return uri; } };
export const hostOf = (url: string, fallback = ''): string => { try { return new URL(url).hostname; } catch { return fallback; } };

export function cleanHost(hostOrUrl: string): string {
  const s = String(hostOrUrl ?? '').trim().toLowerCase();
  if (!s) return '';
  const h = s.indexOf('://') !== -1 ? hostOf(s) : s;
  return h.startsWith('www.') ? h.slice(4) : h;
}

export function streamKey(url: string, site?: string): string {
  try { const u = new URL(url); return `${site ?? u.hostname}${u.pathname}`.replace(TRAILING_SLASH_RE, ''); }
  catch { return `${site ?? ''}${url}`.slice(0, 200); }
}

const CLEAN_AIO_STREMIO_RE = /^stremio:\/\//i;
const CLEAN_AIO_TRAILING_RE = /\/+$/;
const CLEAN_AIO_SUFFIX_RE = /\/(manifest\.json|configure)$/i;
const CLEAN_AIO_BAD_CHARS_RE = /[?#\r\n\0]/;

/** Normalize and validate an AIOMetadata / Stremio addon base URL (ES2017 / Chrome 63 safe). */
export function cleanAioUrl(raw: string): string {
  const s = String(raw == null ? '' : raw)
    .trim()
    .replace(CLEAN_AIO_STREMIO_RE, 'https://')
    .replace(CLEAN_AIO_TRAILING_RE, '')
    .replace(CLEAN_AIO_SUFFIX_RE, '')
    .replace(CLEAN_AIO_TRAILING_RE, '');
  if (!s || CLEAN_AIO_BAD_CHARS_RE.test(s)) return '';
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname && !u.username && !u.password ? s : '';
  } catch {
    return '';
  }
}
