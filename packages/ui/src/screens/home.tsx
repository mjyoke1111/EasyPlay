import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  api, type HealthInfo, type LocalMediaItem, type StremioCatalogRef, isStandaloneMode,
  prefetchCatalogRow, prefetchTitle, peekCache, canInstallPwa, onPwaInstallChange
} from '../api';
import { openPlayer, toast, navigate, useStoreSelector, ui } from '../store';
import { t, tt } from '../i18n';
import { isLowMemoryTv } from '../nav';
import { SportLinkModal } from './catalog-cards';
import { hostOfSite, type SiteItem } from '../components/SiteCard';
import { AddIndexCard, lsGet, useBackClose } from './shared';
import {
  HERO_LEN, HeroCarousel, HomeAddSiteModal, HomeConnectCard, HomeRowRenderer, HomeUpdateBanner,
  SHORTCUTS, STANDARD_RAILS, cleanMediaDisplayTitle, debridProviderName
} from './home-sections';
import {
  dismissUpdateVersion, readDismissedUpdateVersion, shouldShowHomeUpdateBanner, subscribeDismissedUpdate
} from '../update-notice';
import {
  IconFolder, IconIptv, IconKids, IconServers, IconSparkles, IconTV, IconWatchParty
} from '../icons';
import {
  DEBRID_PROVIDERS, defaultHomeRows, detectStreamType, localMediaStreamType,
  normalizeHomeRows, sanitizeDebridSettings
} from '@easyplay/core';
import type {
  CatalogTitle, PlatformService, SportEvent, IptvChannel,
  ContinueEntry, DebridCloudItem, DebridSettings, FavoriteEntry, HomeRowConfig, MyListItem, ResumeEntry, UserProfile
} from '@easyplay/core';

export function Home(): JSX.Element {
  const connected = useStoreSelector(ui, (s) => s.connected);
  const lowMem = isLowMemoryTv();
  const ccInit = lsGet('easyplay.country');
  const cSuffix = ccInit ? `&country=${encodeURIComponent(ccInit)}` : '';
  const qSuffix = ccInit ? `?country=${encodeURIComponent(ccInit)}` : '';

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [history, setHistory] = useState<ResumeEntry[]>([]);
  const [favorites, setFavorites] = useState<FavoriteEntry[]>(() => peekCache<FavoriteEntry[]>('/api/favorites', true) ?? []);
  const [hero, setHero] = useState<CatalogTitle[]>(() => {
    const cached = peekCache<CatalogTitle[]>(`/api/catalog/movie/list?extra=new${cSuffix}`, true);
    return Array.isArray(cached) ? cached.filter((x) => x.background).slice(0, HERO_LEN) : [];
  });
  const [platforms, setPlatforms] = useState<PlatformService[]>(() => peekCache<PlatformService[]>(`/api/catalog/platforms${qSuffix}`, true) ?? []);
  const [moreSites, setMoreSites] = useState<SiteItem[]>(() => (peekCache<{ rows?: Record<string, SiteItem[]> }>('/api/sources/sites', true)?.rows?.more ?? []).filter((s) => !s.index));
  const [otherLangs, setOtherLangs] = useState<Array<{ name: string; count: number }>>(() =>
    Object.entries(peekCache<{ languages?: Record<string, SiteItem[]> }>('/api/sources/sites', true)?.languages ?? {})
      .map(([name, list]) => ({ name, count: list.length })).filter((l) => l.count > 0)
  );
  const [studioBrands, setStudioBrands] = useState<Array<{ id: string; name: string; color?: string }>>(() => {
    const cached = peekCache<Array<{ id: string; name: string; color?: string }>>('/api/catalog/brands/studios', true);
    return Array.isArray(cached) ? cached.slice(0, 12).map((b) => ({ id: b.id, name: b.name, color: b.color })) : [];
  });
  const [continueList, setContinueList] = useState<ContinueEntry[]>(() => peekCache<ContinueEntry[]>('/api/continue', true) ?? []);
  const [myList, setMyList] = useState<MyListItem[]>(() => peekCache<MyListItem[]>('/api/mylist', true) ?? []);
  const [activeProfile, setActiveProfile] = useState<UserProfile | null>(null);
  const [homeRows, setHomeRows] = useState<HomeRowConfig[]>(() => {
    const s = peekCache<{ homeRows?: HomeRowConfig[] }>('/api/settings', true);
    return Array.isArray(s?.homeRows) && s.homeRows.length ? normalizeHomeRows(s.homeRows) : defaultHomeRows();
  });
  const [debridItems, setDebridItems] = useState<DebridCloudItem[]>([]);
  const [playingDebridId, setPlayingDebridId] = useState('');
  const [cachedLocalItems, setCachedLocalItems] = useState<LocalMediaItem[]>(() => peekCache<{ items?: LocalMediaItem[] }>('/api/local/items', true)?.items ?? []);
  const [customRows, setCustomRows] = useState<Array<{ key: string; title: string; badge: string; items: CatalogTitle[] }>>([]);
  const [bootCatalogs, setBootCatalogs] = useState<{ movieNew?: CatalogTitle[]; moviePopular?: CatalogTitle[]; seriesNew?: CatalogTitle[] }>({});
  const [bootSettled, setBootSettled] = useState(false);
  const [sourceCount, setSourceCount] = useState<number | null>(null);
  const [aioRows, setAioRows] = useState<Array<{ type: string; id: string; name: string; extra: string }>>(
    () => peekCache<Array<{ type: string; id: string; name: string; extra: string }>>('/api/catalog/aio/rows', true) ?? []
  );
  const [sportEvents, setSportEvents] = useState<SportEvent[]>(() => peekCache<{ events?: SportEvent[] }>(`/api/sports/events?country=${encodeURIComponent(ccInit)}`, true)?.events ?? []);
  const [sportChannels, setSportChannels] = useState<IptvChannel[]>(() => peekCache<{ channels?: IptvChannel[] }>(`/api/sports/channels?country=${encodeURIComponent(ccInit)}`, true)?.channels ?? []);
  const [pickedEvent, setPickedEvent] = useState<SportEvent | null>(null);
  const [offline, setOffline] = useState(false);
  const [tick, setTick] = useState(0);
  const [showQr, setShowQr] = useState(false);
  const [showAddSite, setShowAddSite] = useState(false);
  const [siteName, setSiteName] = useState('');
  const [siteUrl, setSiteUrl] = useState('');
  const [savingSite, setSavingSite] = useState(false);
  const [pwaInstallable, setPwaInstallable] = useState<boolean>(canInstallPwa);
  const updateNotice = useStoreSelector(ui, (s) => s.updateNotice);
  const [dismissedUpdate, setDismissedUpdate] = useState<string>(readDismissedUpdateVersion);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const catalogPoolRef = useRef<CatalogTitle[]>([]);
  const surpriseBusyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => onPwaInstallChange(setPwaInstallable), []);

  useEffect(() => subscribeDismissedUpdate(setDismissedUpdate), []);

  useEffect(() => {
    let alive = true;
    const cc = lsGet('easyplay.country');
    const applySites = (data?: { rows?: Record<string, SiteItem[]>; languages?: Record<string, SiteItem[]> }): void => {
      if (!alive || !data) return;
      setMoreSites(((data.rows?.more ?? []) as SiteItem[]).filter((s) => !s.index));
      setOtherLangs(Object.entries(data.languages ?? {}).map(([name, list]) => ({ name, count: list.length })).filter((l) => l.count > 0));
    };
    const fetchHero = (): void => {
      void api.catalog.list('movie', 'new').then((l) => { if (alive) setHero(l.filter((x) => x.background).slice(0, HERO_LEN)); }).catch(() => undefined);
    };
    const fetchStudios = (): void => {
      void api.catalog.brands('studios').then((rows) => {
        if (alive) setStudioBrands(rows.slice(0, 12).map((b) => ({ id: b.id, name: b.name, color: b.color })));
      }).catch(() => undefined);
    };

    void api.home.bootstrap(cc)
      .then((d) => {
        if (!alive) return;
        setHealth(d.health);
        setOffline(false);
        setSourceCount(d.sourceCount);
        setHistory(d.history ?? []);
        setFavorites(d.favorites ?? []);
        setContinueList(d.continueList ?? []);
        setMyList(d.myList ?? []);
        if (d.health) window.dispatchEvent(new CustomEvent('easyplay:health', { detail: d.health }));
        if (d.profile) setActiveProfile(d.profile);
        if (d.profilesState) window.dispatchEvent(new CustomEvent('easyplay:profiles', { detail: { ...d.profilesState, bootstrap: true } }));
        if (d.warp) window.dispatchEvent(new CustomEvent('easyplay:warp', { detail: d.warp }));
        if (Array.isArray(d.homeRows) && d.homeRows.length) setHomeRows(normalizeHomeRows(d.homeRows));
        setPlatforms(d.platforms ?? []);
        setAioRows(d.aioRows ?? []);
        setSportEvents(d.sportEvents ?? []);
        setSportChannels(d.sportChannels ?? []);
        if (d.hero?.length) setHero(d.hero.slice(0, HERO_LEN)); else fetchHero();
        if (d.studioBrands?.length) setStudioBrands(d.studioBrands.slice(0, 12)); else fetchStudios();
        const bootPool: CatalogTitle[] = [];
        if (d.catalogs?.movieNew) bootPool.push(...d.catalogs.movieNew);
        if (d.catalogs?.moviePopular) bootPool.push(...d.catalogs.moviePopular);
        if (d.catalogs?.seriesNew) bootPool.push(...d.catalogs.seriesNew);
        catalogPoolRef.current = bootPool;
        setBootCatalogs(d.catalogs ?? {});
        setBootSettled(true);
        applySites(d.sites);
        if (!lowMem) {
          const heroTarget = d.hero?.[0];
          const contTarget = d.continueList?.[0];
          window.setTimeout(() => {
            if (!alive) return;
            if (heroTarget?.id) prefetchTitle(heroTarget.type, heroTarget.id, undefined, undefined, heroTarget.tmdb);
            if (contTarget?.id) {
              const cType = contTarget.type === 'series' ? 'series' : 'movie';
              void api.prefetchTitle({ type: cType, id: contTarget.id, season: contTarget.season, episode: contTarget.episode }).catch(() => undefined);
              if (contTarget.tmdb) {
                void api.catalog.deeplinks(contTarget.tmdb, cType, contTarget.season ?? 1, contTarget.episode ?? 1).catch(() => undefined);
              }
            }
          }, 200);
        }
      })
      .catch(() => {
        if (!alive) return;
        setBootSettled(true);
        void api.health()
          .then((h) => { if (alive) { setHealth(h); setOffline(false); } })
          .catch((err) => { if (alive) { setOffline(true); toast(`Server unreachable: ${(err as Error).message}`, 'error'); } });
        fetchHero();
        fetchStudios();
        void api.sources.list().then((r) => { if (alive) setSourceCount(r.length); }).catch(() => undefined);
        void api.resume.history().then((h) => { if (alive) setHistory(h); }).catch(() => undefined);
        void api.favorites.list().then((f) => { if (alive) setFavorites(f); }).catch(() => undefined);
        void api.continueWatching.list().then((c) => { if (alive) setContinueList(c); }).catch(() => undefined);
        void api.mylist.list().then((m) => { if (alive) setMyList(m); }).catch(() => undefined);
        void api.catalog.aioRows().then((r) => { if (alive) setAioRows(r); }).catch(() => undefined);
        void api.sports.events(cc).then((r) => { if (alive) setSportEvents(r.events); }).catch(() => undefined);
        void api.sports.channels(cc).then((r) => { if (alive) setSportChannels(r.channels); }).catch(() => undefined);
        void api.catalog.platforms(cc).then((p) => { if (alive) setPlatforms(p); }).catch(() => undefined);
        void api.typedSources.sites().then(applySites).catch(() => undefined);
      });
    return () => { alive = false; };
  }, [tick]);

  useEffect(() => {
    if (!bootSettled || lowMem) return;
    const timer = window.setTimeout(() => {
      void import('./catalog').catch(() => undefined);
      void import('./title').catch(() => undefined);
      void import('./list').catch(() => undefined);
      void import('./search').catch(() => undefined);
      prefetchCatalogRow('movie', '');
      prefetchCatalogRow('series', '');
      prefetchCatalogRow('movie', 'rated');
      prefetchCatalogRow('series', 'rated');
    }, 750);
    return () => window.clearTimeout(timer);
  }, [bootSettled, lowMem]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const rows: Array<{ key: string; title: string; badge: string; items: CatalogTitle[] }> = [];
      try {
        const s = await api.settings.get();
        const normalizedRows = normalizeHomeRows(Array.isArray(s.homeRows) ? (s.homeRows as HomeRowConfig[]) : undefined);
        if (alive) setHomeRows(normalizedRows);

        const debridRowOn = normalizedRows.some((r) => r.id === 'debrid' && r.enabled);
        const debridStatus = sanitizeDebridSettings(s.debrid as DebridSettings | undefined);
        let hasActiveDebrid = false;
        for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
          const acct = debridStatus[DEBRID_PROVIDERS[i].id];
          if (acct && acct.configured && acct.enabled) { hasActiveDebrid = true; break; }
        }
        if (debridRowOn && hasActiveDebrid && !isStandaloneMode()) {
          void api.debridCloud()
            .then((items) => {
              if (!alive) return;
              const ready: DebridCloudItem[] = [];
              for (let i = 0; i < items.length && ready.length < 14; i++) {
                if (items[i] && items[i].status === 'ready') ready.push(items[i]);
              }
              setDebridItems(ready);
            })
            .catch(() => { if (alive) setDebridItems([]); });
        } else if (alive) {
          setDebridItems([]);
        }

        const localRowOn = normalizedRows.some((r) => r.id === 'local' && r.enabled);
        if (localRowOn && !isStandaloneMode()) {
          void api.local.items()
            .then((res) => { if (alive) setCachedLocalItems(res.items ?? []); })
            .catch(() => undefined);
        }

        const mdbLists = Array.isArray(s.mdblistLists) ? (s.mdblistLists as Array<{ id: string; name: string }>) : [];
        const catAddons = Array.isArray(s.catalogAddons) ? (s.catalogAddons as Array<{ enabled?: boolean }>).filter((a) => a.enabled) : [];
        const loadMdb = async (): Promise<void> => {
          if (!mdbLists.length) return;
          const loaded = await Promise.all(
            mdbLists.slice(0, 6).map(async (l) => ({
              key: `mdb:${l.id}`, title: l.name, badge: 'MDBList',
              items: await api.mdblist.listItems(l.id).catch(() => [] as CatalogTitle[])
            }))
          );
          for (const r of loaded) if (r.items.length) rows.push(r);
        };
        const loadAddons = async (): Promise<void> => {
          if (!catAddons.length) return;
          const refs: StremioCatalogRef[] = await api.addons.catalogs().catch(() => []);
          const loaded = await Promise.all(
            refs.slice(0, 10).map(async (c) => ({
              key: `addon:${c.addonUrl}:${c.type}:${c.id}`, title: c.name, badge: c.addonName,
              items: await api.addons.catalogItems(c.addonUrl, c.type, c.id, c.defaultExtra).catch(() => [] as CatalogTitle[])
            }))
          );
          for (const r of loaded) if (r.items.length) rows.push(r);
        };
        await Promise.all([loadMdb(), loadAddons()]);
      } catch { /* ignore */ }
      if (alive) setCustomRows(rows);
    })();
    return () => { alive = false; };
  }, [tick]);

  useEffect(() => {
    const refresh = (): void => {
      void api.continueWatching.list().then(setContinueList).catch(() => undefined);
      void api.mylist.list().then(setMyList).catch(() => undefined);
    };
    const onProfileChange = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ active?: UserProfile; bootstrap?: boolean }> | null)?.detail;
      if (detail?.active) setActiveProfile(detail.active);
      if (detail?.bootstrap) return;
      setTick((n) => n + 1);
    };
    const onSettingsChange = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ homeRows?: HomeRowConfig[]; debrid?: DebridSettings }> | null)?.detail;
      if (detail && Array.isArray(detail.homeRows)) {
        setHomeRows(normalizeHomeRows(detail.homeRows));
      }
      if (detail && detail.debrid) {
        setTick((n) => n + 1);
      }
    };
    window.addEventListener('easyplay:continue', refresh);
    window.addEventListener('easyplay:mylist', refresh);
    window.addEventListener('easyplay:profiles', onProfileChange);
    window.addEventListener('easyplay:settings', onSettingsChange);
    return () => {
      window.removeEventListener('easyplay:continue', refresh);
      window.removeEventListener('easyplay:mylist', refresh);
      window.removeEventListener('easyplay:profiles', onProfileChange);
      window.removeEventListener('easyplay:settings', onSettingsChange);
    };
  }, []);

  const myListIds = useMemo(() => new Set(myList.map((m) => m.id)), [myList]);
  const toggleHeroList = useCallback((item: CatalogTitle) => {
    void api.mylist
      .toggle({ id: item.id, name: item.name, type: item.type === 'series' ? 'series' : 'movie', poster: item.poster, year: item.year })
      .then((res) => { setMyList(res.list); toast(res.added ? 'Added to My list' : 'Removed from My list', 'ok'); })
      .catch((err) => toast((err as Error).message, 'error'));
  }, []);

  const closeAddSite = useCallback((): void => {
    setShowAddSite(false);
    window.setTimeout(() => prevFocusRef.current?.focus(), 0);
  }, []);

  const surpriseMe = useCallback((): void => {
    if (surpriseBusyRef.current) return;
    const cc = lsGet('easyplay.country');
    const cSuf = cc ? `&country=${encodeURIComponent(cc)}` : '';
    const pool: CatalogTitle[] = [];
    const seen = new Set<string>();
    const addItems = (list?: CatalogTitle[] | null): void => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || !item.id || !item.name) continue;
        const k = `${item.type}:${item.id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        pool.push(item);
      }
    };
    addItems(hero);
    addItems(catalogPoolRef.current);
    for (let i = 0; i < STANDARD_RAILS.length; i++) {
      const r = STANDARD_RAILS[i];
      if (r.type !== 'movie' && r.type !== 'series') continue;
      const cached = peekCache<CatalogTitle[]>(`/api/catalog/${r.type}/list?extra=${encodeURIComponent(r.extra)}${cSuf}`, true);
      addItems(cached);
    }
    const pickAndGo = (candidates: CatalogTitle[]): void => {
      if (!candidates.length) {
        toast('No titles loaded yet — try again in a moment', 'info');
        return;
      }
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      const pickType = pick.type === 'series' ? 'series' : 'movie';
      toast(`🎲 ${pick.name}`, 'info');
      navigate(`/title/${pickType}/${pick.id}`);
    };
    if (pool.length > 0) {
      pickAndGo(pool);
      return;
    }
    surpriseBusyRef.current = true;
    void api.catalog.list('movie', '')
      .then((list) => {
        if (!mountedRef.current) return;
        addItems(list);
        pickAndGo(pool);
      })
      .catch((err) => { if (mountedRef.current) toast((err as Error).message || 'Could not load titles', 'error'); })
      .finally(() => { surpriseBusyRef.current = false; });
  }, [hero]);
  const openAddSite = (): void => {
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setShowAddSite(true);
  };
  useBackClose(showAddSite, closeAddSite);

  const saveFavoriteSite = async (): Promise<void> => {
    const raw = siteUrl.trim();
    if (!raw) { toast(tt('Enter a site address'), 'error'); return; }
    const fullUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let host = '';
    try { host = new URL(fullUrl).hostname.replace(/^www\./i, ''); } catch { toast(tt('Invalid URL'), 'error'); return; }
    setSavingSite(true);
    try {
      await api.favorites.add({ url: fullUrl, title: siteName.trim() || host || hostOfSite(fullUrl), kind: 'site', site: host });
      setFavorites(await api.favorites.list());
      setSiteName('');
      setSiteUrl('');
      closeAddSite();
      toast(tt('Added to favorites'), 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSavingSite(false);
    }
  };

  const country = lsGet('easyplay.country');
  const lanIp = health ? (health.ips.filter((i) => !i.startsWith('169.'))[0] ?? health.ips[0] ?? '127.0.0.1') : '';
  const lanUrl = health?.port ? `http://${lanIp}:${health.port}` : '';

  const quickPlayDebrid = async (item: DebridCloudItem): Promise<void> => {
    if (playingDebridId) return;
    setPlayingDebridId(item.id);
    try {
      let url = typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '';
      let streamType = item.streamType || localMediaStreamType(item.name || '');
      let finalName = item.name;
      if (!url || !/^https?:\/\//i.test(url)) {
        const link = typeof item.link === 'string' ? item.link.trim() : '';
        if (!link) {
          toast('No stream link available for this cloud item', 'error');
          return;
        }
        const unlocked = await api.debridUnrestrict(item.provider, link);
        url = unlocked.url;
        if (unlocked.filename) finalName = unlocked.filename;
        streamType = unlocked.streamType || localMediaStreamType(finalName) || detectStreamType(url);
      } else if (streamType === 'unknown') {
        streamType = detectStreamType(url);
      }
      const provName = debridProviderName(item.provider);
      const displayTitle = cleanMediaDisplayTitle(finalName);
      openPlayer({ url, title: displayTitle, name: displayTitle, site: provName, type: streamType });
      toast(`Streaming from ${provName}`, 'ok');
    } catch (err) {
      if (mountedRef.current) toast((err as Error).message || 'Could not start Debrid stream', 'error');
    } finally {
      if (mountedRef.current) setPlayingDebridId('');
    }
  };

  const showUpdateBanner = Boolean(shouldShowHomeUpdateBanner(updateNotice, dismissedUpdate) && updateNotice);
  const hasTopBanner = Boolean(offline || showUpdateBanner || sourceCount === 0 || activeProfile?.kids);

  useLayoutEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('home-top-banner', hasTopBanner);
    try { window.dispatchEvent(new CustomEvent('easyplay:home-banner', { detail: hasTopBanner })); } catch { /* ignore */ }
    return () => {
      if (typeof document !== 'undefined') document.documentElement.classList.remove('home-top-banner');
      try { window.dispatchEvent(new CustomEvent('easyplay:home-banner', { detail: false })); } catch { /* ignore */ }
    };
  }, [hasTopBanner]);

  return (
    <div className={`screen home${hasTopBanner ? ' has-top-banner' : ''}`}>
      {showUpdateBanner && updateNotice && (
        <HomeUpdateBanner
          update={updateNotice}
          onDismiss={(ver) => { dismissUpdateVersion(ver); setDismissedUpdate(ver); }}
        />
      )}
      {offline && (
        <div className="empty-state">
          <p>Can&apos;t reach the easyPLAY server. TVs and phones need the PC that runs it to be on the same network.</p>
          <button data-nav className="chipbtn" onClick={() => setTick((n) => n + 1)}>Retry</button>
        </div>
      )}
      {sourceCount === 0 && (
        <AddIndexCard
          variant="firstrun"
          addLabel={t('first.addIndex')}
          text={import.meta.env.VITE_BYO_SOURCES === '1'
            ? 'easyPLAY ships with no bundled streams or catalogs. Connect to your easyPLAY server on Wi-Fi, or add your own M3U / IPTV playlist or Stremio addon to get started.'
            : `${t('first.body')} Add the easyPLAY index, pick the sources you want in Settings → Sources, and every title page will offer to open them.`}
          onActivated={() => { setSourceCount(null); setTick((n) => n + 1); }}
        />
      )}

      {activeProfile?.kids && (
        <div className="kids-banner">
          <span>{activeProfile.avatar} <b>{activeProfile.name}</b> · Kids Mode active (family-safe sources)</span>
          <button data-nav className="chipbtn" onClick={() => window.dispatchEvent(new CustomEvent('easyplay:open-profiles'))}>Switch Profile</button>
        </div>
      )}
      {!hero.length && !offline && !bootSettled && <div className="skel skel-hero" />}
      <HeroCarousel hero={hero} myListIds={myListIds} onToggleList={toggleHeroList} />

      <div className="home-shortcuts">
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/kids')}>
          <IconKids /><span>{t('nav.kids')}</span>
        </button>
        {SHORTCUTS.map((s) => (
          <button key={s.to} type="button" className="shortcut-pill" data-nav onClick={() => navigate(s.to)}>
            <s.icon /><span>{'key' in s ? t(s.key) : s.label}</span>
          </button>
        ))}
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/calendar')}>
          <IconTV /><span>Calendar</span>
        </button>
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/local')}>
          <IconFolder /><span>Local Media</span>
        </button>
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/debrid')}>
          <IconServers /><span>Debrid Cloud</span>
        </button>
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/multiview')}>
          <IconIptv /><span>Multi-View</span>
        </button>
        <button type="button" className="shortcut-pill" data-nav onClick={() => navigate('/party')}>
          <IconWatchParty /><span>Watch Party</span>
        </button>
        <button type="button" className="shortcut-pill shortcut-surprise" data-nav onClick={surpriseMe}>
          <IconSparkles /><span>Surprise Me</span>
        </button>
      </div>

      {homeRows.map((row) => (
        <HomeRowRenderer
          key={row.id}
          row={row}
          lowMem={lowMem}
          country={country}
          continueList={continueList}
          setContinueList={setContinueList}
          history={history}
          myList={myList}
          setMyList={setMyList}
          favorites={favorites}
          setFavorites={setFavorites}
          debridItems={debridItems}
          playingDebridId={playingDebridId}
          quickPlayDebrid={quickPlayDebrid}
          platforms={platforms}
          studioBrands={studioBrands}
          bootCatalogs={bootCatalogs}
          bootSettled={bootSettled}
          moreSites={moreSites}
          otherLangs={otherLangs}
          aioRows={aioRows}
          customRows={customRows}
          sportEvents={sportEvents}
          sportChannels={sportChannels}
          setPickedEvent={setPickedEvent}
          cachedLocalItems={cachedLocalItems}
          openAddSite={openAddSite}
        />
      ))}

      <SportLinkModal ev={pickedEvent} onClose={() => setPickedEvent(null)} />

      {health && (
        <HomeConnectCard
          health={health}
          connected={connected}
          lanUrl={lanUrl}
          showQr={showQr}
          setShowQr={setShowQr}
          pwaInstallable={pwaInstallable}
        />
      )}

      <HomeAddSiteModal
        open={showAddSite}
        siteName={siteName}
        setSiteName={setSiteName}
        siteUrl={siteUrl}
        setSiteUrl={setSiteUrl}
        savingSite={savingSite}
        onSave={saveFavoriteSite}
        onClose={closeAddSite}
      />
    </div>
  );
}
