import type { EpgProgram, StreamType } from './types';

const HLS_BW_RE = /(?:^|,)BANDWIDTH=(\d+)/;
const HLS_RES_RE = /RESOLUTION=(\d+x\d+)/;
const HLS_CODECS_RE = /CODECS="([^"]+)"/;
const HLS_NAME_RE = /NAME="([^"]+)"/;
const SRT_CUE_NUM_RE = /(?:^|\n)[ \t]*\d+[ \t]*\n(?=[ \t]*\d{2}:\d{2}:\d{2}[,.]\d{3}[ \t]*-->)/g;
const SRT_TS_RE = /(\d{2}:\d{2}:\d{2}),(\d{3})/g;
const ENTITY_RE = /&(lt|gt|quot|#39|apos|amp);/g;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", amp: '&' };
const ASS_SECTION_RE = /^\[[^\]]+\]$/;
const ASS_FORMAT_RE = /^format\s*:/i;
const ASS_DIALOGUE_RE = /^dialogue\s*:/i;
const ASS_CLEAN_RE = /\\[Nn]|\\h|\{[^}]*\}/g;
const ASS_MULTI_NL_RE = /\n{2,}/g;
const ASS_TIME_RE = /^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/;
const ASS_DETECT_RE = /^\s*(?:\[Script Info\]|Dialogue\s*:)/im;
const DEFAULT_ASS_FIELDS = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';
const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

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
    const bandwidth = Number(HLS_BW_RE.exec(attrs)?.[1] ?? 0);
    const resolution = HLS_RES_RE.exec(attrs)?.[1], codecs = HLS_CODECS_RE.exec(attrs)?.[1], name = HLS_NAME_RE.exec(attrs)?.[1];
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

export function pickBestHlsVariant(
  variants: Array<{ url: string; bandwidth: number; resolution?: string }>
): { url: string; bandwidth: number; resolution?: string } | undefined {
  if (!variants.length) return undefined;
  let best = variants[0];
  for (let i = 1; i < variants.length; i++) if (variants[i].bandwidth > best.bandwidth) best = variants[i];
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

/** Parse an IPTV M3U playlist (#EXTINF attributes + #EXTVLCOPT headers) via zero-split line scan. */
export function parseM3U(text: string): RawM3uEntry[] {
  const out: RawM3uEntry[] = [];
  const len = text.length;
  let pos = 0, cur: RawM3uEntry | null = null;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let a = pos, b = nl;
    pos = nl + 1;
    while (a < b && text.charCodeAt(a) <= 32) a++;
    while (b > a && text.charCodeAt(b - 1) <= 32) b--;
    if (a === b) continue;
    if (text.charCodeAt(a) === 35) {
      if (text.charCodeAt(a + 4) === 73 && text.startsWith('#EXTINF', a)) {
        let quoted = false, comma = -1;
        for (let i = a + 7; i < b; i++) {
          const ch = text.charCodeAt(i);
          if (ch === 34) quoted = !quoted;
          else if (ch === 44 && !quoted) { comma = i; break; }
        }
        const attrs = text.slice(a + 7, comma >= 0 ? comma : b);
        const aLen = attrs.length;
        let logo: string | undefined, group: string | undefined, language: string | undefined;
        let country: string | undefined, epgId: string | undefined, epgName: string | undefined;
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
        cur = { name: comma >= 0 ? text.slice(comma + 1, b).trim() : 'Unknown channel', url: '', logo, group, language, country, epgId, epgName };
      } else if (cur && text.charCodeAt(a + 4) === 86 && text.startsWith('#EXTVLCOPT:', a)) {
        if (text.startsWith('#EXTVLCOPT:http-user-agent=', a)) cur.userAgent = text.slice(a + 27, b).trim();
        else if (text.startsWith('#EXTVLCOPT:http-referrer=', a)) cur.referrer = text.slice(a + 25, b).trim();
        else if (text.startsWith('#EXTVLCOPT:http-referer=', a)) cur.referrer = text.slice(a + 24, b).trim();
      }
    } else if (cur) { cur.url = text.slice(a, b); out.push(cur); cur = null; }
  }
  return out;
}

function xmlAttr(head: string, name: string, eqQuote: string): string | undefined {
  for (let p = head.indexOf(eqQuote); p !== -1; p = head.indexOf(eqQuote, p + eqQuote.length)) {
    if (p === 0 || head.charCodeAt(p - 1) <= 32) {
      const end = head.indexOf('"', p + eqQuote.length);
      return end !== -1 ? head.slice(p + eqQuote.length, end) : undefined;
    }
  }
  const len = head.length;
  for (let p = head.indexOf(name); p !== -1; p = head.indexOf(name, p + name.length)) {
    if (p > 0 && head.charCodeAt(p - 1) > 32) continue;
    let i = p + name.length;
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
    const end = body.indexOf(close, fast + plainOpen.length);
    if (end !== -1) return body.slice(fast + plainOpen.length, end).trim() || undefined;
  }
  for (let p = body.indexOf(prefix); p !== -1; p = body.indexOf(prefix, p + prefix.length)) {
    const ch = body.charCodeAt(p + prefix.length);
    if (ch !== 62 && ch > 32) continue;
    const gt = body.indexOf('>', p + prefix.length);
    if (gt === -1) return undefined;
    const end = body.indexOf(close, gt + 1);
    return end !== -1 ? body.slice(gt + 1, end).trim() || undefined : undefined;
  }
  return undefined;
}

const stripCdata = (s: string): string =>
  s.charCodeAt(0) === 60 && s.startsWith('<![CDATA[') && s.endsWith(']]>') ? s.slice(9, -3) : s;

/** Parse an XMLTV EPG document into programs using tight bounded-slice scanning. */
export function parseXmltv(text: string): EpgProgram[] {
  const out: EpgProgram[] = [];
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
        const startIso = xmltvDate(start);
        out.push({
          channelId: channel, start: startIso,
          stop: stop ? xmltvDate(stop) : new Date(Date.parse(startIso) + 3600_000).toISOString(),
          title: decodeEntities(stripCdata(title)), desc: desc ? decodeEntities(stripCdata(desc)) : undefined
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

export const decodeEntities = (s: string): string =>
  s.indexOf('&') === -1 ? s : s.replace(ENTITY_RE, (_m, k: string) => ENTITIES[k]);

export function srtToVtt(srt: string): string {
  let body = srt.charCodeAt(0) === 0xfeff ? srt.slice(1) : srt;
  if (body.indexOf('\r') !== -1) body = body.replace(/\r\n?/g, '\n');
  body = body.replace(SRT_CUE_NUM_RE, '\n').replace(SRT_TS_RE, '$1.$2');
  if (body.indexOf('\n\n\n') !== -1) body = body.replace(/\n{3,}/g, '\n\n');
  return 'WEBVTT\n\n' + body.trim();
}

export function assToVtt(ass: string): string {
  const lines = ass.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').split('\n');
  let fields: string[] | null = null;
  const cues: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (ASS_SECTION_RE.test(line)) { fields = null; continue; }
    if (ASS_FORMAT_RE.test(line)) { fields = line.slice(line.indexOf(':') + 1).split(',').map((f) => f.trim().toLowerCase()); continue; }
    if (!ASS_DIALOGUE_RE.test(line)) continue;
    const order = fields ?? DEFAULT_ASS_FIELDS;
    const startIdx = order.indexOf('start'), endIdx = order.indexOf('end'), textIdx = order.indexOf('text');
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;
    const max = Math.max(startIdx, endIdx, textIdx), parts: string[] = [];
    let rest = line.slice(line.indexOf(':') + 1);
    for (let i = 0; i < max; i++) {
      const comma = rest.indexOf(',');
      if (comma < 0) break;
      parts.push(rest.slice(0, comma).trim());
      rest = rest.slice(comma + 1);
    }
    parts.push(rest);
    const start = assTime(parts[startIdx] ?? ''), end = assTime(parts[endIdx] ?? '');
    if (!start || !end) continue;
    const text = (parts[textIdx] ?? '')
      .replace(ASS_CLEAN_RE, (m) => (m === '\\h' ? ' ' : m[0] === '\\' ? '\n' : ''))
      .replace(ASS_MULTI_NL_RE, '\n')
      .trim();
    if (text) cues.push(`${start} --> ${end}\n${text}`);
  }
  return 'WEBVTT\n\n' + cues.join('\n\n');
}

function assTime(s: string): string {
  const m = ASS_TIME_RE.exec(s.trim());
  if (!m) return '';
  const [, h, mi, se, frac] = m;
  return `${h.padStart(2, '0')}:${mi.padStart(2, '0')}:${se.padStart(2, '0')}.${frac.padEnd(3, '0')}`;
}

export function subtitleToVtt(text: string): string {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const trimmed = body.replace(/^\s+/, '');
  return /^WEBVTT\b/.test(trimmed) ? trimmed : ASS_DETECT_RE.test(body) ? assToVtt(body) : srtToVtt(body);
}

export function detectStreamType(url: string): StreamType {
  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.includes('.m3u8')) return 'hls';
  if (clean.includes('.mpd')) return 'dash';
  if (clean.endsWith('.mp4')) return 'mp4';
  if (clean.endsWith('.webm')) return 'webm';
  return clean.endsWith('.ts') ? 'ts' : 'unknown';
}

export const resolveUrl = (uri: string, base: string): string => { try { return new URL(uri, base).toString(); } catch { return uri; } };
export const hostOf = (url: string, fallback = ''): string => { try { return new URL(url).hostname; } catch { return fallback; } };

export function cleanHost(hostOrUrl: string): string {
  const s = String(hostOrUrl ?? '').trim().toLowerCase();
  if (!s) return '';
  const h = s.includes('://') ? hostOf(s) : s;
  return h.startsWith('www.') ? h.slice(4) : h;
}

export function streamKey(url: string, site?: string): string {
  try { const u = new URL(url); return `${site ?? u.hostname}${u.pathname}`.replace(/\/+$/, ''); }
  catch { return `${site ?? ''}${url}`.slice(0, 200); }
}
