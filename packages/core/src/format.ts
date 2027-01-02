/** Shared cross-platform formatting, metadata, SemVer & safety helpers (ES2017 / Chrome 63 safe). */

import type { DebridProvider, MdbBatchEntry, MdbRatingItem, MdbRatings, StreamMetaNative, StreamMetaTags } from './types';

export const LOCAL_MEDIA_MIME_BY_EXT: ReadonlyArray<readonly [string, string]> = [
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mkv', 'video/x-matroska'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.avi', 'video/x-msvideo'],
  ['.ts', 'video/mp2t'],
  ['.m2ts', 'video/mp2t'],
  ['.mpg', 'video/mpeg'],
  ['.mpeg', 'video/mpeg'],
  ['.flv', 'video/x-flv'],
  ['.wmv', 'video/x-ms-wmv']
];

export const LOCAL_MEDIA_EXTS: ReadonlyArray<string> = LOCAL_MEDIA_MIME_BY_EXT.map((e) => e[0]);

const H_2160_RE = /\b(?:2160p|4k|uhd)\b/i;
const H_2160_WXH_RE = /\b(?:2160p|4k|uhd|3840x2160)\b/i;
const H_1440_RE = /\b(?:1440p|2k|qhd)\b/i;
const H_1440_WXH_RE = /\b(?:1440p|2k|qhd|2560x1440)\b/i;
const H_1080_RE = /\b(?:1080p|fhd|full\s*hd)\b/i;
const H_1080_WXH_RE = /\b(?:1080p|fhd|full\s*hd|1920x1080)\b/i;
const H_720_HD_RE = /\b(?:720p|hd)\b/i;
const H_720_HD_WXH_RE = /\b(?:720p|hd|1280x720)\b/i;
const H_720_STRICT_WXH_RE = /\b(?:720p|1280x720)\b/i;
const H_480_RE = /\b(?:480p|sd)\b/i;
const H_360_RE = /\b360p\b/i;
const H_2160_LOOSE_RE = /\b(?:2160p?|4k\s*uhd|4k\s*hdr|2160p\s*hdr|ultra\s*hd|uhd\s*tv|4k|uhd|3840x2160|4096x2160|3840x1600)\b/i;
const H_1440_LOOSE_RE = /\b(?:1440p?|2k|qhd|2560x1440)\b/i;
const H_1080_LOOSE_RE = /\b(?:1080p?|fhd|full\s*hd|1920x1080)\b/i;
const WXH_LOOSE_RE = /\b(\d{3,4})\s*[xX]\s*(\d{3,4})\b/;
const BARE_HEIGHT_RE = /^\s*(\d{3,4})p?\s*$/i;
const BARE_4K_RE = /^\s*(?:4k|uhd)\s*$/i;
const SIZE_LABEL_RE = /\b(\d+(?:\.\d{1,2})?)\s*(gb|gib|mb|mib)\b/i;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const LATIN_MARKS_RE = /[\u0300-\u036f]/g;
const HTML_ENTITY_RE = /&(?:quot|#39|apos|lt|gt|amp);/gi;
const HTML_ENTITIES: Record<string, string> = {
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&'
};
const BYTE_UNITS: readonly string[] = ['B', 'KB', 'MB', 'GB', 'TB'];

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  realdebrid: 'Real-Debrid',
  torbox: 'TorBox',
  alldebrid: 'AllDebrid',
  premiumize: 'Premiumize'
};

export function debridProviderName(id: DebridProvider | string): string {
  return PROVIDER_DISPLAY_NAMES[id] || String(id || '');
}

export function formatQualityLabel(height: number): string {
  return height >= 2160 ? '4K' : height > 0 ? `${height}p` : 'Auto';
}

export function normalizeVideoHeight(width: number, height: number): number {
  const w = typeof width === 'number' && isFinite(width) && width > 0 ? width : 0;
  const h = typeof height === 'number' && isFinite(height) && height > 0 ? height : 0;
  if (w >= 3800 || h >= 2100) return 2160;
  if (w >= 2500 || h >= 1400) return 1440;
  if (w >= 1900 || h >= 1060) return 1080;
  if (w >= 1260 || h >= 700) return 720;
  if (h >= 460) return 480;
  return h > 0 ? h : 0;
}

export function formatSizeLabel(bytes?: number): string | undefined {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return undefined;
  const gb = bytes / BYTES_PER_GB;
  if (gb >= 1) return `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb % 1 === 0 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

export function formatBytes(bytes?: number, empty = ''): string {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return empty;
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < BYTE_UNITS.length - 1) {
    n /= 1024;
    i += 1;
  }
  if (i === 0) return `${Math.round(n)} B`;
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${BYTE_UNITS[i]}`;
}

export function parseSizeLabelBytes(label: string): number | undefined {
  const m = SIZE_LABEL_RE.exec(label);
  if (!m) return undefined;
  const val = parseFloat(m[1]);
  if (!isFinite(val) || val <= 0) return undefined;
  const first = m[2].charCodeAt(0);
  const isGb = first === 103 || first === 71;
  return Math.round(val * (isGb ? BYTES_PER_GB : 1024 * 1024));
}

export function inferHeightFromText(
  text: string,
  opts?: { includeWxH?: boolean; includeBareHd?: boolean; replaceUnderscore?: boolean }
): number {
  if (!text) return 0;
  const includeWxH = !opts || opts.includeWxH !== false;
  const includeBareHd = !opts || opts.includeBareHd !== false;
  const replaceUnderscore = !opts || opts.replaceUnderscore !== false;
  const clean = replaceUnderscore && text.indexOf('_') !== -1 ? text.replace(/_/g, ' ') : text;
  if ((includeWxH ? H_2160_WXH_RE : H_2160_RE).test(clean)) return 2160;
  if ((includeWxH ? H_1440_WXH_RE : H_1440_RE).test(clean)) return 1440;
  if ((includeWxH ? H_1080_WXH_RE : H_1080_RE).test(clean)) return 1080;
  if ((includeBareHd ? (includeWxH ? H_720_HD_WXH_RE : H_720_HD_RE) : H_720_STRICT_WXH_RE).test(clean)) return 720;
  if (H_480_RE.test(clean)) return 480;
  return H_360_RE.test(clean) ? 360 : 0;
}

export function inferHeightFromTextLoose(text: string): number {
  if (!text) return 0;
  const clean = text.indexOf('_') !== -1 ? text.replace(/_/g, ' ') : text;
  if (H_2160_LOOSE_RE.test(clean)) return 2160;
  const wxh = WXH_LOOSE_RE.exec(clean);
  if (wxh) {
    const norm = normalizeVideoHeight(parseInt(wxh[1], 10), parseInt(wxh[2], 10));
    if (norm >= 1600) return 2160;
    if (norm >= 1440) return 1440;
    if (norm >= 1080) return 1080;
    if (norm >= 720) return 720;
  }
  if (H_1440_LOOSE_RE.test(clean)) return 1440;
  if (H_1080_LOOSE_RE.test(clean)) return 1080;
  if (H_720_HD_WXH_RE.test(clean)) return 720;
  if (H_480_RE.test(clean)) return 480;
  return H_360_RE.test(clean) ? 360 : 0;
}

export function stripQueryHash(s: string): string {
  const q = s.indexOf('?');
  const h = s.indexOf('#');
  const cut = q === -1 ? h : h === -1 ? q : q < h ? q : h;
  return cut === -1 ? s : s.slice(0, cut);
}

export function parseHeightValue(raw?: number | string): number {
  if (typeof raw === 'number' && isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    if (BARE_4K_RE.test(raw)) return 2160;
    const bare = BARE_HEIGHT_RE.exec(raw);
    if (bare) {
      const h = parseInt(bare[1], 10);
      if (isFinite(h) && h > 0) return h;
    }
  }
  return 0;
}

export function stripDiacriticsLower(text: string): string {
  if (!text) return '';
  const cleaned = NON_ASCII_RE.test(text) ? text.normalize('NFD').replace(LATIN_MARKS_RE, '') : text;
  return cleaned.toLowerCase();
}

export function decodeHtmlEntities(s: string): string {
  return s.indexOf('&') === -1 ? s : s.replace(HTML_ENTITY_RE, (e) => HTML_ENTITIES[e.toLowerCase()] || e);
}

/** SemVer 2.0.0 comparison (1 = a newer, -1 = a older, 0 = equal; release beats pre-release). */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } | null => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const dash = clean.indexOf('-');
    const corePart = dash >= 0 ? clean.slice(0, dash) : clean;
    const prePart = dash >= 0 ? clean.slice(dash + 1) : '';
    const rawParts = corePart.split('.');
    const nums: number[] = [];
    for (let i = 0; i < rawParts.length; i++) {
      const n = parseInt(rawParts[i], 10);
      if (!isFinite(n)) return null;
      nums.push(n);
    }
    if (nums.length < 1) return null;
    while (nums.length < 3) nums.push(0);
    const plus = prePart.indexOf('+');
    return { nums: nums.slice(0, 3), pre: plus >= 0 ? prePart.slice(0, plus) : prePart };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function coerceNativeStreamMeta(n: StreamMetaNative): StreamMetaTags {
  const tags: StreamMetaTags = {};
  if (n.hdr === 'DV' || n.hdr === 'HDR10+' || n.hdr === 'HDR') tags.hdr = n.hdr;
  if (n.codec === 'HEVC' || n.codec === 'AV1' || n.codec === 'AVC') tags.codec = n.codec;
  if (
    n.audio === 'Atmos' || n.audio === 'TrueHD' || n.audio === 'DTS-HD' ||
    n.audio === 'DTS' || n.audio === 'EAC3' || n.audio === 'AC3' || n.audio === 'AAC'
  ) {
    tags.audio = n.audio;
  }
  if (
    n.source === 'REMUX' || n.source === 'BluRay' || n.source === 'WEB-DL' ||
    n.source === 'WEBRip' || n.source === 'HDTV'
  ) {
    tags.source = n.source;
  }
  if (n.sizeBytes && n.sizeBytes > 0) {
    tags.sizeBytes = n.sizeBytes;
    tags.sizeLabel = formatSizeLabel(n.sizeBytes);
  }
  if (n.cached) tags.cached = true;
  if (Array.isArray(n.languages) && n.languages.length) tags.languages = n.languages.slice(0, 4);
  return tags;
}

const MDB_LABEL_MAP: Record<string, { label: string; field: keyof Omit<MdbRatings, 'items'>; pct?: boolean; outOf10?: boolean; outOf5?: boolean }> = {
  imdb: { label: 'IMDb', field: 'imdb', outOf10: true },
  tmdb: { label: 'TMDB', field: 'tmdb', pct: true },
  tomatoes: { label: 'RT', field: 'rt', pct: true },
  tomatoesaudience: { label: 'Popcorn', field: 'popcorn', pct: true },
  popcorn: { label: 'Popcorn', field: 'popcorn', pct: true },
  metacritic: { label: 'Metacritic', field: 'metacritic' },
  trakt: { label: 'Trakt', field: 'trakt', pct: true },
  letterboxd: { label: 'Letterboxd', field: 'letterboxd', outOf5: true },
  myanimelist: { label: 'MAL', field: 'mal', outOf10: true },
  mal: { label: 'MAL', field: 'mal', outOf10: true }
};

const IMDB_ID_RE = /^tt\d{5,10}$/i;
const RT_URL_RE = /^https?:\/\/(?:www\.)?rottentomatoes\.com\/[^\s"<>]+$/i;

function normalizeRtUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.charAt(0) === '/' ? `https://www.rottentomatoes.com${trimmed}` : trimmed;
  if (!RT_URL_RE.test(candidate)) return undefined;
  return candidate.replace(/^http:\/\//i, 'https://');
}

export function parseMdbRatings(raw: unknown): MdbRatings | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const list = obj.ratings;
  if (!Array.isArray(list)) return null;
  const items: MdbRatingItem[] = [];
  const out: MdbRatings = { items };
  const idsObj = obj.ids && typeof obj.ids === 'object' ? (obj.ids as Record<string, unknown>) : null;
  const imdbRaw = String(obj.imdbid ?? obj.imdb_id ?? idsObj?.imdb ?? '').trim();
  if (IMDB_ID_RE.test(imdbRaw)) out.imdbUrl = `https://www.imdb.com/title/${imdbRaw}/`;
  const topRtUrl = normalizeRtUrl(obj.tomatoes_url ?? obj.rt_url ?? idsObj?.tomatoes);
  if (topRtUrl) out.rtUrl = topRtUrl;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const src = String(r.source ?? '').toLowerCase();
    if (src === 'tomatoes' && !out.rtUrl) {
      const u = normalizeRtUrl(r.url);
      if (u) out.rtUrl = u;
    }
    const val = r.value;
    const score = Number(r.score ?? 0) || 0;
    const hasVal = val !== null && val !== undefined && val !== '';
    if (!src || ((!hasVal || val === 0) && score <= 0)) continue;
    const spec = MDB_LABEL_MAP[src];
    if (spec) {
      let formatted = '';
      if (spec.pct) {
        formatted = score > 0 ? `${Math.round(score)}%` : hasVal ? `${val}%` : '';
      } else if (spec.field === 'metacritic') {
        formatted = score > 0 ? `${Math.round(score)}` : hasVal ? String(val) : '';
      } else if (hasVal) {
        formatted = String(val);
      } else if (score > 0) {
        formatted = spec.outOf5 ? (score / 20).toFixed(1) : spec.outOf10 ? (score / 10).toFixed(1) : String(score);
      }
      out[spec.field] = formatted;
      items.push({ source: spec.label, score: score || (Number(val) || 0), value: formatted });
    } else {
      items.push({ source: src, score, ...(val !== null && val !== undefined ? { value: String(val) } : {}) });
    }
  }
  return items.length ? out : null;
}

/** Parse MDBList POST /imdb/any/ batch response (array or id-keyed object) into `{ [imdbId]: { imdb?, rt?, rtUrl? } }`. */
export function parseMdbBatchResponse(raw: unknown): Record<string, MdbBatchEntry> {
  const out: Record<string, MdbBatchEntry> = {};
  if (!raw || typeof raw !== 'object') return out;
  const applyOne = (fallbackId: string, item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const idsObj = obj.ids && typeof obj.ids === 'object' ? (obj.ids as Record<string, unknown>) : null;
    const imdbId = String(obj.imdb_id ?? obj.imdbid ?? idsObj?.imdb ?? fallbackId ?? '').trim();
    if (!IMDB_ID_RE.test(imdbId)) return;
    const parsed = parseMdbRatings(obj);
    const entry: MdbBatchEntry = {};
    if (parsed?.imdb) entry.imdb = parsed.imdb;
    if (parsed?.rt) entry.rt = parsed.rt;
    if (parsed?.rtUrl) entry.rtUrl = parsed.rtUrl;
    if (!entry.imdb && (typeof obj.imdb_rating === 'number' || typeof obj.imdb_rating === 'string')) {
      const n = Number(obj.imdb_rating);
      if (Number.isFinite(n) && n > 0) entry.imdb = String(obj.imdb_rating);
    }
    if (!entry.rtUrl) {
      const u = normalizeRtUrl(obj.tomatoes_url ?? obj.rt_url ?? idsObj?.tomatoes);
      if (u) entry.rtUrl = u;
    }
    out[imdbId] = entry;
  };
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) applyOne('', raw[i]);
  } else {
    const keys = Object.keys(raw as Record<string, unknown>);
    for (let i = 0; i < keys.length; i++) applyOne(keys[i], (raw as Record<string, unknown>)[keys[i]]);
  }
  return out;
}
