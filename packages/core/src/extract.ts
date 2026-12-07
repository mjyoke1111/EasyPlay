import { isBlockedUrl } from './adblock';
import { detectStreamType, resolveUrl } from './parsers';
import type { SiteSubtitle, StreamMetaNative, StreamMetaTags, StreamType } from './types';

const MEDIA_RE = /https?:\\?\/\\?\/[^\s"'<>()\\]{8,480}?\.(?:m3u8|mpd|mp4|webm|mkv|ts)(?:\?[^\s"'<>()\\]{0,240})?/gi;
const ENCODED_MEDIA_RE = /https?%3A%2F%2F[^\s"'<>()\\]{8,480}?\.(?:m3u8|mpd|mp4|webm|mkv)(?:%3F[^\s"'<>()\\]{0,240})?/gi;
const VIDEO_SRC_RE = /<(?:video|source)[^>]+(?:src|data-src)=["']([^"']+)["']/gi;
const REL_STREAM_RE = /["']((?:\/|\.\/)[^"'\s]+?\.(?:m3u8|mpd)(?:\?[^"'\s]*)?)["']/gi;
const STATIC_CODE_CDN_RE = /(^|\.)(jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|raw\.githubusercontent\.com|esm\.sh|skypack\.dev|fonts\.googleapis\.com|fonts\.gstatic\.com)$/i;
const IFRAME_RE = /<iframe\b[^>]*\b(?:src|data-src|data-lazy-src)\s*=\s*["']([^"']+)["']/gi;
const EMBED_JSON_RE = /["'](?:embed_?url|iframe_?url|player_?url)["']\s*:\s*["'](https?:\/\/[^"'\s<>]{10,400})["']/gi;
const PLAYER_URL_FIELD_RE = /["'](?:file|hls|hlsUrl|hls_url|stream|streamUrl|stream_url|manifest|playlist|source)["']\s*:\s*["'](https?:\/\/[^"'\s<>]{10,480})["']/gi;
const PLAYER_URL_HINT_RE = /\.(?:m3u8|mpd|mp4|webm|mkv|ts)(?:\?|$)|\/(?:hls|dash|master|playlist|manifest|stream)\b/i;
const SKIP_IFRAME_RE = /(?:googletagmanager|doubleclick|googlesyndication|facebook\.com|twitter\.com|x\.com|instagram\.com|youtube(?:-nocookie)?\.com\/embed|youtu\.be|vimeo\.com|disqus\.com|challenges\.cloudflare\.com|hcaptcha\.com|recaptcha\.net|google\.com\/recaptcha|intercom\.io|crisp\.chat|tawk\.to|zendesk\.com|about:blank|javascript:)/i;
const ATOB_RE = /atob\(\s*["']([A-Za-z0-9+/=_-]{16,800})["']\s*\)/gi;
const ATOB_URL_RE = /^https?:\/\/[^\s"'<>]{8,480}\.(?:m3u8|mpd|mp4|webm|mkv)/i;
const SRCDOC_RE = /<iframe\b[^>]*\bsrcdoc\s*=\s*["']([^"']{20,16000})["']/gi;
const PACKER_RE = /eval\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{[\s\S]{10,600}?\}\s*\(\s*(['"])((?:\\.|(?!\1|\\)[\s\S]){10,260000}?)\1\s*,\s*(\d{1,2})\s*,\s*(\d{1,5})\s*,\s*(['"])((?:\\.|(?!\5|\\)[\s\S]){1,260000}?)\5\.split\(\s*['"]\|['"]\s*\)/g;
const PACKER_HINT_RE = /function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/;
const UNESCAPE_HTML_JS_RE = /&amp;|\\(?:u002f|x2f|u0026|x26|\/)/gi;
const UNESCAPE_IFRAME_RE = /\\(?:u002f|x2f|\/)/gi;
const SRCDOC_ENTITIES: Record<string, string> = { '&quot;': '"', '&#39;': "'", '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const SRCDOC_ENTITY_RE = /&(?:quot|#39|apos|lt|gt|amp);/gi;
const CHALLENGE_TITLE_RE = /<title[^>]*>[^<]*(?:just a moment|attention required|verify you are human|checking your browser|ddos-guard)/i;
const CHALLENGE_BODY_RE = /(?:id|class)=["'][^"']*(?:cf-challenge|challenge-form|cf-browser-verification)/i;
const FORBIDDEN_ADDON_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
const HEADER_KEY_RE = /^[a-z0-9-]+$/i;
const HEADER_BAD_VAL_RE = /[\r\n\0]/;
const MAX_HTML_SCAN_CHARS = 512_000;
const MAX_SRCDOC_DEPTH = 2;

function execAll(str: string, re: RegExp, fn: (m: RegExpExecArray) => boolean | void): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(str)) !== null) {
    if (m[0].length === 0) re.lastIndex++;
    if (fn(m) === false) break;
  }
}

function decodeBase64Utf8(b64: string): string {
  const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? norm : norm + '='.repeat(4 - (norm.length % 4));
  if (typeof atob === 'function') {
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : bin;
  }
  const g = (typeof globalThis !== 'undefined' ? globalThis : typeof global !== 'undefined' ? global : {}) as {
    Buffer?: { from(s: string, enc: string): { toString(enc: string): string } };
  };
  return g.Buffer ? g.Buffer.from(pad, 'base64').toString('utf8') : '';
}

const unescapeJsString = (s: string): string =>
  s.replace(/\\(['"\\])/g, '$1').replace(UNESCAPE_IFRAME_RE, '/').replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

function encodePackerToken(c: number, a: number): string {
  const rem = c % a;
  return (c < a ? '' : encodePackerToken(Math.floor(c / a), a)) + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
}

/** Pure deterministic unpacker for Dean Edwards `eval(function(p,a,c,k,e,d)...)` packed JS. */
export function unpackDeanEdwards(input: string, maxBlocks = 4): string {
  if (!input || input.indexOf('eval(') === -1 || input.indexOf('.split(') === -1 || !PACKER_HINT_RE.test(input)) return '';
  const src = input.length > MAX_HTML_SCAN_CHARS ? input.slice(0, MAX_HTML_SCAN_CHARS) : input;
  const chunks: string[] = [];
  execAll(src, PACKER_RE, (m) => {
    if (chunks.length >= maxBlocks) return false;
    const payload = unescapeJsString(m[2]), radix = Number(m[3]);
    let count = Number(m[4]);
    const symtab = unescapeJsString(m[6]).split('|');
    if (!(radix >= 2 && radix <= 62) || !(count >= 1 && count <= 8192)) return;
    if (count > symtab.length) count = symtab.length;
    const dict = new Map<string, string>();
    for (let i = 0; i < count; i++) if (symtab[i]) dict.set(encodePackerToken(i, radix), symtab[i]);
    chunks.push(payload.replace(/\b[0-9a-zA-Z]+\b/g, (tok) => dict.get(tok) ?? tok));
  });
  return chunks.join('\n');
}

/** Detect Cloudflare / Turnstile / browser-check challenge pages from raw HTML. */
export function isChallengeHtml(html: string): boolean {
  if (!html || html.length > 200_000) return false;
  const head = html.slice(0, 16_000).toLowerCase();
  return (
    CHALLENGE_TITLE_RE.test(head) ||
    CHALLENGE_BODY_RE.test(head) ||
    (head.indexOf('challenges.cloudflare.com/turnstile') !== -1 && head.indexOf('<video') === -1)
  );
}

/** Extract candidate stream URLs from raw HTML/JS, packed JS, atob(), and nested srcdoc. */
export function extractMediaUrlsFromHtml(html: string, baseUrl: string, depth = 0): string[] {
  if (!html) return [];
  const bounded = html.length > MAX_HTML_SCAN_CHARS ? html.slice(0, MAX_HTML_SCAN_CHARS) : html;
  const unpacked = unpackDeanEdwards(bounded);
  const combined = unpacked ? `${bounded}\n${unpacked}` : bounded;
  const unescaped =
    combined.indexOf('\\') !== -1 || combined.indexOf('&amp;') !== -1
      ? combined.replace(UNESCAPE_HTML_JS_RE, (t) => { const c = t.charCodeAt(t.length - 1); return c === 47 || c === 102 || c === 70 ? '/' : '&'; })
      : combined;

  const rawUrls = new Set<string>();
  const add = (u: string): void => {
    let clean = u.trim();
    if (clean.indexOf('\\/') !== -1) clean = clean.replace(/\\\//g, '/');
    if (clean.indexOf('&amp;') !== -1) clean = clean.replace(/&amp;/gi, '&');
    if (clean && /^https?:\/\//i.test(clean)) rawUrls.add(clean);
  };

  execAll(unescaped, MEDIA_RE, (m) => add(m[0]));
  if (unescaped.indexOf('%3') !== -1) execAll(unescaped, ENCODED_MEDIA_RE, (m) => { try { add(decodeURIComponent(m[0])); } catch {} });
  if (unescaped.indexOf('<video') !== -1 || unescaped.indexOf('<source') !== -1) execAll(unescaped, VIDEO_SRC_RE, (m) => add(resolveUrl(m[1], baseUrl)));
  if (unescaped.indexOf('.m3u8') !== -1 || unescaped.indexOf('.mpd') !== -1) execAll(unescaped, REL_STREAM_RE, (m) => add(resolveUrl(m[1], baseUrl)));
  if (unescaped.indexOf('":') !== -1 || unescaped.indexOf("':") !== -1) execAll(unescaped, PLAYER_URL_FIELD_RE, (m) => { if (PLAYER_URL_HINT_RE.test(m[1])) add(m[1]); });
  if (unescaped.indexOf('atob(') !== -1) {
    let n = 0;
    execAll(unescaped, ATOB_RE, (m) => {
      if (++n > 16) return false;
      try { const d = decodeBase64Utf8(m[1]).trim(); if (ATOB_URL_RE.test(d)) add(d); } catch {}
    });
  }
  if (depth < MAX_SRCDOC_DEPTH && bounded.indexOf('srcdoc') !== -1) {
    const innerDocs: string[] = [];
    execAll(bounded, SRCDOC_RE, (m) => {
      innerDocs.push(m[1].replace(SRCDOC_ENTITY_RE, (e) => SRCDOC_ENTITIES[e.toLowerCase()] ?? e));
      if (innerDocs.length >= 3) return false;
    });
    for (const inner of innerDocs) for (const u of extractMediaUrlsFromHtml(inner, baseUrl, depth + 1)) add(u);
  }
  return [...rawUrls];
}

/** Extract non-ad/non-captcha embedded player iframe URLs from HTML or packed JS. */
export function extractIframeUrlsFromHtml(
  html: string,
  baseUrl: string,
  opts: { adblock?: boolean; blocked?: (host: string) => boolean; limit?: number } = {}
): string[] {
  if (!html) return [];
  const bounded = html.length > MAX_HTML_SCAN_CHARS ? html.slice(0, MAX_HTML_SCAN_CHARS) : html;
  const limit = opts.limit ?? 3;
  const unpacked = unpackDeanEdwards(bounded);
  const rawScan = unpacked ? `${bounded}\n${unpacked}` : bounded;
  const scan = rawScan.indexOf('\\') !== -1 ? rawScan.replace(UNESCAPE_IFRAME_RE, '/') : rawScan;
  const out: string[] = [];
  const seen = new Set<string>([baseUrl]);
  const consider = (raw: string): void => {
    if (out.length >= limit) return;
    const cleaned = raw.trim().replace(/&amp;/gi, '&');
    if (!cleaned || SKIP_IFRAME_RE.test(cleaned)) return;
    const abs = resolveUrl(cleaned, baseUrl);
    if (!/^https?:\/\//i.test(abs) || seen.has(abs) || SKIP_IFRAME_RE.test(abs)) return;
    try {
      const host = new URL(abs).hostname.toLowerCase();
      if (STATIC_CODE_CDN_RE.test(host) || (opts.adblock !== false && (isBlockedUrl(abs) || opts.blocked?.(host)))) return;
    } catch { return; }
    seen.add(abs);
    out.push(abs);
  };
  execAll(scan, IFRAME_RE, (m) => { consider(m[1]); if (out.length >= limit) return false; });
  if (out.length < limit) execAll(scan, EMBED_JSON_RE, (m) => { consider(m[1]); if (out.length >= limit) return false; });
  return out;
}

export interface StremioStreamItem {
  url: string;
  type: StreamType;
  label: string;
  addonHost: string;
  qualityHeight: number;
  qualityLabel: string;
  headers?: Record<string, string>;
  subtitles?: SiteSubtitle[];
  meta?: StreamMetaTags;
}

const SIZE_RE = /\b(\d+(?:\.\d{1,2})?)\s*(GB|GiB|MB|MiB)\b/i;
const CACHED_RE = /(?:⚡|\[(?:RD|TB|AD|PM|ED|DL|OC)\+\]|\b(?:instant|cached)\b)/i;
const SEEDERS_RE = /(?:(?:👤|🌱)\s*:?\s*(\d+)|\b(?:seeders|seeds|s:)\s*:?\s*(\d+)\b|\b(\d{1,7})\s+(?:seeders|seeds)\b)/i;
const HDR_DV_RE = /\b(?:dv|dovi|dolby[\s._-]*vision)\b/i;
const HDR_10P_RE = /\bhdr10\+/i;
const HDR_ANY_RE = /\b(?:hdr10|hdr)\b/i;
const CODEC_HEVC_RE = /\b(?:hevc|x265|h\.?265)\b/i;
const CODEC_AV1_RE = /\bav1\b/i;
const CODEC_AVC_RE = /\b(?:x264|h\.?264|avc)\b/i;
const AUD_ATMOS_RE = /\batmos\b/i;
const AUD_TRUEHD_RE = /\btruehd\b/i;
const AUD_DTSHD_RE = /\bdts[\s._-]*hd|\bdts[\s._-]*x\b/i;
const AUD_DTS_RE = /\bdts\b/i;
const AUD_EAC3_RE = /\b(?:e-?ac-?3|ddp|dolby[\s._-]*digital[\s._-]*plus)\b|\bdd\+(?![a-z0-9])/i;
const AUD_AC3_RE = /\b(?:ac-?3|dd5\.1|dolby[\s._-]*digital)\b/i;
const AUD_AAC_RE = /\baac\b/i;
const CH_71_RE = /\b7\.1\b/;
const CH_51_RE = /\b5\.1\b/;
const CH_20_RE = /\b2\.0\b/;
const SRC_REMUX_RE = /\bremux\b/i;
const SRC_BLURAY_RE = /\b(?:blu-?ray|bdrip|brrip)\b/i;
const SRC_WEBDL_RE = /\bweb-?dl\b/i;
const SRC_WEBRIP_RE = /\bwebrip\b/i;
const SRC_HDTV_RE = /\bhdtv\b/i;
const LANG_DUAL_RE = /\bdual[\s._-]*audio\b/i;
const LANG_MULTI_RE = /\bmulti\b/i;
const LANG_PAIRS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:hindi|hin)\b/i, 'HI'],
  [/\b(?:english|eng)\b/i, 'EN'],
  [/\b(?:japanese|jpn)\b/i, 'JA'],
  [/\b(?:spanish|esp|latino)\b/i, 'ES'],
  [/\b(?:french|fre|vfq|vff)\b/i, 'FR'],
  [/\b(?:german|ger|deu)\b/i, 'DE'],
  [/\b(?:korean|kor)\b/i, 'KO'],
  [/\b(?:arabic|ara)\b/i, 'AR'],
  [/\b(?:tamil|tam)\b/i, 'TA'],
  [/\b(?:telugu|tel)\b/i, 'TE']
];

/** Parse rich release metadata (HDR/DV, codec, audio, size, Debrid cache, languages) from stream labels. */
export function parseStreamMetaTags(text: string): StreamMetaTags {
  const s = String(text ?? '');
  const meta: StreamMetaTags = {};
  if (!s) return meta;
  if (HDR_DV_RE.test(s)) meta.hdr = 'DV';
  else if (HDR_10P_RE.test(s)) meta.hdr = 'HDR10+';
  else if (HDR_ANY_RE.test(s)) meta.hdr = 'HDR';

  if (CODEC_HEVC_RE.test(s)) meta.codec = 'HEVC';
  else if (CODEC_AV1_RE.test(s)) meta.codec = 'AV1';
  else if (CODEC_AVC_RE.test(s)) meta.codec = 'AVC';

  if (AUD_ATMOS_RE.test(s)) meta.audio = 'Atmos';
  else if (AUD_TRUEHD_RE.test(s)) meta.audio = 'TrueHD';
  else if (AUD_DTSHD_RE.test(s)) meta.audio = 'DTS-HD';
  else if (AUD_DTS_RE.test(s)) meta.audio = 'DTS';
  else if (AUD_EAC3_RE.test(s)) meta.audio = 'EAC3';
  else if (AUD_AC3_RE.test(s)) meta.audio = 'AC3';
  else if (AUD_AAC_RE.test(s)) meta.audio = 'AAC';

  if (CH_71_RE.test(s)) meta.channels = '7.1';
  else if (CH_51_RE.test(s)) meta.channels = '5.1';
  else if (CH_20_RE.test(s)) meta.channels = '2.0';

  if (SRC_REMUX_RE.test(s)) meta.source = 'REMUX';
  else if (SRC_BLURAY_RE.test(s)) meta.source = 'BluRay';
  else if (SRC_WEBDL_RE.test(s)) meta.source = 'WEB-DL';
  else if (SRC_WEBRIP_RE.test(s)) meta.source = 'WEBRip';
  else if (SRC_HDTV_RE.test(s)) meta.source = 'HDTV';

  const sm = SIZE_RE.exec(s);
  if (sm) {
    const val = parseFloat(sm[1]);
    const unit = sm[2].toUpperCase();
    if (Number.isFinite(val) && val > 0) {
      const isGb = unit.charCodeAt(0) === 71;
      meta.sizeBytes = Math.round(val * (isGb ? 1024 * 1024 * 1024 : 1024 * 1024));
      meta.sizeLabel = `${val % 1 === 0 ? val.toFixed(0) : val.toFixed(1)} ${isGb ? 'GB' : 'MB'}`;
    }
  }
  if (CACHED_RE.test(s)) meta.cached = true;

  const langs: string[] = [];
  if (LANG_DUAL_RE.test(s)) langs.push('Dual');
  if (LANG_MULTI_RE.test(s)) langs.push('Multi');
  for (let i = 0; i < LANG_PAIRS.length && langs.length < 4; i++) {
    if (LANG_PAIRS[i][0].test(s)) langs.push(LANG_PAIRS[i][1]);
  }
  if (langs.length) meta.languages = langs;
  return meta;
}

/** Pure-JS parity implementation of Rust `parseStreamMetaNative` (includes resolution, seeders, composite score). */
export function parseStreamMeta(name: string, title: string, url?: string): StreamMetaNative {
  const combined = url ? `${name} ${title} ${url}` : `${name} ${title}`;
  const tags = parseStreamMetaTags(combined);
  const height = inferHeightFromAddonText(combined);
  const resolution = height >= 2160 ? '4K' : height > 0 ? `${height}p` : undefined;
  const seedMatch = SEEDERS_RE.exec(combined);
  const seedRaw = seedMatch ? Number(seedMatch[1] || seedMatch[2] || seedMatch[3]) : NaN;
  const seeders = Number.isFinite(seedRaw) ? seedRaw : undefined;
  const cached = Boolean(tags.cached);

  let score = height === 2160 ? 400 : height === 1440 ? 300 : height === 1080 ? 220 : height === 720 ? 120 : height === 480 ? 60 : height === 360 ? 30 : 0;
  if (cached) score += 250;
  if (tags.hdr === 'DV') score += 60;
  else if (tags.hdr === 'HDR10+') score += 50;
  else if (tags.hdr === 'HDR') score += 40;
  if (tags.source === 'REMUX') score += 80;
  else if (tags.source === 'BluRay') score += 60;
  else if (tags.source === 'WEB-DL') score += 50;
  else if (tags.source === 'WEBRip') score += 35;
  else if (tags.source === 'HDTV') score += 20;
  if (tags.audio === 'Atmos') score += 45;
  else if (tags.audio === 'TrueHD') score += 40;
  else if (tags.audio === 'DTS-HD') score += 35;
  else if (tags.audio === 'DTS') score += 25;
  else if (tags.audio === 'EAC3') score += 20;
  else if (tags.audio === 'AC3') score += 12;
  else if (tags.audio === 'AAC') score += 8;
  if (tags.codec === 'AV1') score += 20;
  else if (tags.codec === 'HEVC') score += 18;
  else if (tags.codec === 'AVC') score += 10;
  if (seeders !== undefined) score += Math.min(seeders, 200) * 0.25;

  return {
    ...(resolution ? { resolution } : {}),
    height,
    ...(tags.hdr ? { hdr: tags.hdr } : {}),
    ...(tags.audio ? { audio: tags.audio } : {}),
    ...(tags.codec ? { codec: tags.codec } : {}),
    ...(tags.source ? { source: tags.source } : {}),
    cached,
    ...(tags.sizeBytes !== undefined ? { sizeBytes: tags.sizeBytes } : {}),
    ...(seeders !== undefined ? { seeders } : {}),
    languages: tags.languages ? tags.languages.slice() : [],
    score
  };
}

const H_2160_RE = /\b(?:2160p|4k|uhd)\b/i;
const H_1440_RE = /\b(?:1440p|2k|qhd)\b/i;
const H_1080_RE = /\b(?:1080p|fhd|full\s*hd)\b/i;
const H_720_RE = /\b(?:720p|hd)\b/i;
const H_480_RE = /\b(?:480p|sd)\b/i;
const H_360_RE = /\b360p\b/i;

function inferHeightFromAddonText(text: string): number {
  if (H_2160_RE.test(text)) return 2160;
  if (H_1440_RE.test(text)) return 1440;
  if (H_1080_RE.test(text)) return 1080;
  if (H_720_RE.test(text)) return 720;
  if (H_480_RE.test(text)) return 480;
  return H_360_RE.test(text) ? 360 : 0;
}

/** Parse a Stremio stream addon response (`{ streams: [...] }`) into direct HTTP(S) candidates. */
export function parseStremioStreamList(raw: unknown, addonHost: string): StremioStreamItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return [];
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const desc = typeof item.title === 'string' ? item.title.trim() : typeof item.description === 'string' ? item.description.trim() : '';
    const label = [name, desc.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;
    const qualityHeight = inferHeightFromAddonText(`${name} ${desc} ${url}`);
    const qualityLabel = qualityHeight >= 2160 ? '4K' : qualityHeight > 0 ? `${qualityHeight}p` : 'Auto';

    const reqHdrs = (item.behaviorHints as { proxyHeaders?: { request?: unknown } } | undefined)?.proxyHeaders?.request;
    let headers: Record<string, string> | undefined;
    if (reqHdrs && typeof reqHdrs === 'object' && !Array.isArray(reqHdrs)) {
      const cleanHdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(reqHdrs as Record<string, unknown>)) {
        const key = k.trim().toLowerCase();
        if (!key || !HEADER_KEY_RE.test(key) || FORBIDDEN_ADDON_HEADERS.has(key) || typeof v !== 'string') continue;
        const val = v.trim();
        if (val && !HEADER_BAD_VAL_RE.test(val)) cleanHdrs[key] = val;
      }
      if (Object.keys(cleanHdrs).length) headers = cleanHdrs;
    }

    let subtitles: SiteSubtitle[] | undefined;
    if (Array.isArray(item.subtitles)) {
      const subs: SiteSubtitle[] = [];
      for (const s of item.subtitles) {
        if (!s || typeof s !== 'object') continue;
        const sr = s as { url?: unknown; lang?: unknown };
        const subUrl = typeof sr.url === 'string' ? sr.url.trim() : '';
        if (!/^https?:\/\//i.test(subUrl)) continue;
        const subLang = typeof sr.lang === 'string' && sr.lang.trim() ? sr.lang.trim() : undefined;
        subs.push({ url: subUrl, label: subLang ?? 'Sub', ...(subLang ? { lang: subLang } : {}) });
      }
      if (subs.length) subtitles = subs.slice(0, 20);
    }

    const detected = detectStreamType(url);
    const meta = parseStreamMetaTags(`${name} ${desc} ${url}`);
    out.push({ url, type: detected === 'unknown' ? 'hls' : detected, label, addonHost, qualityHeight, qualityLabel, headers, subtitles, meta });
  }
  return out.sort((a, b) => b.qualityHeight - a.qualityHeight).slice(0, 24);
}

/** Count Stremio addon entries that carry a P2P torrent infoHash without a direct HTTP(S) URL. */
export function countStremioTorrentOnlyStreams(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return 0;
  let count = 0;
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const hash = typeof item.infoHash === 'string' ? item.infoHash.trim() : '';
    if (!/^https?:\/\//i.test(url) && /^[a-f0-9]{32,64}$/i.test(hash)) count += 1;
  }
  return count;
}
