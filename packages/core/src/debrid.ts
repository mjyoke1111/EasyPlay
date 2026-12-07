/** Debrid provider metadata, API key sanitization, home row config, Auto-Play scoring & cloud matching (ES2017 / Chrome 63 safe). */

import { parseStreamMetaTags } from './extract';
import type {
  AutoPlayProfile,
  DebridCloudItem,
  DebridProvider,
  DebridSettings,
  HomeRowConfig,
  StreamMetaTags
} from './types';

export interface DebridProviderInfo {
  readonly id: DebridProvider;
  readonly name: string;
  readonly keyUrl: string;
  readonly summary: string;
}

export interface SanitizedDebridAccount {
  configured: boolean;
  enabled: boolean;
  maskedKey: string;
  label?: string;
}

export interface ScoreStreamInput {
  url?: string;
  label?: string;
  quality?: string;
  qualityHeight?: number;
  source?: string;
  meta?: StreamMetaTags;
}

export const DEBRID_PROVIDERS: readonly DebridProviderInfo[] = [
  {
    id: 'realdebrid',
    name: 'Real-Debrid',
    keyUrl: 'https://real-debrid.com/apitoken',
    summary: 'High-speed instant cache and personal cloud streaming with your Real-Debrid API token.'
  },
  {
    id: 'torbox',
    name: 'TorBox',
    keyUrl: 'https://torbox.app/settings',
    summary: 'Multi-IP friendly Debrid cloud for cached streams, usenet, and personal downloads.'
  },
  {
    id: 'alldebrid',
    name: 'AllDebrid',
    keyUrl: 'https://alldebrid.com/apikeys',
    summary: 'Instant cached streaming and cloud magnet playback with your AllDebrid API key.'
  },
  {
    id: 'premiumize',
    name: 'Premiumize',
    keyUrl: 'https://www.premiumize.me/account',
    summary: 'Personal cloud locker with direct media playback and cached torrent support.'
  }
];

const PROVIDER_IDS: readonly DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];

const CANONICAL_HOME_ROWS: readonly HomeRowConfig[] = [
  { id: 'continue', label: 'Continue Watching', enabled: true },
  { id: 'mylist', label: 'My List', enabled: true },
  { id: 'debrid', label: 'Debrid Cloud', enabled: true },
  { id: 'hubs', label: 'Streaming Hubs', enabled: true },
  { id: 'trending', label: 'Trending & Popular', enabled: true },
  { id: 'genres', label: 'Genres & Curated', enabled: true },
  { id: 'addons', label: 'Catalog Addons & MDBList', enabled: true },
  { id: 'iptv', label: 'Live IPTV & Sports', enabled: true },
  { id: 'local', label: 'Local Media', enabled: true }
];

const CANONICAL_HOME_ROW_MAP: Map<string, HomeRowConfig> = new Map<string, HomeRowConfig>();
for (let i = 0; i < CANONICAL_HOME_ROWS.length; i++) {
  CANONICAL_HOME_ROW_MAP.set(CANONICAL_HOME_ROWS[i].id, CANONICAL_HOME_ROWS[i]);
}

export const DEFAULT_AUTO_PLAY_PROFILE: Readonly<AutoPlayProfile> = Object.freeze({
  enabled: true,
  maxResolution: 2160,
  preferHdr: true,
  avoidDolbyVision: false,
  preferCached: true,
  maxSizeGb: 0,
  preferredAudio: '',
  preferDebrid: true
});

const SIZE_LABEL_RE = /\b(\d+(?:\.\d{1,2})?)\s*(gb|gib|mb|mib)\b/i;

const MASK_BULLETS = '\u2022\u2022\u2022\u2022';
const BYTES_PER_GB = 1024 * 1024 * 1024;

const H_2160_RE = /\b(?:2160p|4k|uhd|3840x2160)\b/i;
const H_1440_RE = /\b(?:1440p|2k|qhd|2560x1440)\b/i;
const H_1080_RE = /\b(?:1080p|fhd|full\s*hd|1920x1080)\b/i;
const H_720_RE = /\b(?:720p|hd|1280x720)\b/i;
const H_480_RE = /\b(?:480p|sd)\b/i;
const H_360_RE = /\b360p\b/i;
const BARE_HEIGHT_RE = /^\s*(\d{3,4})p?\s*$/i;

const DEBRID_SOURCE_RE = /\b(?:debrid|real[\s_-]?debrid|torbox|alldebrid|premiumize|rd|tb|ad|pm)\b/i;
const DEBRID_LABEL_RE = /\[(?:rd|tb|ad|pm|ed|dl|oc)\+?\]|\b(?:real[\s_-]?debrid|torbox|alldebrid|premiumize|debrid)\b/i;
const DEBRID_URL_RE = /\/api\/debrid\b|(?:^|\/\/|[\w-]+\.)(?:real-debrid\.com|torbox\.app|alldebrid\.(?:com|fr)|premiumize\.me|debrid-link\.(?:com|fr))\b|\bdebrid\b/i;

const NON_ASCII_RE = /[^\x00-\x7f]/;
const LATIN_MARKS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^a-z0-9]+/;

const SXXEXX_RE = /\bs(\d{1,2})\s*[._:\s-]?\s*e(\d{1,4})(?:\s*(?:[-–]\s*e?(\d{1,4})|e(\d{1,4})))?\b/gi;
const NUM_X_NUM_RE = /(?:^|[^a-z0-9])(\d{1,2})x(\d{1,4})(?=$|[^a-z0-9])/gi;
const SEASON_EP_RE = /\bseason[\s._-]*(\d{1,2})[\s._:-]*(?:episode|ep\.?)[\s._-]*(\d{1,4})\b/gi;
const SEASON_ONLY_RE = /\b(?:s(\d{1,2})|season[\s._-]*(\d{1,2}))\b/gi;
const EP_WORD_RE = /\b(?:episode|ep\.?)[\s._-]*(\d{1,4})\b/gi;
const EP_SHORT_RE = /\be(\d{1,4})\b/gi;

const YEAR_TOKEN_RE = /^(?:19|20)\d{2}$/;
const S_TOKEN_RE = /^s\d{1,2}(?:e\d{1,4})?$/;
const X_TOKEN_RE = /^\d{1,2}x\d{1,4}$/;
const RELEASE_MARKER_RE = /^(?:2160p|1440p|1080p|720p|480p|360p|4k|uhd|fhd|hdr|hdr10|dv|dovi|hevc|av1|avc|x265|x264|h265|h264|bluray|bdrip|brrip|remux|web|webdl|webrip|hdtv|aac|ac3|eac3|ddp|dts|truehd|atmos|mkv|mp4|avi|mov|m4v|ts|webm|complete|repack|proper|extended|unrated|imax|season|episode|ep|1920x1080|3840x2160|1280x720)$/;

const STOP_WORDS: Record<string, boolean> = Object.assign(Object.create(null), {
  the: true,
  a: true,
  an: true,
  of: true,
  and: true
});

const AUDIO_LANG_MAP: Record<string, string> = Object.assign(Object.create(null), {
  en: 'EN', eng: 'EN', english: 'EN',
  hi: 'HI', hin: 'HI', hindi: 'HI',
  ja: 'JA', jpn: 'JA', jap: 'JA', japanese: 'JA',
  es: 'ES', esp: 'ES', spa: 'ES', spanish: 'ES', espanol: 'ES', latino: 'ES', castilian: 'ES',
  fr: 'FR', fre: 'FR', fra: 'FR', french: 'FR', francais: 'FR', vfq: 'FR', vff: 'FR', vfi: 'FR',
  de: 'DE', ger: 'DE', deu: 'DE', german: 'DE', deutsch: 'DE',
  ko: 'KO', kor: 'KO', korean: 'KO',
  ar: 'AR', ara: 'AR', arabic: 'AR',
  ta: 'TA', tam: 'TA', tamil: 'TA',
  te: 'TE', tel: 'TE', telugu: 'TE',
  it: 'IT', ita: 'IT', italian: 'IT', italiano: 'IT',
  pt: 'PT', por: 'PT', portuguese: 'PT', portugues: 'PT', brazilian: 'PT',
  ru: 'RU', rus: 'RU', russian: 'RU',
  zh: 'ZH', zho: 'ZH', chinese: 'ZH', mandarin: 'ZH', cantonese: 'ZH',
  pl: 'PL', pol: 'PL', polish: 'PL',
  tr: 'TR', tur: 'TR', turkish: 'TR',
  nl: 'NL', nld: 'NL', dut: 'NL', dutch: 'NL',
  ml: 'ML', malayalam: 'ML',
  bn: 'BN', bengali: 'BN', bangla: 'BN',
  dual: 'DUAL',
  multi: 'MULTI'
});

const TEXT_LANG_TOKEN_MAP: Record<string, string> = Object.assign(Object.create(null), {
  eng: 'EN', english: 'EN',
  hin: 'HI', hindi: 'HI',
  jpn: 'JA', japanese: 'JA',
  esp: 'ES', spa: 'ES', spanish: 'ES', espanol: 'ES', latino: 'ES', castilian: 'ES',
  fre: 'FR', fra: 'FR', french: 'FR', francais: 'FR', vfq: 'FR', vff: 'FR', vfi: 'FR',
  ger: 'DE', deu: 'DE', german: 'DE', deutsch: 'DE',
  kor: 'KO', korean: 'KO',
  ara: 'AR', arabic: 'AR',
  tam: 'TA', tamil: 'TA',
  tel: 'TE', telugu: 'TE',
  ita: 'IT', italian: 'IT', italiano: 'IT',
  por: 'PT', portuguese: 'PT', portugues: 'PT', brazilian: 'PT',
  rus: 'RU', russian: 'RU',
  zho: 'ZH', chinese: 'ZH', mandarin: 'ZH', cantonese: 'ZH',
  pol: 'PL', polish: 'PL',
  tur: 'TR', turkish: 'TR',
  nld: 'NL', dut: 'NL', dutch: 'NL',
  malayalam: 'ML',
  bengali: 'BN', bangla: 'BN',
  dual: 'DUAL',
  multi: 'MULTI'
});

/** Mask a Debrid API key for UI display without exposing raw secrets. */
export function maskApiKey(key?: string): string {
  const cleaned = typeof key === 'string' ? key.trim() : '';
  if (!cleaned) return '';
  if (cleaned.length >= 6) return MASK_BULLETS + cleaned.slice(-4);
  return MASK_BULLETS;
}

/** Return safe per-provider Debrid status with masked keys; never includes raw API keys. */
export function sanitizeDebridSettings(raw?: DebridSettings): Record<DebridProvider, SanitizedDebridAccount> {
  const out = {} as Record<DebridProvider, SanitizedDebridAccount>;
  const src = raw && typeof raw === 'object' ? raw : undefined;
  for (let i = 0; i < PROVIDER_IDS.length; i++) {
    const id = PROVIDER_IDS[i];
    const cfg = src ? src[id] : undefined;
    const key = cfg && typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
    const configured = key.length > 0;
    const enabled = Boolean(cfg && cfg.enabled && configured);
    const label = cfg && typeof cfg.label === 'string' ? cfg.label.trim() : '';
    const entry: SanitizedDebridAccount = {
      configured,
      enabled,
      maskedKey: maskApiKey(key)
    };
    if (label) entry.label = label;
    out[id] = entry;
  }
  return out;
}

/** Canonical default Home screen row order and enabled states. */
export function defaultHomeRows(): HomeRowConfig[] {
  const out: HomeRowConfig[] = [];
  for (let i = 0; i < CANONICAL_HOME_ROWS.length; i++) {
    const row = CANONICAL_HOME_ROWS[i];
    out.push({ id: row.id, label: row.label, enabled: row.enabled });
  }
  return out;
}

/** Normalize persisted Home rows: preserve user order/enabled flags, drop invalid/duplicate ids, append missing defaults. */
export function normalizeHomeRows(rows?: HomeRowConfig[]): HomeRowConfig[] {
  if (!Array.isArray(rows) || rows.length === 0) return defaultHomeRows();
  const seen = new Set<string>();
  const out: HomeRowConfig[] = [];
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i];
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const canonical = CANONICAL_HOME_ROW_MAP.get(id);
    if (!canonical || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: canonical.id,
      label: canonical.label,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : canonical.enabled
    });
  }
  for (let i = 0; i < CANONICAL_HOME_ROWS.length; i++) {
    const row = CANONICAL_HOME_ROWS[i];
    if (!seen.has(row.id)) {
      out.push({ id: row.id, label: row.label, enabled: row.enabled });
    }
  }
  return out;
}

/** Default Auto-Play stream ranking profile. */
export function defaultAutoPlayProfile(): AutoPlayProfile {
  return {
    enabled: DEFAULT_AUTO_PLAY_PROFILE.enabled,
    maxResolution: DEFAULT_AUTO_PLAY_PROFILE.maxResolution,
    preferHdr: DEFAULT_AUTO_PLAY_PROFILE.preferHdr,
    avoidDolbyVision: DEFAULT_AUTO_PLAY_PROFILE.avoidDolbyVision,
    preferCached: DEFAULT_AUTO_PLAY_PROFILE.preferCached,
    maxSizeGb: DEFAULT_AUTO_PLAY_PROFILE.maxSizeGb,
    preferredAudio: DEFAULT_AUTO_PLAY_PROFILE.preferredAudio,
    preferDebrid: DEFAULT_AUTO_PLAY_PROFILE.preferDebrid
  };
}

function parseSizeLabelBytes(label: string): number | undefined {
  const m = SIZE_LABEL_RE.exec(label);
  if (!m) return undefined;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const first = m[2].charCodeAt(0);
  const isGb = first === 103 || first === 71;
  return Math.round(val * (isGb ? BYTES_PER_GB : 1024 * 1024));
}

function normalizeAsciiLower(text: string): string {
  if (!text) return '';
  const cleaned = NON_ASCII_RE.test(text) ? text.normalize('NFD').replace(LATIN_MARKS_RE, '') : text;
  return cleaned.toLowerCase();
}

function inferHeight(stream: ScoreStreamInput, combined: string): number {
  if (typeof stream.qualityHeight === 'number' && Number.isFinite(stream.qualityHeight) && stream.qualityHeight > 0) {
    return stream.qualityHeight;
  }
  if (typeof stream.quality === 'string') {
    const bare = BARE_HEIGHT_RE.exec(stream.quality);
    if (bare) {
      const h = parseInt(bare[1], 10);
      if (Number.isFinite(h) && h > 0) return h;
    }
  }
  const clean = combined.indexOf('_') !== -1 ? combined.replace(/_/g, ' ') : combined;
  if (H_2160_RE.test(clean)) return 2160;
  if (H_1440_RE.test(clean)) return 1440;
  if (H_1080_RE.test(clean)) return 1080;
  if (H_720_RE.test(clean)) return 720;
  if (H_480_RE.test(clean)) return 480;
  return H_360_RE.test(clean) ? 360 : 0;
}

function isDebridStream(stream: ScoreStreamInput): boolean {
  if (typeof stream.source === 'string' && DEBRID_SOURCE_RE.test(stream.source)) return true;
  if (typeof stream.label === 'string' && DEBRID_LABEL_RE.test(stream.label)) return true;
  if (typeof stream.url === 'string' && DEBRID_URL_RE.test(stream.url)) return true;
  return false;
}

function normalizeLangCode(raw: string): string {
  const norm = normalizeAsciiLower(raw).trim();
  if (!norm || norm === 'auto' || norm === 'any' || norm === 'all') return '';
  return AUDIO_LANG_MAP[norm] || norm.toUpperCase();
}

function collectStreamLangCodes(languages: string[] | undefined, labelText: string): Set<string> {
  const codes = new Set<string>();
  if (Array.isArray(languages)) {
    for (let i = 0; i < languages.length; i++) {
      const code = normalizeLangCode(languages[i]);
      if (code) codes.add(code);
    }
  }
  if (labelText) {
    const tokens = normalizeAsciiLower(labelText).split(NON_ALNUM_RE);
    for (let i = 0; i < tokens.length; i++) {
      const code = TEXT_LANG_TOKEN_MAP[tokens[i]];
      if (code) codes.add(code);
    }
  }
  return codes;
}

/** Deterministically score a stream candidate against an Auto-Play profile. */
export function scoreStreamForProfile(stream: ScoreStreamInput, profile?: AutoPlayProfile): number {
  const s = stream || {};
  const explicit = s.meta && typeof s.meta === 'object' ? s.meta : undefined;
  const hasExplicitHeight =
    (typeof s.qualityHeight === 'number' && Number.isFinite(s.qualityHeight) && s.qualityHeight > 0) ||
    (typeof s.quality === 'string' && BARE_HEIGHT_RE.test(s.quality));

  let combined = '';
  if (!explicit || !hasExplicitHeight) {
    const parts: string[] = [];
    if (typeof s.label === 'string' && s.label) parts.push(s.label);
    if (typeof s.quality === 'string' && s.quality) parts.push(s.quality);
    if (typeof s.source === 'string' && s.source) parts.push(s.source);
    if (typeof s.url === 'string' && s.url) parts.push(s.url);
    combined = parts.join(' ');
  }

  const parsed: StreamMetaTags = explicit ? {} : (combined ? parseStreamMetaTags(combined) : {});
  const hdr = explicit ? explicit.hdr : parsed.hdr;
  const codec = explicit ? explicit.codec : parsed.codec;
  const audio = explicit ? explicit.audio : parsed.audio;
  const sourceTag = explicit ? explicit.source : parsed.source;
  const cached = explicit ? explicit.cached : parsed.cached;
  let sizeBytes = explicit ? explicit.sizeBytes : parsed.sizeBytes;
  if (sizeBytes === undefined && explicit && typeof explicit.sizeLabel === 'string' && explicit.sizeLabel) {
    sizeBytes = parseSizeLabelBytes(explicit.sizeLabel);
  }
  const languages = explicit && explicit.languages && explicit.languages.length ? explicit.languages : parsed.languages;

  const maxRes = profile && profile.maxResolution != null ? profile.maxResolution : (DEFAULT_AUTO_PLAY_PROFILE.maxResolution as number);
  const preferHdr = profile && profile.preferHdr !== undefined ? profile.preferHdr : Boolean(DEFAULT_AUTO_PLAY_PROFILE.preferHdr);
  const avoidDv = profile && profile.avoidDolbyVision !== undefined ? profile.avoidDolbyVision : Boolean(DEFAULT_AUTO_PLAY_PROFILE.avoidDolbyVision);
  const preferCached = profile && profile.preferCached !== undefined ? profile.preferCached : Boolean(DEFAULT_AUTO_PLAY_PROFILE.preferCached);
  const preferDebrid = profile && profile.preferDebrid !== undefined ? profile.preferDebrid : Boolean(DEFAULT_AUTO_PLAY_PROFILE.preferDebrid);
  const maxSizeGb =
    profile && typeof profile.maxSizeGb === 'number' && Number.isFinite(profile.maxSizeGb) && profile.maxSizeGb > 0
      ? profile.maxSizeGb
      : 0;
  const targetLang = profile && typeof profile.preferredAudio === 'string' ? normalizeLangCode(profile.preferredAudio) : '';

  const height = inferHeight(s, combined);

  let score =
    height >= 2160 ? 400 :
    height >= 1440 ? 300 :
    height >= 1080 ? 220 :
    height >= 720 ? 120 :
    height >= 480 ? 60 :
    height > 0 ? 30 : 0;

  if (height > maxRes) {
    score -= 450 + Math.round((height - maxRes) * 0.2);
  }

  if (avoidDv) {
    if (hdr === 'DV') {
      score -= 600;
    } else if (hdr === 'HDR10+') {
      score += preferHdr ? 120 : 40;
    } else if (hdr === 'HDR') {
      score += preferHdr ? 100 : 40;
    } else {
      score += preferHdr ? 60 : 80;
    }
  } else if (preferHdr) {
    if (hdr === 'DV') score += 70;
    else if (hdr === 'HDR10+') score += 60;
    else if (hdr === 'HDR') score += 50;
  } else {
    score += hdr ? -25 : 25;
  }

  if (preferCached && cached === true) {
    score += 220;
  }

  if (preferDebrid && isDebridStream(s)) {
    score += 180;
  }

  if (maxSizeGb > 0 && typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
    const sizeGb = sizeBytes / BYTES_PER_GB;
    if (sizeGb > maxSizeGb) {
      const excessRatio = (sizeGb - maxSizeGb) / maxSizeGb;
      score -= 350 + Math.min(350, Math.round(excessRatio * 150));
    }
  }

  if (targetLang) {
    const streamLangs = collectStreamLangCodes(languages, typeof s.label === 'string' ? s.label : '');
    if (streamLangs.has(targetLang)) {
      score += 160;
    } else if (targetLang !== 'DUAL' && targetLang !== 'MULTI' && (streamLangs.has('DUAL') || streamLangs.has('MULTI'))) {
      score += 35;
    }
  }

  if (sourceTag === 'REMUX') score += 40;
  else if (sourceTag === 'BluRay') score += 30;
  else if (sourceTag === 'WEB-DL') score += 25;
  else if (sourceTag === 'WEBRip') score += 15;
  else if (sourceTag === 'HDTV') score += 10;

  if (audio === 'Atmos') score += 25;
  else if (audio === 'TrueHD') score += 20;
  else if (audio === 'DTS-HD') score += 18;
  else if (audio === 'DTS') score += 14;
  else if (audio === 'EAC3') score += 12;
  else if (audio === 'AC3') score += 8;
  else if (audio === 'AAC') score += 4;

  if (codec === 'AV1') score += 12;
  else if (codec === 'HEVC') score += 10;
  else if (codec === 'AVC') score += 6;

  return score;
}

function tokenizeAlphaNum(text: string): string[] {
  const norm = normalizeAsciiLower(text);
  if (!norm) return [];
  const raw = norm.split(NON_ALNUM_RE);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i]) out.push(raw[i]);
  }
  return out;
}

function uniqueTokens(tokens: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

interface ParsedEpisodes {
  pairs: Array<{ season: number; episode: number }>;
  seasons: Set<number>;
  episodes: Set<number>;
  hasExplicitEpisode: boolean;
}

function parseItemEpisodes(name: string): ParsedEpisodes {
  const pairs: Array<{ season: number; episode: number }> = [];
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  const low = normalizeAsciiLower(name).replace(/_/g, ' ');
  let hasWordEpisode = false;

  let m: RegExpExecArray | null;

  SXXEXX_RE.lastIndex = 0;
  while ((m = SXXEXX_RE.exec(low)) !== null) {
    const s = parseInt(m[1], 10);
    const e1 = parseInt(m[2], 10);
    const eEndStr = m[3] || m[4];
    if (Number.isFinite(s) && Number.isFinite(e1)) {
      pairs.push({ season: s, episode: e1 });
      seasons.add(s);
      episodes.add(e1);
      if (eEndStr) {
        const e2 = parseInt(eEndStr, 10);
        if (Number.isFinite(e2) && e2 > e1 && e2 - e1 <= 12) {
          for (let ep = e1 + 1; ep <= e2; ep++) {
            pairs.push({ season: s, episode: ep });
            episodes.add(ep);
          }
        }
      }
    }
  }

  NUM_X_NUM_RE.lastIndex = 0;
  while ((m = NUM_X_NUM_RE.exec(low)) !== null) {
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    if (Number.isFinite(s) && Number.isFinite(e)) {
      pairs.push({ season: s, episode: e });
      seasons.add(s);
      episodes.add(e);
    }
  }

  SEASON_EP_RE.lastIndex = 0;
  while ((m = SEASON_EP_RE.exec(low)) !== null) {
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    if (Number.isFinite(s) && Number.isFinite(e)) {
      pairs.push({ season: s, episode: e });
      seasons.add(s);
      episodes.add(e);
    }
  }

  SEASON_ONLY_RE.lastIndex = 0;
  while ((m = SEASON_ONLY_RE.exec(low)) !== null) {
    const s = parseInt(m[1] || m[2], 10);
    if (Number.isFinite(s)) seasons.add(s);
  }

  if (pairs.length === 0) {
    EP_WORD_RE.lastIndex = 0;
    while ((m = EP_WORD_RE.exec(low)) !== null) {
      const e = parseInt(m[1], 10);
      if (Number.isFinite(e)) {
        episodes.add(e);
        hasWordEpisode = true;
      }
    }
    EP_SHORT_RE.lastIndex = 0;
    while ((m = EP_SHORT_RE.exec(low)) !== null) {
      const e = parseInt(m[1], 10);
      if (Number.isFinite(e)) episodes.add(e);
    }
  }

  return {
    pairs,
    seasons,
    episodes,
    hasExplicitEpisode: pairs.length > 0 || hasWordEpisode
  };
}

function hasContiguousSubsequence(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const maxStart = haystack.length - needle.length;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function extractTitlePrefixTokens(itemTokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < itemTokens.length; i++) {
    const t = itemTokens[i];
    if (i > 0 && YEAR_TOKEN_RE.test(t)) break;
    if (S_TOKEN_RE.test(t) || X_TOKEN_RE.test(t) || RELEASE_MARKER_RE.test(t)) break;
    out.push(t);
  }
  return out;
}

/** Match ready Debrid cloud items against a title and optional season/episode, returning highest-scoring matches first. */
export function matchDebridCloudTitle(
  items: DebridCloudItem[],
  title: string,
  season?: number,
  episode?: number
): DebridCloudItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const rawTitleTokens = tokenizeAlphaNum(typeof title === 'string' ? title : '');
  if (rawTitleTokens.length === 0) return [];

  const titleTokens = uniqueTokens(rawTitleTokens);
  const sigFiltered: string[] = [];
  for (let i = 0; i < titleTokens.length; i++) {
    if (!STOP_WORDS[titleTokens[i]]) sigFiltered.push(titleTokens[i]);
  }
  const significantTokens = sigFiltered.length > 0 ? sigFiltered : titleTokens;

  const wantSeason = typeof season === 'number' && Number.isFinite(season) && season > 0 ? Math.floor(season) : undefined;
  const wantEpisode = typeof episode === 'number' && Number.isFinite(episode) && episode > 0 ? Math.floor(episode) : undefined;

  const scored: Array<{ item: DebridCloudItem; score: number; idx: number }> = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.status !== 'ready' || typeof item.name !== 'string' || !item.name.trim()) continue;

    const itemTokens = tokenizeAlphaNum(item.name);
    if (itemTokens.length === 0) continue;
    const itemTokenSet = new Set<string>(itemTokens);

    let matchedSig = 0;
    for (let j = 0; j < significantTokens.length; j++) {
      if (itemTokenSet.has(significantTokens[j])) matchedSig += 1;
    }

    const sigCount = significantTokens.length;
    if (sigCount <= 3) {
      if (matchedSig < sigCount) continue;
    } else if (matchedSig / sigCount < 0.75) {
      continue;
    }

    const epInfo = parseItemEpisodes(item.name);
    let epBonus = 0;

    if (wantSeason !== undefined && wantEpisode !== undefined) {
      let matchedPair = false;
      for (let p = 0; p < epInfo.pairs.length; p++) {
        if (epInfo.pairs[p].season === wantSeason && epInfo.pairs[p].episode === wantEpisode) {
          matchedPair = true;
          break;
        }
      }
      if (!matchedPair) continue;
      epBonus = 300;
    } else if (wantSeason !== undefined) {
      if (!epInfo.seasons.has(wantSeason)) continue;
      epBonus = 200;
    } else if (wantEpisode !== undefined) {
      if (!epInfo.episodes.has(wantEpisode)) continue;
      epBonus = 200;
    } else if (epInfo.hasExplicitEpisode) {
      epBonus = -120;
    }

    let matchedAll = 0;
    for (let j = 0; j < titleTokens.length; j++) {
      if (itemTokenSet.has(titleTokens[j])) matchedAll += 1;
    }

    let score = Math.round((matchedAll / titleTokens.length) * 200) + epBonus;

    if (hasContiguousSubsequence(itemTokens, rawTitleTokens)) {
      score += 100;
      let startsWithTitle = true;
      for (let j = 0; j < rawTitleTokens.length; j++) {
        if (itemTokens[j] !== rawTitleTokens[j]) {
          startsWithTitle = false;
          break;
        }
      }
      if (startsWithTitle) score += 40;
    }

    const prefixTokens = extractTitlePrefixTokens(itemTokens);
    const extraPrefix = Math.max(0, prefixTokens.length - rawTitleTokens.length);
    if (extraPrefix === 0 && prefixTokens.length > 0) {
      score += 80;
    } else if (extraPrefix > 0) {
      score -= Math.min(120, extraPrefix * 25);
    }

    if (typeof item.streamUrl === 'string' && item.streamUrl.trim()) {
      score += 25;
    }

    const height = inferHeight({ label: item.name, url: item.streamUrl }, item.name);
    if (height >= 2160) score += 40;
    else if (height >= 1440) score += 32;
    else if (height >= 1080) score += 25;
    else if (height >= 720) score += 15;
    else if (height >= 480) score += 5;

    if (item.meta && item.meta.cached) {
      score += 10;
    }

    scored.push({ item, score, idx: i });
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

  const result: DebridCloudItem[] = [];
  for (let i = 0; i < scored.length; i++) {
    result.push(scored[i].item);
  }
  return result;
}
