import type { PlayerRequest, RaceProgressEvent, RaceSiteInput } from '../api';
import { cleanHost, interleave4kSites, scoreStreamForProfile, siteStem, type AutoPlayProfile, type CatalogTitle, type RaceStreamCandidate } from '@easyplay/core';
import { streamQualityBucket, type PickerQualityFilter, type PickerSortMode } from '../ux-helpers';

export interface SiteEntry { name: string; url: string; tags?: string[]; pick?: boolean }
export type RecRow = { key: string; title: string; subtitle: string; extra?: string; items: CatalogTitle[] };
export type RaceState = { active: boolean; title: string; subtitle: string; progress?: RaceProgressEvent; stickyHost?: string };

export interface StreamPickerState {
  open: boolean;
  loading: boolean;
  streams: RaceStreamCandidate[];
  error: string;
  filter: PickerQualityFilter;
  provider: string;
  sort: PickerSortMode;
  useSeason: number;
  useEp: number;
  candidateSites: RaceSiteInput[];
  year: string;
  cacheKey: string;
  exactKey: string;
  progress?: RaceProgressEvent;
}

export const PICKER_INITIAL: StreamPickerState = {
  open: false, loading: false, streams: [], error: '', filter: 'all', provider: 'all', sort: 'best',
  useSeason: 1, useEp: 1, candidateSites: [], year: '', cacheKey: '', exactKey: ''
};

export function streamQualityClass(c: RaceStreamCandidate): string {
  const b = streamQualityBucket(c);
  return b === '4k' ? 'q-4k' : b === '1080' ? 'q-1080' : b === '720' ? 'q-720' : 'q-sd';
}

export function streamQualityText(c: RaceStreamCandidate): string {
  if (c.qualityLabel && c.qualityLabel !== 'Auto') return c.qualityLabel;
  if (c.qualityHeight >= 2000) return '4K';
  if (c.qualityHeight > 0) return `${c.qualityHeight}p`;
  return 'Auto';
}

export function streamViaLabel(via: RaceStreamCandidate['via']): string {
  if (via === 'addon') return 'Addon';
  if (via === 'browser') return 'Browser';
  return 'Fast';
}

export function streamTypeLabel(tp: RaceStreamCandidate['type']): string {
  if (tp === 'hls') return 'HLS';
  if (tp === 'dash') return 'DASH';
  if (tp === 'mp4' || tp === 'webm') return 'MP4';
  if (tp === 'ts') return 'TS';
  return 'Auto';
}

export function scoreStreamCandidate(c: RaceStreamCandidate, profile: AutoPlayProfile): number {
  return scoreStreamForProfile(
    {
      url: c.url,
      label: c.label || c.host,
      quality: c.qualityLabel,
      qualityHeight: c.qualityHeight,
      source: c.host,
      meta: c.meta
    },
    profile
  );
}

export { cleanHost };

export const backdropFor = (obj: CatalogTitle | null): string =>
  obj ? obj.background || (obj.id.startsWith('tt') ? `https://images.metahub.space/background/medium/${obj.id}/img` : '') : '';

export const posterFor = (obj: CatalogTitle | null): string =>
  obj ? obj.poster || (obj.id.startsWith('tt') ? `https://images.metahub.space/poster/medium/${obj.id}/img` : '') : '';

export function rankEntries<T>(
  list: T[],
  getHost: (x: T) => string,
  getUrl: (x: T) => string,
  isChallenged: (x: T) => boolean,
  activeOrder: string[],
  favHosts: Map<string, string>,
  _plays: Record<string, number>,
  getWorking?: (x: T) => number
): T[] {
  const idxMap = new Map(activeOrder.map((s, i) => [s.toLowerCase(), i]));
  const workingOf = (x: T): number => {
    if (getWorking) return getWorking(x);
    const w = (x as { working?: unknown })?.working;
    return typeof w === 'number' ? w : 0;
  };
  const isFav = (u: string, h: string, s: string): boolean =>
    favHosts.has(u) || favHosts.has(h) || Boolean(s && favHosts.has(`~${s}`));
  const sorted = list
    .map((item, origIdx) => ({ item, origIdx }))
    .sort((a, b) => {
      const hA = cleanHost(getHost(a.item));
      const hB = cleanHost(getHost(b.item));
      const sA = siteStem(hA);
      const sB = siteStem(hB);
      const oA = idxMap.get(sA);
      const oB = idxMap.get(sB);
      if (oA !== undefined && oB !== undefined) return oA - oB;
      if (oA !== undefined) return -1;
      if (oB !== undefined) return 1;
      const chA = isChallenged(a.item);
      const chB = isChallenged(b.item);
      if (chA !== chB) return chA ? 1 : -1;
      const wDiff = workingOf(b.item) - workingOf(a.item);
      if (wDiff) return wDiff;
      const favDiff = (isFav(getUrl(b.item), hB, sB) ? 1 : 0) - (isFav(getUrl(a.item), hA, sA) ? 1 : 0);
      if (favDiff) return favDiff;
      return a.origIdx - b.origIdx;
    })
    .map((x) => x.item);
  if (activeOrder.length > 0) return sorted;
  return interleave4kSites(sorted, {
    is4k: (x) => {
      const rec = x as { has4k?: boolean; maxHeight?: number };
      return Boolean(rec?.has4k || (typeof rec?.maxHeight === 'number' && rec.maxHeight >= 2100));
    },
    isHealthy: (x) => !isChallenged(x) && workingOf(x) >= 0,
    maxPromoted: 4
  });
}

export function dedupeRacePool(winner?: RaceStreamCandidate | null, backups?: RaceStreamCandidate[] | null): RaceStreamCandidate[] {
  const out: RaceStreamCandidate[] = [];
  const seen = new Set<string>();
  const add = (c?: RaceStreamCandidate | null): void => {
    if (c && c.url && !seen.has(c.url)) { seen.add(c.url); out.push(c); }
  };
  add(winner);
  if (Array.isArray(backups)) for (const b of backups) add(b);
  return out;
}

export function isNativePlaybackEnabled(opts: {
  isTvClassic?: boolean;
  hasExoPlayer?: boolean;
  hasAvPlayer?: boolean;
  androidExoPref?: string;
  iosAvPref?: string;
}): boolean {
  if (opts.isTvClassic) return false;
  return Boolean((opts.hasExoPlayer && opts.androidExoPref !== '0') || (opts.hasAvPlayer && opts.iosAvPref !== '0'));
}

export function resetTitleScrollTop(): void {
  try { window.scrollTo(0, 0); } catch { /* ignore */ }
  try {
    const main = document.querySelector('main');
    if (main) main.scrollTop = 0;
  } catch { /* ignore */ }
}

export function getTopCastNames(t: CatalogTitle | null, limit = 3): string[] {
  if (!t || limit <= 0) return [];
  const raw = t.people?.length ? t.people.map((p) => p.name) : (t.cast ?? []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of raw) {
    const clean = String(name ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

export function isAutoplayReady(opts: {
  t: CatalogTitle | null;
  settingsLoaded: boolean;
  metaLoaded?: boolean;
  resume: boolean;
  continueLoaded: boolean;
  linksLoadedScope: string;
  expectedScope: string;
  catalogSitesLoaded: boolean;
  rankedLinksCount: number;
  streamAddonsCount: number;
  hasDebrid: boolean;
}): boolean {
  const {
    t, settingsLoaded, metaLoaded, resume, continueLoaded, linksLoadedScope, expectedScope,
    catalogSitesLoaded, rankedLinksCount, streamAddonsCount, hasDebrid
  } = opts;
  if (!t || !settingsLoaded) return false;
  if (resume && !continueLoaded) return false;
  if (!t.tmdb && metaLoaded === false) return false;
  if (t.tmdb && (!expectedScope || linksLoadedScope !== expectedScope)) return false;
  return catalogSitesLoaded || rankedLinksCount > 0 || streamAddonsCount > 0 || hasDebrid;
}

export function buildPlayerReqFromCandidate(opts: {
  t: CatalogTitle;
  chosen: RaceStreamCandidate;
  backups: RaceStreamCandidate[];
  titleLabel: string;
  useSeason: number;
  useEp: number;
  fromStart?: boolean;
  candidateSites: RaceSiteInput[];
  year: string;
  cacheKey: string;
  exactKey: string;
  streamAddons: string[];
  autoPlayProfile?: AutoPlayProfile;
}): PlayerRequest {
  const { t, chosen, backups, titleLabel, useSeason, useEp, fromStart, candidateSites, year, cacheKey, exactKey, streamAddons, autoPlayProfile } = opts;
  const safeSeason = t.type === 'series' ? (useSeason > 0 ? Math.floor(useSeason) : 1) : undefined;
  const safeEp = t.type === 'series' ? (useEp > 0 ? Math.floor(useEp) : 1) : undefined;
  return {
    url: chosen.url,
    title: titleLabel,
    type: chosen.type,
    headers: chosen.headers,
    subtitles: chosen.subtitles,
    site: chosen.host,
    siteUrl: chosen.siteUrl,
    pageUrl: chosen.pageUrl,
    siteSession: chosen.siteSession,
    ...(fromStart ? { fromStart: true } : {}),
    seriesKey: t.type === 'series' ? `${t.id}-s${safeSeason}` : undefined,
    tmdb: t.tmdb,
    imdb: t.id,
    name: t.name,
    poster: t.poster,
    backdrop: backdropFor(t) || undefined,
    season: safeSeason,
    episode: safeEp,
    anime: t.anime,
    qualityHint: chosen.qualityLabel,
    ttfbMs: chosen.ttfbMs,
    via: chosen.via,
    backups: backups.map((b) => ({
      url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles,
      host: b.host, pageUrl: b.pageUrl, qualityLabel: b.qualityLabel, ttfbMs: b.ttfbMs, label: b.label, meta: b.meta
    })),
    raceContext: {
      sites: candidateSites,
      title: t.name,
      year,
      cacheKey,
      titleKey: exactKey,
      imdb: t.id,
      tmdb: t.tmdb,
      anime: t.anime || undefined,
      mediaType: t.type === 'series' ? 'series' : 'movie',
      season: safeSeason,
      episode: safeEp,
      streamAddons: streamAddons.length ? streamAddons : undefined,
      ...(autoPlayProfile ? { autoPlayProfile } : {})
    }
  };
}
