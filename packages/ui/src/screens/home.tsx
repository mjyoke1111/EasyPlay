import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, type HealthInfo, type LocalMediaItem, type StremioCatalogRef, isDesktop, desktopBridge, isStandaloneMode,
  prefetchTitle, peekCache, serverBase, canInstallPwa, onPwaInstallChange, promptInstallPwa, copyText
} from '../api';
import { openPlayer, toast, navigate, useStoreSelector, ui, openMenu } from '../store';
import { t, tt } from '../i18n';
import { useLongPress } from '../menu';
import { isLowMemoryTv } from '../nav';
import { Rail } from './rail';
import { ScrollRow } from '../components/ScrollRow';
import { SportEventCard, SportLinkModal, openSportLink } from './catalog-cards';
import { SiteCard, AllSitesCard, LanguageCard, hostOfSite, type SiteItem } from '../components/SiteCard';
import { AddIndexCard, channelToPlayerReq, lsGet, openSite, useBackClose } from './shared';
import { formatTimeLeft } from '../ux-helpers';
import {
  IconPlay, IconMovies, IconTV, IconSparkles, IconTrophy, IconIptv, IconGlobe, IconDownload, IconFolder,
  IconChevronLeft, IconChevronRight, IconAdd, IconCheck, IconInfo, IconServers
} from '../icons';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import {
  DEBRID_PROVIDERS, defaultHomeRows, detectStreamType, episodeLabel, localMediaStreamType,
  normalizeHomeRows, parseStreamMetaTags, qrSvg, sanitizeDebridSettings
} from '@easyplay/core';
import type {
  CatalogTitle, PlatformService, SportEvent, IptvChannel,
  ContinueEntry, DebridCloudItem, DebridSettings, FavoriteEntry, HomeRowConfig, MyListItem, ResumeEntry, UserProfile
} from '@easyplay/core';

const HERO_LEN = 6;
const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';
type HomeShortcut =
  | { to: string; icon: typeof IconMovies; key: Parameters<typeof t>[0] }
  | { to: string; icon: typeof IconGlobe; label: string };
const SHORTCUTS: ReadonlyArray<HomeShortcut> = [
  { to: '/movies', icon: IconMovies, key: 'nav.movies' },
  { to: '/tvshows', icon: IconTV, key: 'nav.tv' },
  { to: '/anime', icon: IconSparkles, key: 'nav.anime' },
  { to: '/sports', icon: IconTrophy, key: 'nav.sports' },
  { to: '/iptv', icon: IconIptv, key: 'nav.iptv' },
  ...(IS_BYO_SOURCES ? [] : [{ to: '/sites', icon: IconGlobe, label: 'Sites' }]),
  { to: '/downloads', icon: IconDownload, key: 'nav.downloads' }
];

const STANDARD_RAILS = [
  { key: 'home.movies', sub: 'New', type: 'movie', extra: 'new' },
  { key: 'home.movies', sub: 'Popular', type: 'movie', extra: '' },
  { key: 'home.tvShows', sub: 'New', type: 'series', extra: 'new' },
  { key: 'home.tvShows', sub: 'Popular', type: 'series', extra: '' },
  { key: 'home.anime', sub: 'New', type: 'anime', extra: 'new' },
  { key: 'home.anime', sub: 'Trending', type: 'anime', extra: '' }
] as const;

const HomeContinueCard = memo(function HomeContinueCard({ c, eager, onRemoved }: { c: ContinueEntry; eager?: boolean; onRemoved: (key: string) => void }): JSX.Element {
  const pct = c.duration > 0 ? Math.min(100, (c.position / c.duration) * 100) : 0;
  const ep = c.type === 'series' ? episodeLabel(c.season, c.episode) : 'Movie';
  const host = hostOfSite(c.siteUrl || c.pageUrl || '') || c.site || '';
  const timeLeft = formatTimeLeft(c.position, c.duration, c.done);
  const poster = c.poster || (c.id.startsWith('tt') ? `https://images.metahub.space/poster/medium/${c.id}/img` : '');
  const openTitle = (): void => navigate(`/title/${c.type}/${c.id}`);
  const resumeNow = (): void => navigate(`/title/${c.type}/${c.id}?resume=1`);
  const long = useLongPress((at) => openMenu([
    { label: c.done && c.type === 'series' ? '▶ Play next episode' : '▶ Resume now', onSelect: resumeNow },
    { label: 'Open the title page', onSelect: openTitle },
    {
      label: 'Mark as watched',
      onSelect: () => void api.watched.toggle({
        imdb: c.id,
        type: c.type,
        season: c.type === 'series' ? c.season : undefined,
        episode: c.type === 'series' ? c.episode : undefined,
        title: c.name,
        watched: true
      }).then(() => toast(`Marked ${c.name} watched`, 'ok')).catch((err) => toast((err as Error).message, 'error'))
    },
    { label: 'Remove from Continue watching', danger: true, onSelect: () => void api.continueWatching.remove(c.key).then(() => onRemoved(c.key)).catch(() => undefined) }
  ], at));
  return (
    <div className="continue-card-wrap">
      <button
        className="resume-card continue-card"
        data-nav
        {...long}
        onMouseEnter={() => prefetchTitle(c.type, c.id)}
        onFocus={() => prefetchTitle(c.type, c.id)}
        onClick={() => { if (!long.wasLong()) resumeNow(); }}
      >
        {poster && <img src={poster} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} />}
        <div className="continue-shade" />
        <span className="continue-play-pill" aria-hidden>
          <IconPlay size={13} />
          <span>{c.done && c.type === 'series' ? 'Up Next' : 'Resume'}</span>
        </span>
        <div className="continue-body">
          <div className="continue-title">{c.name}</div>
          <div className="continue-sub">{[ep, timeLeft || (c.duration > 0 ? `${Math.round(pct)}%` : ''), host].filter(Boolean).join(' · ')}</div>
          <div className="progress"><div style={{ width: `${c.done ? 100 : pct}%` }} /></div>
        </div>
      </button>
      <button
        type="button"
        className="continue-info-btn"
        data-nav
        title={`Details for ${c.name}`}
        aria-label={`Details for ${c.name}`}
        onClick={openTitle}
      >
        <IconInfo size={14} />
      </button>
    </div>
  );
});

const HomeFavoriteCard = memo(function HomeFavoriteCard({ f, onRemoved }: { f: FavoriteEntry; onRemoved: (key: string) => void }): JSX.Element {
  if (f.kind === 'site' || f.kind === 'source') {
    return (
      <SiteCard
        s={{ name: f.title, url: f.url }}
        favorited
        favKey={f.key}
        onFavoriteChange={() => onRemoved(f.key)}
        onOpen={() => openSite(f.url, f.title, { manual: true })}
      />
    );
  }
  const open = (): void => openPlayer({ url: f.url, title: f.title, site: f.site, live: f.kind === 'channel', type: detectStreamType(f.url) });
  const long = useLongPress((at) => openMenu([
    { label: 'Open', onSelect: open },
    { label: 'Remove from favorites', danger: true, onSelect: () => void api.favorites.remove(f.key).then(() => onRemoved(f.key)).catch(() => undefined) }
  ], at));
  return (
    <button className="resume-card" data-nav {...long} onClick={() => { if (!long.wasLong()) open(); }}>
      <div className="rt">{f.title}</div>
      <div className="rm">{f.kind}</div>
    </button>
  );
});

const HomeMyListCard = memo(function HomeMyListCard({ m, onRemoved }: { m: MyListItem; onRemoved: (key: string) => void }): JSX.Element {
  const openTitle = (): void => navigate(`/title/${m.type}/${m.id}`);
  const long = useLongPress((at) => openMenu([
    { label: 'Open the title page', onSelect: openTitle },
    { label: 'Remove from My list', danger: true, onSelect: () => void api.mylist.remove(m.key).then(() => onRemoved(m.key)).catch(() => undefined) }
  ], at));
  return (
    <button className={`poster poster-in-rail ${m.poster ? 'has-img' : ''}`} data-nav {...long} onMouseEnter={() => prefetchTitle(m.type, m.id)} onFocus={() => prefetchTitle(m.type, m.id)} onClick={() => { if (!long.wasLong()) openTitle(); }}>
      {m.poster ? (
        <div className="poster-art">
          <img src={m.poster} alt="" loading="lazy" decoding="async" onError={(e) => (e.currentTarget.style.opacity = '0')} />
        </div>
      ) : (
        <div className="poster-ph">🎬</div>
      )}
      <div className="poster-name">{m.name}</div>
      <div className="poster-meta"><span>{(m.year || '').split('–')[0]}</span></div>
    </button>
  );
});

const HeroCarousel = memo(function HeroCarousel({
  hero, myListIds, onToggleList
}: {
  hero: CatalogTitle[]; myListIds: Set<string>; onToggleList: (item: CatalogTitle) => void;
}): JSX.Element | null {
  const [heroIdx, setHeroIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const lowMem = isLowMemoryTv();

  useEffect(() => { if (heroIdx >= hero.length && hero.length > 0) setHeroIdx(0); }, [hero.length, heroIdx]);
  useEffect(() => {
    if (lowMem || hero.length < 2 || paused) return;
    const tmr = window.setInterval(() => setHeroIdx((i) => (i + 1) % hero.length), 16000);
    return () => window.clearInterval(tmr);
  }, [hero.length, paused, lowMem]);
  useEffect(() => {
    if (lowMem) return;
    const next = hero.length >= 2 ? hero[(heroIdx + 1) % hero.length] : null;
    if (!next?.background) return;
    const tmr = window.setTimeout(() => { const img = new Image(); img.src = next.background; }, 2000);
    return () => window.clearTimeout(tmr);
  }, [hero, heroIdx, lowMem]);

  const featured = hero[heroIdx];
  if (!featured) return null;
  const inList = myListIds.has(featured.id);
  const genres = featured.genres.split(' · ').filter(Boolean).slice(0, 3);
  const openFeatured = (): void => navigate(`/title/${featured.type}/${featured.id}`);
  const watchFeaturedNow = (): void => navigate(`/title/${featured.type}/${featured.id}?autoplay=1`);

  return (
    <div
      className="hero"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <img
        className="hero-img-el"
        src={featured.background}
        alt=""
        decoding="async"
        {...({ fetchPriority: 'high' } as Record<string, string>)}
      />
      <div className="hero-shade" />
      <div className="hero-info">
        <span className="hero-kicker">Featured</span>
        <h1>{featured.name}</h1>
        <div className="hero-meta">
          {featured.year && <span>{featured.year}</span>}
          {featured.rating && <span className="star">★ {featured.rating}</span>}
          {genres.map((g) => <span key={g} className="hero-pill">{g}</span>)}
        </div>
        <p>{featured.overview}</p>
        <div className="hero-actions">
          <button className="hero-play" data-nav onMouseEnter={() => prefetchTitle(featured.type, featured.id)} onClick={watchFeaturedNow}>
            <IconPlay size={22} /><span>Watch now</span>
          </button>
          <button className="hero-btn" data-nav onClick={() => onToggleList(featured)}>
            {inList ? <IconCheck size={18} /> : <IconAdd size={18} />}
            <span>{inList ? 'In My list' : 'My list'}</span>
          </button>
          <button className="hero-btn" data-nav title="Details" aria-label="Details" onClick={openFeatured}>
            <IconInfo size={18} /><span>Details</span>
          </button>
        </div>
      </div>
      {hero.length > 1 && !lowMem && (
        <>
          <button type="button" className="hero-nav prev" aria-label="Previous slide" onClick={() => setHeroIdx((i) => (i - 1 + hero.length) % hero.length)}>
            <IconChevronLeft size={20} />
          </button>
          <button type="button" className="hero-nav next" aria-label="Next slide" onClick={() => setHeroIdx((i) => (i + 1) % hero.length)}>
            <IconChevronRight size={20} />
          </button>
        </>
      )}
      {!lowMem && <div className="hero-dots">
        {hero.map((_, i) => (
          <button type="button" key={i} data-nav aria-label={`Slide ${i + 1}`} className={i === heroIdx ? 'on' : ''} onClick={() => setHeroIdx(i)} />
        ))}
      </div>}
    </div>
  );
});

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
  const [cachedLocalItems] = useState<LocalMediaItem[]>(() => peekCache<{ items?: LocalMediaItem[] }>('/api/local/items', true)?.items ?? []);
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
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const catalogPoolRef = useRef<CatalogTitle[]>([]);
  const surpriseBusyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => onPwaInstallChange(setPwaInstallable), []);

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
            if (heroTarget?.id) prefetchTitle(heroTarget.type, heroTarget.id);
            if (contTarget?.id && !isStandaloneMode()) {
              void api.prefetchTitle({ type: contTarget.type === 'series' ? 'series' : 'movie', id: contTarget.id, season: contTarget.season, episode: contTarget.episode }).catch(() => undefined);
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
      if ((ev as CustomEvent<{ bootstrap?: boolean }> | null)?.detail?.bootstrap) return;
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
  const showAllMore = moreSites.length > 16;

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
      let provName: string = item.provider;
      for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
        if (DEBRID_PROVIDERS[i].id === item.provider) { provName = DEBRID_PROVIDERS[i].name; break; }
      }
      const displayTitle = finalName.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || finalName;
      openPlayer({ url, title: displayTitle, name: displayTitle, site: provName, type: streamType });
      toast(`Streaming from ${provName}`, 'ok');
    } catch (err) {
      if (mountedRef.current) toast((err as Error).message || 'Could not start Debrid stream', 'error');
    } finally {
      if (mountedRef.current) setPlayingDebridId('');
    }
  };

  const renderHomeRow = (row: HomeRowConfig): JSX.Element | null => {
    if (!row.enabled) return null;
    if (row.id === 'continue') {
      if (continueList.length > 0) {
        return (
          <div key="row-continue">
            <div className="row-title"><h2>{t('home.continue')}</h2></div>
            <ScrollRow className="row">
              {continueList.slice(0, 12).map((c, idx) => (
                <HomeContinueCard key={c.key} c={c} eager={idx < 6} onRemoved={(k) => setContinueList((p) => p.filter((x) => x.key !== k))} />
              ))}
            </ScrollRow>
          </div>
        );
      }
      if (history.length > 0) {
        return (
          <div key="row-continue-history">
            <div className="row-title"><h2>{t('home.continue')}</h2></div>
            <ScrollRow className="row">
              {history.slice(0, 12).map((h) => {
                const pct = h.duration > 0 ? Math.min(100, (h.position / h.duration) * 100) : 0;
                const ts = Date.parse(h.updatedAt || '');
                const ago = Number.isFinite(ts) ? Math.max(0, Math.round((Date.now() - ts) / 60000)) : -1;
                const agoLabel = ago < 0 ? '' : ago < 60 ? `${ago} min ago` : `${Math.round(ago / 60)}h ago`;
                return (
                  <button key={h.key} type="button" className="resume-card" data-nav onClick={() => openPlayer({ url: h.url, title: h.title, site: h.site })}>
                    <div className="rt">{h.title}</div>
                    <div className="rm">{[h.site ?? 'stream', agoLabel].filter(Boolean).join(' · ')}</div>
                    <div className="progress"><div style={{ width: `${pct}%` }} /></div>
                    <div style={{ height: 14 }} />
                  </button>
                );
              })}
            </ScrollRow>
          </div>
        );
      }
      return null;
    }

    if (row.id === 'mylist') {
      if (!myList.length && !favorites.length) return null;
      return (
        <div key="row-mylist">
          {myList.length > 0 && (
            <>
              <div className="row-title"><h2>{t('home.myList')}</h2><span className="muted">{myList.length}</span></div>
              <ScrollRow className="poster-rail">
                {myList.slice(0, 20).map((m) => (
                  <HomeMyListCard key={m.key} m={m} onRemoved={(k) => setMyList((p) => p.filter((x) => x.key !== k))} />
                ))}
              </ScrollRow>
            </>
          )}
          {favorites.length > 0 && (
            <>
              <div className="row-title">
                <h2>{t('home.favorites')}</h2>
                <span className="row-spacer" />
                <button data-nav className="chipbtn" onClick={openAddSite}>+ Add a site</button>
                <button
                  data-nav
                  className="chipbtn"
                  onClick={() =>
                    void api.data.clear('favorites')
                      .then(() => { setFavorites([]); toast(tt('Favorites cleared'), 'ok'); })
                      .catch((err) => toast((err as Error).message, 'error'))
                  }
                >
                  Clear all
                </button>
              </div>
              <ScrollRow className="row">
                {favorites.slice(0, 12).map((f) => (
                  <HomeFavoriteCard key={f.key} f={f} onRemoved={(k) => setFavorites((p) => p.filter((x) => x.key !== k))} />
                ))}
              </ScrollRow>
            </>
          )}
        </div>
      );
    }

    if (row.id === 'debrid') {
      if (!debridItems.length) return null;
      return (
        <div key="row-debrid">
          <div className="row-title">
            <h2>Debrid Cloud</h2>
            <span className="pill">{debridItems.length}</span>
            <span className="row-spacer" />
            <button data-nav className="chipbtn row-more" onClick={() => navigate('/debrid')}>Manage ›</button>
          </div>
          <ScrollRow className="row">
            {debridItems.map((item) => {
              const m = item.meta || parseStreamMetaTags(item.name);
              let provName: string = item.provider;
              for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
                if (DEBRID_PROVIDERS[i].id === item.provider) { provName = DEBRID_PROVIDERS[i].name; break; }
              }
              const displayTitle = item.name.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || item.name;
              const isBusy = playingDebridId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-nav
                  className="debrid-card"
                  disabled={Boolean(playingDebridId)}
                  style={{ minWidth: 250, maxWidth: 290, flexShrink: 0 }}
                  onClick={() => void quickPlayDebrid(item)}
                >
                  <div>
                    <div className="debrid-card-head">
                      <span className="debrid-badge">{provName}</span>
                      <span className="stag stag-cached">{isBusy ? 'Starting…' : '▶ Play'}</span>
                    </div>
                    <div className="debrid-card-title">{displayTitle}</div>
                  </div>
                  {(m.hdr || m.codec || m.audio || m.sizeLabel) && (
                    <span className="stream-tags" style={{ marginTop: 8 }}>
                      {m.hdr && <span className="stag stag-hdr">{m.hdr}</span>}
                      {m.codec && <span className="stag">{m.codec}</span>}
                      {m.audio && <span className="stag stag-audio">{m.audio}</span>}
                      {m.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
                    </span>
                  )}
                </button>
              );
            })}
          </ScrollRow>
        </div>
      );
    }

    if (row.id === 'hubs') {
      if (!platforms.length && !studioBrands.length) return null;
      return (
        <div key="row-hubs">
          {platforms.length > 0 && (
            <>
              <div className="row-title"><h2>{t('home.services')}</h2></div>
              <ScrollRow className="row">
                {(lowMem ? platforms.slice(0, 12) : platforms).map((p) => (
                  <button
                    key={p.id}
                    className="brand-hub-card"
                    style={brandHubStyle(p.id, p.color)}
                    aria-label={p.name}
                    title={p.name}
                    data-nav
                    onClick={() => navigate(`/platform/${p.id}`)}
                  >
                    <BrandLogo id={p.id} name={p.name} color={p.color} />
                    <span className="sr-only">{p.name}</span>
                  </button>
                ))}
              </ScrollRow>
            </>
          )}
          {studioBrands.length > 0 && !lowMem && (
            <>
              <div className="row-title">
                <h2>Studios</h2><span className="row-spacer" />
                <button data-nav className="chipbtn row-more" onClick={() => navigate('/platform/studios')}>More ›</button>
              </div>
              <ScrollRow className="row">
                {studioBrands.map((b) => (
                  <button
                    key={b.id}
                    className="brand-hub-card studio"
                    style={brandHubStyle(b.id, b.color)}
                    aria-label={b.name}
                    title={b.name}
                    data-nav
                    onClick={() => navigate(`/brand/studios/${b.id}`)}
                  >
                    <BrandLogo id={b.id} name={b.name} color={b.color} />
                    <span className="sr-only">{b.name}</span>
                  </button>
                ))}
              </ScrollRow>
            </>
          )}
        </div>
      );
    }

    if (row.id === 'trending') {
      return (
        <div key="row-trending">
          {country && <Rail title={t('home.movies')} type="movie" extra={`local=${country}`} sub={country} />}
          {country && <Rail title={t('home.tvShows')} type="series" extra={`local=${country}`} sub={country} />}
          {STANDARD_RAILS.map((r, rIdx) => {
            const bootItems =
              r.type === 'movie' && r.extra === 'new' ? bootCatalogs.movieNew
              : r.type === 'movie' && r.extra === '' ? bootCatalogs.moviePopular
              : r.type === 'series' && r.extra === 'new' ? bootCatalogs.seriesNew
              : undefined;
            const isBootBacked = (r.type === 'movie' && (r.extra === 'new' || r.extra === '')) || (r.type === 'series' && r.extra === 'new');
            return (
              <Rail
                key={r.type + r.extra}
                title={t(r.key)}
                sub={r.sub}
                type={r.type}
                extra={r.extra}
                initialItems={bootItems}
                deferLoad={isBootBacked && !bootSettled}
                eagerFirst={rIdx === 0}
              />
            );
          })}
        </div>
      );
    }

    if (row.id === 'genres') {
      return (
        <div key="row-genres">
          <Rail title={t('home.kids')} sub={t('home.movies')} type="movie" extra="genre=Family" />
          <Rail title={t('home.kids')} sub={t('home.tvShows')} type="series" extra="genre=Family" />
          {moreSites.length > 0 && (
            <>
              <div className="row-title">
                <h2>{t('home.more')}</h2>
                {favorites.length === 0 && (
                  <><span className="row-spacer" /><button data-nav className="chipbtn" onClick={openAddSite}>+ Add a site</button></>
                )}
              </div>
              <ScrollRow className="row">
                {(showAllMore ? moreSites.slice(0, 14) : moreSites).map((s) => (
                  <SiteCard
                    key={s.url}
                    s={s}
                    onOpen={() => openSite(s.url, s.name, { manual: true })}
                    onOpenMirror={(mUrl, mName) => openSite(mUrl, mName, { manual: true })}
                  />
                ))}
                {showAllMore && <AllSitesCard count={moreSites.length} onClick={() => navigate('/sites?cat=more')} />}
              </ScrollRow>
            </>
          )}
          {otherLangs.length > 0 && (
            <>
              <div className="row-title"><h2>Other languages</h2></div>
              <ScrollRow className="row">
                {otherLangs.map((l) => (
                  <LanguageCard key={l.name} name={l.name} count={l.count} onClick={() => navigate(`/sites?lang=${encodeURIComponent(l.name)}`)} />
                ))}
              </ScrollRow>
            </>
          )}
        </div>
      );
    }

    if (row.id === 'addons') {
      if (!aioRows.length && !customRows.length) return null;
      return (
        <div key="row-addons">
          {aioRows.map((r) => <Rail key={r.extra} title={r.name} type={r.type === 'series' ? 'series' : 'movie'} extra={r.extra} />)}
          {customRows.map((cRow) => (
            <section key={cRow.key} className="rail-section">
              <div className="row-title">
                <h2>{cRow.title}</h2>
                <span className="pill">{cRow.badge}</span>
              </div>
              <ScrollRow className="poster-rail">
                {cRow.items.slice(0, 20).map((it) => (
                  <button
                    key={`${cRow.key}-${it.id}`}
                    type="button"
                    className={`poster poster-in-rail ${it.poster ? 'has-img' : ''}`}
                    data-nav
                    onMouseEnter={() => prefetchTitle(it.type, it.id)}
                    onFocus={() => prefetchTitle(it.type, it.id)}
                    onClick={() => navigate(`/title/${it.type}/${it.id}`)}
                  >
                    {it.poster ? (
                      <div className="poster-art">
                        <img src={it.poster} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.opacity = '0'; }} />
                      </div>
                    ) : (
                      <div className="poster-ph">🎬</div>
                    )}
                    <div className="poster-name">{it.name}</div>
                    {it.year && <div className="poster-meta"><span>{(it.year || '').split('–')[0]}</span></div>}
                  </button>
                ))}
              </ScrollRow>
            </section>
          ))}
        </div>
      );
    }

    if (row.id === 'iptv') {
      if (!sportEvents.length && !sportChannels.length) return null;
      return (
        <div key="row-iptv">
          {sportEvents.length > 0 && (
            <>
              <div className="row-title">
                <h2>Live now</h2><span className="row-spacer" />
                <button data-nav className="chipbtn row-more" onClick={() => navigate('/sports')}>More ›</button>
              </div>
              <ScrollRow className="row">
                {sportEvents.slice(0, 14).map((ev) => (
                  <SportEventCard
                    key={ev.id}
                    ev={ev}
                    onPick={(picked) => {
                      const desktop = isDesktop() ? desktopBridge() : null;
                      if (picked.links.length === 1) openSportLink(picked, picked.links[0], desktop);
                      else setPickedEvent(picked);
                    }}
                  />
                ))}
              </ScrollRow>
            </>
          )}
          {sportChannels.length > 0 && (
            <>
              <div className="row-title">
                <h2>Sports channels</h2><span className="row-spacer" />
                <button data-nav className="chipbtn row-more" onClick={() => navigate('/sports')}>More ›</button>
              </div>
              <ScrollRow className="row">
                {sportChannels.slice(0, 16).map((c) => (
                  <button
                    key={c.id}
                    className="site-card"
                    data-nav
                    onClick={() => {
                      void api.iptv.recordHistory({ channelId: c.id, playlistId: c.playlistId, name: c.name, logo: c.logo, group: c.group }).catch(() => undefined);
                      openPlayer(channelToPlayerReq(c, { site: c.group ?? 'Sports' }));
                    }}
                  >
                    {c.logo ? (
                      <img src={c.logo} alt="" loading="lazy" style={{ width: 42, height: 42, objectFit: 'contain', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />
                    ) : (
                      <span className="site-avatar">📡</span>
                    )}
                    <span>
                      <span className="sn">{c.name}</span>
                      <span className="st">{[c.group, c.country].filter(Boolean).join(' · ') || 'Sports'}</span>
                    </span>
                  </button>
                ))}
              </ScrollRow>
            </>
          )}
        </div>
      );
    }

    if (row.id === 'local') {
      if (!cachedLocalItems.length) return null;
      const base = serverBase();
      return (
        <div key="row-local">
          <div className="row-title">
            <h2>Local Media</h2>
            <span className="pill">{cachedLocalItems.length}</span>
            <span className="row-spacer" />
            <button data-nav className="chipbtn row-more" onClick={() => navigate('/local')}>Library ›</button>
          </div>
          <ScrollRow className="row">
            {cachedLocalItems.slice(0, 12).map((it) => {
              const streamUrl = /^https?:\/\//i.test(it.streamUrl) || it.streamUrl.startsWith('blob:')
                ? it.streamUrl
                : (base ? `${base}${it.streamUrl.startsWith('/') ? '' : '/'}${it.streamUrl}` : it.streamUrl);
              return (
                <button
                  key={it.id}
                  type="button"
                  className="resume-card"
                  data-nav
                  onClick={() => openPlayer({
                    url: streamUrl,
                    title: it.title || it.name,
                    name: it.title || it.name,
                    site: 'Local Media',
                    type: localMediaStreamType(it.ext || it.name),
                    season: it.season,
                    episode: it.episode
                  })}
                >
                  <div className="rt">{it.title || it.name}</div>
                  <div className="rm">{[(it.ext || '').replace(/^\./, '').toUpperCase(), it.year ? String(it.year) : ''].filter(Boolean).join(' · ') || 'Local file'}</div>
                </button>
              );
            })}
          </ScrollRow>
        </div>
      );
    }

    return null;
  };

  return (
    <div className="screen home">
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
        <button type="button" className="shortcut-pill shortcut-surprise" data-nav onClick={surpriseMe}>
          <IconSparkles /><span>Surprise Me</span>
        </button>
      </div>

      {homeRows.map((row) => renderHomeRow(row))}

      <SportLinkModal ev={pickedEvent} onClose={() => setPickedEvent(null)} />

      {health && (
        <div className="connect-card">
          <div className="connect-card-row">
            <div className="connect-card-title">
              <span className={`dot ${connected ? 'ok' : ''}`} />
              <span>easyPLAY v{health.version}</span>
              <span className="muted small">· {health.port ? 'Server active' : 'Built-in standalone'}</span>
            </div>
            <div className="row-spacer" />
            {lanUrl && (
              <>
                <code>{lanUrl}</code>
                <button data-nav className="chipbtn" onClick={() => void copyText(lanUrl).then((ok) => toast(ok ? 'Server address copied' : lanUrl, ok ? 'ok' : 'info'))}>
                  Copy URL
                </button>
                <button data-nav className="chipbtn" onClick={() => setShowQr((s) => !s)}>{showQr ? 'Hide QR' : 'Show QR'}</button>
              </>
            )}
            {pwaInstallable && (
              <button data-nav className="chipbtn primary" onClick={() => void promptInstallPwa().then((ok) => ok && toast('easyPLAY installed', 'ok'))}>
                Install App
              </button>
            )}
            {health.hasApk && (
              <a className="chipbtn apk-link" data-nav href="./EasyPlay.apk" download="EasyPlay.apk">
                <IconDownload size={16} /><span>Android / TV APK</span>
              </a>
            )}
          </div>
          {showQr && lanUrl && (
            <div className="qr-card" style={{ marginTop: 4 }}>
              <img className="qr-box" src={`data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(lanUrl, 148))}`} width={148} height={148} alt="easyPLAY server QR" />
              <div className="muted small">Scan to open <code>{lanUrl}</code> on a phone or TV on this network.</div>
            </div>
          )}
        </div>
      )}

      {showAddSite && (
        <div className="menu-scrim" onClick={closeAddSite}>
          <div className="cast-ask" onClick={(e) => e.stopPropagation()}>
            <h2>Add a site</h2>
            <p className="muted small">Save any streaming site directly to Favorites on Home.</p>
            <div className="toolbar" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <input data-nav="native" autoFocus placeholder={tt('Name (optional)')} value={siteName} onChange={(e) => setSiteName(e.target.value)} />
              <input
                data-nav="native"
                placeholder="https://example.com"
                value={siteUrl}
                onChange={(e) => setSiteUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void saveFavoriteSite(); } }}
              />
            </div>
            <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
              <button data-nav onClick={closeAddSite}>Cancel</button>
              <button className="primary" data-nav disabled={savingSite} onClick={() => void saveFavoriteSite()}>
                {savingSite ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
