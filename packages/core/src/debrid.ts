/** Debrid provider metadata, API key sanitization, home row config, Auto-Play scoring & cloud matching (ES2017 / Chrome 63 safe). */

import { parseStreamMetaTags } from './extract';
import { inferHeightFromText, parseHeightValue, parseSizeLabelBytes, stripDiacriticsLower } from './format';
import type {
  AutoPlayProfile,
  DebridCloudItem,
  DebridProvider,
  DebridSettings,
  HomeRowConfig,
  NavTabConfig,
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
  { id: 'kids', label: 'Kids & Family', enabled: true },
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

export const CANONICAL_NAV_TABS: readonly NavTabConfig[] = [
  { id: 'home', label: 'Home', hash: '/home', enabled: true },
  { id: 'movies', label: 'Movies', hash: '/movies', enabled: true },
  { id: 'tvshows', label: 'TV Shows', hash: '/tvshows', enabled: true },
  { id: 'sports', label: 'Sports', hash: '/sports', enabled: true },
  { id: 'anime', label: 'Anime', hash: '/anime', enabled: true },
  { id: 'kids', label: 'Kids', hash: '/kids', enabled: true },
  { id: 'iptv', label: 'IPTV', hash: '/iptv', enabled: true }
];

const CANONICAL_NAV_TAB_MAP: Map<string, NavTabConfig> = new Map<string, NavTabConfig>();
for (let i = 0; i < CANONICAL_NAV_TABS.length; i++) {
  CANONICAL_NAV_TAB_MAP.set(CANONICAL_NAV_TABS[i].id, CANONICAL_NAV_TABS[i]);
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

const MASK_BULLETS = '\u2022\u2022\u2022\u2022';
const BYTES_PER_GB = 1024 * 1024 * 1024;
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

const DEBRID_SOURCE_RE = /\b(?:debrid|real[\s_-]?debrid|torbox|alldebrid|premiumize|rd|tb|ad|pm)\b/i;
const DEBRID_LABEL_RE = /\[(?:rd|tb|ad|pm|ed|dl|oc)\+?\]|\b(?:real[\s_-]?debrid|torbox|alldebrid|premiumize|debrid)\b/i;
const DEBRID_URL_RE = /\/api\/debrid\b|(?:^|\/\/|[\w-]+\.)(?:real-debrid\.com|torbox\.app|alldebrid\.(?:com|fr)|premiumize\.me|debrid-link\.(?:com|fr))\b|\bdebrid\b/i;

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

const AUDIO_LANG_MAP: Record<string, string> = Object.assign(Object.create(null), TEXT_LANG_TOKEN_MAP, {
  en: 'EN', hi: 'HI', ja: 'JA', jap: 'JA', es: 'ES', fr: 'FR', de: 'DE',
  ko: 'KO', ar: 'AR', ta: 'TA', te: 'TE', it: 'IT', pt: 'PT', ru: 'RU',
  zh: 'ZH', pl: 'PL', tr: 'TR', nl: 'NL', ml: 'ML', bn: 'BN'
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

/** Canonical default sidebar/mobile navigation tab order and visibility. */
export function defaultNavTabs(): NavTabConfig[] {
  const out: NavTabConfig[] = [];
  for (let i = 0; i < CANONICAL_NAV_TABS.length; i++) {
    const tab = CANONICAL_NAV_TABS[i];
    out.push({ id: tab.id, label: tab.label, hash: tab.hash, enabled: tab.enabled });
  }
  return out;
}

/** Normalize persisted nav tabs: preserve user order/enabled flags, append missing canonical tabs after predecessor, guarantee at least 1 enabled tab. */
export function normalizeNavTabs(tabs?: NavTabConfig[]): NavTabConfig[] {
  if (!Array.isArray(tabs) || tabs.length === 0) return defaultNavTabs();
  const seen = new Set<string>();
  const out: NavTabConfig[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const item = tabs[i];
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const canonical = CANONICAL_NAV_TAB_MAP.get(id);
    if (!canonical || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: canonical.id,
      label: canonical.label,
      hash: canonical.hash,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : canonical.enabled
    });
  }
  for (let i = 0; i < CANONICAL_NAV_TABS.length; i++) {
    const tab = CANONICAL_NAV_TABS[i];
    if (seen.has(tab.id)) continue;
    let insertAt = out.length;
    if (i === 0) {
      insertAt = 0;
    } else {
      const prevId = CANONICAL_NAV_TABS[i - 1].id;
      for (let j = 0; j < out.length; j++) {
        if (out[j].id === prevId) { insertAt = j + 1; break; }
      }
    }
    out.splice(insertAt, 0, { id: tab.id, label: tab.label, hash: tab.hash, enabled: tab.enabled });
    seen.add(tab.id);
  }
  let anyEnabled = false;
  for (let i = 0; i < out.length; i++) {
    if (out[i].enabled) { anyEnabled = true; break; }
  }
  if (!anyEnabled) {
    for (let i = 0; i < out.length; i++) {
      if (out[i].id === 'home') { out[i].enabled = true; anyEnabled = true; break; }
    }
    if (!anyEnabled && out.length > 0) out[0].enabled = true;
  }
  return out;
}

/** Resolve the configured start tab hash to an enabled nav tab hash, falling back to first enabled tab or '/home'. */
export function normalizeStartTab(tab?: string, tabs?: NavTabConfig[]): string {
  const list = normalizeNavTabs(tabs);
  const raw = typeof tab === 'string' ? tab.trim().toLowerCase() : '';
  const want = raw ? (raw.charAt(0) === '/' ? raw : `/${raw}`) : '';
  if (want) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].enabled && list[i].hash === want) return list[i].hash;
    }
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].enabled && list[i].hash === '/home') return '/home';
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].enabled) return list[i].hash;
  }
  return '/home';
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

function isDebridStream(stream: ScoreStreamInput): boolean {
  if (typeof stream.source === 'string' && DEBRID_SOURCE_RE.test(stream.source)) return true;
  if (typeof stream.label === 'string' && DEBRID_LABEL_RE.test(stream.label)) return true;
  if (typeof stream.url === 'string' && DEBRID_URL_RE.test(stream.url)) return true;
  return false;
}

function normalizeLangCode(raw: string): string {
  const norm = stripDiacriticsLower(raw).trim();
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
    const tokens = stripDiacriticsLower(labelText).split(NON_ALNUM_RE);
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
  const explicitHeight = parseHeightValue(s.qualityHeight) || parseHeightValue(s.quality);
  const hasExplicitHeight = explicitHeight > 0;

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

  const height = explicitHeight || inferHeightFromText(combined);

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

function tokenizeNormalized(norm: string): string[] {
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

interface EpisodePair {
  season: number;
  episode: number;
}

interface ParsedEpisodes {
  pairs: EpisodePair[];
  seasons: Set<number>;
  episodes: Set<number>;
  hasExplicitEpisode: boolean;
}

function addEpisode(pairs: EpisodePair[], seasons: Set<number>, episodes: Set<number>, s: number, e: number): void {
  pairs.push({ season: s, episode: e });
  seasons.add(s);
  episodes.add(e);
}

function collectEpisodeRe(low: string, re: RegExp, pairs: EpisodePair[], seasons: Set<number>, episodes: Set<number>): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(low)) !== null) {
    const s = parseInt(m[1], 10), e = parseInt(m[2], 10);
    if (Number.isFinite(s) && Number.isFinite(e)) addEpisode(pairs, seasons, episodes, s, e);
  }
}

function parseItemEpisodes(normName: string): ParsedEpisodes {
  const pairs: EpisodePair[] = [];
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  const low = normName.indexOf('_') !== -1 ? normName.replace(/_/g, ' ') : normName;
  let hasWordEpisode = false;

  let m: RegExpExecArray | null;

  if (low.indexOf('s') !== -1 && low.indexOf('e') !== -1) {
    SXXEXX_RE.lastIndex = 0;
    while ((m = SXXEXX_RE.exec(low)) !== null) {
      const s = parseInt(m[1], 10), e1 = parseInt(m[2], 10);
      if (Number.isFinite(s) && Number.isFinite(e1)) {
        addEpisode(pairs, seasons, episodes, s, e1);
        const e2 = parseInt(m[3] || m[4] || '', 10);
        if (Number.isFinite(e2) && e2 > e1 && e2 - e1 <= 12) {
          for (let ep = e1 + 1; ep <= e2; ep++) addEpisode(pairs, seasons, episodes, s, ep);
        }
      }
    }
  }

  if (low.indexOf('x') !== -1) collectEpisodeRe(low, NUM_X_NUM_RE, pairs, seasons, episodes);
  if (low.indexOf('season') !== -1) collectEpisodeRe(low, SEASON_EP_RE, pairs, seasons, episodes);

  if (low.indexOf('s') !== -1) {
    SEASON_ONLY_RE.lastIndex = 0;
    while ((m = SEASON_ONLY_RE.exec(low)) !== null) {
      const s = parseInt(m[1] || m[2], 10);
      if (Number.isFinite(s)) seasons.add(s);
    }
  }

  if (pairs.length === 0) {
    if (low.indexOf('ep') !== -1) {
      EP_WORD_RE.lastIndex = 0;
      while ((m = EP_WORD_RE.exec(low)) !== null) {
        const e = parseInt(m[1], 10);
        if (Number.isFinite(e)) {
          episodes.add(e);
          hasWordEpisode = true;
        }
      }
    }
    if (low.indexOf('e') !== -1) {
      EP_SHORT_RE.lastIndex = 0;
      while ((m = EP_SHORT_RE.exec(low)) !== null) {
        const e = parseInt(m[1], 10);
        if (Number.isFinite(e)) episodes.add(e);
      }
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
  const rawTitleTokens = tokenizeNormalized(stripDiacriticsLower(typeof title === 'string' ? title : ''));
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

    const itemLow = stripDiacriticsLower(item.name);
    const itemTokens = tokenizeNormalized(itemLow);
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

    const epInfo = parseItemEpisodes(itemLow);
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

    const height = inferHeightFromText(item.name);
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

/** Resolve effective max resolution ceiling from profile & player settings (0 = unlimited / 4K). */
export function effectiveMaxQuality(profileMax?: number, userMax?: number): number {
  const pm = typeof profileMax === 'number' && Number.isFinite(profileMax) && profileMax > 0 ? profileMax : 0;
  const um = typeof userMax === 'number' && Number.isFinite(userMax) && userMax > 0 ? userMax : 0;
  if (pm > 0 && um > 0) return Math.min(pm, um);
  return pm || um || 0;
}

/** Canonical discrete resolution tier (`4K=6 > 1440p=5 > 1080p=4 > 720p=3 > 480p=2 > 360p=1 > Auto/0=0`). */
export function qualityTierOf(height?: number): number {
  const h = Number(height) || 0;
  if (h >= 2100) return 6;
  if (h >= 1400) return 5;
  if (h >= 1000) return 4;
  if (h >= 700) return 3;
  if (h >= 480) return 2;
  if (h > 0) return 1;
  return 0;
}

export function isAutoPlayProfileViolation(
  meta: StreamMetaTags | undefined,
  profile: AutoPlayProfile | undefined,
  height = 0
): boolean {
  if (!profile) return false;
  const maxRes = effectiveMaxQuality(profile.maxResolution);
  if (maxRes > 0 && height > maxRes) return true;
  if (profile.avoidDolbyVision && meta?.hdr === 'DV') return true;
  const maxGb = typeof profile.maxSizeGb === 'number' && Number.isFinite(profile.maxSizeGb) && profile.maxSizeGb > 0 ? profile.maxSizeGb : 0;
  if (maxGb > 0 && typeof meta?.sizeBytes === 'number' && meta.sizeBytes / BYTES_PER_GB > maxGb) return true;
  return false;
}

export interface RaceScoreInput {
  height?: number;
  bandwidth?: number;
  probeMs?: number;
  manifestVerified?: boolean;
  directPlay?: boolean;
  winRate?: number;
  cached?: boolean;
  isDebrid?: boolean;
  isAddon?: boolean;
  has4kHint?: boolean;
  verified4kHost?: boolean;
  hdr?: string;
  profileScore?: number;
  violation?: boolean;
}

/**
 * Strictly tier-dominant stream candidate score:
 * `4K (600k) > 1440p (500k) > 1080p (400k) > 720p (300k) > 480p (200k) > 360p (100k) > Auto/0 (50k)`.
 * Intra-tier tie-breakers are clamped to `[-40_000, +40_000]` so lower resolutions can NEVER outrank higher ones.
 */
export function scoreRaceCandidate(input: RaceScoreInput): number {
  const h = Number(input.height) || 0;
  const tier = qualityTierOf(h);
  const tierBase = tier > 0 ? tier * 100_000 : 50_000;
  let bonus = 0;
  if (tier === 0 && input.has4kHint) bonus += 15_000;
  if (input.manifestVerified) bonus += 6_000;
  if (input.cached) bonus += 8_000;
  if (input.isDebrid) bonus += 5_000;
  if (input.isAddon) bonus += 1_500;
  if (input.verified4kHost) bonus += 2_000;
  if (input.directPlay) bonus += 1_200;
  if (input.hdr === 'DV' || input.hdr === 'HDR10+' || input.hdr === 'HDR') bonus += 1_200;
  if (typeof input.bandwidth === 'number' && Number.isFinite(input.bandwidth) && input.bandwidth > 0) {
    bonus += Math.min(4_000, Math.round(input.bandwidth / 10_000));
  }
  if (typeof input.probeMs === 'number' && Number.isFinite(input.probeMs) && input.probeMs > 0) {
    bonus += Math.max(-2_500, Math.min(3_500, Math.round(3_500 - input.probeMs * 0.7)));
  }
  if (typeof input.winRate === 'number' && Number.isFinite(input.winRate)) {
    bonus += Math.round((Math.max(0, Math.min(1, input.winRate)) - 0.5) * 1_600);
  }
  if (typeof input.profileScore === 'number' && Number.isFinite(input.profileScore)) {
    bonus += Math.max(-8_000, Math.min(8_000, Math.round(input.profileScore * 12)));
  }
  const clamped = Math.max(-40_000, Math.min(40_000, bonus));
  const violationPenalty = input.violation ? -700_000 : 0;
  return tierBase + clamped + violationPenalty;
}

export function compareStreamCandidates(
  a: { qualityHeight?: number; height?: number; bandwidth?: number; ttfbMs?: number; probeMs?: number; manifestVerified?: boolean; direct?: boolean; directPlay?: boolean; source?: string; meta?: StreamMetaTags; label?: string; url?: string },
  b: { qualityHeight?: number; height?: number; bandwidth?: number; ttfbMs?: number; probeMs?: number; manifestVerified?: boolean; direct?: boolean; directPlay?: boolean; source?: string; meta?: StreamMetaTags; label?: string; url?: string },
  profile?: AutoPlayProfile
): number {
  const toScore = (x: typeof a): number => {
    const h = Number(x.qualityHeight ?? x.height ?? 0) || 0;
    const isDebrid = Boolean(x.source === 'debrid' || isDebridStream({ url: x.url, label: x.label, source: x.source, meta: x.meta }));
    const prof = profile ? scoreStreamForProfile({ url: x.url, label: x.label, qualityHeight: h, source: x.source, meta: x.meta }, profile) : 0;
    return scoreRaceCandidate({
      height: h,
      bandwidth: x.bandwidth,
      probeMs: x.probeMs ?? x.ttfbMs,
      manifestVerified: x.manifestVerified,
      directPlay: x.directPlay ?? x.direct,
      cached: Boolean(x.meta?.cached),
      isDebrid,
      isAddon: x.source === 'addon',
      hdr: x.meta?.hdr,
      profileScore: prof,
      violation: isAutoPlayProfileViolation(x.meta, profile, h)
    });
  };
  return toScore(b) - toScore(a);
}
