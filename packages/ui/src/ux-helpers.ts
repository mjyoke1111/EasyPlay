import {
  inferHeightFromTextLoose,
  scoreStreamForProfile,
  type AutoPlayProfile,
  type DebridProvider,
  type RaceStreamCandidate
} from '@easyplay/core';
import type { PlayerRequest, RaceRequestPayload, RaceSiteInput } from './api';

export type PickerQualityFilter = 'all' | '4k' | '1080' | '720' | 'hdr' | 'cached';
export type PickerSortMode = 'best' | 'fast' | 'sizeDesc' | 'sizeAsc';

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com'
]);

export function parseYoutubeTrailerId(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (YT_ID_RE.test(trimmed)) return trimmed;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  if (!YT_HOSTS.has(host)) return null;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const seg = u.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
    return YT_ID_RE.test(seg) ? seg : null;
  }
  const v = u.searchParams.get('v') ?? '';
  if (YT_ID_RE.test(v)) return v;
  const parts = u.pathname.replace(/^\/+/, '').split('/');
  if ((parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live') && YT_ID_RE.test(parts[1] ?? '')) {
    return parts[1];
  }
  return null;
}

export function youtubeEmbedUrl(raw?: string | null): string | null {
  const id = parseYoutubeTrailerId(raw);
  return id ? `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&modestbranding=1` : null;
}

export interface ParsedTitleRoute {
  type: string;
  id: string;
  autoplay: boolean;
  resume: boolean;
}

export function parseTitleRoute(route: string): ParsedTitleRoute | null {
  if (!route.startsWith('/title/')) return null;
  const qIdx = route.indexOf('?');
  const cleanPath = qIdx >= 0 ? route.slice(0, qIdx) : route;
  const queryStr = qIdx >= 0 ? route.slice(qIdx + 1) : '';
  const [, , type, id] = cleanPath.split('/');
  if (!type || !id) return null;
  const qs = new URLSearchParams(queryStr);
  const resume = qs.get('resume') === '1' || qs.get('resume') === 'true';
  const autoplay = resume || qs.get('autoplay') === '1' || qs.get('autoplay') === 'true';
  return { type, id, autoplay, resume };
}

export function formatEndsAtClock(
  remainingSec: number,
  speed = 1,
  nowMs = Date.now(),
  timeZone?: string
): string {
  if (!Number.isFinite(remainingSec) || remainingSec <= 1) return '';
  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const endMs = nowMs + (remainingSec / rate) * 1000;
  try {
    const opts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
    if (timeZone) opts.timeZone = timeZone;
    return `Ends at ${new Date(endMs).toLocaleTimeString([], opts)}`;
  } catch {
    const d = new Date(endMs);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `Ends at ${hh}:${mm}`;
  }
}

export function formatTimeLeft(positionSec: number, durationSec: number, done?: boolean): string {
  if (done) return 'Finished';
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '';
  const pos = Number.isFinite(positionSec) && positionSec > 0 ? positionSec : 0;
  const rem = Math.max(0, durationSec - pos);
  if (rem < 60) return '<1m left';
  const mins = Math.round(rem / 60);
  if (mins < 60) return `${mins}m left`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m left` : `${h}h left`;
}

const EPISODE_DATE_FMT = (() => {
  try { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
  catch { return null; }
})();

export function formatEpisodeAirDate(released?: string, nowMs = Date.now()): { label: string; unaired: boolean } {
  if (!released || typeof released !== 'string') return { label: '', unaired: false };
  const trimmed = released.trim();
  if (!trimmed) return { label: '', unaired: false };
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return { label: '', unaired: false };
  const unaired = ts > nowMs;
  try {
    const label = EPISODE_DATE_FMT
      ? EPISODE_DATE_FMT.format(ts)
      : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
    return { label, unaired };
  } catch {
    return { label: trimmed.slice(0, 10), unaired };
  }
}

export function classifyDoubleClickZone(clientX: number, rectLeft: number, rectWidth: number): 'left' | 'center' | 'right' {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return 'center';
  const frac = (clientX - rectLeft) / rectWidth;
  if (frac < 0.3) return 'left';
  if (frac > 0.7) return 'right';
  return 'center';
}

export function buildNextEpisodeRacePayload(opts: {
  sites: RaceSiteInput[];
  title: string;
  year?: string;
  imdb?: string;
  tmdb?: string;
  season: number;
  episode: number;
  preferredHost?: string;
  maxQuality?: number;
  streamAddons?: string[];
  autoPlayProfile?: AutoPlayProfile;
}): RaceRequestPayload {
  const idBase = opts.imdb || opts.tmdb || opts.title;
  return {
    sites: opts.sites,
    title: opts.title,
    year: opts.year,
    cacheKey: `${idBase}:series:${opts.season}:${opts.episode}`,
    titleKey: `${idBase}:s${opts.season}:e${opts.episode}`,
    imdb: opts.imdb,
    tmdb: opts.tmdb,
    mediaType: 'series',
    season: opts.season,
    episode: opts.episode,
    preferredHost: opts.preferredHost,
    maxQuality: opts.maxQuality && opts.maxQuality > 0 ? opts.maxQuality : undefined,
    streamAddons: opts.streamAddons?.length ? opts.streamAddons : undefined,
    autoPlayProfile: opts.autoPlayProfile
  };
}

export function buildReRacePayload(
  raceContext: NonNullable<PlayerRequest['raceContext']>,
  opts?: {
    failedHost?: string;
    maxQuality?: number;
    enumerate?: boolean;
    maxResults?: number;
    enumerateBudgetMs?: number;
  }
): RaceRequestPayload | null {
  const failed = (opts?.failedHost || '').replace(/^www\./i, '').toLowerCase();
  const sites = Array.isArray(raceContext.sites) ? raceContext.sites : [];
  const altSites = failed
    ? sites.filter((s) => s.host.replace(/^www\./i, '').toLowerCase() !== failed)
    : sites;
  const hasAddonFallback = Boolean(raceContext.imdb || raceContext.tmdb || raceContext.streamAddons?.length);
  if (!altSites.length && !hasAddonFallback) return null;
  const mediaType = raceContext.mediaType ?? (raceContext.season && raceContext.episode ? 'series' : 'movie');
  return {
    sites: altSites,
    title: raceContext.title,
    year: raceContext.year,
    cacheKey: raceContext.cacheKey,
    titleKey: raceContext.titleKey,
    imdb: raceContext.imdb,
    tmdb: raceContext.tmdb,
    mediaType,
    season: mediaType === 'series' ? raceContext.season : undefined,
    episode: mediaType === 'series' ? raceContext.episode : undefined,
    streamAddons: raceContext.streamAddons?.length ? raceContext.streamAddons : undefined,
    skipSticky: true,
    forceFresh: true,
    maxQuality: opts?.maxQuality && opts.maxQuality > 0 ? opts.maxQuality : undefined,
    enumerate: opts?.enumerate,
    maxResults: opts?.maxResults,
    enumerateBudgetMs: opts?.enumerateBudgetMs
  };
}

export function streamQualityBucket(c: RaceStreamCandidate): '4k' | '1080' | '720' | 'sd' {
  const lbl = c.qualityLabel || '';
  if (c.qualityHeight >= 2000 || /2160|4k|uhd/i.test(lbl)) return '4k';
  if (c.qualityHeight >= 1000 || /1080|fhd/i.test(lbl)) return '1080';
  if (c.qualityHeight >= 700 || /720|\bhd\b/i.test(lbl)) return '720';
  return 'sd';
}

export function debridShortBadge(provider?: DebridProvider | string, cached?: boolean): string {
  const p = (provider || '').toLowerCase();
  let code = '';
  if (p === 'realdebrid' || p === 'rd') code = 'RD';
  else if (p === 'torbox' || p === 'tb') code = 'TB';
  else if (p === 'alldebrid' || p === 'ad') code = 'AD';
  else if (p === 'premiumize' || p === 'pm') code = 'PM';
  if (!code) return '';
  return cached ? `${code}+` : code;
}

export function parseStreamSourceExtras(c: RaceStreamCandidate): { debridBadge: string; seeders: number } {
  const txt = `${c.label || ''} ${c.host || ''}`;
  const url = c.url || '';
  const cached = Boolean(c.meta?.cached || /\[\s*(?:RD|TB|AD|PM)\+\s*\]|⚡/i.test(txt));
  let prov: DebridProvider | '' = '';
  if (/\[\s*RD\+?\]|real[- ]?debrid/i.test(txt) || /real-debrid\.com/i.test(url)) prov = 'realdebrid';
  else if (/\[\s*TB\+?\]|torbox/i.test(txt) || /torbox\.app/i.test(url)) prov = 'torbox';
  else if (/\[\s*AD\+?\]|alldebrid/i.test(txt) || /alldebrid\.com/i.test(url)) prov = 'alldebrid';
  else if (/\[\s*PM\+?\]|premiumize/i.test(txt) || /premiumize\.me/i.test(url)) prov = 'premiumize';
  const debridBadge = debridShortBadge(prov, cached);
  let seeders = 0;
  const seedMatch = /(?:👤|🌱)\s*(\d+)|\b(\d+)\s*(?:seeds?|seeders?)\b/i.exec(txt);
  if (seedMatch) seeders = Number(seedMatch[1] || seedMatch[2] || 0) || 0;
  return { debridBadge, seeders };
}

export interface StreamProviderOption {
  key: string;
  label: string;
  count: number;
}

export function streamProviderKey(c: RaceStreamCandidate): string {
  const host = (c.host || '').replace(/^www\./i, '').toLowerCase();
  if (host && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/.test(host)) return host;
  return c.via === 'addon' ? 'addon' : 'direct';
}

export function streamProviderLabel(key: string): string {
  if (key === 'addon') return 'Addon';
  if (key === 'direct') return 'Direct';
  if (key.startsWith('nuvio:')) {
    return key.slice(6).split(/[-_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || 'Nuvio';
  }
  const stem = key.split('.')[0] || key;
  return stem.length <= 2 ? key : stem.charAt(0).toUpperCase() + stem.slice(1);
}

export function extractProviderOptions(streams: RaceStreamCandidate[]): StreamProviderOption[] {
  const counts = new Map<string, number>();
  for (let i = 0; i < streams.length; i++) {
    const k = streamProviderKey(streams[i]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([key, count]) => ({ key, label: streamProviderLabel(key), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function sortStreamsByResDesc<T extends { url: string; quality?: string; label?: string }>(streams: readonly T[]): T[] {
  if (streams.length <= 1) return [...streams];
  return streams
    .map((item, idx) => ({ item, idx, h: inferHeightFromTextLoose(`${item.quality ?? ''} ${item.label ?? ''} ${item.url}`) }))
    .sort((a, b) => (b.h - a.h) || (a.idx - b.idx))
    .map((x) => x.item);
}

export function pickHighestResStream<T extends { url: string; quality?: string; label?: string }>(streams: readonly T[]): T | undefined {
  if (!streams.length) return undefined;
  if (streams.length === 1) return streams[0];
  let best = streams[0];
  let bestH = inferHeightFromTextLoose(`${best.quality ?? ''} ${best.label ?? ''} ${best.url}`);
  for (let i = 1; i < streams.length; i++) {
    const s = streams[i];
    const h = inferHeightFromTextLoose(`${s.quality ?? ''} ${s.label ?? ''} ${s.url}`);
    if (h > bestH) { best = s; bestH = h; }
  }
  return best;
}

export function sortStreamCandidatesBest(
  streams: RaceStreamCandidate[],
  profile: AutoPlayProfile,
  maxQualityOverride = 0
): RaceStreamCandidate[] {
  // Highest quality first (capped by maxQuality / profile.maxResolution; DV demoted when avoidDolbyVision
  // is on), then profile preferences (HDR/cached/debrid/audio), then fastest TTFB, then race score.
  const list = [...streams];
  const pMax = profile.maxResolution && profile.maxResolution > 0 ? profile.maxResolution : 0;
  const maxRes = maxQualityOverride > 0 && pMax > 0 ? Math.min(maxQualityOverride, pMax) : (maxQualityOverride || pMax);
  const avoidDv = Boolean(profile.avoidDolbyVision);
  const tierOf = (item: RaceStreamCandidate): number => {
    let h = item.qualityHeight > 0 ? item.qualityHeight : 0;
    if (maxRes > 0 && h > maxRes) h = maxRes;
    let tier = h >= 2160 ? 6 : h >= 1440 ? 5 : h >= 1080 ? 4 : h >= 720 ? 3 : h >= 480 ? 2 : h > 0 ? 1 : 0;
    if (avoidDv && (item.meta?.hdr === 'DV' || /(?:^|[^a-z])(dv|dovi)(?:[^a-z]|$)/i.test(item.label ?? ''))) tier -= 2;
    return tier;
  };
  const scored = list.map((item, idx) => ({
    item,
    tier: tierOf(item),
    pScore: profile.enabled !== false
      ? scoreStreamForProfile(
          {
            url: item.url,
            label: item.label || item.host,
            quality: item.qualityLabel,
            qualityHeight: item.qualityHeight,
            source: item.host,
            meta: item.meta
          },
          profile
        )
      : 0,
    idx
  }));
  scored.sort((a, b) =>
    (b.tier - a.tier) ||
    (b.pScore - a.pScore) ||
    ((a.item.ttfbMs || 99999) - (b.item.ttfbMs || 99999)) ||
    ((b.item.score || 0) - (a.item.score || 0)) ||
    (a.idx - b.idx)
  );
  return scored.map((x) => x.item);
}

export function filterAndSortStreams(
  streams: RaceStreamCandidate[],
  opts: {
    quality: PickerQualityFilter;
    provider: string;
    sort: PickerSortMode;
    profile: AutoPlayProfile;
  }
): RaceStreamCandidate[] {
  const byProvider = opts.provider && opts.provider !== 'all'
    ? streams.filter((s) => streamProviderKey(s) === opts.provider)
    : streams;
  const base = opts.quality === 'all'
    ? byProvider
    : opts.quality === 'hdr'
      ? byProvider.filter((s) => Boolean(s.meta?.hdr))
      : opts.quality === 'cached'
        ? byProvider.filter((s) => Boolean(s.meta?.cached))
        : byProvider.filter((s) => streamQualityBucket(s) === opts.quality);
  const list = [...base];
  if (opts.sort === 'best') return sortStreamCandidatesBest(list, opts.profile);
  if (opts.sort === 'fast') list.sort((a, b) => (a.ttfbMs || 99999) - (b.ttfbMs || 99999));
  else if (opts.sort === 'sizeDesc') list.sort((a, b) => (b.meta?.sizeBytes ?? 0) - (a.meta?.sizeBytes ?? 0) || (b.qualityHeight - a.qualityHeight));
  else if (opts.sort === 'sizeAsc') list.sort((a, b) => (a.meta?.sizeBytes ?? Infinity) - (b.meta?.sizeBytes ?? Infinity) || (a.ttfbMs - b.ttfbMs));
  return list;
}

export function formatEmptyStreamFilterMessage(quality: PickerQualityFilter, provider: string): string {
  const qualLabel =
    quality === '4k' ? '4K'
      : quality === '1080' ? '1080p'
        : quality === '720' ? '720p'
          : quality === 'hdr' ? 'HDR / DV'
            : quality === 'cached' ? 'cached'
              : '';
  const fromSuffix = provider && provider !== 'all' ? ` from ${provider}` : '';
  if (qualLabel) return `No ${qualLabel} streams${fromSuffix ? fromSuffix : ' found'}.`;
  if (fromSuffix) return `No streams${fromSuffix}.`;
  return 'No playable streams found right now.';
}

export function redactAddonUrl(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const normalized = trimmed.replace(/^stremio:\/\//i, 'https://');
    const u = new URL(normalized);
    const host = u.hostname.replace(/^www\./i, '');
    const segs = u.pathname.split('/').filter((s) => Boolean(s) && s.toLowerCase() !== 'manifest.json');
    const hasConfig = segs.length > 0 || Boolean(u.search);
    return hasConfig ? `${host} (configured)` : host;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
}

export function matchLibraryQuery<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  limit = 24
): T[] {
  const norm = (s: string): string => s.toLowerCase().replace(/[._\-/]+/g, ' ').replace(/\s+/g, ' ').trim();
  const tokens = norm(query).split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const out: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const hay = norm(getText(items[i]));
    let ok = true;
    for (let j = 0; j < tokens.length; j++) {
      if (hay.indexOf(tokens[j]) < 0) { ok = false; break; }
    }
    if (ok) {
      out.push(items[i]);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Only HLS playlist URLs (.m3u8) are safe for IPTV adjacent-channel prewarming; live .ts streams can trip 1-connection IPTV limits. */
export function isHlsPrewarmSafeUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /\.m3u8(?:\?|#|$)/i.test(rawUrl.trim());
}

const DEEP_LINK_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const DEEP_LINK_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])|%2e%2e/i;
const DEEP_LINK_BAD_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob|about):/i;
export const DEEP_LINK_ALLOWED_ROUTES = new Set([
  'home', 'title', 'search', 'import', 'party', 'play',
  'movies', 'tvshows', 'anime', 'sports', 'brand', 'platform',
  'list', 'sites', 'iptv', 'multiview', 'local', 'debrid',
  'calendar', 'downloads', 'settings', 'perf'
]);

function parseIpv4Int(raw: string): number | null {
  const parts = raw.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) return null;
    let val: number;
    if (/^0x[0-9a-f]+$/i.test(part)) val = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) val = Number.parseInt(part, 8);
    else if (/^\d+$/.test(part)) val = Number.parseInt(part, 10);
    else return null;
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    return nums[0] >>> 0;
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] > 255) return null;
  }
  const last = nums[nums.length - 1];
  const maxLast = Math.pow(256, 5 - nums.length) - 1;
  if (last > maxLast) return null;
  let ip = 0;
  for (let i = 0; i < nums.length - 1; i++) {
    ip = (ip * 256) + nums[i];
  }
  ip = (ip * Math.pow(256, 5 - nums.length)) + last;
  return ip >>> 0;
}

function isBlockedIpv4Int(ip: number): boolean {
  const o0 = (ip >>> 24) & 255;
  const o1 = (ip >>> 16) & 255;
  const o2 = (ip >>> 8) & 255;
  if (o0 === 0 || o0 === 10 || o0 === 127 || o0 >= 224) return true;
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return true; // CGNAT + Alibaba IMDS 100.100.100.200
  if (o0 === 169 && o1 === 254) return true; // Link-local + AWS/GCP/Azure IMDS
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return true;
  if (o0 === 192 && o1 === 168) return true;
  if (o0 === 192 && o1 === 0 && (o2 === 0 || o2 === 2)) return true;
  if (o0 === 198 && (o1 === 18 || o1 === 19 || o1 === 51)) return true;
  if (o0 === 203 && o1 === 0 && o2 === 113) return true;
  return false;
}

function expandIpv6Words(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%');
  const clean = (zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw).toLowerCase();
  if (!clean.includes(':')) return null;
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Int(tok);
        if (v4 === null || !tok.includes('.')) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(Number.parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (!right || left.length + right.length >= 8) return null;
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function isBlockedDeepLinkHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  const zoneFree = h.includes('%') ? h.slice(0, h.indexOf('%')) : h;
  if (
    zoneFree === 'localhost' ||
    zoneFree.endsWith('.localhost') ||
    zoneFree.endsWith('.local') ||
    zoneFree.endsWith('.internal') ||
    zoneFree.endsWith('.localdomain') ||
    zoneFree === 'ip6-localhost' ||
    zoneFree === 'ip6-loopback' ||
    zoneFree === 'metadata' ||
    zoneFree === 'instance-data'
  ) {
    return true;
  }
  const v4 = parseIpv4Int(zoneFree);
  if (v4 !== null) return isBlockedIpv4Int(v4);
  const words = expandIpv6Words(zoneFree);
  if (words) {
    const isAllZero = words.every((w) => w === 0);
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isAllZero || isLoopback) return true;
    const w0 = words[0];
    if ((w0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254 AWS IMDS)
    if ((w0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((w0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    const isV4Compat = words.slice(0, 6).every((w) => w === 0);
    const isNat64 = words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0;
    if (isV4Mapped || isV4Compat || isNat64) {
      const embedded = (((words[6] & 0xffff) << 16) | (words[7] & 0xffff)) >>> 0;
      if (isBlockedIpv4Int(embedded)) return true;
    }
    return false;
  }
  return /^(?:fe80:|fc|fd|ff|::ffff:)/i.test(zoneFree);
}

/** Parse easyplay://, stremio://, nuvio://, web+easyplay://, web+stremio://, or web+nuvio:// into a safe internal SPA route path. */
export function parseIncomingDeepLinkRoute(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || DEEP_LINK_CTRL_RE.test(trimmed) || DEEP_LINK_TRAVERSAL_RE.test(trimmed)) return null;
  if (/^(?:web\+)?(?:stremio|nuvio):\/\//i.test(trimmed)) {
    const rest = trimmed.replace(/^(?:web\+)?(?:stremio|nuvio):\/\//i, '').replace(/^\/+/, '');
    if (!rest || rest.length > 512) return null;
    const httpsTarget = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
    try {
      const parsed = new URL(httpsTarget);
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
      if (isBlockedDeepLinkHost(parsed.hostname)) return null;
      const normalized = parsed.toString();
      if (normalized.length > 512) return null;
      return `/import?url=${encodeURIComponent(normalized)}`;
    } catch {
      return null;
    }
  }
  try {
    const normalized = trimmed.replace(/^web\+easyplay:\/\//i, 'easyplay://');
    const u = new URL(normalized);
    if (u.protocol !== 'easyplay:' || u.username || u.password) return null;
    if (u.hash && DEEP_LINK_BAD_SCHEME_RE.test(u.hash.replace(/^#\s*/, ''))) return null;
    const head = (u.hostname || '').toLowerCase();
    const tail = u.pathname.replace(/^\/+/, '');
    const firstSeg = (head || tail.split('/')[0] || 'home').toLowerCase();
    if (!DEEP_LINK_ALLOWED_ROUTES.has(firstSeg)) return null;
    for (const [k, v] of u.searchParams.entries()) {
      if (k.length > 64 || v.length > 512 || DEEP_LINK_BAD_SCHEME_RE.test(v.trim())) return null;
      if ((firstSeg === 'import' || firstSeg === 'play') && (k === 'url' || k === 'u') && v.trim()) {
        try {
          const targetUrl = new URL(v.trim());
          if ((targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') || targetUrl.username || targetUrl.password || isBlockedDeepLinkHost(targetUrl.hostname)) {
            return null;
          }
        } catch {
          if (!/^(?:stremio|nuvio):\/\//i.test(v.trim())) return null;
        }
      }
    }
    const routePath = head ? `/${head}${tail ? `/${tail}` : ''}` : `/${tail || 'home'}`;
    return `${routePath}${u.search}`;
  } catch {
    return null;
  }
}

/** Replace a loopback proxy origin with a LAN-reachable origin for casting to a TV/Chromecast. */
export function rewriteCastLoopbackUrl(url: string, lanBase: string): string {
  if (!lanBase) return url;
  return url.replace(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+/i, lanBase.replace(/\/+$/, ''));
}

/** Convert a screen-to-screen CastStream into a full-continuity PlayerRequest (preserving timestamp, metadata, subtitles). */
export function mapCastStreamToPlayerRequest(stream: {
  url: string;
  title: string;
  type?: string;
  headers?: Record<string, string>;
  site?: string;
  startSec?: number;
  imdb?: string;
  tmdb?: string;
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  poster?: string;
  backdrop?: string;
  live?: boolean;
  subtitles?: Array<{ url: string; lang?: string; label?: string }>;
}): import('./api').PlayerRequest {
  const isSeries = stream.mediaType === 'series' || Boolean(stream.season || stream.episode);
  return {
    url: stream.url,
    title: stream.title || 'easyPLAY',
    name: stream.title || undefined,
    type: stream.type as import('./api').PlayerRequest['type'],
    headers: stream.headers,
    site: stream.site ?? 'cast',
    ...(typeof stream.startSec === 'number' && Number.isFinite(stream.startSec) && stream.startSec > 2 ? { startSec: Math.floor(stream.startSec) } : {}),
    ...(stream.imdb ? { imdb: stream.imdb } : {}),
    ...(stream.tmdb ? { tmdb: stream.tmdb } : {}),
    ...(isSeries && stream.imdb ? { seriesKey: stream.imdb } : {}),
    ...(stream.season ? { season: stream.season } : {}),
    ...(stream.episode ? { episode: stream.episode } : {}),
    ...(stream.poster ? { poster: stream.poster } : {}),
    ...(stream.backdrop ? { backdrop: stream.backdrop } : {}),
    ...(typeof stream.live === 'boolean' ? { live: stream.live } : {}),
    ...(Array.isArray(stream.subtitles) && stream.subtitles.length
      ? { subtitles: stream.subtitles.map((s) => ({ url: s.url, label: s.label || s.lang || 'Subtitle' })) }
      : {})
  };
}

/**
 * Classify HTMLMediaElement errors so Chromium read/demuxer seek failures
 * (e.g. PipelineStatus::PIPELINE_ERROR_READ: FFmpegDemuxer: demuxer seek failed)
 * route through proxy/source failover instead of misreporting an unsupported codec.
 */
export function classifyVideoMediaError(
  code: number,
  rawMessage?: string | null
): { kind: 'network' | 'decode' | 'src'; isSeekFailure: boolean } {
  const msg = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  const isSeekFailure = /demuxer seek failed|PIPELINE_ERROR_READ.*seek/i.test(msg);
  const isReadOrDemuxer =
    isSeekFailure ||
    /PIPELINE_ERROR_READ|FFmpegDemuxer|DEMUXER_ERROR_COULD_NOT_OPEN|PIPELINE_ERROR_NETWORK|CHUNK_DEMUXER_ERROR_APPEND_FAILED|ERR_CONTENT_LENGTH_MISMATCH|ERR_CONNECTION/i.test(
      msg
    );
  if (isReadOrDemuxer) return { kind: 'network', isSeekFailure };
  if (
    code === 3 ||
    /PIPELINE_ERROR_DECODE|DECODER_ERROR|MEDIA_ERR_DECODE|dolby[\s_-]?vision/i.test(msg)
  ) {
    return { kind: 'decode', isSeekFailure: false };
  }
  if (code === 4) return { kind: 'src', isSeekFailure: false };
  return { kind: 'network', isSeekFailure: false };
}

/** Convert raw browser/native playback error strings into clean, actionable messages. */
export function formatFriendlyPlaybackError(rawMessage?: string | null, httpStatus?: number): string {
  if (httpStatus && httpStatus > 0) return `Playback error (HTTP ${httpStatus})`;
  const msg = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!msg) return 'Cannot play this stream — try another source or Retry.';
  if (/demuxer seek failed/i.test(msg)) {
    return 'Stream connection interrupted while seeking — try another source or Retry.';
  }
  if (/PIPELINE_ERROR_READ|FFmpegDemuxer|DEMUXER_ERROR_COULD_NOT_OPEN|PIPELINE_ERROR_NETWORK/i.test(msg)) {
    return 'Stream connection interrupted — try another source or Retry.';
  }
  if (/PIPELINE_ERROR_DECODE|DECODER_ERROR|MEDIA_ERR_DECODE/i.test(msg)) {
    return 'Unsupported video or audio codec — try another source or open in an External Player.';
  }
  const cleaned = msg.replace(/^PipelineStatus::[A-Z0-9_]+:\s*/i, '').trim();
  return cleaned || 'Cannot play this stream — try another source or Retry.';
}
