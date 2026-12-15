import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, isDesktop, desktopBridge, siteEngineAvailable, peekCache, copyText,
  type RaceProgressEvent, type RaceRequestPayload, type RaceResult, type RaceSiteInput
} from '../api';
import { openPlayer, toast, navigate, ui } from '../store';
import { t as tr, tt } from '../i18n';
import { IconPlay, IconRestart, IconCheck, IconAdd, IconMovies, IconShare, IconServers } from '../icons';
import { PosterCard } from './catalog-cards';
import { SiteCard, hostOfSite, SiteKindChips, siteKindOf as classifySiteKind, type SiteItem } from '../components/SiteCard';
import { AddIndexCard, goBack, lsGet, openSafeExternalUrl, useBackClose } from './shared';
import {
  extractProviderOptions, filterAndSortStreams, formatEmptyStreamFilterMessage, formatEpisodeAirDate,
  parseStreamSourceExtras, streamQualityBucket, youtubeEmbedUrl,
  type PickerQualityFilter, type PickerSortMode
} from '../ux-helpers';
import { loadHls } from '../tv-vendor';
import { isLowMemoryTv } from '../nav';
import {
  DEBRID_PROVIDERS, defaultAutoPlayProfile, nextEpisodeAfter, sanitizeDebridSettings, scoreStreamForProfile, siteStem,
  type AutoPlayProfile, type CatalogTitle, type ContinueEntry, type DebridSettings, type DeeplinkSite, type FavoriteEntry,
  type MdbRatings, type MyListItem, type RaceStreamCandidate, type TitleSourcePref, type WatchedEntry
} from '@easyplay/core';

interface SiteEntry { name: string; url: string; tags?: string[]; pick?: boolean }
type RecRow = { key: string; title: string; subtitle: string; extra?: string; items: CatalogTitle[] };
type RaceState = { active: boolean; title: string; subtitle: string; progress?: RaceProgressEvent; stickyHost?: string };
interface StreamPickerState {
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
const PICKER_INITIAL: StreamPickerState = {
  open: false, loading: false, streams: [], error: '', filter: 'all', provider: 'all', sort: 'best',
  useSeason: 1, useEp: 1, candidateSites: [], year: '', cacheKey: '', exactKey: ''
};

function streamQualityClass(c: RaceStreamCandidate): string {
  const b = streamQualityBucket(c);
  return b === '4k' ? 'q-4k' : b === '1080' ? 'q-1080' : b === '720' ? 'q-720' : 'q-sd';
}
function streamQualityText(c: RaceStreamCandidate): string {
  if (c.qualityLabel && c.qualityLabel !== 'Auto') return c.qualityLabel;
  if (c.qualityHeight >= 2000) return '4K';
  if (c.qualityHeight > 0) return `${c.qualityHeight}p`;
  return 'Auto';
}
function streamViaLabel(via: RaceStreamCandidate['via']): string {
  if (via === 'addon') return 'Addon';
  if (via === 'browser') return 'Browser';
  return 'Fast';
}
function streamTypeLabel(tp: RaceStreamCandidate['type']): string {
  if (tp === 'hls') return 'HLS';
  if (tp === 'dash') return 'DASH';
  if (tp === 'mp4' || tp === 'webm') return 'MP4';
  if (tp === 'ts') return 'TS';
  return 'Auto';
}
function scoreStreamCandidate(c: RaceStreamCandidate, profile: AutoPlayProfile): number {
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

const cleanHost = (h: string): string => h.replace(/^www\./i, '').toLowerCase();
const backdropFor = (obj: CatalogTitle | null): string =>
  obj ? obj.background || (obj.id.startsWith('tt') ? `https://images.metahub.space/background/medium/${obj.id}/img` : '') : '';
const posterFor = (obj: CatalogTitle | null): string =>
  obj ? obj.poster || (obj.id.startsWith('tt') ? `https://images.metahub.space/poster/medium/${obj.id}/img` : '') : '';

function rankEntries<T>(
  list: T[],
  getHost: (x: T) => string,
  getUrl: (x: T) => string,
  isChallenged: (x: T) => boolean,
  activeOrder: string[],
  favHosts: Map<string, string>,
  plays: Record<string, number>
): T[] {
  const idxMap = new Map(activeOrder.map((s, i) => [s.toLowerCase(), i]));
  return list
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
      const favDiff = (favHosts.has(getUrl(b.item)) || favHosts.has(hB) ? 1 : 0) - (favHosts.has(getUrl(a.item)) || favHosts.has(hA) ? 1 : 0);
      if (favDiff) return favDiff;
      const playDiff = (plays[sB] ?? 0) - (plays[sA] ?? 0);
      return playDiff || a.origIdx - b.origIdx;
    })
    .map((x) => x.item);
}

export function Title({ type, id, autoplay, resume }: { type: string; id: string; autoplay?: boolean; resume?: boolean }): JSX.Element {
  const normType = type === 'series' ? 'series' : 'movie';
  const ccInit = lsGet('easyplay.country');
  const initialMeta = peekCache<CatalogTitle>(`/api/catalog/${normType}/meta/${id}${ccInit ? `?country=${encodeURIComponent(ccInit)}` : ''}`, true) ?? null;
  const initSeason = initialMeta?.episodes?.[0]?.season ?? 1;
  const initLinks = initialMeta?.tmdb
    ? peekCache<DeeplinkSite[]>(`/api/deeplinks?tmdb=${encodeURIComponent(initialMeta.tmdb)}&type=${normType}&season=${initSeason}&episode=1${initialMeta.anime ? '&anime=1' : ''}`, true)
    : undefined;
  const initSettings = peekCache<Record<string, unknown>>('/api/settings', true);
  const initContinueList = peekCache<ContinueEntry[]>('/api/continue', true);

  const [t, setT] = useState<CatalogTitle | null>(initialMeta);
  const lowMem = isLowMemoryTv();
  const [season, setSeason] = useState(initSeason);
  const [episode, setEpisode] = useState<number | null>(null);
  const [epLimit, setEpLimit] = useState(50);
  const [inList, setInList] = useState(() => Boolean(peekCache<MyListItem[]>('/api/mylist', true)?.some((m) => m.key === id || m.id === id)));
  const [links, setLinks] = useState<DeeplinkSite[]>(() => initLinks ?? []);
  const [kindFilter, setKindFilter] = useState<string>('best');
  const openPerson = useCallback((personName: string): void => {
    if (!personName) return;
    navigate(`/list?type=${t?.type === 'series' ? 'series' : 'movie'}&extra=${encodeURIComponent(`person=${personName}`)}&label=${encodeURIComponent(personName)}`);
  }, [t?.type]);
  const [catalogSites, setCatalogSites] = useState<Record<string, SiteItem[]>>(() => (peekCache<{ rows?: Record<string, SiteItem[]> }>('/api/sources/sites', true)?.rows ?? {}));
  const [favorites, setFavorites] = useState<FavoriteEntry[]>(() => peekCache<FavoriteEntry[]>('/api/favorites', true) ?? []);
  const [similar, setSimilar] = useState<CatalogTitle[]>([]);
  const [recRows, setRecRows] = useState<RecRow[]>([]);
  const [logoFailed, setLogoFailed] = useState(false);
  const [linksLoaded, setLinksLoaded] = useState(() => Boolean(initLinks));
  const [sitesTick, setSitesTick] = useState(0);
  const [continueEntry, setContinueEntry] = useState<ContinueEntry | null>(
    () => initContinueList?.find((c) => c.id === id || c.key === id || (initialMeta?.tmdb && c.tmdb === initialMeta.tmdb)) ?? null
  );
  const [sitePrefs, setSitePrefs] = useState<{ plays: Record<string, number>; order: Record<string, string[]> }>({ plays: {}, order: {} });
  const [movingStem, setMovingStem] = useState<string | null>(null);
  const [draftOrder, setDraftOrder] = useState<string[] | null>(null);
  const [titleSources, setTitleSources] = useState<Record<string, TitleSourcePref>>(() => peekCache<Record<string, TitleSourcePref>>('/api/title-sources', true) ?? {});
  const [smartAutoPlay, setSmartAutoPlay] = useState(() => initSettings?.smartAutoPlay !== false);
  const [autoPlayProfile, setAutoPlayProfile] = useState<AutoPlayProfile>(() => ({
    ...defaultAutoPlayProfile(),
    ...(initSettings?.autoPlayProfile && typeof initSettings.autoPlayProfile === 'object' ? (initSettings.autoPlayProfile as AutoPlayProfile) : {})
  }));
  const [hasDebrid, setHasDebrid] = useState(() => {
    if (!initSettings) return false;
    const st = (initSettings.debridStatus && typeof initSettings.debridStatus === 'object')
      ? (initSettings.debridStatus as Record<string, { configured?: boolean; enabled?: boolean }>)
      : sanitizeDebridSettings(initSettings.debrid as DebridSettings | undefined);
    return DEBRID_PROVIDERS.some((p) => Boolean(st[p.id]?.configured && st[p.id]?.enabled));
  });
  const [streamAddons, setStreamAddons] = useState<string[]>(() => Array.isArray(initSettings?.streamAddons) ? (initSettings!.streamAddons as string[]).filter(Boolean) : []);
  const [watchedKeys, setWatchedKeys] = useState<Set<string>>(() => new Set((peekCache<WatchedEntry[]>('/api/watched', true) ?? []).map((w) => w.key)));
  const [mdbRatings, setMdbRatings] = useState<MdbRatings | null>(null);
  const [racing, setRacing] = useState<RaceState | null>(null);
  const [picker, setPicker] = useState<StreamPickerState>(PICKER_INITIAL);
  const [trailerModal, setTrailerModal] = useState<{ embedUrl: string; watchUrl: string } | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(() => Boolean(initSettings));
  const [continueLoaded, setContinueLoaded] = useState(() => Boolean(initContinueList));
  const autoplayFiredRef = useRef('');
  useBackClose(Boolean(trailerModal), () => setTrailerModal(null));

  const raceCancelRef = useRef<(() => void) | null>(null);
  const pickerCancelRef = useRef<((keepSessionId?: string) => void) | null>(null);
  const pickerGenRef = useRef(0);
  const pickerPrevFocusRef = useRef<HTMLElement | null>(null);
  const activeRaceIdRef = useRef('');
  const activeCacheKeyRef = useRef('');
  const warmKeyRef = useRef('');
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);

  useEffect(() => {
    let alive = true;
    pickerGenRef.current += 1;
    pickerCancelRef.current?.();
    pickerCancelRef.current = null;
    setPicker(PICKER_INITIAL);
    const cc = lsGet('easyplay.country');
    const cached = peekCache<CatalogTitle>(`/api/catalog/${normType}/meta/${id}${cc ? `?country=${encodeURIComponent(cc)}` : ''}`, true) ?? null;
    setT(cached);
    setSeason(cached?.episodes?.[0]?.season ?? 1);
    setLogoFailed(false);
    const cachedCont = peekCache<ContinueEntry[]>('/api/continue', true);
    setContinueEntry(cachedCont?.find((c) => c.id === id || c.key === id || (cached?.tmdb && c.tmdb === cached.tmdb)) ?? null);
    setMovingStem(null);
    setDraftOrder(null);
    void api.catalog.meta(normType, id)
      .then((meta) => {
        if (!alive) return;
        setT(meta);
        if (meta?.episodes.length) setSeason(meta.episodes[0].season);
        setEpLimit(50);
      })
      .catch((err) => { if (alive && !cached) toast((err as Error).message, 'error'); });
    return () => { alive = false; };
  }, [type, normType, id]);

  useEffect(() => {
    void import('../player').catch(() => undefined);
    void loadHls().catch(() => undefined);
    void import('./browse').catch(() => undefined);
  }, []);

  useEffect(() => {
    void api.typedSources.sites().then((d) => setCatalogSites((d.rows ?? {}) as Record<string, SiteItem[]>)).catch(() => setCatalogSites({}));
    void api.favorites.list().then(setFavorites).catch(() => undefined);
    void api.sitesPrefs.get().then(setSitePrefs).catch(() => undefined);
    void api.titleSources.list().then(setTitleSources).catch(() => undefined);
    void api.settings.get().then((s) => {
      setSmartAutoPlay(s.smartAutoPlay !== false);
      setStreamAddons(Array.isArray(s.streamAddons) ? (s.streamAddons as string[]).filter(Boolean) : []);
      const rawProfile = s.autoPlayProfile && typeof s.autoPlayProfile === 'object'
        ? (s.autoPlayProfile as AutoPlayProfile)
        : undefined;
      setAutoPlayProfile({ ...defaultAutoPlayProfile(), ...(rawProfile ?? {}) });
      const debridSt = (s.debridStatus && typeof s.debridStatus === 'object')
        ? (s.debridStatus as Record<string, { configured?: boolean; enabled?: boolean }>)
        : sanitizeDebridSettings(s.debrid as DebridSettings | undefined);
      let debridReady = false;
      for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
        const acct = debridSt[DEBRID_PROVIDERS[i].id];
        if (acct && acct.configured && acct.enabled) { debridReady = true; break; }
      }
      setHasDebrid(debridReady);
    }).catch(() => undefined).finally(() => setSettingsLoaded(true));
  }, [sitesTick]);

  useEffect(() => {
    const onSettings = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ autoPlayProfile?: AutoPlayProfile }> | null)?.detail;
      if (detail && detail.autoPlayProfile && typeof detail.autoPlayProfile === 'object') {
        setAutoPlayProfile({ ...defaultAutoPlayProfile(), ...detail.autoPlayProfile });
      }
    };
    window.addEventListener('easyplay:settings', onSettings);
    return () => window.removeEventListener('easyplay:settings', onSettings);
  }, []);

  useEffect(() => {
    const onProgress = (ev: Event): void => {
      const p = (ev as CustomEvent<RaceProgressEvent>).detail;
      if (!p) return;
      if (activeRaceIdRef.current && p.raceId && p.raceId !== activeRaceIdRef.current) return;
      if (!activeRaceIdRef.current && p.raceId) activeRaceIdRef.current = p.raceId;
      setRacing((prev) => (prev?.active ? { ...prev, progress: p } : prev));
      setPicker((prev) => {
        if (!prev.open || !prev.loading) return prev;
        const nextStreams = Array.isArray(p.streams) && p.streams.length ? p.streams : prev.streams;
        return { ...prev, progress: p, streams: nextStreams };
      });
    };
    window.addEventListener('easyplay:race', onProgress);
    return () => window.removeEventListener('easyplay:race', onProgress);
  }, []);

  useEffect(() => {
    if (!racing?.active) return;
    const cancelRace = (): void => { raceCancelRef.current?.(); setRacing(null); };
    const onBackEv = (ev: Event): void => { ev.preventDefault(); cancelRace(); };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape' || ev.key === 'GoBack' || ev.key === 'BrowserBack' || ev.key === 'XF86Back' || ev.keyCode === 10009 || ev.keyCode === 461) {
        ev.preventDefault();
        ev.stopPropagation();
        cancelRace();
      }
    };
    document.addEventListener('easyplay:back', onBackEv);
    window.addEventListener('keydown', onKey, true);
    const focusTimer = window.setTimeout(() => document.querySelector<HTMLElement>('.race-curtain button[data-nav]')?.focus(), 30);
    let alive = true;
    const pollTimer = !desktop?.raceSites
      ? window.setInterval(() => {
          void api.site.raceProgress(activeCacheKeyRef.current || undefined).then((p) => {
            if (!alive || !p.active || !p.raceId) return;
            activeRaceIdRef.current = p.raceId;
            setRacing((prev) => prev?.active ? {
              ...prev,
              progress: {
                raceId: p.raceId!, activeHosts: p.activeHosts ?? [], tried: p.tried ?? 0, total: p.total ?? 0,
                bestQuality: p.bestQuality ?? '', bestHost: p.bestHost ?? '', elapsedMs: p.elapsedMs ?? 0
              }
            } : prev);
          }).catch(() => undefined);
        }, 350)
      : undefined;
    return () => {
      alive = false;
      window.clearTimeout(focusTimer);
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
      document.removeEventListener('easyplay:back', onBackEv);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [racing?.active, desktop]);

  useEffect(() => {
    const loadContinue = (): void => {
      void api.continueWatching.list()
        .then((list) => setContinueEntry(list.find((c) => c.id === id || c.key === id || (t?.tmdb && c.tmdb === t.tmdb)) ?? null))
        .catch(() => undefined)
        .finally(() => setContinueLoaded(true));
    };
    const onProfile = (ev: Event): void => {
      if ((ev as CustomEvent<{ bootstrap?: boolean }> | null)?.detail?.bootstrap) return;
      loadContinue();
    };
    loadContinue();
    window.addEventListener('easyplay:continue', loadContinue);
    window.addEventListener('easyplay:profiles', onProfile);
    return () => {
      window.removeEventListener('easyplay:continue', loadContinue);
      window.removeEventListener('easyplay:profiles', onProfile);
    };
  }, [id, t?.tmdb]);

  useEffect(() => {
    const loadMyList = (): void => {
      void api.mylist.list().then((list) => setInList(list.some((m) => m.key === id || m.id === id))).catch(() => undefined);
    };
    const loadWatched = (): void => {
      void api.watched.list()
        .then((list: WatchedEntry[]) => setWatchedKeys(new Set(list.map((w) => w.key))))
        .catch(() => undefined);
    };
    const onProfile = (ev: Event): void => {
      if ((ev as CustomEvent<{ bootstrap?: boolean }> | null)?.detail?.bootstrap) return;
      loadMyList();
      loadWatched();
    };
    loadMyList();
    loadWatched();
    window.addEventListener('easyplay:mylist', loadMyList);
    window.addEventListener('easyplay:watched', loadWatched);
    window.addEventListener('easyplay:profiles', onProfile);
    return () => {
      window.removeEventListener('easyplay:mylist', loadMyList);
      window.removeEventListener('easyplay:watched', loadWatched);
      window.removeEventListener('easyplay:profiles', onProfile);
    };
  }, [id]);

  useEffect(() => {
    if (!t) { setMdbRatings(null); return; }
    let alive = true;
    setMdbRatings(null);
    void api.mdblist.ratings(t.type, t.id, t.tmdb)
      .then((res) => { if (alive && res?.items?.length) setMdbRatings(res); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [t?.id, t?.type, t?.tmdb]);

  useEffect(() => {
    if (!t?.tmdb) { setLinksLoaded(true); return; }
    let alive = true;
    const cachedLinks = peekCache<DeeplinkSite[]>(
      `/api/deeplinks?tmdb=${encodeURIComponent(t.tmdb)}&type=${t.type}&season=${season}&episode=${episode ?? 1}${t.anime ? '&anime=1' : ''}`,
      true
    );
    if (cachedLinks) {
      setLinks(cachedLinks);
      setLinksLoaded(true);
    } else {
      setLinksLoaded(false);
    }
    void api.catalog.deeplinks(t.tmdb, t.type, season, episode ?? 1, Boolean(t.anime))
      .then((res) => { if (alive) setLinks(res); })
      .catch(() => { if (alive && !cachedLinks) setLinks([]); })
      .finally(() => { if (alive) setLinksLoaded(true); });
    return () => { alive = false; };
  }, [t?.tmdb, t?.type, t?.anime, season, episode, sitesTick]);

  useEffect(() => {
    if (!t) return;
    let alive = true;
    setSimilar([]);
    setRecRows([]);
    const loadSim = (): void => {
      void api.catalog.similar(t.type, t.id).then((list) => { if (alive) setSimilar(list.slice(0, 20)); }).catch(() => undefined);
    };
    void api.catalog.recs(t.type, t.id)
      .then((rows) => { if (!alive) return; if (rows.length) setRecRows(rows); else loadSim(); })
      .catch(() => { if (alive) loadSim(); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.id]);

  const seasons = useMemo(() => (t ? [...new Set(t.episodes.map((e) => e.season))].sort((a, b) => a - b) : []), [t]);
  const eps = useMemo(() => (t ? t.episodes.filter((e) => e.season === season) : []), [t, season]);

  const siteMetaMap = useMemo(() => {
    const map = new Map<string, SiteItem>();
    for (const key of ['movies', 'tv', 'anime']) {
      for (const s of catalogSites[key] ?? []) {
        if (!s.url || s.index) continue;
        const h = hostOfSite(s.url);
        if (h && !map.has(h)) map.set(h, s);
        const st = h ? siteStem(h) : '';
        if (st && !map.has(`~${st}`)) map.set(`~${st}`, s);
      }
    }
    return map;
  }, [catalogSites]);

  const favHosts = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of favorites) {
      const h = hostOfSite(f.url);
      if (h) map.set(h, f.key);
      map.set(f.url, f.key);
    }
    return map;
  }, [favorites]);

  const orderKind: 'movie' | 'series' | 'anime' = t?.anime ? 'anime' : t?.type === 'series' ? 'series' : 'movie';
  const savedOrder = useMemo(() => sitePrefs.order[orderKind] ?? [], [sitePrefs.order, orderKind]);
  const activeOrder = draftOrder ?? savedOrder;

  const rankedLinks = useMemo(
    () => rankEntries(links, (l) => l.host, (l) => l.url, (l) => Boolean(l.challenged), activeOrder, favHosts, sitePrefs.plays),
    [links, activeOrder, favHosts, sitePrefs.plays]
  );

  const rankedMore = useMemo(() => {
    if (!t) return [];
    const linked = new Set(links.map((l) => cleanHost(l.host)));
    const raw = (t.anime ? catalogSites.anime : catalogSites[t.type === 'movie' ? 'movies' : 'tv']) ?? [];
    const filtered = raw.filter((s) => !s.index && !linked.has(hostOfSite(s.url)));
    return rankEntries(filtered, (s) => hostOfSite(s.url), (s) => s.url, () => false, activeOrder, favHosts, sitePrefs.plays).slice(0, 16);
  }, [t, links, catalogSites, activeOrder, favHosts, sitePrefs.plays]);

  const kindOfLink = useCallback((l: DeeplinkSite): string => {
    const host = cleanHost(l.host);
    const meta = siteMetaMap.get(host) ?? siteMetaMap.get(`~${siteStem(host)}`);
    return classifySiteKind(meta ?? {});
  }, [siteMetaMap]);
  const linkKindCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const l of rankedLinks) {
      const k = kindOfLink(l);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  }, [rankedLinks, kindOfLink]);
  const filteredLinks = useMemo(() => {
    if (kindFilter === 'best') return rankedLinks;
    return rankedLinks.filter((l) => kindOfLink(l) === kindFilter);
  }, [rankedLinks, kindFilter, kindOfLink]);

  const commitMove = useCallback(async (orderToSave?: string[]): Promise<void> => {
    const order = orderToSave ?? draftOrder;
    setMovingStem(null);
    setDraftOrder(null);
    if (!order) return;
    try {
      const res = await api.sitesPrefs.setOrder(orderKind, order);
      setSitePrefs((prev) => ({ ...prev, order: res.order }));
      toast('Site order saved', 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }, [draftOrder, orderKind]);

  const cancelMove = useCallback((): void => { setMovingStem(null); setDraftOrder(null); }, []);

  useEffect(() => {
    if (!movingStem) return;
    const onBack = (e: Event): void => { e.preventDefault(); cancelMove(); };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === 'ArrowLeft' ? -1 : 1;
        setDraftOrder((prev) => {
          const next = prev ? [...prev] : [...new Set(rankedLinks.map((l) => siteStem(l.host)))];
          const idx = next.indexOf(movingStem);
          const swap = idx + dir;
          if (idx < 0 || swap < 0 || swap >= next.length) return next;
          [next[idx], next[swap]] = [next[swap], next[idx]];
          return next;
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void commitMove();
      } else if (e.key === 'Escape' || e.keyCode === 10009 || e.keyCode === 461) {
        e.preventDefault();
        e.stopPropagation();
        cancelMove();
      }
    };
    document.addEventListener('easyplay:back', onBack);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('easyplay:back', onBack);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [movingStem, rankedLinks, commitMove, cancelMove]);

  const label = (host: string, epOverride?: number, seasonOverride?: number): string =>
    `${t?.name ?? ''}${t?.type === 'series' ? ` S${seasonOverride ?? season}E${epOverride ?? episode ?? 1}` : ''} · ${host}`;

  const buildMeta = (useSeason: number, useEp: number) =>
    t ? {
      imdb: t.id, tmdb: t.tmdb, name: t.name, poster: t.poster, backdrop: backdropFor(t) || undefined,
      season: t.type === 'series' ? useSeason : undefined,
      episode: t.type === 'series' ? useEp : undefined,
      anime: t.anime || undefined
    } : undefined;

  const browseQuery = (
    extra: Record<string, string | undefined>,
    useSeason: number,
    useEp: number,
    fromStart: boolean
  ): string => {
    const bd = backdropFor(t);
    const entries: Record<string, string | undefined> = {
      ...extra,
      imdb: t?.id, tmdb: t?.tmdb, name: t?.name,
      fromStart: fromStart ? '1' : undefined,
      poster: t?.poster || undefined,
      backdrop: bd || undefined,
      anime: t?.anime ? '1' : undefined,
      season: t?.type === 'series' ? String(useSeason) : undefined,
      episode: t?.type === 'series' ? String(useEp) : undefined
    };
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(entries)) if (v) q.set(k, v);
    return `/browse?${q.toString()}`;
  };

  const watchOn = async (site: DeeplinkSite, ep?: number, fromStart = false, seasonOverride?: number, siteUrlOverride?: string): Promise<void> => {
    const useSeason = seasonOverride ?? season;
    const useEp = ep ?? episode ?? 1;
    const siteUrl = siteUrlOverride || site.url;
    if (desktop) {
      desktop.openSite(site.url, label(site.host, useEp, useSeason), { meta: buildMeta(useSeason, useEp) });
      toast(`Opening ${site.host} — it finds the stream and starts playing by itself`, 'info');
      return;
    }
    if (t && (await siteEngineAvailable())) {
      navigate(browseQuery({ url: site.url, title: label(site.host, useEp, useSeason), siteUrl, pageUrl: site.url }, useSeason, useEp, fromStart));
      return;
    }
    try {
      const result = await api.extract(site.url);
      if (!result.streams.length) { toast(tt('No stream found by fetch — the server needs Chrome for the site browser'), 'info'); return; }
      const first = result.streams[0];
      openPlayer({
        url: first.url, title: label(site.host, useEp, useSeason), type: first.type, headers: first.headers,
        site: site.host, siteUrl, pageUrl: site.url, fromStart: fromStart || undefined,
        seriesKey: t ? `${t.id}-s${useSeason}` : undefined, tmdb: t?.tmdb, imdb: t?.id, name: t?.name,
        poster: t?.poster, backdrop: backdropFor(t) || undefined, season: useSeason, episode: useEp, anime: t?.anime
      });
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const searchOnSite = (s: SiteEntry, fromStart = false, epOverride?: number, seasonOverride?: number): void => {
    if (!t) return;
    const useSeason = seasonOverride ?? season;
    const useEp = epOverride ?? episode ?? 1;
    const year = (t.year || '').split('–')[0];
    if (desktop) {
      desktop.openSite(s.url, label(s.name, useEp, useSeason), { search: t.name, year, meta: buildMeta(useSeason, useEp) });
      toast(`Opening ${s.name} — it searches for “${t.name}” and plays it`, 'info');
      return;
    }
    navigate(browseQuery({ url: s.url, search: t.name, title: `${t.name} · ${s.name}`, year, siteUrl: s.url }, useSeason, useEp, fromStart));
  };

  const buildRaceSites = useCallback((linksList: DeeplinkSite[], titleName: string): RaceSiteInput[] => [
    ...linksList.map((x) => {
      const c = cleanHost(x.host);
      const m = siteMetaMap.get(c) ?? siteMetaMap.get(`~${siteStem(c)}`);
      return { url: x.url, host: x.host, has4k: Boolean(m?.tags?.some((tg) => /4k/i.test(tg))) };
    }),
    ...rankedMore.map((s) => ({ url: s.url, host: s.name, search: true, query: titleName, has4k: Boolean(s.tags?.some((tg) => /4k/i.test(tg))) }))
  ], [siteMetaMap, rankedMore]);

  const buildRacePayload = (
    sites: RaceSiteInput[],
    useSeason: number,
    useEp: number,
    opts?: { skipSticky?: boolean; preferredHost?: string; preferredUrl?: string }
  ) => {
    const exactKey = t!.type === 'series' ? `${t!.id}:s${useSeason}:e${useEp}` : t!.id;
    const exactSticky = titleSources[exactKey];
    const seriesSticky = exactSticky || titleSources[t!.id] || (t!.tmdb ? titleSources[t!.tmdb] : undefined);
    const preferredHost = !opts?.skipSticky ? (opts?.preferredHost || seriesSticky?.host) : undefined;
    const preferredUrl = !opts?.skipSticky ? (opts?.preferredUrl || (exactSticky ? exactSticky.pageUrl || exactSticky.siteUrl : undefined)) : undefined;
    const settingMaxQ = Number(lsGet('easyplay.maxQuality', '0')) || 0;
    const profileMaxRes = autoPlayProfile.enabled !== false && typeof autoPlayProfile.maxResolution === 'number' && autoPlayProfile.maxResolution > 0
      ? autoPlayProfile.maxResolution
      : 0;
    const maxQuality = settingMaxQ > 0 && profileMaxRes > 0
      ? Math.min(settingMaxQ, profileMaxRes)
      : (settingMaxQ || (profileMaxRes > 0 && profileMaxRes < 2160 ? profileMaxRes : 0));
    const cacheKey = `${t!.id}:${t!.type}:${useSeason}:${useEp}`;
    const year = (t!.year || '').split('–')[0];
    return {
      cacheKey, exactKey, year, preferredHost,
      payload: {
        sites, title: t!.name, year, cacheKey, titleKey: exactKey, imdb: t!.id, tmdb: t!.tmdb,
        mediaType: (t!.type === 'series' ? 'series' : 'movie') as 'movie' | 'series',
        season: t!.type === 'series' ? useSeason : undefined,
        episode: t!.type === 'series' ? useEp : undefined,
        preferredHost, preferredUrl, skipSticky: opts?.skipSticky,
        streamAddons: streamAddons.length ? streamAddons : undefined,
        maxQuality: maxQuality || undefined,
        autoPlayProfile,
        meta: buildMeta(useSeason, useEp)
      }
    };
  };

  const runSmartAutoPlay = async (opts: {
    linksList?: DeeplinkSite[]; seasonNum?: number; epNum?: number; fromStart?: boolean;
    skipSticky?: boolean; preferredHost?: string; preferredUrl?: string; fallbackFn: () => void;
  }): Promise<void> => {
    if (!t) return;
    const useSeason = opts.seasonNum ?? season;
    const useEp = opts.epNum ?? episode ?? 1;
    const candidateSites = buildRaceSites(opts.linksList ?? rankedLinks, t.name);
    const hasAddons = streamAddons.length > 0 || hasDebrid;
    if (!candidateSites.length && !hasAddons) {
      opts.fallbackFn();
      return;
    }
    const built = buildRacePayload(candidateSites, useSeason, useEp, opts);
    let canceled = false;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = built.cacheKey;
    raceCancelRef.current = () => {
      canceled = true;
      activeCacheKeyRef.current = '';
      desktop?.cancelRace?.();
      if (!desktop?.cancelRace && activeRaceIdRef.current) void api.site.cancelRace(activeRaceIdRef.current).catch(() => undefined);
    };
    setRacing({ active: true, title: t.name, subtitle: t.type === 'series' ? `Season ${useSeason} · Episode ${useEp}` : built.year || 'Movie', stickyHost: built.preferredHost });

    try {
      const result: RaceResult = desktop?.raceSites ? await desktop.raceSites(built.payload) : await api.site.race(built.payload);
      if (canceled) {
        if (result.winner?.siteSession) void api.site.close(result.winner.siteSession).catch(() => undefined);
        return;
      }
      setRacing(null);
      raceCancelRef.current = null;
      activeRaceIdRef.current = '';
      activeCacheKeyRef.current = '';
      if (result.ok && result.winner) {
        const rawPool: RaceStreamCandidate[] = [result.winner];
        const seenPool = new Set<string>([result.winner.url]);
        if (Array.isArray(result.backups)) {
          for (let i = 0; i < result.backups.length; i++) {
            const b = result.backups[i];
            if (b && b.url && !seenPool.has(b.url)) {
              seenPool.add(b.url);
              rawPool.push(b);
            }
          }
        }
        let rankedPool = rawPool;
        if (autoPlayProfile.enabled !== false && rawPool.length > 1) {
          const scored = rawPool.map((item, idx) => ({ item, pScore: scoreStreamCandidate(item, autoPlayProfile), idx }));
          scored.sort((a, b) => (b.pScore - a.pScore) || (a.idx - b.idx));
          rankedPool = scored.map((x) => x.item);
        }
        const w = rankedPool[0];
        const orderedBackups = rankedPool.slice(1);
        toast(`${w.host} · ${w.qualityLabel || 'Auto'} · ${(w.ttfbMs / 1000).toFixed(2)}s${result.stickyHit && w.url === result.winner.url ? ' · remembered' : result.fromCache ? ' · instant' : ''}`, 'ok');
        ui.set({ browseChain: null });
        openPlayer({
          url: w.url, title: label(w.host, useEp, useSeason), type: w.type, headers: w.headers, subtitles: w.subtitles,
          site: w.host, siteUrl: w.siteUrl, pageUrl: w.pageUrl, siteSession: w.siteSession,
          fromStart: opts.fromStart || undefined, seriesKey: t.type === 'series' ? `${t.id}-s${useSeason}` : undefined,
          tmdb: t.tmdb, imdb: t.id, name: t.name, poster: t.poster, backdrop: backdropFor(t) || undefined,
          season: t.type === 'series' ? useSeason : undefined, episode: t.type === 'series' ? useEp : undefined,
          anime: t.anime, qualityHint: w.qualityLabel, ttfbMs: w.ttfbMs, via: w.via,
          backups: orderedBackups.map((b) => ({ url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles, host: b.host, pageUrl: b.pageUrl, qualityLabel: b.qualityLabel, ttfbMs: b.ttfbMs, label: b.label, meta: b.meta })),
          raceContext: {
            sites: candidateSites, title: t.name, year: built.year, cacheKey: built.cacheKey, titleKey: built.exactKey,
            imdb: t.id, tmdb: t.tmdb, anime: t.anime || undefined,
            mediaType: t.type === 'series' ? 'series' : 'movie',
            season: t.type === 'series' ? useSeason : undefined,
            episode: t.type === 'series' ? useEp : undefined,
            streamAddons: streamAddons.length ? streamAddons : undefined
          }
        });
        return;
      }
    } catch { /* fall through */ }
    if (canceled) return;
    setRacing(null);
    raceCancelRef.current = null;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = '';
    opts.fallbackFn();
  };

  const closeStreamPicker = useCallback((closeSessions = true, restoreFocus = closeSessions, keepSessionId?: string): void => {
    pickerGenRef.current += 1;
    pickerCancelRef.current?.(keepSessionId);
    pickerCancelRef.current = null;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = '';
    setPicker((prev) => {
      if (closeSessions && prev.streams.length) {
        for (let i = 0; i < prev.streams.length; i++) {
          const sid = prev.streams[i].siteSession;
          if (sid && sid !== keepSessionId) void api.site.close(sid).catch(() => undefined);
        }
      }
      return PICKER_INITIAL;
    });
    const prevEl = pickerPrevFocusRef.current;
    pickerPrevFocusRef.current = null;
    if (restoreFocus) {
      window.setTimeout(() => {
        if (prevEl && document.contains(prevEl)) prevEl.focus();
      }, 0);
    }
  }, []);

  const stopStreamScan = useCallback((): void => {
    pickerGenRef.current += 1;
    pickerCancelRef.current?.();
    pickerCancelRef.current = null;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = '';
    setPicker((prev) => (prev.open ? { ...prev, loading: false, progress: undefined } : prev));
  }, []);

  useEffect(() => {
    if (!picker.open) return;
    const focusTimer = window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>('.stream-picker .stream-row[data-nav], .stream-picker button[data-nav]');
      el?.focus();
    }, 30);
    return () => window.clearTimeout(focusTimer);
  }, [picker.open]);

  useEffect(() => {
    if (!picker.open) return;
    const onBackEv = (ev: Event): void => { ev.preventDefault(); closeStreamPicker(); };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape' || ev.key === 'GoBack' || ev.key === 'BrowserBack' || ev.key === 'XF86Back' || ev.keyCode === 10009 || ev.keyCode === 461 || ev.keyCode === 462) {
        ev.preventDefault();
        ev.stopPropagation();
        closeStreamPicker();
      }
    };
    document.addEventListener('easyplay:back', onBackEv);
    window.addEventListener('keydown', onKey, true);
    let alive = true;
    const pollTimer = picker.loading && !desktop?.raceSites
      ? window.setInterval(() => {
          void api.site.raceProgress(activeCacheKeyRef.current || undefined).then((p) => {
            if (!alive || !p.active || !p.raceId) return;
            activeRaceIdRef.current = p.raceId;
            setPicker((prev) => prev.open && prev.loading ? {
              ...prev,
              streams: Array.isArray(p.streams) && p.streams.length ? p.streams : prev.streams,
              progress: {
                raceId: p.raceId!, activeHosts: p.activeHosts ?? [], tried: p.tried ?? 0, total: p.total ?? 0,
                bestQuality: p.bestQuality ?? '', bestHost: p.bestHost ?? '', elapsedMs: p.elapsedMs ?? 0,
                streams: p.streams
              }
            } : prev);
          }).catch(() => undefined);
        }, 400)
      : undefined;
    return () => {
      alive = false;
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
      document.removeEventListener('easyplay:back', onBackEv);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [picker.open, picker.loading, desktop, closeStreamPicker]);

  const openStreamPickerFor = (seasonOverride?: number, epOverride?: number): void => {
    if (!t || racing?.active) return;
    if (!picker.open) pickerPrevFocusRef.current = document.activeElement as HTMLElement | null;
    pickerCancelRef.current?.();
    pickerCancelRef.current = null;
    const gen = ++pickerGenRef.current;
    const useSeason = seasonOverride ?? season;
    const useEp = t.type === 'series' ? (epOverride ?? episode ?? eps[0]?.number ?? 1) : 1;
    if (seasonOverride !== undefined && seasonOverride !== season) setSeason(seasonOverride);
    if (epOverride !== undefined) setEpisode(epOverride);

    setPicker({
      open: true, loading: true, streams: [], error: '', filter: 'all', provider: 'all', sort: 'best',
      useSeason, useEp, candidateSites: [], year: (t.year || '').split('–')[0], cacheKey: '', exactKey: ''
    });

    void (async () => {
      let useLinks = seasonOverride !== undefined && seasonOverride !== season ? [] : rankedLinks;
      if (t.type === 'series' && t.tmdb && (!useLinks.length || useEp !== (episode ?? 1))) {
        useLinks = await api.catalog.deeplinks(t.tmdb, 'series', useSeason, useEp, Boolean(t.anime)).catch(() => rankedLinks);
      }
      if (gen !== pickerGenRef.current) return;
      const candidateSites = buildRaceSites(useLinks, t.name);
      if (!candidateSites.length && !streamAddons.length && !hasDebrid) {
        setPicker((prev) => prev.open ? { ...prev, loading: false, error: 'No sources enabled for this title.' } : prev);
        return;
      }
      const built = buildRacePayload(candidateSites, useSeason, useEp, { skipSticky: true });
      const enumPayload: RaceRequestPayload = {
        ...built.payload,
        streamAddons: streamAddons.length ? streamAddons : undefined,
        skipSticky: true,
        forceFresh: true,
        enumerate: true,
        maxResults: 16,
        enumerateBudgetMs: 16_000
      };
      activeRaceIdRef.current = '';
      activeCacheKeyRef.current = built.cacheKey;
      pickerCancelRef.current = (keepSessionId?: string) => {
        activeCacheKeyRef.current = '';
        desktop?.cancelRace?.();
        if (!desktop?.cancelRace && activeRaceIdRef.current) {
          void api.site.cancelRace(activeRaceIdRef.current, keepSessionId).catch(() => undefined);
        }
      };
      setPicker((prev) => prev.open ? {
        ...prev, candidateSites, year: built.year, cacheKey: built.cacheKey, exactKey: built.exactKey
      } : prev);

      try {
        const result: RaceResult = desktop?.raceSites
          ? await desktop.raceSites(enumPayload)
          : await api.site.race(enumPayload);
        if (gen !== pickerGenRef.current) {
          if (result.winner?.siteSession) void api.site.close(result.winner.siteSession).catch(() => undefined);
          return;
        }
        pickerCancelRef.current = null;
        activeRaceIdRef.current = '';
        activeCacheKeyRef.current = '';
        const combined: RaceStreamCandidate[] = [];
        const seen = new Set<string>();
        const rawList: RaceStreamCandidate[] = [];
        if (result.winner) rawList.push(result.winner);
        if (Array.isArray(result.backups)) {
          for (let i = 0; i < result.backups.length; i++) rawList.push(result.backups[i]);
        }
        for (let i = 0; i < rawList.length; i++) {
          const item = rawList[i];
          if (!item || !item.url || seen.has(item.url)) continue;
          seen.add(item.url);
          combined.push(item);
        }
        setPicker((prev) => prev.open ? {
          ...prev,
          loading: false,
          streams: combined,
          error: combined.length ? '' : (result.error || 'No playable streams found right now.'),
          progress: undefined
        } : prev);
      } catch (err) {
        if (gen !== pickerGenRef.current) return;
        pickerCancelRef.current = null;
        activeRaceIdRef.current = '';
        activeCacheKeyRef.current = '';
        setPicker((prev) => prev.open ? {
          ...prev,
          loading: false,
          error: (err as Error).message || 'Could not scan sources',
          progress: undefined
        } : prev);
      }
    })();
  };

  const playPickedStream = (chosen: RaceStreamCandidate): void => {
    if (!t) return;
    const allStreams = picker.streams;
    const remainingBackups: NonNullable<Parameters<typeof openPlayer>[0]['backups']> = [];
    for (let i = 0; i < allStreams.length; i++) {
      const b = allStreams[i];
      if (b.url === chosen.url) continue;
      if (b.siteSession && b.siteSession !== chosen.siteSession) {
        void api.site.close(b.siteSession).catch(() => undefined);
      }
      remainingBackups.push({
        url: b.url, type: b.type, headers: b.headers, subtitles: b.subtitles,
        host: b.host, pageUrl: b.pageUrl, qualityLabel: b.qualityLabel, ttfbMs: b.ttfbMs, label: b.label, meta: b.meta
      });
    }
    const { useSeason, useEp, candidateSites, year, cacheKey, exactKey } = picker;
    closeStreamPicker(false, false, chosen.siteSession);
    toast(`${chosen.host} · ${streamQualityText(chosen)} · ${(chosen.ttfbMs / 1000).toFixed(2)}s`, 'ok');
    ui.set({ browseChain: null });
    openPlayer({
      url: chosen.url, title: label(chosen.host, useEp, useSeason), type: chosen.type, headers: chosen.headers, subtitles: chosen.subtitles,
      site: chosen.host, siteUrl: chosen.siteUrl, pageUrl: chosen.pageUrl, siteSession: chosen.siteSession,
      seriesKey: t.type === 'series' ? `${t.id}-s${useSeason}` : undefined,
      tmdb: t.tmdb, imdb: t.id, name: t.name, poster: t.poster, backdrop: backdropFor(t) || undefined,
      season: t.type === 'series' ? useSeason : undefined, episode: t.type === 'series' ? useEp : undefined,
      anime: t.anime, qualityHint: chosen.qualityLabel, ttfbMs: chosen.ttfbMs, via: chosen.via,
      backups: remainingBackups,
      raceContext: {
        sites: candidateSites, title: t.name, year, cacheKey, titleKey: exactKey,
        imdb: t.id, tmdb: t.tmdb, anime: t.anime || undefined,
        mediaType: t.type === 'series' ? 'series' : 'movie',
        season: t.type === 'series' ? useSeason : undefined,
        episode: t.type === 'series' ? useEp : undefined,
        streamAddons: streamAddons.length ? streamAddons : undefined
      }
    });
  };
  const openStreamPicker = (): void => openStreamPickerFor();

  const chainSites = useMemo(
    () => (t ? [...rankedLinks.map((x) => ({ url: x.url, host: x.host })), ...rankedMore.map((s) => ({ url: s.url, host: s.name, search: true, query: t.name }))] : []),
    [rankedLinks, rankedMore, t]
  );

  useEffect(() => {
    if (!t || !linksLoaded || !smartAutoPlay || racing?.active || picker.open) return;
    const useSeason = episode === null && t.type === 'series' && continueEntry?.season ? continueEntry.season : season;
    const useEp = episode ?? (t.type === 'series' && continueEntry?.episode ? continueEntry.episode : 1);
    const cacheKey = `${t.id}:${t.type}:${useSeason}:${useEp}`;
    if (warmKeyRef.current === cacheKey) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      if (!alive) return;
      void (async () => {
        const hasAddons = streamAddons.length > 0 || hasDebrid;
        if (!hasAddons && !desktop?.warmRace && (desktop || !(await siteEngineAvailable()))) return;
        if (!alive) return;
        let warmLinks = rankedLinks;
        if (t.type === 'series' && t.tmdb && (useSeason !== season || useEp !== (episode ?? 1))) {
          warmLinks = await api.catalog.deeplinks(t.tmdb, 'series', useSeason, useEp, Boolean(t.anime)).catch(() => rankedLinks);
        }
        if (!alive) return;
        const candidateSites = buildRaceSites(warmLinks, t.name);
        if (!candidateSites.length && !hasAddons) return;
        warmKeyRef.current = cacheKey;
        const { payload } = buildRacePayload(candidateSites, useSeason, useEp);
        await (desktop?.warmRace ? desktop.warmRace(payload) : api.site.warmRace(payload)).catch(() => undefined);
      })();
    }, 0);
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.id, t?.type, linksLoaded, season, episode, continueEntry?.season, continueEntry?.episode, rankedLinks, rankedMore, smartAutoPlay, streamAddons, desktop, racing?.active, picker.open]);

  useEffect(() => {
    const origins: string[] = [];
    for (const l of rankedLinks.slice(0, 4)) {
      try { const o = new URL(l.url).origin; if (o && !origins.includes(o)) origins.push(o); } catch { /* ignore */ }
    }
    const els = origins.map((href) => {
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = href;
      link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
      return link;
    });
    return () => { els.forEach((el) => el.remove()); };
  }, [rankedLinks]);

  useEffect(() => () => {
    pickerGenRef.current += 1;
    pickerCancelRef.current?.();
    pickerCancelRef.current = null;
    if (!warmKeyRef.current) return;
    warmKeyRef.current = '';
    if (desktop?.cancelWarmRace) desktop.cancelWarmRace();
    else void api.site.cancelWarm().catch(() => undefined);
  }, [desktop]);

  const startChainFrom = (i: number): void => {
    if (!t || !desktop) return;
    const list = chainSites.slice(i);
    if (!list.length) { toast(tt('No supported sites in your catalog for this title — add sources'), 'info'); return; }
    desktop.openSiteChain(list, t.name, (t.year || '').split('–')[0], buildMeta(season, episode ?? 1));
    toast(`Auto-playing across ${list.length} sites — it lands on the first one that works`, 'info');
  };

  const startWebChain = async (i: number, epOverride?: number, linksOverride?: DeeplinkSite[], fromStart = false, seasonOverride?: number): Promise<void> => {
    if (!t) return;
    const useSeason = seasonOverride ?? season;
    const fullList: Array<{ url: string; host: string; search?: boolean; query?: string }> = [
      ...(linksOverride ?? rankedLinks).map((x) => ({ url: x.url, host: x.host })),
      ...rankedMore.map((s) => ({ url: s.url, host: s.name, search: true, query: t.name }))
    ];
    const item = fullList[i];
    if (!item) return;
    const epNum = epOverride ?? episode ?? 1;
    if (!(await siteEngineAvailable())) { await watchOn({ host: item.host, url: item.url }, epNum, fromStart, useSeason); return; }
    const year = (t.year || '').split('–')[0];
    const titleLabel = label(item.host, epNum, useSeason);
    ui.set({ browseChain: { sites: fullList, idx: i, meta: { title: titleLabel, year, ...buildMeta(useSeason, epNum), fromStart: fromStart || undefined } } });
    navigate(browseQuery({ url: item.url, title: titleLabel, chain: '1', siteUrl: item.url, search: item.search ? t.name : undefined, year: item.search ? year : undefined }, useSeason, epNum, fromStart));
  };

  const classicPlay = (useLinks: DeeplinkSite[], useSeason: number, useEp: number, fromStart = false): void => {
    if (!desktop && (useLinks.length || rankedMore.length)) { void startWebChain(0, useEp, useLinks, fromStart, useSeason); return; }
    if (useLinks.length) void watchOn({ host: useLinks[0].host, url: useLinks[0].url }, useEp, fromStart, useSeason);
    else if (rankedMore.length) searchOnSite(rankedMore[0], fromStart, useEp, useSeason);
    else toast(tt('No supported sites in your catalog for this title — add sources'), 'info');
  };

  const playEpisode = (n: number, seasonOverride?: number, fromStart = false): void => {
    const targetSeason = seasonOverride ?? season;
    if (seasonOverride !== undefined && seasonOverride !== season) setSeason(seasonOverride);
    setEpisode(n);
    void (async () => {
      if (!t) return;
      let useLinks = seasonOverride !== undefined && seasonOverride !== season ? [] : rankedLinks;
      if (!useLinks.length && t.tmdb && !streamAddons.length && !hasDebrid) {
        useLinks = await api.catalog.deeplinks(t.tmdb, 'series', targetSeason, n, Boolean(t.anime)).catch(() => []);
        if (useLinks.length) setLinks(useLinks);
      }
      if (!useLinks.length && !rankedMore.length && !streamAddons.length && !hasDebrid) { toast(tt('No supported sites in your catalog for this title — add sources'), 'info'); return; }
      const fallback = (): void => classicPlay(useLinks, targetSeason, n, fromStart);
      if (smartAutoPlay || streamAddons.length > 0 || hasDebrid) await runSmartAutoPlay({ linksList: useLinks, seasonNum: targetSeason, epNum: n, fromStart, fallbackFn: fallback });
      else fallback();
    })();
  };

  const primaryPlay = (): void => {
    if (!t) return;
    if (t.type === 'series' && (smartAutoPlay || streamAddons.length > 0 || hasDebrid)) { playEpisode(episode ?? eps[0]?.number ?? 1, season); return; }
    const fallback = (): void => {
      if (chainSites.length) { if (desktop) startChainFrom(0); else void startWebChain(0); return; }
      if (t.type === 'series') playEpisode(eps[0]?.number ?? 1);
      else classicPlay(rankedLinks, season, 1);
    };
    if ((smartAutoPlay && chainSites.length) || streamAddons.length > 0 || hasDebrid) void runSmartAutoPlay({ fallbackFn: fallback });
    else fallback();
  };

  const resumeOrRestart = (fromStart: boolean): void => {
    if (!t || !continueEntry) return;
    const useSeason = t.type === 'series' ? (continueEntry.season ?? season) : season;
    const useEp = t.type === 'series' ? (continueEntry.episode ?? episode ?? 1) : 1;
    if (t.type === 'series' && continueEntry.season) {
      setSeason(continueEntry.season);
      if (continueEntry.episode) setEpisode(continueEntry.episode);
    }
    const rememberedUrl = continueEntry.pageUrl || continueEntry.siteUrl;
    const rememberedHost = rememberedUrl ? (hostOfSite(rememberedUrl) || rankedLinks[0]?.host || t.name) : undefined;
    const fallback = (): void => {
      if (rememberedUrl && rememberedHost) void watchOn({ host: rememberedHost, url: rememberedUrl }, useEp, fromStart, useSeason, continueEntry.siteUrl || rememberedUrl);
      else classicPlay(rankedLinks, useSeason, useEp, fromStart);
    };
    if ((smartAutoPlay && chainSites.length) || streamAddons.length > 0 || hasDebrid) {
      void runSmartAutoPlay({ seasonNum: useSeason, epNum: useEp, fromStart, preferredHost: rememberedHost, preferredUrl: rememberedUrl, fallbackFn: fallback });
    } else fallback();
  };

  const providerOptions = useMemo(() => extractProviderOptions(picker.streams), [picker.streams]);
  const filterCounts = useMemo(() => {
    const base = picker.provider && picker.provider !== 'all'
      ? picker.streams.filter((s) => {
          const h = (s.host || '').replace(/^www\./i, '').toLowerCase();
          const k = h && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/.test(h) ? h : (s.via === 'addon' ? 'addon' : 'direct');
          return k === picker.provider;
        })
      : picker.streams;
    let c4k = 0, c1080 = 0, c720 = 0, cHdr = 0, cCached = 0;
    for (let i = 0; i < base.length; i++) {
      const b = streamQualityBucket(base[i]);
      if (b === '4k') c4k++;
      else if (b === '1080') c1080++;
      else if (b === '720') c720++;
      if (base[i].meta?.hdr) cHdr++;
      if (base[i].meta?.cached) cCached++;
    }
    return { all: base.length, '4k': c4k, '1080': c1080, '720': c720, hdr: cHdr, cached: cCached };
  }, [picker.streams, picker.provider]);
  const hasHdrStreams = filterCounts.hdr > 0;
  const hasCachedStreams = filterCounts.cached > 0;
  const dvFallbackActive = autoPlayProfile.enabled !== false && Boolean(autoPlayProfile.avoidDolbyVision);
  const sizeCapGb = autoPlayProfile.enabled !== false && typeof autoPlayProfile.maxSizeGb === 'number' && autoPlayProfile.maxSizeGb > 0
    ? autoPlayProfile.maxSizeGb
    : 0;
  const filteredPickerStreams = useMemo(
    () => filterAndSortStreams(picker.streams, {
      quality: picker.filter,
      provider: picker.provider,
      sort: picker.sort,
      profile: autoPlayProfile
    }),
    [picker.streams, picker.filter, picker.provider, picker.sort, autoPlayProfile]
  );

  useEffect(() => {
    if (!autoplay || !t || !settingsLoaded || (resume && !continueLoaded) || (!linksLoaded && !streamAddons.length && !hasDebrid)) return;
    const fireKey = `${normType}:${id}:${resume ? 'r' : 'a'}`;
    if (autoplayFiredRef.current === fireKey) return;
    autoplayFiredRef.current = fireKey;
    try {
      const cleanHash = `#/title/${normType}/${id}`;
      if (window.location.hash !== cleanHash) window.history.replaceState(null, '', cleanHash);
    } catch { /* ignore */ }
    const hasAnySource = chainSites.length > 0 || streamAddons.length > 0 || hasDebrid;
    if (!hasAnySource) return;
    if (resume && continueEntry) {
      const upNext = t.type === 'series' && continueEntry.done ? nextEpisodeAfter(t.episodes, continueEntry.season, continueEntry.episode) : null;
      if (upNext) { playEpisode(upNext.number, upNext.season); return; }
      resumeOrRestart(false);
      return;
    }
    if (!smartAutoPlay) { openStreamPicker(); return; }
    primaryPlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoplay, resume, t, settingsLoaded, continueLoaded, linksLoaded, normType, id]);

  if (!t) {
    return (
      <div className="screen">
        <div className="skel skel-hero" />
        <div className="skel-row">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}</div>
      </div>
    );
  }

  const backdrop = backdropFor(t);
  const poster = posterFor(t);
  const nextEp = t.type === 'series' && continueEntry?.done ? nextEpisodeAfter(t.episodes, continueEntry.season, continueEntry.episode) : null;

  const allSeasonWatched = t.type === 'series' && eps.length > 0 && eps.every((e) => watchedKeys.has(`${t.id}:s${e.season}:e${e.number}`));
  const titleWatchedKey = t.type === 'series' && episode ? `${t.id}:s${season}:e${episode}` : t.id;
  const isTitleWatched = t.type === 'series' && !episode
    ? allSeasonWatched
    : Boolean(titleWatchedKey && watchedKeys.has(titleWatchedKey));

  const toggleSeasonWatched = async (): Promise<void> => {
    if (!t || t.type !== 'series' || !eps.length) return;
    const nextWatched = !allSeasonWatched;
    const epNums = eps.map((e) => e.number);
    setWatchedKeys((prev) => {
      const n = new Set(prev);
      for (const epNum of epNums) {
        const k = `${t.id}:s${season}:e${epNum}`;
        if (nextWatched) n.add(k); else n.delete(k);
      }
      return n;
    });
    try {
      const res = await api.watched.batch({ imdb: t.id, season, episodes: epNums, title: t.name, watched: nextWatched });
      if (Array.isArray(res.list)) setWatchedKeys(new Set(res.list.map((w) => w.key)));
      toast(nextWatched ? `Marked Season ${season} watched (${epNums.length} episodes)` : `Marked Season ${season} unwatched`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not update season watched state', 'error');
    }
  };

  const toggleWatchedState = async (epSeason?: number, epNum?: number, label?: string): Promise<void> => {
    if (!t) return;
    const key = epSeason && epNum ? `${t.id}:s${epSeason}:e${epNum}` : t.id;
    const nextWatched = !watchedKeys.has(key);
    setWatchedKeys((prev) => {
      const n = new Set(prev);
      if (nextWatched) n.add(key); else n.delete(key);
      return n;
    });
    try {
      const res = await api.watched.toggle({
        imdb: t.id,
        type: t.type,
        season: epSeason,
        episode: epNum,
        title: label || t.name,
        watched: nextWatched
      });
      if (Array.isArray(res.list)) setWatchedKeys(new Set(res.list.map((w) => w.key)));
      toast(res.watched ? `Marked ${label || t.name} watched` : `Marked ${label || t.name} unwatched`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not update watched state', 'error');
    }
  };

  return (
    <div className="tscreen">
      <div className="t-hero" style={!lowMem && backdrop ? { backgroundImage: `url(${backdrop})` } : undefined}>
        <button className="back-btn t-back" data-nav onClick={goBack}>← Back</button>
        <div className="t-shade" />
        <div className="t-inner">
          {!lowMem && (
            <div className="t-poster">
              {poster ? <img src={poster} alt="" onError={(e) => (e.currentTarget.style.display = 'none')} /> : <div className="poster-ph">🎬</div>}
            </div>
          )}
          <div className="t-info">
            {t.logo && !logoFailed ? (
              <><img className="t-logo" src={t.logo} alt={t.name} onError={() => setLogoFailed(true)} /><h1 className="sr-only">{t.name}</h1></>
            ) : (
              <h1>{t.name}</h1>
            )}
            <div className="t-pills">
              {t.year && <span className="t-pill">{t.year}</span>}
              {t.rating && (t.id.startsWith('tt') ? <span className="imdb-badge"><b>IMDb</b> {t.rating}</span> : <span className="t-pill star">★ {t.rating}</span>)}
              {t.rt && <span className="t-pill">🍅 {t.rt}</span>}
              {t.metascore && <span className="t-pill">MC {t.metascore}</span>}
              {mdbRatings?.items?.filter((r) => {
                if (r.source === 'IMDb' && t.rating) return false;
                if (r.source === 'RT' && t.rt) return false;
                if (r.source === 'Metacritic' && t.metascore) return false;
                return true;
              }).map((r) => (
                <span key={r.source} className="t-pill mdb-pill" title={`MDBList · ${r.source}`}>
                  <b>{r.source}</b> {r.value ?? r.score}
                </span>
              ))}
              {t.ageRating && <span className="age-badge">{t.ageRating}</span>}
              {t.runtime && <span className="t-pill">{t.runtime}</span>}
              {t.anime && <span className="t-pill">Anime</span>}
              {t.genres.split(' · ').filter(Boolean).map((g) => <span key={g} className="t-pill">{g}</span>)}
            </div>
            {t.overview && <p className="t-ov">{t.overview}</p>}
            {(t.director || t.writer || t.country || t.awards) && (
              <div className="t-credits">
                {t.director && <span><b>Director</b> {t.director}</span>}
                {t.writer && <span><b>Writer</b> {t.writer}</span>}
                {t.country && <span><b>From</b> {t.country}</span>}
                {t.awards && <span><b>Awards</b> {t.awards}</span>}
              </div>
            )}
            {((lowMem && (t.people?.length || t.cast?.length)) || (!lowMem && !t.people?.length && t.cast?.length)) && (
              <div className="t-pills t-cast">
                {(lowMem ? (t.people?.length ? t.people.map((p) => p.name) : t.cast) ?? [] : t.cast ?? []).slice(0, 8).map((n) => (
                  <button key={n} type="button" className="t-pill t-cast-btn" data-nav onClick={() => openPerson(n)}>{n}</button>
                ))}
              </div>
            )}
            <div className="t-actions">
              <button className="play-fab" data-nav onClick={primaryPlay} title="Play"><IconPlay size={26} /></button>
              {nextEp ? (
                <button className="t-listbtn primary" data-nav onClick={() => playEpisode(nextEp.number, nextEp.season)}>
                  <IconPlay size={18} /><span>{`Next · S${nextEp.season}E${nextEp.number}`}</span>
                </button>
              ) : continueEntry && (continueEntry.position > 0 || continueEntry.pageUrl || continueEntry.siteUrl) ? (
                <>
                  <button className="t-listbtn primary" data-nav onClick={() => resumeOrRestart(false)}>
                    <IconPlay size={18} />
                    <span>{`Resume${t.type === 'series' && continueEntry.season && continueEntry.episode ? ` S${continueEntry.season}E${continueEntry.episode}` : ''}${hostOfSite(continueEntry.siteUrl || continueEntry.pageUrl || '') ? ` on ${hostOfSite(continueEntry.siteUrl || continueEntry.pageUrl || '')}` : ''}`}</span>
                  </button>
                  <button className="t-listbtn" data-nav onClick={() => resumeOrRestart(true)}>
                    <IconRestart size={18} /><span>Restart</span>
                  </button>
                </>
              ) : null}
              {(chainSites.length > 0 || streamAddons.length > 0 || hasDebrid) && (
                <button className="t-listbtn" data-nav onClick={openStreamPicker} title="Pick stream source">
                  <IconServers size={18} /><span>Sources</span>
                </button>
              )}
              <button
                className="t-listbtn"
                data-nav
                title="My list"
                onClick={() =>
                  void api.mylist.toggle({ id: t.id, name: t.name, type: t.type, poster: t.poster, year: t.year })
                    .then((out) => { setInList(out.added); toast(out.added ? 'Added to My list' : 'Removed from My list', 'ok'); })
                    .catch((err) => toast((err as Error).message, 'error'))
                }
              >
                {inList ? <IconCheck size={18} /> : <IconAdd size={18} />}
                <span>{inList ? 'In My list' : 'My list'}</span>
              </button>
              <button
                className={`t-listbtn ${isTitleWatched ? 'is-watched' : ''}`}
                data-nav
                title={isTitleWatched ? 'Mark unwatched' : 'Mark watched'}
                onClick={() => {
                  if (t.type === 'series' && !episode && eps.length) { void toggleSeasonWatched(); return; }
                  void toggleWatchedState(
                    t.type === 'series' && episode ? season : undefined,
                    t.type === 'series' && episode ? episode : undefined,
                    t.type === 'series' && episode ? `${t.name} S${season}E${episode}` : t.name
                  );
                }}
              >
                <IconCheck size={18} />
                <span>
                  {t.type === 'series' && !episode
                    ? (allSeasonWatched ? `S${season} watched` : `Mark S${season} watched`)
                    : (isTitleWatched ? 'Watched' : 'Mark watched')}
                </span>
              </button>
              {t.trailer && (
                <button
                  className="t-listbtn"
                  data-nav
                  onClick={() => {
                    const raw = String(t.trailer ?? '').trim();
                    const watchUrl = /^https?:\/\//i.test(raw)
                      ? raw
                      : `https://www.youtube.com/watch?v=${encodeURIComponent(raw)}`;
                    const embedUrl = youtubeEmbedUrl(raw);
                    if (embedUrl) {
                      setTrailerModal({ embedUrl, watchUrl });
                      return;
                    }
                    if (!openSafeExternalUrl(watchUrl)) toast('Invalid trailer link', 'error');
                  }}
                  title={tr('title.trailer')}
                >
                  <IconMovies size={18} /><span>{tr('title.trailer')}</span>
                </button>
              )}
              <button
                className="t-listbtn"
                data-nav
                title="Share title"
                onClick={() => {
                  const shareUrl = window.location.href;
                  const nav = navigator as Navigator & { share?: (d: { title?: string; url?: string }) => Promise<void> };
                  if (nav.share) void nav.share({ title: t.name, url: shareUrl }).catch(() => undefined);
                  else void copyText(shareUrl).then((ok) => toast(ok ? 'Title link copied' : shareUrl, ok ? 'ok' : 'info'));
                }}
              >
                <IconShare size={18} /><span>Share</span>
              </button>
              {rankedLinks.length > 0 && (
                <span className="t-hint muted small">▶ {rankedLinks.length} site{rankedLinks.length === 1 ? '' : 's'} ready — pick one below, or press play</span>
              )}
              {(dvFallbackActive || sizeCapGb > 0) && (
                <span className="stream-tags" style={{ marginLeft: 4 }}>
                  {dvFallbackActive && <span className="stag stag-hdr" title="Smart Auto-Play Profile: Avoid Dolby Vision / HDR10 Fallback active">HDR10 Fallback</span>}
                  {sizeCapGb > 0 && <span className="stag stag-size" title={`Smart Auto-Play Profile: capping preferred streams at ${sizeCapGb} GB`}>≤ {sizeCapGb} GB</span>}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="t-body">
        {!lowMem && t.people && t.people.length > 0 && (
          <>
            <div className="row-title"><h2>Cast</h2></div>
            <div className="cast-rail">
              {t.people.map((p) => (
                <button key={p.name + (p.character ?? '')} className="cast-card" data-nav onClick={() => openPerson(p.name)}>
                  <span className="cast-photo">
                    {p.photo ? <img src={p.photo} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.display = 'none')} /> : <span>{p.name.slice(0, 1)}</span>}
                  </span>
                  <span className="cast-name">{p.name}</span>
                  {p.character && <span className="cast-role">{p.character}</span>}
                </button>
              ))}
            </div>
          </>
        )}

        {t.type === 'series' && seasons.length > 1 && (
          <div className="toolbar">
            <span className="muted">Season</span>
            {seasons.map((s) => (
              <button key={s} data-nav className={s === season ? 'chipbtn on' : 'chipbtn'} onClick={() => { setSeason(s); setEpisode(null); setEpLimit(50); }}>
                S{s}
              </button>
            ))}
          </div>
        )}

        {t.type === 'series' && eps.length > 0 && (
          <>
            <div className="row-title">
              <h2>{tr('title.episodes')}</h2>
              <span className="muted small">{eps.length}</span>
              <button
                data-nav
                className={`chipbtn ${allSeasonWatched ? 'on' : ''}`}
                style={{ marginLeft: 'auto' }}
                onClick={() => void toggleSeasonWatched()}
              >
                {allSeasonWatched ? `✓ S${season} watched` : `✓ Mark S${season} watched`}
              </button>
            </div>
            <div className="ep-list">
              {eps.slice(0, epLimit).map((e) => {
                const epWatched = watchedKeys.has(`${t.id}:s${e.season}:e${e.number}`);
                const air = formatEpisodeAirDate(e.released);
                const isContinueEp = Boolean(
                  continueEntry && !continueEntry.done && continueEntry.duration > 0 &&
                  continueEntry.season === e.season && continueEntry.episode === e.number
                );
                const epPct = isContinueEp && continueEntry
                  ? Math.min(100, Math.round((continueEntry.position / continueEntry.duration) * 100))
                  : 0;
                return (
                  <div key={`${e.season}-${e.number}`} className={`ep-row-wrap ${epWatched ? 'is-watched' : ''} ${air.unaired ? 'is-unaired' : ''}`}>
                    <button className={`ep ${episode === e.number ? 'on' : ''}`} data-nav onClick={() => playEpisode(e.number)}>
                      <span className="ep-thumb-box">
                        {e.thumb ? <img className="ep-thumb" src={e.thumb} alt="" loading="lazy" /> : <span className="ep-thumb ep-thumb-ph">E{e.number}</span>}
                        {epPct > 0 && <span className="ep-progress"><span style={{ width: `${epPct}%` }} /></span>}
                      </span>
                      <span className="grow">
                        <span className="ep-head-line">
                          <span className="ep-title">{e.number}. {e.title}</span>
                          {air.label && <span className={`ep-air ${air.unaired ? 'is-upcoming' : ''}`}>{air.unaired ? `Upcoming · ${air.label}` : air.label}</span>}
                        </span>
                        {e.overview && <span className="muted small ep-ov">{e.overview.slice(0, 140)}</span>}
                      </span>
                      {episode === e.number && <span className="accent">▶</span>}
                    </button>
                    {(chainSites.length > 0 || streamAddons.length > 0 || hasDebrid) && (
                      <button
                        data-nav
                        className="ep-watch-btn ep-src-btn"
                        title={`Choose source for S${e.season}E${e.number}`}
                        aria-label={`Choose source for S${e.season}E${e.number}`}
                        onClick={() => openStreamPickerFor(e.season, e.number)}
                      >
                        <IconServers size={14} />
                      </button>
                    )}
                    <button
                      data-nav
                      className={`ep-watch-btn ${epWatched ? 'on' : ''}`}
                      title={epWatched ? 'Mark episode unwatched' : 'Mark episode watched'}
                      aria-label={epWatched ? 'Mark episode unwatched' : 'Mark episode watched'}
                      onClick={() => void toggleWatchedState(e.season, e.number, `S${e.season}E${e.number}`)}
                    >
                      <IconCheck size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
            {eps.length > epLimit && (
              <div className="loadmore">
                <button data-nav className="chipbtn" onClick={() => setEpLimit((n) => n + 50)}>Load more episodes ({eps.length - epLimit} left)</button>
              </div>
            )}
          </>
        )}

        {rankedLinks.length > 0 && (
          <>
            <div className="row-title"><h2>{tr('title.watchOn')}</h2><span className="muted small">pick any — skips dead sites automatically</span></div>
            <SiteKindChips total={rankedLinks.length} counts={linkKindCounts} active={kindFilter} onChange={setKindFilter} />
            {movingStem && (
              <div className="move-banner">
                <span>Moving <b>{movingStem}</b> — use ← / → or click a position, Enter to save, Esc to cancel</span>
                <button className="primary" data-nav onClick={() => void commitMove()}>Done</button>
                <button data-nav onClick={cancelMove}>Cancel</button>
              </div>
            )}
            <div className={t.type === 'series' ? 'row' : 'site-grid'}>
              {filteredLinks.slice(0, 14).map((l, i) => {
                const c = cleanHost(l.host);
                const stem = siteStem(c);
                const meta = siteMetaMap.get(c) ?? siteMetaMap.get(`~${stem}`);
                const fk = favHosts.get(l.url) ?? favHosts.get(c);
                return (
                  <SiteCard
                    key={l.host}
                    s={{
                      name: meta?.name ?? l.host, url: l.url,
                      tags: meta?.tags?.length ? meta.tags : l.challenged ? ['Human check'] : undefined,
                      mirrors: meta?.mirrors, pick: meta?.pick ?? l.stable,
                      badge: l.has4k ? '4K' : l.stable ? 'Direct' : undefined
                    }}
                    picked={i === 0 && !movingStem}
                    moving={movingStem === stem}
                    favorited={Boolean(fk)}
                    favKey={fk}
                    onFavoriteChange={() => void api.favorites.list().then(setFavorites).catch(() => undefined)}
                    onMove={() => { setMovingStem(stem); setDraftOrder([...new Set(rankedLinks.map((x) => siteStem(x.host)))]); }}
                    onResetOrder={savedOrder.length ? () => void api.sitesPrefs.setOrder(orderKind, [])
                      .then((res) => { setSitePrefs((p) => ({ ...p, order: res.order })); toast('Custom site order reset', 'ok'); })
                      .catch((err) => toast((err as Error).message, 'error')) : undefined}
                    onOpen={() => {
                      if (movingStem) {
                        if (stem === movingStem) void commitMove();
                        else setDraftOrder((prev) => {
                          const base = prev ? [...prev] : [...new Set(rankedLinks.map((x) => siteStem(x.host)))];
                          const without = base.filter((s) => s !== movingStem);
                          const idx = without.indexOf(stem);
                          if (idx < 0) without.push(movingStem); else without.splice(idx, 0, movingStem);
                          return without;
                        });
                        return;
                      }
                      if (desktop) startChainFrom(i); else void startWebChain(i);
                    }}
                    onOpenMirror={(mUrl) => void watchOn({ host: l.host, url: mUrl })}
                  />
                );
              })}
            </div>
          </>
        )}

        {rankedMore.length > 0 && (
          <>
            <div className="row-title"><h2>Search on other sites</h2><span className="muted small">types “{t.name}” into the site and plays it</span></div>
            <div className={t.type === 'series' ? 'row' : 'site-grid'}>
              {rankedMore.map((s, j) => {
                const fk = favHosts.get(s.url) ?? favHosts.get(hostOfSite(s.url));
                return (
                  <SiteCard
                    key={s.url}
                    s={s}
                    favorited={Boolean(fk)}
                    favKey={fk}
                    onFavoriteChange={() => void api.favorites.list().then(setFavorites).catch(() => undefined)}
                    onOpen={() => (desktop ? startChainFrom(rankedLinks.length + j) : void startWebChain(rankedLinks.length + j))}
                    onOpenMirror={(mUrl, mName) => searchOnSite({ ...s, url: mUrl, name: mName })}
                  />
                );
              })}
            </div>
          </>
        )}

        {!rankedLinks.length && !rankedMore.length && (
          streamAddons.length > 0 ? (
            <div className="toolbar" style={{ marginBottom: 14 }}>
              <span className="muted small">
                Ready via {streamAddons.length} Stremio / Nuvio addon{streamAddons.length === 1 ? '' : 's'} — press Play above
              </span>
              <button data-nav onClick={() => navigate('/settings?open=sources')}>Manage addons</button>
            </div>
          ) : linksLoaded ? (
            <AddIndexCard
              variant="inline"
              text={import.meta.env.VITE_BYO_SOURCES === '1'
                ? 'No sources enabled yet — add a Stremio / Nuvio HTTP addon in Settings → Sources, or connect your easyPLAY server.'
                : 'No streaming sources enabled yet.'}
              onActivated={() => setSitesTick((n) => n + 1)}
            />
          ) : (
            <p className="muted">{t.tmdb ? 'Finding supported sites…' : 'No TMDB id for this title — use Sources to open a site manually.'}</p>
          )
        )}

        {recRows.length > 0
          ? recRows.map((r) => (
              <div key={r.key}>
                <div className="row-title">
                  <h2>{r.title}</h2>
                  {r.subtitle && <span className="muted small">{r.subtitle}</span>}
                  <div className="row-spacer" />
                  {r.extra && (
                    <button className="row-more" data-nav onClick={() => navigate(`/list?type=${r.key.startsWith('person:') ? 'movie' : t.type}&extra=${encodeURIComponent(r.extra!)}&label=${encodeURIComponent(r.title)}`)}>
                      More ›
                    </button>
                  )}
                </div>
                <div className="poster-rail">{r.items.map((s) => <PosterCard key={`${r.key}:${s.type}:${s.id}`} t={s} rail />)}</div>
              </div>
            ))
          : similar.length > 0 && (
              <>
                <div className="row-title"><h2>{tr('title.moreLikeThis')}</h2></div>
                <div className="poster-rail">{similar.map((s) => <PosterCard key={s.id + s.type} t={s} rail />)}</div>
              </>
            )}
      </div>

      {racing?.active && (
        <div className="p-curtain race-curtain" style={{ pointerEvents: 'auto' }} role="dialog" aria-modal="true" aria-label="Finding best stream">
          {backdrop && <div className="curtain-bg" style={{ backgroundImage: `url(${backdrop})` }} />}
          <div className="curtain-vignette" />
          <div className="curtain-card">
            {poster ? <img className="curtain-poster" src={poster} alt="" /> : <div className="curtain-emblem"><IconPlay size={30} /></div>}
            <div className="curtain-info">
              <h2>{racing.title}</h2>
              <div className="curtain-ep">{racing.subtitle}</div>
              <div className="curtain-status-row">
                <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
                <span>
                  {racing.stickyHost && (!racing.progress || racing.progress.tried === 0)
                    ? `Checking remembered source (${racing.stickyHost})…`
                    : racing.progress?.bestHost
                      ? `Comparing ${racing.progress.activeHosts.slice(0, 3).join(', ') || 'sites'}…`
                      : 'Finding fastest HD/4K stream across sites…'}
                </span>
              </div>
              {racing.progress && (
                <div className="race-meta-row">
                  {racing.progress.bestQuality && <span className="race-badge">{racing.progress.bestQuality} · {racing.progress.bestHost}</span>}
                  <span className="muted small">{racing.progress.tried}/{racing.progress.total} checked · {(racing.progress.elapsedMs / 1000).toFixed(1)}s</span>
                </div>
              )}
              <div className="curtain-bar">
                <div className="curtain-bar-fill" style={{ width: `${racing.progress?.total ? Math.max(18, Math.min(95, Math.round((racing.progress.tried / racing.progress.total) * 100))) : 35}%` }} />
              </div>
              <div className="race-actions-row">
                <button type="button" data-nav className="t-listbtn" onClick={() => { raceCancelRef.current?.(); setRacing(null); }}>Cancel</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {picker.open && (
        <div
          className="stream-picker-overlay"
          onClick={() => closeStreamPicker()}
          role="dialog"
          aria-modal="true"
          aria-label="Choose stream source"
        >
          <div className="stream-picker" onClick={(e) => e.stopPropagation()}>
            <div className="stream-picker-head">
              <div className="stream-picker-title">
                <h2>Choose Source</h2>
                <span className="muted small">
                  {t.name}{t.type === 'series' ? ` · S${picker.useSeason}E${picker.useEp}` : ''}
                  {picker.streams.length > 0 ? ` · ${picker.streams.length} live stream${picker.streams.length === 1 ? '' : 's'}${picker.loading ? ' · scanning more…' : ''}` : ''}
                </span>
                {(dvFallbackActive || sizeCapGb > 0) && (
                  <span className="stream-tags" style={{ marginTop: 4 }}>
                    {dvFallbackActive && <span className="stag stag-hdr" title="Avoid Dolby Vision / HDR10 Fallback active">HDR10 Fallback (No DV)</span>}
                    {sizeCapGb > 0 && <span className="stag stag-size" title={`Max file size cap (${sizeCapGb} GB) active`}>≤ {sizeCapGb} GB cap</span>}
                  </span>
                )}
              </div>
              <button type="button" className="p-menu-icon" data-nav onClick={() => closeStreamPicker()} title="Close" aria-label="Close">✕</button>
            </div>

            {picker.loading && picker.streams.length === 0 ? (
              <div className="stream-picker-loading">
                <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>
                <div className="stream-picker-status">
                  <strong>Scanning sources &amp; addons…</strong>
                  {picker.progress && picker.progress.total > 0 && (
                    <span className="muted small">
                      {picker.progress.tried}/{picker.progress.total} checked · {(picker.progress.elapsedMs / 1000).toFixed(1)}s
                    </span>
                  )}
                </div>
                <button type="button" className="t-listbtn" data-nav onClick={() => closeStreamPicker()}>Cancel</button>
              </div>
            ) : (
              <>
                <div className="stream-picker-filters">
                  {([
                    ['all', `All (${filterCounts.all})`],
                    ...(filterCounts['4k'] > 0 ? [['4k', `4K (${filterCounts['4k']})`] as [PickerQualityFilter, string]] : []),
                    ...(filterCounts['1080'] > 0 ? [['1080', `1080p (${filterCounts['1080']})`] as [PickerQualityFilter, string]] : []),
                    ...(filterCounts['720'] > 0 ? [['720', `720p (${filterCounts['720']})`] as [PickerQualityFilter, string]] : []),
                    ...(hasHdrStreams ? [['hdr', `HDR / DV (${filterCounts.hdr})`] as [PickerQualityFilter, string]] : []),
                    ...(hasCachedStreams ? [['cached', `⚡ Cached (${filterCounts.cached})`] as [PickerQualityFilter, string]] : [])
                  ] as Array<[PickerQualityFilter, string]>).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      data-nav
                      className={picker.filter === k ? 'on' : undefined}
                      onClick={() => setPicker((prev) => ({ ...prev, filter: k }))}
                    >
                      {lbl}
                    </button>
                  ))}
                  <button
                    type="button"
                    data-nav
                    onClick={() => {
                      const order: PickerSortMode[] = ['best', 'fast', 'sizeDesc', 'sizeAsc'];
                      const next = order[(order.indexOf(picker.sort) + 1) % order.length];
                      setPicker((prev) => ({ ...prev, sort: next }));
                    }}
                    title="Cycle stream sort order"
                  >
                    Sort: {picker.sort === 'best' ? 'Best' : picker.sort === 'fast' ? 'Fastest' : picker.sort === 'sizeDesc' ? 'Size ↓' : 'Size ↑'}
                  </button>
                  <div className="row-spacer" />
                  {picker.loading
                    ? <button type="button" data-nav onClick={stopStreamScan}>Stop scan</button>
                    : <button type="button" data-nav onClick={() => openStreamPickerFor(picker.useSeason, picker.useEp)}>↻ Rescan</button>}
                </div>

                {providerOptions.length > 1 && (
                  <div className="stream-picker-providers">
                    <button
                      type="button"
                      data-nav
                      className={picker.provider === 'all' ? 'on' : undefined}
                      onClick={() => setPicker((prev) => ({ ...prev, provider: 'all' }))}
                    >
                      All providers ({picker.streams.length})
                    </button>
                    {providerOptions.map((prov) => (
                      <button
                        key={prov.key}
                        type="button"
                        data-nav
                        className={picker.provider === prov.key ? 'on' : undefined}
                        onClick={() => setPicker((prev) => ({ ...prev, provider: prov.key }))}
                      >
                        {prov.label} ({prov.count})
                      </button>
                    ))}
                  </div>
                )}

                {filteredPickerStreams.length > 0 ? (
                  <div className="stream-list">
                    {filteredPickerStreams.map((s) => {
                      const ttfbClass = s.ttfbMs >= 3000 ? 'stream-ttfb bad' : s.ttfbMs >= 1500 ? 'stream-ttfb slow' : 'stream-ttfb';
                      const m = s.meta;
                      const extras = parseStreamSourceExtras(s);
                      return (
                        <button
                          key={s.url}
                          type="button"
                          data-nav
                          className="stream-row"
                          onClick={() => playPickedStream(s)}
                        >
                          <span className={`stream-qual-badge ${streamQualityClass(s)}`}>{streamQualityText(s)}</span>
                          <span className="stream-info">
                            <span className="stream-host">{s.label || s.host}</span>
                            <span className="stream-meta">
                              {streamViaLabel(s.via)} · {streamTypeLabel(s.type)}{s.label && s.label !== s.host && s.host && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(s.host) ? ` · ${s.host}` : ''}
                            </span>
                            {(extras.debridBadge || extras.seeders > 0 || (m && (m.cached || m.hdr || m.codec || m.audio || m.source || m.sizeLabel || (m.languages && m.languages.length > 0)))) && (
                              <span className="stream-tags">
                                {extras.debridBadge && <span className="stag stag-debrid">{extras.debridBadge}</span>}
                                {m?.cached && !extras.debridBadge.endsWith('+') && <span className="stag stag-cached">⚡ Cached</span>}
                                {m?.hdr && <span className="stag stag-hdr">{m.hdr}</span>}
                                {m?.source && <span className="stag">{m.source}</span>}
                                {m?.codec && <span className="stag">{m.codec}</span>}
                                {(m?.audio || m?.channels) && <span className="stag stag-audio">{[m.audio, m.channels].filter(Boolean).join(' ')}</span>}
                                {m?.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
                                {extras.seeders > 0 && <span className="stag">👤 {extras.seeders}</span>}
                                {m?.languages?.slice(0, 3).map((lg) => <span key={lg} className="stag">{lg}</span>)}
                              </span>
                            )}
                          </span>
                          <span className={ttfbClass}>{s.ttfbMs > 0 ? `${(s.ttfbMs / 1000).toFixed(2)}s` : '—'}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ padding: '28px 20px', textAlign: 'center' }}>
                    <p className="muted">
                      {picker.streams.length > 0
                        ? formatEmptyStreamFilterMessage(picker.filter, picker.provider)
                        : (picker.error || 'No playable streams found right now.')}
                    </p>
                    <div className="toolbar" style={{ justifyContent: 'center' }}>
                      {picker.streams.length > 0 && (
                        <button type="button" data-nav className="chipbtn on" onClick={() => setPicker((prev) => ({ ...prev, filter: 'all', provider: 'all' }))}>Show all ({picker.streams.length})</button>
                      )}
                      <button type="button" data-nav className="chipbtn" onClick={() => openStreamPickerFor(picker.useSeason, picker.useEp)}>↻ Rescan</button>
                      <button type="button" data-nav className="chipbtn" onClick={() => closeStreamPicker()}>Close</button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {trailerModal && (
        <div
          className="trailer-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`${t.name} trailer`}
          onClick={() => setTrailerModal(null)}
        >
          <div className="trailer-modal" onClick={(e) => e.stopPropagation()}>
            <div className="trailer-head">
              <h2>{t.name} · Trailer</h2>
              <div className="trailer-head-actions">
                <button
                  type="button"
                  data-nav
                  className="chipbtn"
                  onClick={() => { if (!openSafeExternalUrl(trailerModal.watchUrl)) toast('Invalid trailer link', 'error'); }}
                >
                  Open on YouTube ↗
                </button>
                <button type="button" data-nav className="p-menu-icon" onClick={() => setTrailerModal(null)} title="Close trailer" aria-label="Close trailer">✕</button>
              </div>
            </div>
            <div className="trailer-frame-wrap">
              <iframe
                src={trailerModal.embedUrl}
                title={`${t.name} trailer`}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


