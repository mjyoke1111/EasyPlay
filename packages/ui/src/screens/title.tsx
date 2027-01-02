import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  api, isDesktop, desktopBridge, isStandaloneMode, nativeAndroidBridge, siteEngineAvailable, peekCache, peekTitlePreview, hydrateCache, copyText,
  prefetchPerson, cancelPrefetchPerson, prewarmStreamUrl, seedPersonPhoto,
  type RaceProgressEvent, type RaceRequestPayload, type RaceResult, type RaceSiteInput
} from '../api';
import { openPlayer, toast, navigate, ui } from '../store';
import { t as tr, tt } from '../i18n';
import { IconPlay, IconRestart, IconCheck, IconAdd, IconMovies, IconShare, IconServers } from '../icons';
import { PosterCard } from './catalog-cards';
import { SiteCard, hostOfSite, type SiteItem } from '../components/SiteCard';
import { buildSourceChips, nextShowLimit, visibleSourceCount, manualChainOrder, SITES_SHOWN } from './source-kinds';
import { AddIndexCard, goBack, lsGet, lsSet, openSafeExternalUrl, useBackClose } from './shared';
import {
  extractProviderOptions, filterAndSortStreams, formatEpisodeAirDate, pickHighestResStream, sortStreamCandidatesBest, streamHdrTag, streamQualityBucket, youtubeEmbedUrl
} from '../ux-helpers';
import {
  PICKER_INITIAL, backdropFor, buildPlayerReqFromCandidate, cleanHost, dedupeRacePool,
  isAutoplayReady, isNativePlaybackEnabled, posterFor, rankEntries, resetTitleScrollTop,
  streamQualityText, type RaceState, type RecRow, type SiteEntry, type StreamPickerState
} from './title-helpers';
import { RaceCurtainOverlay, TitleStreamPicker, TrailerModalOverlay } from './TitleStreamPicker';
import { loadHls, loadTvPlayer } from '../tv-vendor';
import { iosNativeBridge } from '../tv-native';
import { isLowMemoryTv } from '../nav';
import {
  DEBRID_PROVIDERS, defaultAutoPlayProfile, isSiteVerified4k, mergeFavoriteSites, nextEpisodeAfter, sanitizeDebridSettings, siteStem,
  type AutoPlayProfile, type CatalogTitle, type ContinueEntry, type DebridSettings, type DeeplinkSite, type FavoriteEntry,
  type MdbRatings, type MyListItem, type RaceStreamCandidate, type TitleSourcePref, type WatchedEntry
} from '@easyplay/core';

function mergeStreamLists(existing: RaceStreamCandidate[], incoming: RaceStreamCandidate[]): RaceStreamCandidate[] {
  if (!incoming.length) return existing;
  if (!existing.length) return incoming;
  const seen = new Set<string>();
  for (let i = 0; i < existing.length; i++) seen.add(existing[i].url);
  let out: RaceStreamCandidate[] | null = null;
  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i];
    if (!item?.url || seen.has(item.url)) continue;
    seen.add(item.url);
    if (!out) out = [...existing];
    out.push(item);
  }
  return out ?? existing;
}

const imdbOfTitle = (x?: CatalogTitle | null): string => (x?.id && /^tt\d{5,10}$/i.test(x.id) ? x.id : '');

export function Title({ type, id, autoplay, resume }: { type: string; id: string; autoplay?: boolean; resume?: boolean }): JSX.Element {
  const normType = type === 'series' ? 'series' : 'movie';
  const ccInit = lsGet('easyplay.country');
  const initialFullMeta = peekCache<CatalogTitle>(`/api/catalog/${normType}/meta/${id}${ccInit ? `?country=${encodeURIComponent(ccInit)}` : ''}`, true);
  const initialMeta = initialFullMeta ?? peekTitlePreview(normType, id) ?? null;
  const initSeason = initialMeta?.episodes?.[0]?.season ?? 1;
  const initEp = initialMeta?.episodes?.[0]?.number ?? 1;
  const initImdb = imdbOfTitle(initialMeta);
  const initLinks = initialMeta && (initialMeta.tmdb || initImdb)
    ? peekCache<DeeplinkSite[]>(`/api/deeplinks?tmdb=${encodeURIComponent(initialMeta.tmdb || '')}${initImdb ? `&imdb=${encodeURIComponent(initImdb)}` : ''}&type=${normType}&season=${initSeason}&episode=${initEp}${initialMeta.anime ? '&anime=1' : ''}`, true)
    : undefined;
  const initSettings = peekCache<Record<string, unknown>>('/api/settings', true);
  const initContinueList = peekCache<ContinueEntry[]>('/api/continue', true);
  const initSites = peekCache<{ rows?: Record<string, SiteItem[]> }>('/api/sources/sites', true);

  const [t, setT] = useState<CatalogTitle | null>(initialMeta);
  const lowMem = isLowMemoryTv();
  const [season, setSeason] = useState(initSeason);
  const [episode, setEpisode] = useState<number | null>(null);
  const [focusedEp, setFocusedEp] = useState<{ season: number; episode: number } | null>(null);
  const [epLimit, setEpLimit] = useState(50);
  const [inList, setInList] = useState(() => Boolean(peekCache<MyListItem[]>('/api/mylist', true)?.some((m) => m.key === id || m.id === id)));
  const [links, setLinks] = useState<DeeplinkSite[]>(() => initLinks ?? []);
  const [kindFilter, setKindFilter] = useState<string>('best');
  const [showLimit, setShowLimit] = useState<number>(SITES_SHOWN);
  /** Key of the source card the user picked (accent + first in the chain). */
  const [pickedSource, setPickedSource] = useState<string>('');
  const openPerson = useCallback((personName: string, photo?: string): void => {
    if (!personName) return;
    if (photo) seedPersonPhoto(personName, photo);
    navigate(`/list?type=${t?.type === 'series' ? 'series' : 'movie'}&extra=${encodeURIComponent(`person=${personName}`)}&label=${encodeURIComponent(personName)}`);
  }, [t?.type]);
  const [castEnrichBusy, setCastEnrichBusy] = useState(false);
  const [castBrokenImgs, setCastBrokenImgs] = useState<Record<string, true>>({});
  const [catalogSites, setCatalogSites] = useState<Record<string, SiteItem[]>>(() => (initSites?.rows ?? {}));
  const [catalogSitesLoaded, setCatalogSitesLoaded] = useState(() => Boolean(initSites));
  const [favorites, setFavorites] = useState<FavoriteEntry[]>(() => peekCache<FavoriteEntry[]>('/api/favorites', true) ?? []);
  const [similar, setSimilar] = useState<CatalogTitle[]>([]);
  const [recRows, setRecRows] = useState<RecRow[]>([]);
  const [logoFailed, setLogoFailed] = useState(false);
  const [linksLoadedScope, setLinksLoadedScope] = useState(() => (initLinks && initialMeta ? `${initialMeta.id}:${initSeason}:1` : ''));
  const [sitesTick, setSitesTick] = useState(0);
  const [continueEntry, setContinueEntry] = useState<ContinueEntry | null>(
    () => initContinueList?.find((c) => c.id === id || c.key === id || (initialMeta?.tmdb && c.tmdb === initialMeta.tmdb)) ?? null
  );
  const [sitePrefs, setSitePrefs] = useState<{ plays: Record<string, number>; order: Record<string, string[]> }>({ plays: {}, order: {} });
  const [movingStem, setMovingStem] = useState<string | null>(null);
  const [draftOrder, setDraftOrder] = useState<string[] | null>(null);
  const [titleSources, setTitleSources] = useState<Record<string, TitleSourcePref>>(() => peekCache<Record<string, TitleSourcePref>>('/api/title-sources', true) ?? {});
  const [smartAutoPlay, setSmartAutoPlay] = useState(() => initSettings?.smartAutoPlay !== false);
  const [sitePlayerMode, setSitePlayerMode] = useState<'auto' | 'manual' | 'off'>(() =>
    initSettings?.sitePlayerMode === 'manual' || initSettings?.sitePlayerMode === 'off' ? initSettings.sitePlayerMode : 'auto'
  );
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
  const [metaLoaded, setMetaLoaded] = useState(() => Boolean(initialFullMeta));
  const [continueLoaded, setContinueLoaded] = useState(() => Boolean(initContinueList));
  const autoplayFiredRef = useRef('');
  useBackClose(Boolean(trailerModal), () => setTrailerModal(null));

  const raceCancelRef = useRef<(() => void) | null>(null);
  const pickerCancelRef = useRef<((keepSessionId?: string) => void) | null>(null);
  const pickerGenRef = useRef(0);
  const pickerPrevFocusRef = useRef<HTMLElement | null>(null);
  const activeRaceIdRef = useRef('');
  const activeCacheKeyRef = useRef('');
  const pickerWinnerSessionRef = useRef('');
  const warmKeyRef = useRef('');
  const lastPickedEpRef = useRef<{ season: number; episode: number; at: number } | null>(null);
  const linksScopeRef = useRef(initLinks && initialMeta ? `${initialMeta.id}:${initSeason}:1` : '');
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);
  const targetEp = t ? (episode ?? (t.type === 'series' ? (t.episodes.find((e) => e.season === season)?.number ?? 1) : 1)) : 1;
  const expectedLinksScope = t ? `${t.id}:${season}:${targetEp}` : '';
  const linksReady = Boolean(t && expectedLinksScope && linksLoadedScope === expectedLinksScope);
  const scrolledTitleRef = useRef('');

  useLayoutEffect(() => {
    resetTitleScrollTop();
    scrolledTitleRef.current = '';
  }, [type, normType, id]);

  useLayoutEffect(() => {
    if (!t) return;
    const sig = `${normType}:${id}:${t.id}`;
    if (scrolledTitleRef.current === sig) return;
    scrolledTitleRef.current = sig;
    resetTitleScrollTop();
  }, [t, normType, id]);

  useEffect(() => {
    let alive = true;
    pickerGenRef.current += 1;
    pickerCancelRef.current?.();
    pickerCancelRef.current = null;
    raceCancelRef.current?.();
    raceCancelRef.current = null;
    setPicker(PICKER_INITIAL);
    const cc = lsGet('easyplay.country');
    const fullCached = peekCache<CatalogTitle>(`/api/catalog/${normType}/meta/${id}${cc ? `?country=${encodeURIComponent(cc)}` : ''}`, true);
    const cached = fullCached ?? peekTitlePreview(normType, id) ?? null;
    const nextSeason = cached?.episodes?.[0]?.season ?? 1;
    const nextEp = cached?.episodes?.[0]?.number ?? 1;
    const cachedImdb = imdbOfTitle(cached);
    const cachedLinks = cached && (cached.tmdb || cachedImdb)
      ? peekCache<DeeplinkSite[]>(
          `/api/deeplinks?tmdb=${encodeURIComponent(cached.tmdb || '')}${cachedImdb ? `&imdb=${encodeURIComponent(cachedImdb)}` : ''}&type=${normType}&season=${nextSeason}&episode=${nextEp}${cached.anime ? '&anime=1' : ''}`,
          true
        )
      : undefined;
    const cachedScope = cached && cachedLinks ? `${cached.id}:${nextSeason}:${nextEp}` : '';
    setT(cached);
    setMetaLoaded(Boolean(fullCached));
    setCastBrokenImgs({});
    setCastEnrichBusy(false);
    setSeason(nextSeason);
    setEpisode(null);
    setFocusedEp(null);
    warmKeyRef.current = '';
    linksScopeRef.current = cachedScope;
    setLinks(cachedLinks ?? []);
    setLinksLoadedScope(cachedScope);
    autoplayFiredRef.current = '';
    setLogoFailed(false);
    const cachedCont = peekCache<ContinueEntry[]>('/api/continue', true);
    setContinueEntry(cachedCont?.find((c) => c.id === id || c.key === id || (cached?.tmdb && c.tmdb === cached.tmdb)) ?? null);
    setMovingStem(null);
    setDraftOrder(null);
    let retryTimer = 0;
    const loadMeta = (retried: boolean): void => {
      void api.catalog.meta(normType, id)
        .then((meta) => {
          if (!alive) return;
          setT(meta);
          setMetaLoaded(true);
          if (meta?.episodes.length) setSeason(meta.episodes[0].season);
          setEpLimit(50);
          window.requestAnimationFrame(() => {
            if (!alive) return;
            if (document.activeElement === document.body || !document.activeElement) {
              document.querySelector<HTMLElement>('.t-play-btn')?.focus();
            }
          });
        })
        .catch((err) => {
          if (!alive) return;
          if (!retried && !cached) {
            retryTimer = window.setTimeout(() => { if (alive) loadMeta(true); }, 1200);
            return;
          }
          setMetaLoaded(true);
          if (!cached) toast((err as Error).message, 'error');
        });
    };
    loadMeta(false);
    return () => {
      alive = false;
      if (retryTimer) window.clearTimeout(retryTimer);
      raceCancelRef.current?.();
      raceCancelRef.current = null;
    };
  }, [type, normType, id]);

  useEffect(() => {
    const onMetaEnriched = (ev: Event): void => {
      const d = (ev as CustomEvent<{ type?: string; id?: string; meta?: CatalogTitle }>).detail;
      if (!d || d.type !== normType || d.id !== id || !d.meta) return;
      const upgraded = d.meta;
      setT((cur) => {
        if (!cur || (cur.id !== upgraded.id && id !== d.id)) return cur;
        return {
          ...cur,
          anime: cur.anime || upgraded.anime,
          tmdb: cur.tmdb || upgraded.tmdb,
          ageRating: cur.ageRating || upgraded.ageRating,
          people: cur.people?.length ? cur.people : upgraded.people,
          cast: cur.cast?.length ? cur.cast : upgraded.cast
        };
      });
      const cc = lsGet('easyplay.country');
      hydrateCache(`/api/catalog/${normType}/meta/${id}${cc ? `?country=${encodeURIComponent(cc)}` : ''}`, upgraded, 600_000, true);
    };
    window.addEventListener('easyplay:meta-enriched', onMetaEnriched);
    return () => window.removeEventListener('easyplay:meta-enriched', onMetaEnriched);
  }, [normType, id]);

  const displayPeople = useMemo<Array<{ name: string; character?: string; photo?: string }>>(() => {
    if (!t) return [];
    const cap = lowMem ? 12 : 20;
    if (t.people && t.people.length > 0) return t.people.slice(0, cap);
    if (t.cast && t.cast.length > 0) return t.cast.slice(0, cap).map((name) => ({ name }));
    return [];
  }, [t, lowMem]);

  const castMissingKey = useMemo(() => {
    if (!t || !displayPeople.length) return '';
    const needEnrich = !t.people?.length || displayPeople.slice(0, 12).some((p) => !p.photo);
    return needEnrich ? `${t.type}:${t.id}:${displayPeople.length}` : '';
  }, [t, displayPeople]);

  useEffect(() => {
    if (!t || !castMissingKey) { setCastEnrichBusy(false); return; }
    let alive = true;
    const seedNames = displayPeople.map((p) => p.name);
    const tmr = window.setTimeout(() => {
      if (!alive) return;
      setCastEnrichBusy(true);
      void api.catalog.cast(t.type, t.id, seedNames)
        .then((enriched) => {
          if (!alive || !Array.isArray(enriched) || !enriched.length) return;
          setT((cur) => {
            if (!cur || cur.id !== t.id) return cur;
            const byName = new Map(enriched.map((p) => [p.name.toLowerCase(), p]));
            const baseList: NonNullable<CatalogTitle['people']> = cur.people?.length
              ? cur.people
              : (cur.cast ?? []).map((n) => ({ name: n }));
            const merged = baseList.length
              ? baseList.map((p) => {
                  const hit = byName.get(p.name.toLowerCase());
                  return hit ? { name: p.name, character: p.character || hit.character, photo: p.photo || hit.photo } : p;
                })
              : enriched;
            const nextTitle: CatalogTitle = {
              ...cur,
              people: merged,
              cast: cur.cast?.length ? cur.cast : merged.map((p) => p.name)
            };
            const cc = lsGet('easyplay.country');
            hydrateCache(`/api/catalog/${normType}/meta/${id}${cc ? `?country=${encodeURIComponent(cc)}` : ''}`, nextTitle, 600_000, true);
            return nextTitle;
          });
        })
        .catch(() => undefined)
        .finally(() => { if (alive) setCastEnrichBusy(false); });
    }, 350);
    return () => { alive = false; window.clearTimeout(tmr); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [castMissingKey]);

  const topCastNamesSig = useMemo(() => displayPeople.slice(0, 6).map((p) => p.name).join('|'), [displayPeople]);
  useEffect(() => {
    if (lowMem || !t || !topCastNamesSig) return;
    const names = topCastNamesSig.split('|').filter(Boolean);
    const castType = t.type === 'series' ? 'series' : 'movie';
    const tmr = window.setTimeout(() => {
      for (const n of names) prefetchPerson(castType, n, true);
    }, 350);
    return () => window.clearTimeout(tmr);
  }, [lowMem, t?.id, t?.type, topCastNamesSig]);

  useEffect(() => {
    const isTvClassic = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
    const saveData = typeof navigator !== 'undefined' && Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData);
    let tvPreloadTimer = 0;
    if (!isTvClassic) {
      void import('../player').catch(() => undefined);
      try {
        nativeAndroidBridge()?.exoPrewarm?.();
        iosNativeBridge()?.avPrewarmPlayer?.();
        if (!lowMem) nativeAndroidBridge()?.warmSiteEngine?.();
      } catch { /* ignore */ }
    } else if (!saveData) {
      tvPreloadTimer = window.setTimeout(() => {
        void loadTvPlayer().catch(() => undefined);
      }, 150);
    }
    const isNativePlayback = isNativePlaybackEnabled({
      isTvClassic,
      hasExoPlayer: Boolean(nativeAndroidBridge()?.hasExoPlayer?.()),
      hasAvPlayer: Boolean(iosNativeBridge()?.hasAvPlayer?.()),
      androidExoPref: lsGet('easyplay.androidExo'),
      iosAvPref: lsGet('easyplay.iosAv')
    });
    if (!isNativePlayback) void loadHls().catch(() => undefined);
    void import('./browse').catch(() => undefined);
    return () => { if (tvPreloadTimer) window.clearTimeout(tvPreloadTimer); };
  }, []);

  useEffect(() => {
    void api.typedSources.sites()
      .then((d) => setCatalogSites((d.rows ?? {}) as Record<string, SiteItem[]>))
      .catch(() => setCatalogSites({}))
      .finally(() => setCatalogSitesLoaded(true));
    void api.favorites.list().then(setFavorites).catch(() => undefined);
    void api.sitesPrefs.get().then(setSitePrefs).catch(() => undefined);
    void api.titleSources.list().then(setTitleSources).catch(() => undefined);
    void api.settings.get().then((s) => {
      setSmartAutoPlay(s.smartAutoPlay !== false);
      setSitePlayerMode(s.sitePlayerMode === 'manual' || s.sitePlayerMode === 'off' ? s.sitePlayerMode : 'auto');
      lsSet('easyplay.maxQuality', String(s.maxQuality || 0));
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
      const detail = (ev as CustomEvent<{ autoPlayProfile?: AutoPlayProfile; sitePlayerMode?: string }> | null)?.detail;
      if (detail && detail.autoPlayProfile && typeof detail.autoPlayProfile === 'object') {
        setAutoPlayProfile({ ...defaultAutoPlayProfile(), ...detail.autoPlayProfile });
      }
      if (detail && (detail.sitePlayerMode === 'auto' || detail.sitePlayerMode === 'manual' || detail.sitePlayerMode === 'off')) {
        setSitePlayerMode(detail.sitePlayerMode);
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
        const nextStreams = Array.isArray(p.streams) && p.streams.length ? mergeStreamLists(prev.streams, p.streams) : prev.streams;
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
    const skipRacePoll = Boolean(desktop?.raceSites || (!isStandaloneMode() && ui.get().connected) || nativeAndroidBridge()?.raceSites);
    const pollTimer = !skipRacePoll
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
        }, 150)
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
    const tmr = window.setTimeout(() => {
      if (!alive) return;
      void api.mdblist.ratings(t.type, t.id, t.tmdb)
        .then((res) => { if (alive && res?.items?.length) setMdbRatings(res); })
        .catch(() => undefined);
    }, 350);
    return () => { alive = false; window.clearTimeout(tmr); };
  }, [t?.id, t?.type, t?.tmdb]);

  useEffect(() => {
    if (!t) {
      setLinksLoadedScope('');
      return;
    }
    const tImdb = imdbOfTitle(t);
    if (!t.tmdb && !tImdb) {
      if (!metaLoaded) {
        setLinksLoadedScope('');
        return;
      }
      linksScopeRef.current = expectedLinksScope;
      setLinks([]);
      setLinksLoadedScope(expectedLinksScope);
      return;
    }
    let alive = true;
    const cachedLinks = peekCache<DeeplinkSite[]>(
      `/api/deeplinks?tmdb=${encodeURIComponent(t.tmdb || '')}${tImdb ? `&imdb=${encodeURIComponent(tImdb)}` : ''}&type=${t.type}&season=${season}&episode=${targetEp}${t.anime ? '&anime=1' : ''}`,
      true
    );
    if (cachedLinks) {
      linksScopeRef.current = expectedLinksScope;
      setLinks(cachedLinks);
      setLinksLoadedScope(expectedLinksScope);
    } else {
      setLinksLoadedScope('');
    }
    void api.catalog.deeplinks(t.tmdb || '', t.type, season, targetEp, Boolean(t.anime), tImdb || undefined)
      .then((res) => { if (alive) { linksScopeRef.current = expectedLinksScope; setLinks(res); } })
      .catch(() => { if (alive && !cachedLinks) setLinks([]); })
      .finally(() => { if (alive) setLinksLoadedScope(expectedLinksScope); });
    return () => { alive = false; };
  }, [t, t?.id, t?.tmdb, t?.type, t?.anime, metaLoaded, season, targetEp, expectedLinksScope, sitesTick]);

  useEffect(() => {
    if (!t) return;
    let alive = true;
    setSimilar([]);
    setRecRows([]);
    const loadSim = (): void => {
      void api.catalog.similar(t.type, t.id).then((list) => { if (alive) setSimilar(list.slice(0, 20)); }).catch(() => undefined);
    };
    const tmr = window.setTimeout(() => {
      if (!alive) return;
      void api.catalog.recs(t.type, t.id)
        .then((rows) => { if (!alive) return; if (rows.length) setRecRows(rows); else loadSim(); })
        .catch(() => { if (alive) loadSim(); });
    }, 350);
    return () => { alive = false; window.clearTimeout(tmr); };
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
      if (h) {
        map.set(h, f.key);
        const st = siteStem(h);
        if (st) map.set(`~${st}`, f.key);
      }
      map.set(f.url, f.key);
    }
    return map;
  }, [favorites]);

  const orderKind: 'movie' | 'series' | 'anime' = t?.anime ? 'anime' : t?.type === 'series' ? 'series' : 'movie';
  const savedOrder = useMemo(() => sitePrefs.order[orderKind] ?? [], [sitePrefs.order, orderKind]);
  const activeOrder = draftOrder ?? savedOrder;

  const rankedLinks = useMemo(
    () => rankEntries(links, (l) => l.host, (l) => l.url, (l) => Boolean(l.challenged), activeOrder, favHosts, sitePrefs.plays, (l) => l.working ?? 0),
    [links, activeOrder, favHosts, sitePrefs.plays]
  );

  const rankedMore = useMemo(() => {
    if (!t) return [];
    const linked = new Set(links.map((l) => cleanHost(l.host)));
    const raw = (t.anime ? catalogSites.anime : catalogSites[t.type === 'movie' ? 'movies' : 'tv']) ?? [];
    const nonIndex = raw.filter((s) => !s.index && !linked.has(hostOfSite(s.url)));
    const filtered = nonIndex.some((s) => s.health !== 'dead') ? nonIndex.filter((s) => s.health !== 'dead') : nonIndex;
    const favMatches: SiteItem[] = [];
    for (const f of favorites) {
      if (!f.url) continue;
      const fHost = hostOfSite(f.url);
      const fStem = fHost ? siteStem(fHost) : '';
      const hit = filtered.find((s) => {
        if (s.url === f.url) return true;
        if (Array.isArray(s.mirrors) && s.mirrors.indexOf(f.url) >= 0) return true;
        const sh = hostOfSite(s.url);
        return Boolean(fStem && sh && siteStem(sh) === fStem);
      });
      if (hit) favMatches.push(hit);
    }
    const deduped = favMatches.length ? mergeFavoriteSites(favMatches, filtered) : filtered;
    return rankEntries(deduped, (s) => hostOfSite(s.url), (s) => s.url, (s) => s.health === 'challenged', activeOrder, favHosts, sitePrefs.plays, (s) => s.working ?? 0);
  }, [t, links, catalogSites, favorites, activeOrder, favHosts, sitePrefs.plays]);

  type SourceCardEntry = {
    key: string; host: string; url: string; group?: string; direct: boolean; favorited: boolean;
    kind: 'direct' | 'search';
    directIndex: number;
    searchIndex: number;
    link?: DeeplinkSite;
    site?: SiteItem;
    name: string;
  };

  const sourceEntries = useMemo<SourceCardEntry[]>(() => {
    const out: SourceCardEntry[] = [];
    rankedLinks.forEach((l, i) => {
      const c = cleanHost(l.host);
      const stem = siteStem(c);
      const meta = siteMetaMap.get(c) ?? siteMetaMap.get(`~${stem}`);
      out.push({
        key: `d:${l.host}:${l.url}`,
        host: l.host,
        url: l.url,
        group: meta?.group,
        direct: true,
        favorited: Boolean(favHosts.get(l.url) ?? favHosts.get(c)),
        kind: 'direct',
        directIndex: i,
        searchIndex: -1,
        link: l,
        name: meta?.name ?? l.host
      });
    });
    rankedMore.forEach((sm, i) => {
      const c = hostOfSite(sm.url);
      out.push({
        key: `s:${sm.url}`,
        host: sm.name,
        url: sm.url,
        group: sm.group,
        direct: false,
        favorited: Boolean(favHosts.get(sm.url) ?? favHosts.get(c)),
        kind: 'search',
        directIndex: -1,
        searchIndex: i,
        site: sm,
        name: sm.name
      });
    });
    return out;
  }, [rankedLinks, rankedMore, siteMetaMap, favHosts]);

  const feedGroupOrder = useMemo(() => {
    const row = (t?.anime ? catalogSites.anime : catalogSites[t?.type === 'movie' ? 'movies' : 'tv']) ?? [];
    const seen: string[] = [];
    for (const sm of row) {
      const g = (sm.group || '').trim();
      if (g && seen.indexOf(g) < 0) seen.push(g);
    }
    return seen;
  }, [catalogSites, t?.anime, t?.type]);

  const sourceChips = useMemo(() => buildSourceChips(sourceEntries, feedGroupOrder), [sourceEntries, feedGroupOrder]);
  const activeChip = useMemo(
    () => sourceChips.find((c) => c.id === kindFilter) ?? sourceChips[0] ?? { id: 'best', label: 'Best', items: [] as SourceCardEntry[] },
    [sourceChips, kindFilter]
  );
  const visibleSources = useMemo(
    () => activeChip.items.slice(0, visibleSourceCount(activeChip.items.length, showLimit)),
    [activeChip, showLimit]
  );

  useEffect(() => {
    setKindFilter('best');
    setShowLimit(SITES_SHOWN);
    setPickedSource('');
  }, [id, t?.id, season, episode]);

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
      const first = pickHighestResStream(result.streams) ?? result.streams[0];
      prewarmStreamUrl(first.url, first.headers);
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

  const buildRaceSites = useCallback((linksList: DeeplinkSite[], titleName: string): RaceSiteInput[] => {
    const activeLinks = linksList.some((x) => !x.dead) ? linksList.filter((x) => !x.dead) : linksList;
    return [
      ...activeLinks.map((x) => {
        const c = cleanHost(x.host);
        const m = siteMetaMap.get(c) ?? siteMetaMap.get(`~${siteStem(c)}`);
        const maxHeight = typeof x.maxHeight === 'number' && x.maxHeight > 0
          ? x.maxHeight
          : (typeof m?.maxHeight === 'number' && m.maxHeight > 0 ? m.maxHeight : undefined);
        const directExtract = Boolean(x.directExtract || m?.directExtract);
        const catalogCoverage = typeof x.catalogCoverage === 'number' ? x.catalogCoverage : undefined;
        const has4k = isSiteVerified4k({
          maxHeight,
          tags: m?.tags,
          has4k: Boolean(x.has4k),
          directExtract,
          catalogCoverage
        });
        const feedScore = typeof x.score === 'number' ? x.score : m?.score;
        return {
          url: x.url,
          host: x.host,
          has4k,
          ...(typeof maxHeight === 'number' ? { maxHeight } : {}),
          ...(x.stable || m?.stable ? { stable: true } : {}),
          ...(directExtract ? { directExtract: true } : {}),
          ...(typeof feedScore === 'number' ? { feedScore } : {}),
          ...(typeof x.avgMs === 'number' ? { avgMs: x.avgMs } : typeof m?.avgMs === 'number' ? { avgMs: m.avgMs } : {}),
          ...(typeof catalogCoverage === 'number' ? { catalogCoverage } : {})
        };
      }),
      ...rankedMore.map((s) => {
        const maxHeight = typeof s.maxHeight === 'number' && s.maxHeight > 0 ? s.maxHeight : undefined;
        const directExtract = Boolean(s.directExtract);
        return {
          url: s.url,
          host: s.name,
          search: true,
          query: titleName,
          has4k: isSiteVerified4k({ maxHeight, tags: s.tags, directExtract }),
          ...(typeof maxHeight === 'number' ? { maxHeight } : {}),
          ...(s.stable || s.pick ? { stable: true } : {}),
          ...(directExtract ? { directExtract: true } : {}),
          ...(typeof s.score === 'number' ? { feedScore: s.score } : {}),
          ...(typeof s.avgMs === 'number' ? { avgMs: s.avgMs } : {})
        };
      })
    ];
  }, [siteMetaMap, rankedMore]);

  const buildRacePayload = (
    sites: RaceSiteInput[],
    useSeason: number,
    useEp: number,
    opts?: { skipSticky?: boolean; preferredHost?: string; preferredUrl?: string; manualFirst?: boolean }
  ) => {
    const exactKey = t!.type === 'series' ? `${t!.id}:s${useSeason}:e${useEp}` : t!.id;
    const exactSticky = titleSources[exactKey];
    const seriesSticky = exactSticky || titleSources[t!.id] || (t!.tmdb ? titleSources[t!.tmdb] : undefined);
    const preferredHost = opts?.manualFirst
      ? opts.preferredHost
      : (!opts?.skipSticky ? (opts?.preferredHost || seriesSticky?.host) : undefined);
    const preferredUrl = opts?.manualFirst
      ? opts.preferredUrl
      : (!opts?.skipSticky ? (opts?.preferredUrl || (exactSticky ? exactSticky.pageUrl || exactSticky.siteUrl : undefined)) : undefined);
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
        ...(opts?.manualFirst ? { manualFirst: true } : {}),
        streamAddons: streamAddons.length ? streamAddons : undefined,
        maxQuality: maxQuality || undefined,
        autoPlayProfile,
        meta: buildMeta(useSeason, useEp)
      }
    };
  };

  const runSmartAutoPlay = async (opts: {
    linksList?: DeeplinkSite[]; sitesOverride?: RaceSiteInput[]; seasonNum?: number; epNum?: number; fromStart?: boolean;
    skipSticky?: boolean; manualFirst?: boolean; preferredHost?: string; preferredUrl?: string; fallbackFn: () => void;
  }): Promise<void> => {
    if (!t) return;
    const useSeason = opts.seasonNum ?? season;
    const useEp = opts.epNum ?? episode ?? 1;
    const candidateSites = opts.sitesOverride ?? buildRaceSites(opts.linksList ?? rankedLinks, t.name);
    const hasAddons = !opts.manualFirst && (streamAddons.length > 0 || hasDebrid);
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
        const rawPool = dedupeRacePool(result.winner, result.backups);
        const rankedPool = rawPool.length > 1
          ? sortStreamCandidatesBest(rawPool, autoPlayProfile, Number(lsGet('easyplay.maxQuality', '0')) || 0)
          : rawPool;
        const prefClean = cleanHost(opts.preferredHost ?? '');
        const prefStem = prefClean ? siteStem(prefClean) : '';
        const winClean = cleanHost(result.winner.host || '');
        const winnerMatchesManual = Boolean(
          opts.manualFirst && (
            (opts.preferredUrl && (result.winner.siteUrl === opts.preferredUrl || result.winner.url === opts.preferredUrl)) ||
            (prefClean && winClean === prefClean) ||
            (prefStem && winClean && siteStem(winClean) === prefStem)
          )
        );
        const w = winnerMatchesManual ? result.winner : rankedPool[0];
        const backups = winnerMatchesManual ? rankedPool.filter((c) => c.url !== w.url) : rankedPool.slice(1);
        toast(`${w.host} · ${w.qualityLabel || 'Auto'} · ${(w.ttfbMs / 1000).toFixed(2)}s${result.stickyHit && w.url === result.winner.url ? ' · remembered' : result.fromCache ? ' · instant' : ''}`, 'ok');
        ui.set({ browseChain: null });
        prewarmStreamUrl(w.url, w.headers);
        openPlayer(buildPlayerReqFromCandidate({
          t, chosen: w, backups, titleLabel: label(w.host, useEp, useSeason),
          useSeason, useEp, fromStart: opts.fromStart, candidateSites,
          year: built.year, cacheKey: built.cacheKey, exactKey: built.exactKey, streamAddons, autoPlayProfile
        }));
        return;
      }
    } catch { /* fall through */ }
    if (canceled) return;
    setRacing(null);
    raceCancelRef.current = null;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = '';
    if (!desktop && !(await siteEngineAvailable())) {
      toast('No direct stream found — tap Sources or pick a site below', 'info');
      resetTitleScrollTop();
      return;
    }
    opts.fallbackFn();
  };

  const closeStreamPicker = useCallback((closeSessions = true, restoreFocus = closeSessions, keepSessionId?: string): void => {
    pickerGenRef.current += 1;
    const hadActiveRace = Boolean(activeRaceIdRef.current && pickerCancelRef.current);
    pickerCancelRef.current?.(keepSessionId);
    pickerCancelRef.current = null;
    activeRaceIdRef.current = '';
    activeCacheKeyRef.current = '';
    const keptWinnerSession = pickerWinnerSessionRef.current;
    pickerWinnerSessionRef.current = '';
    if (closeSessions && !hadActiveRace && keptWinnerSession && keptWinnerSession !== keepSessionId) {
      void api.site.close(keptWinnerSession).catch(() => undefined);
    }
    setPicker(() => PICKER_INITIAL);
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
    const skipRacePoll = Boolean(desktop?.raceSites || (!isStandaloneMode() && ui.get().connected) || nativeAndroidBridge()?.raceSites);
    const pollTimer = picker.loading && !skipRacePoll
      ? window.setInterval(() => {
          void api.site.raceProgress(activeCacheKeyRef.current || undefined).then((p) => {
            if (!alive || !p.active || !p.raceId) return;
            activeRaceIdRef.current = p.raceId;
            setPicker((prev) => prev.open && prev.loading ? {
              ...prev,
              streams: Array.isArray(p.streams) && p.streams.length ? mergeStreamLists(prev.streams, p.streams) : prev.streams,
              progress: {
                raceId: p.raceId!, activeHosts: p.activeHosts ?? [], tried: p.tried ?? 0, total: p.total ?? 0,
                bestQuality: p.bestQuality ?? '', bestHost: p.bestHost ?? '', elapsedMs: p.elapsedMs ?? 0,
                streams: p.streams
              }
            } : prev);
          }).catch(() => undefined);
        }, 150)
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
    pickerWinnerSessionRef.current = '';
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
      const earlyCacheKey = `${t.id}:${t.type}:${useSeason}:${useEp}`;
      const earlyExactKey = t.type === 'series' ? `${t.id}:s${useSeason}:e${useEp}` : t.id;
      const earlyYear = (t.year || '').split('–')[0];
      void api.site.cachedRace(earlyCacheKey).then((cHit) => {
        if (gen !== pickerGenRef.current || !cHit?.hit || !cHit.winner) return;
        const warmPool = dedupeRacePool(cHit.winner, cHit.backups);
        if (!warmPool.length) return;
        const warmSorted = warmPool.length > 1
          ? sortStreamCandidatesBest(warmPool, autoPlayProfile, Number(lsGet('easyplay.maxQuality', '0')) || 0)
          : warmPool;
        setPicker((prev) => prev.open ? { ...prev, streams: mergeStreamLists(prev.streams, warmSorted) } : prev);
      }).catch(() => undefined);
      let useLinks = seasonOverride !== undefined && seasonOverride !== season ? [] : rankedLinks;
      const needSeriesLinks = Boolean(t.type === 'series' && t.tmdb && (!useLinks.length || useEp !== (episode ?? 1)));
      if (needSeriesLinks && (streamAddons.length > 0 || hasDebrid)) {
        const addonOnlyPayload: RaceRequestPayload = {
          sites: [],
          title: t.name,
          year: earlyYear,
          cacheKey: earlyCacheKey,
          titleKey: earlyExactKey,
          imdb: t.id,
          tmdb: t.tmdb,
          mediaType: 'series',
          season: useSeason,
          episode: useEp,
          streamAddons: streamAddons.length ? streamAddons : undefined,
          autoPlayProfile,
          skipSticky: true,
          enumerate: true,
          maxResults: 16,
          enumerateBudgetMs: 8_000
        };
        void (desktop?.raceSites ? desktop.raceSites(addonOnlyPayload) : api.site.race(addonOnlyPayload))
          .then((res) => {
            if (gen !== pickerGenRef.current || !res?.ok) return;
            const addonPool = dedupeRacePool(res.winner, res.backups);
            if (!addonPool.length) return;
            setPicker((prev) => prev.open ? { ...prev, streams: mergeStreamLists(prev.streams, addonPool) } : prev);
          })
          .catch(() => undefined);
      }
      if (needSeriesLinks && t.tmdb) {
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
        forceFresh: false,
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
        pickerWinnerSessionRef.current = result.winner?.siteSession || '';
        const combined = dedupeRacePool(result.winner, result.backups);
        setPicker((prev) => {
          if (!prev.open) return prev;
          const merged = mergeStreamLists(combined, prev.streams);
          return {
            ...prev,
            loading: false,
            streams: merged,
            error: merged.length ? '' : (result.error || 'No playable streams found right now.'),
            progress: undefined
          };
        });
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
    const remainingBackups: RaceStreamCandidate[] = [];
    const closedSessions = new Set<string>();
    for (const b of picker.streams) {
      if (b.url === chosen.url) continue;
      if (b.siteSession && b.siteSession !== chosen.siteSession && !closedSessions.has(b.siteSession)) {
        closedSessions.add(b.siteSession);
        if (pickerWinnerSessionRef.current === b.siteSession) pickerWinnerSessionRef.current = '';
        void api.site.close(b.siteSession).catch(() => undefined);
      }
      remainingBackups.push(b);
    }
    const { useSeason, useEp, candidateSites, year, cacheKey, exactKey } = picker;
    closeStreamPicker(false, false, chosen.siteSession);
    toast(`${chosen.host} · ${streamQualityText(chosen)} · ${(chosen.ttfbMs / 1000).toFixed(2)}s`, 'ok');
    ui.set({ browseChain: null });
    prewarmStreamUrl(chosen.url, chosen.headers);
    openPlayer(buildPlayerReqFromCandidate({
      t, chosen, backups: remainingBackups, titleLabel: label(chosen.host, useEp, useSeason),
      useSeason, useEp, candidateSites, year, cacheKey, exactKey, streamAddons, autoPlayProfile
    }));
  };
  const openStreamPicker = (): void => openStreamPickerFor();

  const chainSites = useMemo(
    () => (t ? [...rankedLinks.map((x) => ({ url: x.url, host: x.host })), ...rankedMore.map((s) => ({ url: s.url, host: s.name, search: true, query: t.name }))] : []),
    [rankedLinks, rankedMore, t]
  );

  const warmDepsRef = useRef({ buildRaceSites, buildRacePayload, rankedLinks, streamAddons, hasDebrid, t, activeOrder, favHosts, plays: sitePrefs.plays });
  warmDepsRef.current = { buildRaceSites, buildRacePayload, rankedLinks, streamAddons, hasDebrid, t, activeOrder, favHosts, plays: sitePrefs.plays };

  useEffect(() => {
    if (!t || !settingsLoaded || !smartAutoPlay || racing?.active || picker.open) return;
    const hasAddons = streamAddons.length > 0 || hasDebrid;
    // Wait for deeplinks to finish so raceCache is never poisoned by a site-less warm run
    if (!linksReady) return;
    const upNext = episode === null && t.type === 'series' && continueEntry?.done
      ? nextEpisodeAfter(t.episodes, continueEntry.season, continueEntry.episode)
      : null;
    const focusMatch = focusedEp && t.type === 'series' && focusedEp.season === season ? focusedEp : null;
    const useSeason = focusMatch
      ? focusMatch.season
      : upNext
        ? upNext.season
        : (episode === null && t.type === 'series' && continueEntry?.season ? continueEntry.season : season);
    const useEp = focusMatch
      ? focusMatch.episode
      : (episode ?? (upNext
        ? upNext.number
        : (t.type === 'series' && continueEntry?.episode ? continueEntry.episode : (t.type === 'series' ? (eps[0]?.number ?? 1) : 1))));
    const cacheKey = `${t.id}:${t.type}:${useSeason}:${useEp}`;
    const warmSig = `${cacheKey}:${linksReady ? '1' : '0'}`;
    if (warmKeyRef.current === warmSig) return;
    let alive = true;
    const debounceMs = focusedEp ? 350 : 0;
    const warmTmr = window.setTimeout(() => {
      void (async () => {
        const snap = warmDepsRef.current;
        const targetScope = `${t.id}:${useSeason}:${useEp}`;
        let warmLinks = linksScopeRef.current === targetScope ? snap.rankedLinks : [];
        const tImdb = imdbOfTitle(t);
        if (t.type === 'series' && (t.tmdb || tImdb) && linksReady && linksScopeRef.current !== targetScope) {
          const rawWarm = await api.catalog.deeplinks(t.tmdb || '', 'series', useSeason, useEp, Boolean(t.anime), tImdb || undefined).catch(() => [] as DeeplinkSite[]);
          warmLinks = rawWarm.length
            ? rankEntries(rawWarm, (l) => l.host, (l) => l.url, (l) => Boolean(l.challenged), snap.activeOrder, snap.favHosts, snap.plays)
            : snap.rankedLinks;
        }
        if (!alive) return;
        const candidateSites = snap.buildRaceSites(warmLinks, t.name);
        const hasDirectSites = warmLinks.length > 0;
        if (!candidateSites.length && !hasAddons) return;
        if (!hasAddons && !hasDirectSites && !desktop?.warmRace && !(await siteEngineAvailable())) return;
        if (!alive) return;
        warmKeyRef.current = warmSig;
        const { payload } = snap.buildRacePayload(candidateSites, useSeason, useEp);
        await (desktop?.warmRace ? desktop.warmRace(payload) : api.site.warmRace(payload)).catch(() => undefined);
      })();
    }, debounceMs);
    return () => { alive = false; window.clearTimeout(warmTmr); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.id, t?.type, settingsLoaded, linksReady, season, episode, focusedEp?.season, focusedEp?.episode, continueEntry?.season, continueEntry?.episode, continueEntry?.done, smartAutoPlay, desktop, racing?.active, picker.open, streamAddons.length, hasDebrid]);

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
    raceCancelRef.current?.();
    raceCancelRef.current = null;
    if (!warmKeyRef.current) return;
    warmKeyRef.current = '';
    if (desktop?.cancelWarmRace) desktop.cancelWarmRace();
    else void api.site.cancelWarm().catch(() => undefined);
  }, [desktop]);

  const startChainFrom = (
    i: number,
    override?: Array<{ url: string; host: string; search?: boolean; query?: string }>,
    seasonOverride?: number,
    epOverride?: number
  ): void => {
    if (!t || !desktop) return;
    // Manual picks pass the already-ordered list; automatic Play keeps the
    // ranked chain from index 0.
    const list = override ?? chainSites;
    if (!list.length) { toast(tt('No supported sites in your catalog for this title — add sources'), 'info'); return; }
    desktop.openSiteChain(list, t.name, (t.year || '').split('–')[0], buildMeta(seasonOverride ?? season, epOverride ?? episode ?? 1));
    toast(list.length === 1
      ? 'Opening the selected site — add a mirror or more sites as fallback'
      : `Opening the selected site first, then ${list.length - 1} fallback${list.length === 2 ? '' : 's'}`, 'info');
  };

  const playManualProvider = (
    chosen: { url: string; host: string; search?: boolean },
    manualFull: Array<{ url: string; host: string; search?: boolean; query?: string }>
  ): void => {
    if (!t) return;
    const picked = lastPickedEpRef.current;
    const useSeason = t.type === 'series'
      ? (episode !== null ? season : (picked?.season ?? continueEntry?.season ?? season))
      : season;
    const useEp = t.type === 'series'
      ? (episode ?? picked?.episode ?? continueEntry?.episode ?? eps[0]?.number ?? 1)
      : 1;
    const fallbackFn = (): void => {
      if (desktop) startChainFrom(0, manualFull, useSeason, useEp);
      else void startWebChain(0, useEp, undefined, false, useSeason, manualFull);
    };
    if (sitePlayerMode !== 'auto') {
      fallbackFn();
      return;
    }
    const baseRaceSites = buildRaceSites(rankedLinks, t.name);
    const metaByUrl = new Map<string, RaceSiteInput>();
    const metaByHost = new Map<string, RaceSiteInput>();
    for (let i = 0; i < baseRaceSites.length; i++) {
      const rs = baseRaceSites[i];
      metaByUrl.set(rs.url, rs);
      metaByHost.set(cleanHost(rs.host), rs);
    }
    const manualRaceSites: RaceSiteInput[] = manualFull.map((item) => {
      const hit = metaByUrl.get(item.url) ?? metaByHost.get(cleanHost(item.host));
      return {
        ...(hit ?? {}),
        url: item.url,
        host: item.host,
        ...(item.search ? { search: true, query: item.query ?? t.name } : {})
      };
    });
    void runSmartAutoPlay({
      sitesOverride: manualRaceSites,
      seasonNum: useSeason,
      epNum: useEp,
      manualFirst: true,
      skipSticky: true,
      preferredHost: chosen.host,
      preferredUrl: chosen.url,
      fallbackFn
    });
  };

  const startWebChain = async (
    i: number,
    epOverride?: number,
    linksOverride?: DeeplinkSite[],
    fromStart = false,
    seasonOverride?: number,
    fullOverride?: Array<{ url: string; host: string; search?: boolean; query?: string }>
  ): Promise<void> => {
    if (!t) return;
    const useSeason = seasonOverride ?? season;
    const fullList: Array<{ url: string; host: string; search?: boolean; query?: string }> = fullOverride ?? [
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

  const classicPlay = async (useLinks: DeeplinkSite[], useSeason: number, useEp: number, fromStart = false): Promise<void> => {
    if (!desktop && (useLinks.length || rankedMore.length)) {
      if (!(await siteEngineAvailable())) {
        if (!smartAutoPlay) {
          openStreamPickerFor(useSeason, useEp);
        } else {
          toast('No direct stream found — tap Sources or pick a site below', 'info');
          resetTitleScrollTop();
        }
        return;
      }
      void startWebChain(0, useEp, useLinks, fromStart, useSeason);
      return;
    }
    if (useLinks.length) void watchOn({ host: useLinks[0].host, url: useLinks[0].url }, useEp, fromStart, useSeason);
    else if (rankedMore.length) searchOnSite(rankedMore[0], fromStart, useEp, useSeason);
    else toast(tt('No supported sites in your catalog for this title — add sources'), 'info');
  };

  const playEpisode = (n: number, seasonOverride?: number, fromStart = false): void => {
    const targetSeason = seasonOverride ?? season;
    if (seasonOverride !== undefined && seasonOverride !== season) setSeason(seasonOverride);
    setEpisode(n);
    lastPickedEpRef.current = { season: targetSeason, episode: n, at: Date.now() };
    void (async () => {
      if (!t) return;
      const wantedScope = `${t.id}:${targetSeason}:${n}`;
      let useLinks = linksScopeRef.current === wantedScope ? rankedLinks : [];
      const tImdb = imdbOfTitle(t);
      if (!useLinks.length && (t.tmdb || tImdb)) {
        const rawLinks = await api.catalog.deeplinks(t.tmdb || '', 'series', targetSeason, n, Boolean(t.anime), tImdb || undefined).catch(() => []);
        if (rawLinks.length) {
          linksScopeRef.current = wantedScope;
          setLinks(rawLinks);
          useLinks = rankEntries(rawLinks, (l) => l.host, (l) => l.url, (l) => Boolean(l.challenged), activeOrder, favHosts, sitePrefs.plays);
        }
      }
      if (!useLinks.length && !rankedMore.length && !streamAddons.length && !hasDebrid) { toast(tt('No supported sites in your catalog for this title — add sources'), 'info'); return; }
      const fallback = (): void => { void classicPlay(useLinks, targetSeason, n, fromStart); };
      if (smartAutoPlay || streamAddons.length > 0 || hasDebrid) await runSmartAutoPlay({ linksList: useLinks, seasonNum: targetSeason, epNum: n, fromStart, fallbackFn: fallback });
      else fallback();
    })();
  };

  const primaryPlay = (): void => {
    if (!t) return;
    if (t.type === 'series' && (smartAutoPlay || streamAddons.length > 0 || hasDebrid)) { playEpisode(episode ?? eps[0]?.number ?? 1, season); return; }
    const fallback = (): void => {
      if (chainSites.length) {
        if (desktop) startChainFrom(0);
        else void classicPlay(rankedLinks, season, episode ?? eps[0]?.number ?? 1);
        return;
      }
      if (t.type === 'series') playEpisode(eps[0]?.number ?? 1);
      else void classicPlay(rankedLinks, season, 1);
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
    void (async () => {
      const wantedScope = `${t.id}:${useSeason}:${useEp}`;
      let useLinks = t.type !== 'series' || linksScopeRef.current === wantedScope ? rankedLinks : [];
      const tImdb = imdbOfTitle(t);
      if (t.type === 'series' && !useLinks.length && (t.tmdb || tImdb)) {
        const rawLinks = await api.catalog.deeplinks(t.tmdb || '', 'series', useSeason, useEp, Boolean(t.anime), tImdb || undefined).catch(() => []);
        if (rawLinks.length) {
          linksScopeRef.current = wantedScope;
          setLinks(rawLinks);
          useLinks = rankEntries(rawLinks, (l) => l.host, (l) => l.url, (l) => Boolean(l.challenged), activeOrder, favHosts, sitePrefs.plays);
        }
      }
      const fallback = (): void => {
        if (rememberedUrl && rememberedHost) void watchOn({ host: rememberedHost, url: rememberedUrl }, useEp, fromStart, useSeason, continueEntry.siteUrl || rememberedUrl);
        else void classicPlay(useLinks, useSeason, useEp, fromStart);
      };
      if ((smartAutoPlay && (useLinks.length || rankedMore.length)) || streamAddons.length > 0 || hasDebrid) {
        void runSmartAutoPlay({ linksList: useLinks, seasonNum: useSeason, epNum: useEp, fromStart, preferredHost: rememberedHost, preferredUrl: rememberedUrl, fallbackFn: fallback });
      } else fallback();
    })();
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
      if (streamHdrTag(base[i])) cHdr++;
      if (base[i].meta?.cached) cCached++;
    }
    return { all: base.length, '4k': c4k, '1080': c1080, '720': c720, hdr: cHdr, cached: cCached };
  }, [picker.streams, picker.provider]);
  const dvFallbackActive = autoPlayProfile.enabled !== false && Boolean(autoPlayProfile.avoidDolbyVision);
  const sizeCapGb = autoPlayProfile.enabled !== false && typeof autoPlayProfile.maxSizeGb === 'number' && autoPlayProfile.maxSizeGb > 0
    ? autoPlayProfile.maxSizeGb
    : 0;
  const filteredPickerStreams = useMemo(
    () => filterAndSortStreams(picker.streams, {
      quality: picker.filter,
      provider: picker.provider,
      sort: picker.sort,
      profile: autoPlayProfile,
      maxQuality: Number(lsGet('easyplay.maxQuality', '0')) || 0
    }),
    [picker.streams, picker.filter, picker.provider, picker.sort, autoPlayProfile]
  );

  useEffect(() => {
    if (!autoplay || !isAutoplayReady({
      t,
      settingsLoaded,
      metaLoaded,
      resume: Boolean(resume),
      continueLoaded,
      linksLoadedScope,
      expectedScope: expectedLinksScope,
      catalogSitesLoaded,
      rankedLinksCount: rankedLinks.length,
      streamAddonsCount: streamAddons.length,
      hasDebrid
    })) {
      return;
    }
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
      const upNext = t!.type === 'series' && continueEntry.done ? nextEpisodeAfter(t!.episodes, continueEntry.season, continueEntry.episode) : null;
      if (upNext) { playEpisode(upNext.number, upNext.season); return; }
      resumeOrRestart(false);
      return;
    }
    if (!smartAutoPlay) { openStreamPicker(); return; }
    primaryPlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoplay, resume, t, settingsLoaded, metaLoaded, continueLoaded,
    linksLoadedScope, expectedLinksScope, catalogSitesLoaded,
    rankedLinks.length, streamAddons.length, hasDebrid, normType, id
  ]);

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
              {poster ? <img src={poster} alt="" decoding="async" {...({ fetchPriority: 'high' } as Record<string, string>)} onError={(e) => (e.currentTarget.style.display = 'none')} /> : <div className="poster-ph"><IconMovies size={32} /></div>}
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
              {(t.rating || mdbRatings?.imdb) && (t.id.startsWith('tt') ? (
                <button
                  type="button"
                  data-nav
                  className="imdb-badge is-link"
                  title="Open on IMDb"
                  onClick={() => openSafeExternalUrl(mdbRatings?.imdbUrl || `https://www.imdb.com/title/${encodeURIComponent(t.id)}/`)}
                >
                  <b>IMDb</b> {t.rating || mdbRatings?.imdb}
                </button>
              ) : (
                <span className="t-pill star">★ {t.rating || mdbRatings?.imdb}</span>
              ))}
              {t.ageRating && <span className="age-badge">{t.ageRating}</span>}
              {t.runtime && <span className="t-pill">{t.runtime}</span>}
              {(t.rt || mdbRatings?.rt) && (
                <button
                  type="button"
                  data-nav
                  className="t-pill is-link"
                  title="Open on Rotten Tomatoes"
                  onClick={() => openSafeExternalUrl(mdbRatings?.rtUrl || `https://www.rottentomatoes.com/search?search=${encodeURIComponent(t.name)}`)}
                >
                  🍅 {t.rt || mdbRatings?.rt}
                </button>
              )}
              {t.metascore && <span className="t-pill">MC {t.metascore}</span>}
              {t.anime && <span className="t-pill">Anime</span>}
            </div>
            {t.genres.split(' · ').filter(Boolean).length > 0 && (
              <div className="t-genres">
                {t.genres.split(' · ').filter(Boolean).map((g) => <span key={g} className="t-pill">{g}</span>)}
              </div>
            )}
            {(t.director || t.writer || t.country || t.awards || displayPeople.length > 0) && (
              <div className="t-credits">
                {t.director && <span><b>Director</b> {t.director}</span>}
                {t.writer && <span><b>Writer</b> {t.writer}</span>}
                {displayPeople.length > 0 && <span><b>Cast</b> {displayPeople.slice(0, 4).map((p) => p.name).join(', ')}</span>}
                {t.country && <span><b>Country</b> {t.country}</span>}
                {t.awards && <span><b>Awards</b> {t.awards}</span>}
              </div>
            )}
          </div>
        </div>
        <div className="t-hero-detail">
          {t.overview && <p className="t-ov">{t.overview}</p>}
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
          <div className="t-actions">
            <button className="t-listbtn primary t-play-btn" data-nav onClick={primaryPlay} title="Play best quality automatically">
              <IconPlay size={18} />
              <span>{t.type === 'series' && episode ? `Play S${season}E${episode}` : 'Play'}</span>
            </button>
            {nextEp ? (
              <button className="t-listbtn" data-nav onClick={() => playEpisode(nextEp.number, nextEp.season)}>
                <IconPlay size={18} /><span>{`Next · S${nextEp.season}E${nextEp.number}`}</span>
              </button>
            ) : continueEntry && (continueEntry.position > 0 || continueEntry.pageUrl || continueEntry.siteUrl) ? (
              <>
                <button className="t-listbtn" data-nav onClick={() => resumeOrRestart(false)}>
                  <IconPlay size={18} />
                  <span>{`Resume${t.type === 'series' && continueEntry.season && continueEntry.episode ? ` S${continueEntry.season}E${continueEntry.episode}` : ''}`}</span>
                </button>
                <button className="t-listbtn" data-nav onClick={() => resumeOrRestart(true)}>
                  <IconRestart size={18} /><span>Restart</span>
                </button>
              </>
            ) : null}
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
            {(chainSites.length > 0 || streamAddons.length > 0 || hasDebrid) && (
              <button className="t-listbtn" data-nav onClick={openStreamPicker} title="Pick stream source">
                <IconServers size={18} /><span>Sources</span>
              </button>
            )}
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
            {(dvFallbackActive || sizeCapGb > 0) && (
              <span className="stream-tags" style={{ marginLeft: 4 }}>
                {dvFallbackActive && <span className="stag stag-hdr" title="Smart Auto-Play Profile: Avoid Dolby Vision / HDR10 Fallback active">HDR10 Fallback</span>}
                {sizeCapGb > 0 && <span className="stag stag-size" title={`Smart Auto-Play Profile: capping preferred streams at ${sizeCapGb} GB`}>≤ {sizeCapGb} GB</span>}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="t-body">
        {displayPeople.length > 0 && (
          <>
            <div className="row-title"><h2>Cast</h2></div>
            <div className="cast-rail">
              {displayPeople.map((p, idx) => {
                const imgBroken = Boolean(castBrokenImgs[p.name]);
                const hasImg = Boolean(p.photo && !imgBroken);
                const castType = t.type === 'series' ? 'series' : 'movie';
                return (
                  <button
                    key={p.name + (p.character ?? '')}
                    className="cast-card"
                    data-nav
                    onMouseEnter={() => { if (p.photo) seedPersonPhoto(p.name, p.photo); prefetchPerson(castType, p.name); }}
                    onMouseLeave={cancelPrefetchPerson}
                    onFocus={() => { if (p.photo) seedPersonPhoto(p.name, p.photo); prefetchPerson(castType, p.name); }}
                    onBlur={cancelPrefetchPerson}
                    onPointerDown={() => { if (p.photo) seedPersonPhoto(p.name, p.photo); prefetchPerson(castType, p.name, true); }}
                    onTouchStart={() => { if (p.photo) seedPersonPhoto(p.name, p.photo); prefetchPerson(castType, p.name, true); }}
                    onClick={() => openPerson(p.name, p.photo)}
                  >
                    <span className={`cast-photo ${!hasImg && castEnrichBusy ? 'is-photo-loading' : ''}`}>
                      {hasImg ? (
                        <img
                          src={p.photo}
                          alt=""
                          loading={idx < 8 ? 'eager' : 'lazy'}
                          decoding="async"
                          onLoad={(e) => e.currentTarget.classList.add('is-loaded')}
                          onError={() => setCastBrokenImgs((prev) => ({ ...prev, [p.name]: true }))}
                        />
                      ) : (
                        <span className="cast-monogram">{p.name.slice(0, 1).toUpperCase()}</span>
                      )}
                    </span>
                    <span className="cast-name">{p.name}</span>
                    {p.character && <span className="cast-role">{p.character}</span>}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {(sourceEntries.length > 0 || rankedLinks.length > 0) && (
          <>
            <div className="row-title"><h2>{tr('title.watchOn')}</h2><span className="muted small">pick any — skips dead sites automatically</span></div>
            <div className="chip-row source-chip-row" role="tablist" aria-label="Source groups">
              {sourceChips.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  role="tab"
                  aria-selected={activeChip.id === chip.id}
                  data-nav
                  className={activeChip.id === chip.id ? 'chipbtn on' : 'chipbtn'}
                  onClick={() => { setKindFilter(chip.id); setShowLimit(SITES_SHOWN); }}
                >
                  {chip.label} ({chip.items.length})
                </button>
              ))}
            </div>
            {movingStem && (
              <div className="move-banner">
                <span>Moving <b>{movingStem}</b> — use ← / → or click a position, Enter to save, Esc to cancel</span>
                <button className="primary" data-nav onClick={() => void commitMove()}>Done</button>
                <button data-nav onClick={cancelMove}>Cancel</button>
              </div>
            )}
            <div className="source-grid">
              {visibleSources.map((entry) => {
                const isPicked = pickedSource ? entry.key === pickedSource : false;
                if (entry.kind === 'direct' && entry.link) {
                  const l = entry.link;
                  const c = cleanHost(l.host);
                  const stem = siteStem(c);
                  const meta = siteMetaMap.get(c) ?? siteMetaMap.get(`~${stem}`);
                  const fk = favHosts.get(l.url) ?? favHosts.get(c);
                  return (
                    <SiteCard
                      key={entry.key}
                      s={{
                        name: meta?.name ?? l.host, url: l.url,
                        tags: meta?.tags?.length ? meta.tags : l.challenged ? ['Human check'] : undefined,
                        mirrors: meta?.mirrors, pick: meta?.pick ?? l.stable,
                        badge: l.has4k ? '4K' : l.stable ? 'Direct' : undefined,
                        working: l.working
                      }}
                      picked={isPicked && !movingStem}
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
                        // Manual tap: this exact source opens first. The race list
                        // starts from that provider's entry, then falls back to the rest.
                        setPickedSource(entry.key);
                        // Manual tap: the chosen link races first (instant HTTP + browser), then the rest of the
                        // ranked direct links, then the search-only sites.
                        const manualFull = manualChainOrder({
                          chosen: { url: l.url, host: l.host },
                          direct: rankedLinks.filter((x) => x !== l),
                          searchOnly: rankedMore.map((s) => ({ url: s.url, host: s.name, name: s.name })),
                          titleName: t.name
                        });
                        playManualProvider({ url: l.url, host: l.host }, manualFull);
                      }}
                      onOpenMirror={(mUrl) => {
                        setPickedSource(entry.key);
                        const manualFull = manualChainOrder({
                          chosen: { url: mUrl, host: l.host },
                          direct: rankedLinks.filter((x) => x.url !== l.url && x.url !== mUrl),
                          searchOnly: rankedMore.map((s) => ({ url: s.url, host: s.name, name: s.name })),
                          titleName: t.name
                        });
                        playManualProvider({ url: mUrl, host: l.host }, manualFull);
                      }}
                    />
                  );
                }
                const sm = entry.site!;
                const fk = favHosts.get(sm.url) ?? favHosts.get(hostOfSite(sm.url));
                return (
                  <SiteCard
                    key={entry.key}
                    s={sm}
                    picked={isPicked && !movingStem}
                    favorited={Boolean(fk)}
                    favKey={fk}
                    onFavoriteChange={() => void api.favorites.list().then(setFavorites).catch(() => undefined)}
                    onOpen={() => {
                      setPickedSource(entry.key);
                      // Search-only provider: it opens first (it searches this
                      // title on its own site), other search sites follow.
                      const manualFull = manualChainOrder({
                        chosen: { url: sm.url, host: sm.name, search: true },
                        direct: rankedLinks,
                        searchOnly: rankedMore.filter((x) => x !== sm).map((s) => ({ url: s.url, host: s.name, name: s.name })),
                        titleName: t.name
                      });
                      playManualProvider({ url: sm.url, host: sm.name, search: true }, manualFull);
                    }}
                    onOpenMirror={(mUrl, mName) => {
                      setPickedSource(entry.key);
                      const manualFull = manualChainOrder({
                        chosen: { url: mUrl, host: mName, search: true },
                        direct: rankedLinks.filter((x) => x.url !== sm.url && x.url !== mUrl),
                        searchOnly: rankedMore.filter((x) => x !== sm && x.url !== mUrl).map((s) => ({ url: s.url, host: s.name, name: s.name })),
                        titleName: t.name
                      });
                      playManualProvider({ url: mUrl, host: mName, search: true }, manualFull);
                    }}
                  />
                );
              })}
              {visibleSources.length < activeChip.items.length && (
                <button
                  type="button"
                  className="site-card source-more-card"
                  data-nav
                  onClick={() => setShowLimit((n) => nextShowLimit(activeChip.items.length, n))}
                >
                  <span className="sn">More ({activeChip.items.length - visibleSources.length}) ›</span>
                </button>
              )}
            </div>
          </>
        )}

        {t.type === 'series' && seasons.length > 1 && (
          <div className="toolbar">
            <span className="muted">Season</span>
            {seasons.map((s) => (
              <button key={s} data-nav className={s === season ? 'chipbtn on' : 'chipbtn'} onClick={() => { setSeason(s); setEpisode(null); setFocusedEp(null); setEpLimit(50); }}>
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
                    <button
                      className={`ep ${episode === e.number ? 'on' : ''}`}
                      data-nav
                      onFocus={() => {
                        setFocusedEp((prev) => (prev && prev.season === e.season && prev.episode === e.number ? prev : { season: e.season, episode: e.number }));
                        lastPickedEpRef.current = { season: e.season, episode: e.number, at: Date.now() };
                      }}
                      onMouseEnter={() => {
                        setFocusedEp((prev) => (prev && prev.season === e.season && prev.episode === e.number ? prev : { season: e.season, episode: e.number }));
                        lastPickedEpRef.current = { season: e.season, episode: e.number, at: Date.now() };
                      }}
                      onClick={() => playEpisode(e.number)}
                    >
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

        {!rankedLinks.length && !rankedMore.length && (
          streamAddons.length > 0 ? (
            <div className="toolbar" style={{ marginBottom: 14 }}>
              <span className="muted small">
                Ready via {streamAddons.length} Stremio / Nuvio addon{streamAddons.length === 1 ? '' : 's'} — press Play above
              </span>
              <button data-nav onClick={() => navigate('/settings?open=sources')}>Manage addons</button>
            </div>
          ) : linksReady ? (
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

      <RaceCurtainOverlay
        racing={racing}
        backdrop={backdrop}
        poster={poster}
        onCancel={() => { raceCancelRef.current?.(); setRacing(null); }}
      />

      <TitleStreamPicker
        t={t}
        picker={picker}
        setPicker={setPicker}
        dvFallbackActive={dvFallbackActive}
        sizeCapGb={sizeCapGb}
        filterCounts={filterCounts}
        providerOptions={providerOptions}
        filteredPickerStreams={filteredPickerStreams}
        closeStreamPicker={closeStreamPicker}
        stopStreamScan={stopStreamScan}
        openStreamPickerFor={openStreamPickerFor}
        playPickedStream={playPickedStream}
      />

      <TrailerModalOverlay
        titleName={t.name}
        trailerModal={trailerModal}
        onClose={() => setTrailerModal(null)}
      />
    </div>
  );
}

