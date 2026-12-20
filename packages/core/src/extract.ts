import { isBlockedUrl, isTrailerOrPromoLabel, isTrailerOrPromoUrl } from './adblock';
import { decodeHtmlEntities, formatQualityLabel, formatSizeLabel, inferHeightFromText, inferHeightFromTextLoose, parseSizeLabelBytes } from './format';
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
const CHALLENGE_TITLE_RE = /<title[^>]*>[^<]*(?:just a moment|attention required|verify you are human|checking your browser|ddos-guard)/i;
const CHALLENGE_BODY_RE = /(?:id|class)=["'][^"']*(?:cf-challenge|challenge-form|cf-browser-verification)/i;
const FORBIDDEN_ADDON_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
const HEADER_KEY_RE = /^[a-z0-9-]+$/i;
const HEADER_BAD_VAL_RE = /[\r\n\0]/;
const HTTP_URL_RE = /^https?:\/\//i;
const INFOHASH_RE = /^(?:[a-f0-9]{32,64}|[a-z2-7]{32})$/i;
const MAGNET_BTIH_RE = /^magnet:\?[^#]*\bxt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})\b/i;
const ESC_SLASH_RE = /\\\//g;
const HTML_AMP_RE = /&amp;/gi;
const JS_ESC_QUOTE_RE = /\\(['"\\])/g;
const JS_ESC_HEX_RE = /\\x([0-9a-fA-F]{2})/g;
const PACKER_TOKEN_RE = /\b[0-9a-zA-Z]+\b/g;
const VIDEO_TAG_HINT_RE = /<(?:video|source)\b/i;
const REL_STREAM_HINT_RE = /\.(?:m3u8|mpd)\b/i;
const SRCDOC_HINT_RE = /\bsrcdoc\s*=/i;
const HAS_OWN = Object.prototype.hasOwnProperty;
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
  const g = (typeof global !== 'undefined' ? global : typeof self !== 'undefined' ? self : {}) as {
    Buffer?: { from(s: string, enc: string): { toString(enc: string): string } };
  };
  return g.Buffer ? g.Buffer.from(pad, 'base64').toString('utf8') : '';
}

const unescapeJsString = (s: string): string =>
  s.indexOf('\\') === -1
    ? s
    : s.replace(JS_ESC_QUOTE_RE, '$1').replace(UNESCAPE_IFRAME_RE, '/').replace(JS_ESC_HEX_RE, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

function encodePackerToken(c: number, a: number): string {
  const rem = c % a;
  return (c < a ? '' : encodePackerToken(Math.floor(c / a), a)) + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
}

let lastPackerIn = '';
let lastPackerMax = 0;
let lastPackerOut = '';

/** Pure deterministic unpacker for Dean Edwards `eval(function(p,a,c,k,e,d)...)` packed JS. */
export function unpackDeanEdwards(input: string, maxBlocks = 4): string {
  if (!input || input.indexOf('eval(') === -1 || input.indexOf('.split(') === -1 || !PACKER_HINT_RE.test(input)) return '';
  if (input === lastPackerIn && maxBlocks === lastPackerMax) return lastPackerOut;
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
    chunks.push(payload.replace(PACKER_TOKEN_RE, (tok) => dict.get(tok) ?? tok));
  });
  const out = chunks.join('\n');
  if (input.length <= 524_288) {
    lastPackerIn = input;
    lastPackerMax = maxBlocks;
    lastPackerOut = out;
  }
  return out;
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
    if (clean.indexOf('\\/') !== -1) clean = clean.replace(ESC_SLASH_RE, '/');
    if (clean.indexOf('&amp;') !== -1) clean = clean.replace(HTML_AMP_RE, '&');
    if (clean && HTTP_URL_RE.test(clean) && !isTrailerOrPromoUrl(clean)) rawUrls.add(clean);
  };

  execAll(unescaped, MEDIA_RE, (m) => add(m[0]));
  if (unescaped.indexOf('%3') !== -1) execAll(unescaped, ENCODED_MEDIA_RE, (m) => { try { add(decodeURIComponent(m[0])); } catch {} });
  if (unescaped.indexOf('<') !== -1 && VIDEO_TAG_HINT_RE.test(unescaped)) execAll(unescaped, VIDEO_SRC_RE, (m) => add(resolveUrl(m[1], baseUrl)));
  if (REL_STREAM_HINT_RE.test(unescaped)) execAll(unescaped, REL_STREAM_RE, (m) => add(resolveUrl(m[1], baseUrl)));
  if (unescaped.indexOf('":') !== -1 || unescaped.indexOf("':") !== -1) execAll(unescaped, PLAYER_URL_FIELD_RE, (m) => { if (PLAYER_URL_HINT_RE.test(m[1])) add(m[1]); });
  if (unescaped.indexOf('atob(') !== -1) {
    let n = 0;
    execAll(unescaped, ATOB_RE, (m) => {
      if (++n > 16) return false;
      try { const d = decodeBase64Utf8(m[1]).trim(); if (ATOB_URL_RE.test(d)) add(d); } catch {}
    });
  }
  if (depth < MAX_SRCDOC_DEPTH && SRCDOC_HINT_RE.test(bounded)) {
    const innerDocs: string[] = [];
    execAll(bounded, SRCDOC_RE, (m) => {
      innerDocs.push(decodeHtmlEntities(m[1]));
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
    const cleaned = raw.trim().replace(HTML_AMP_RE, '&');
    if (!cleaned || SKIP_IFRAME_RE.test(cleaned)) return;
    const abs = resolveUrl(cleaned, baseUrl);
    if (!HTTP_URL_RE.test(abs) || seen.has(abs) || SKIP_IFRAME_RE.test(abs)) return;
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
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  sources?: string[];
}

const CACHED_RE = /(?:⚡|\[(?:rd|tb|ad|pm|ed|dl|oc)\+\]|\b(?:instant|cached)\b)/;
const SEEDERS_RE = /(?:(?:👤|🌱)\s*:?\s*(\d+)|\b(?:seeders|seeds|s:)\s*:?\s*(\d+)\b|\b(\d{1,7})\s+(?:seeders|seeds)\b)/i;
const HDR_DV_RE = /\b(?:dv|dovi|dolby[\s._-]*vision)\b/;
const HDR_10P_RE = /\bhdr10(?:\+|[\s._-]*plus\b)/;
const HDR_ANY_RE = /\b(?:hdr10|hdr)\b/;
const CODEC_HEVC_RE = /\b(?:hevc|x265|h\.?265)\b/;
const CODEC_AV1_RE = /\bav1\b/;
const CODEC_AVC_RE = /\b(?:x264|h\.?264|avc)\b/;
const AUD_ATMOS_RE = /\batmos\b/;
const AUD_TRUEHD_RE = /\btruehd\b/;
const AUD_DTSHD_RE = /\bdts[\s._-]*hd|\bdts[\s._-]*x\b/;
const AUD_DTS_RE = /\bdts\b/;
const AUD_EAC3_RE = /\b(?:e-?ac-?3|ddp(?:(?=\d\.\d)|\b)|dolby[\s._-]*digital[\s._-]*plus\b)|\bdd\+(?![a-z])/;
const AUD_AC3_RE = /\b(?:ac-?3|dd5\.1|dd2\.0|dolby[\s._-]*digital)\b/;
const AUD_AAC_RE = /\baac\b/;
const CH_71_RE = /(?:^|[^0-9])7\.1(?![0-9]|\s*(?:gb|gib|mb|mib)\b)/;
const CH_51_RE = /(?:^|[^0-9])5\.1(?![0-9]|\s*(?:gb|gib|mb|mib)\b)/;
const CH_20_RE = /(?:^|[^0-9])2\.0(?![0-9]|\s*(?:gb|gib|mb|mib)\b)/;
const SRC_REMUX_RE = /\bremux\b/;
const SRC_BLURAY_RE = /\b(?:blu-?ray|bdrip|brrip)\b/;
const SRC_WEBDL_RE = /\bweb-?dl\b/;
const SRC_WEBRIP_RE = /\bwebrip\b/;
const SRC_HDTV_RE = /\bhdtv\b/;
const LANG_DUAL_RE = /\bdual[\s._-]*audio\b/;
const LANG_MULTI_RE = /\bmulti\b/;
const LANG_ALL_RE = /\b(hindi|hin|english|eng|japanese|jpn|spanish|esp|latino|french|fre|vfq|vff|german|ger|deu|korean|kor|arabic|ara|tamil|tam|telugu|tel)\b/g;
const LANG_CODES: readonly string[] = ['HI', 'EN', 'JA', 'ES', 'FR', 'DE', 'KO', 'AR', 'TA', 'TE'];
const LANG_BIT_MAP: Record<string, number> = Object.assign(Object.create(null), {
  hindi: 0, hin: 0,
  english: 1, eng: 1,
  japanese: 2, jpn: 2,
  spanish: 3, esp: 3, latino: 3,
  french: 4, fre: 4, vfq: 4, vff: 4,
  german: 5, ger: 5, deu: 5,
  korean: 6, kor: 6,
  arabic: 7, ara: 7,
  tamil: 8, tam: 8,
  telugu: 9, tel: 9
});

/** Parse rich release metadata (HDR/DV, codec, audio, size, Debrid cache, languages) from stream labels. */
export function parseStreamMetaTags(text: string): StreamMetaTags {
  const raw = String(text ?? '');
  const meta: StreamMetaTags = {};
  if (!raw) return meta;
  const low = raw.toLowerCase();

  const hasDolby = low.indexOf('dolby') !== -1;
  if ((low.indexOf('dv') !== -1 || low.indexOf('dovi') !== -1 || hasDolby) && HDR_DV_RE.test(low)) meta.hdr = 'DV';
  else if (low.indexOf('hdr') !== -1) {
    if (HDR_10P_RE.test(low)) meta.hdr = 'HDR10+';
    else if (HDR_ANY_RE.test(low)) meta.hdr = 'HDR';
  }

  if (CODEC_HEVC_RE.test(low)) meta.codec = 'HEVC';
  else if (low.indexOf('av1') !== -1 && CODEC_AV1_RE.test(low)) meta.codec = 'AV1';
  else if (CODEC_AVC_RE.test(low)) meta.codec = 'AVC';

  if (low.indexOf('atmos') !== -1 && AUD_ATMOS_RE.test(low)) meta.audio = 'Atmos';
  else if (low.indexOf('truehd') !== -1 && AUD_TRUEHD_RE.test(low)) meta.audio = 'TrueHD';
  else if (low.indexOf('dts') !== -1) {
    if (AUD_DTSHD_RE.test(low)) meta.audio = 'DTS-HD';
    else if (AUD_DTS_RE.test(low)) meta.audio = 'DTS';
  } else if (AUD_EAC3_RE.test(low)) meta.audio = 'EAC3';
  else if (AUD_AC3_RE.test(low)) meta.audio = 'AC3';
  else if (low.indexOf('aac') !== -1 && AUD_AAC_RE.test(low)) meta.audio = 'AAC';

  if (low.indexOf('.1') !== -1) {
    if (CH_71_RE.test(low)) meta.channels = '7.1';
    else if (CH_51_RE.test(low)) meta.channels = '5.1';
  }
  if (!meta.channels && low.indexOf('.0') !== -1 && CH_20_RE.test(low)) meta.channels = '2.0';

  if (low.indexOf('remux') !== -1 && SRC_REMUX_RE.test(low)) meta.source = 'REMUX';
  else if (SRC_BLURAY_RE.test(low)) meta.source = 'BluRay';
  else if (low.indexOf('web') !== -1) {
    if (SRC_WEBDL_RE.test(low)) meta.source = 'WEB-DL';
    else if (SRC_WEBRIP_RE.test(low)) meta.source = 'WEBRip';
  } else if (low.indexOf('hdtv') !== -1 && SRC_HDTV_RE.test(low)) meta.source = 'HDTV';

  if (low.indexOf('b') !== -1) {
    const bytes = parseSizeLabelBytes(low);
    if (bytes !== undefined) {
      meta.sizeBytes = bytes;
      meta.sizeLabel = formatSizeLabel(bytes);
    }
  }
  if (
    (low.indexOf('⚡') !== -1 || low.indexOf('+]') !== -1 || low.indexOf('instant') !== -1 || low.indexOf('cached') !== -1) &&
    CACHED_RE.test(low)
  ) {
    meta.cached = true;
  }

  const langs: string[] = [];
  if (low.indexOf('dual') !== -1 && LANG_DUAL_RE.test(low)) langs.push('Dual');
  if (low.indexOf('multi') !== -1 && LANG_MULTI_RE.test(low)) langs.push('Multi');
  LANG_ALL_RE.lastIndex = 0;
  let langMask = 0;
  let lm: RegExpExecArray | null;
  while ((lm = LANG_ALL_RE.exec(low)) !== null) {
    langMask |= 1 << LANG_BIT_MAP[lm[1]];
  }
  if (langMask !== 0) {
    for (let i = 0; i < LANG_CODES.length && langs.length < 4; i++) {
      if ((langMask & (1 << i)) !== 0) langs.push(LANG_CODES[i]);
    }
  }
  if (langs.length) meta.languages = langs;
  return meta;
}

/** Pure-JS parity implementation of Rust `parseStreamMetaNative` (includes resolution, seeders, composite score). */
export function parseStreamMeta(name: string, title: string, url?: string): StreamMetaNative {
  const combined = url ? `${name} ${title} ${url}` : `${name} ${title}`;
  const tags = parseStreamMetaTags(combined);
  const height = inferHeightFromText(combined, { includeWxH: false, replaceUnderscore: false });
  const rawRes = formatQualityLabel(height);
  const resolution = height > 0 ? rawRes : undefined;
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

/** Parse a Stremio stream addon response (`{ streams: [...] }`) into direct HTTP(S) (and optional P2P infoHash) candidates. */
export function parseStremioStreamList(
  raw: unknown,
  addonHost: string,
  opts?: { includeInfoHash?: boolean; titleHint?: string }
): StremioStreamItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return [];
  const includeInfoHash = Boolean(opts?.includeInfoHash);
  const titleHint = opts?.titleHint;
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    const isHttp = HTTP_URL_RE.test(rawUrl);
    let url = rawUrl;
    let infoHash: string | undefined;
    let fileIdx: number | undefined;
    const bhRaw = item.behaviorHints as { filename?: unknown; proxyHeaders?: { request?: unknown } } | undefined;
    let filename: string | undefined = typeof bhRaw?.filename === 'string' && bhRaw.filename.trim() ? bhRaw.filename.trim().slice(0, 260) : undefined;
    let sources: string[] | undefined;

    if (!isHttp) {
      if (!includeInfoHash) continue;
      const directHash = typeof item.infoHash === 'string' ? item.infoHash.trim() : '';
      const magnetMatch = !directHash && rawUrl ? MAGNET_BTIH_RE.exec(rawUrl) : null;
      const candidateHash = directHash || (magnetMatch ? magnetMatch[1] : '');
      if (!candidateHash || !INFOHASH_RE.test(candidateHash)) continue;
      infoHash = candidateHash.toLowerCase();
      if (typeof item.fileIdx === 'number' && Number.isInteger(item.fileIdx) && item.fileIdx >= 0) {
        fileIdx = item.fileIdx;
      }
      if (Array.isArray(item.sources)) {
        const cleanSrc = item.sources
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 240)
          .slice(0, 12);
        if (cleanSrc.length) sources = cleanSrc;
      }
      url = `magnet:?xt=urn:btih:${infoHash}`;
    }

    const dedupeKey = infoHash ? `ih:${infoHash}:${fileIdx ?? ''}` : url;
    if (seen.has(dedupeKey)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const desc = typeof item.title === 'string' ? item.title.trim() : typeof item.description === 'string' ? item.description.trim() : '';
    if ((!infoHash && isTrailerOrPromoUrl(url, titleHint)) || isTrailerOrPromoLabel(name, titleHint) || isTrailerOrPromoLabel(desc, titleHint) || (filename && isTrailerOrPromoLabel(filename, titleHint))) {
      continue;
    }
    seen.add(dedupeKey);
    const nlIdx = desc.indexOf('\n');
    const firstDesc = nlIdx >= 0 ? desc.slice(0, nlIdx) : desc;
    const label = (name && firstDesc ? `${name} · ${firstDesc}` : name || firstDesc).slice(0, 96) || addonHost;
    const combined = `${name} ${desc} ${filename ?? ''} ${url}`;
    const qualityHeight = inferHeightFromTextLoose(combined) || inferHeightFromText(combined, { includeWxH: false, replaceUnderscore: false });
    const qualityLabel = formatQualityLabel(qualityHeight);

    const reqHdrs = bhRaw?.proxyHeaders?.request;
    let headers: Record<string, string> | undefined;
    if (reqHdrs && typeof reqHdrs === 'object' && !Array.isArray(reqHdrs)) {
      const hdrObj = reqHdrs as Record<string, unknown>;
      const cleanHdrs: Record<string, string> = {};
      let hasHdr = false;
      for (const k in hdrObj) {
        if (!HAS_OWN.call(hdrObj, k)) continue;
        const v = hdrObj[k];
        const key = k.trim().toLowerCase();
        if (!key || !HEADER_KEY_RE.test(key) || FORBIDDEN_ADDON_HEADERS.has(key) || typeof v !== 'string') continue;
        const val = v.trim();
        if (val && !HEADER_BAD_VAL_RE.test(val)) {
          cleanHdrs[key] = val;
          hasHdr = true;
        }
      }
      if (hasHdr) headers = cleanHdrs;
    }

    let subtitles: SiteSubtitle[] | undefined;
    if (Array.isArray(item.subtitles)) {
      const subs: SiteSubtitle[] = [];
      for (const s of item.subtitles) {
        if (!s || typeof s !== 'object') continue;
        const sr = s as { url?: unknown; lang?: unknown };
        const subUrl = typeof sr.url === 'string' ? sr.url.trim() : '';
        if (!HTTP_URL_RE.test(subUrl)) continue;
        const subLang = typeof sr.lang === 'string' && sr.lang.trim() ? sr.lang.trim() : undefined;
        subs.push({ url: subUrl, label: subLang ?? 'Sub', ...(subLang ? { lang: subLang } : {}) });
        if (subs.length >= 20) break;
      }
      if (subs.length) subtitles = subs;
    }

    const detected = infoHash ? detectStreamType(filename ?? '') : detectStreamType(url);
    const meta = parseStreamMetaTags(combined);
    out.push({
      url,
      type: detected === 'unknown' ? (infoHash ? 'mp4' : 'hls') : detected,
      label,
      addonHost,
      qualityHeight,
      qualityLabel,
      headers,
      subtitles,
      meta,
      ...(infoHash ? { infoHash } : {}),
      ...(fileIdx !== undefined ? { fileIdx } : {}),
      ...(filename ? { filename } : {}),
      ...(sources ? { sources } : {})
    });
  }
  const limit = includeInfoHash ? 48 : 32;
  return out
    .sort((a, b) => {
      const aH = a.qualityHeight || 0;
      const bH = b.qualityHeight || 0;
      const aTier = aH >= 2100 ? 6 : aH >= 1400 ? 5 : aH >= 1000 ? 4 : aH >= 700 ? 3 : aH >= 480 ? 2 : aH > 0 ? 1 : 0;
      const bTier = bH >= 2100 ? 6 : bH >= 1400 ? 5 : bH >= 1000 ? 4 : bH >= 700 ? 3 : bH >= 480 ? 2 : bH > 0 ? 1 : 0;
      if (bTier !== aTier) return bTier - aTier;
      const aCached = a.meta?.cached ? 1 : 0;
      const bCached = b.meta?.cached ? 1 : 0;
      if (bCached !== aCached) return bCached - aCached;
      return (Number(b.meta?.sizeBytes ?? 0) || 0) - (Number(a.meta?.sizeBytes ?? 0) || 0);
    })
    .slice(0, limit);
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
    if (!HTTP_URL_RE.test(url) && INFOHASH_RE.test(hash)) count += 1;
  }
  return count;
}
