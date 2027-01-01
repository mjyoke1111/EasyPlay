import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, catalogListCachePath, catalogRowsCachePath, isDesktop, desktopBridge, peekCache, prefetchCatalogRow } from '../api';
import { openPlayer, navigate } from '../store';
import { IconIptv } from '../icons';
import { SiteCard, groupSites, type SiteItem } from '../components/SiteCard';
import {
  AddIndexCard, BackHeader, IS_BYO_SOURCES, ScrollTopButton,
  channelToPlayerReq, gridPrefetchMargin, lsGet, openSite, useBackClose, useInfiniteSentinel, useScrollTop
} from './shared';
import { ANIME_GENRES, isKidSafeTitle, type CatalogTitle, type Brand, type SportEvent, type IptvChannel } from '@easyplay/core';
import { PosterCard, formatEventTime, openSportLink, SportEventCard, SportLinkModal } from './catalog-cards';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { loadMoreCatalogFeeds, retryStalledCatalogFeeds, useCatalogFeed } from './catalog-feed';
import { catalogTitleKey } from './catalog-paging';
export { PosterCard, formatEventTime, openSportLink, SportEventCard, SportLinkModal };

const TABS = [
  { type: 'movie', label: 'Movies', row: 'movies' },
  { type: 'series', label: 'TV Shows', row: 'tv' },
  { type: 'anime', label: 'Anime', row: 'anime' }
] as const;

const LISTINGS = [
  { key: 'popular', label: 'Popular' },
  { key: 'new', label: 'Latest' },
  { key: 'rated', label: 'Top rated' },
  { key: 'classics', label: 'Classics' }
] as const;

type CatalogRow = { key: string; label: string; extra: string; anime?: boolean };

/** Section type guard: Anime rows flag `anime`, Movies/TV rows must match and never show Anime rows. */
export function isCatalogSectionItem(type: string, t: CatalogTitle): boolean {
  if (type === 'anime') return Boolean(t.anime);
  return t.type === type && !t.anime;
}
const isSectionItem = isCatalogSectionItem;

// Server listing/filter semantics: Anime accepts animegenre=G&sort=<listing>;
// Movies/TV accept lang:L + genre=G + sort flags and genre-only + sort flags.
export function catalogFeedExtra(type: string, listing: string, lang: string, genre: string): string {
  if (type === 'anime') return genre ? `animegenre=${encodeURIComponent(genre)}&sort=${listing}` : listing;
  const sortFlag = listing === 'new' ? '&sort=new' : listing === 'rated' ? '&sort=rated' : listing === 'classics' ? '&sort=classics' : '';
  if (lang) return `lang:${lang}${genre ? `&genre=${encodeURIComponent(genre)}` : ''}${sortFlag}`;
  if (genre) return `genre=${encodeURIComponent(genre)}${sortFlag}`;
  return listing === 'popular' ? '' : listing;
}

const CatalogGrid = memo(function CatalogGrid({ type, extra }: { type: string; extra: string }): JSX.Element {
  const seed = useMemo<CatalogTitle[] | undefined>(() => {
    const hit = peekCache<CatalogTitle[]>(catalogListCachePath(type, extra, 0), true);
    if (!Array.isArray(hit) || !hit.length) return undefined;
    // A stale seed from before the strict section guard must be discarded as
    // a whole (not filtered) or its raw cursor would no longer line up.
    return hit.every((t) => isSectionItem(type, t)) ? hit : undefined;
  }, [type, extra]);
  const feed = useCatalogFeed<CatalogTitle>({
    scope: `${type}|${extra}`,
    initialItems: seed,
    autoStart: true,
    want: 48,
    prefetchPages: 2,
    keyOf: catalogTitleKey,
    accept: (item) => isSectionItem(type, item),
    fetchPage: (from, o) => api.catalog.list(type, extra, from, o?.priority ? { priority: o.priority } : undefined)
  });
  const { items, loading, done, stalled, loadMore, retry } = feed;
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // Auto paging pauses on a failed page; retry clears the stall without ever marking the source done.
  useInfiniteSentinel(sentinelRef, !done && !stalled && !loading && items.length > 0, loadMore, gridPrefetchMargin(), items.length);
  const failed = stalled && !loading && items.length === 0;
  const grid = useMemo(() => (items.length > 0 ? (
    <div className="poster-grid">
      {items.map((t, idx) => <PosterCard key={t.type + ':' + t.id} t={t} eager={idx < 8} />)}
    </div>
  ) : null), [items]);
  return (
    <>
      {items.length === 0 && !done && !stalled && (
        <div className="poster-grid" aria-busy="true">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="skel skel-poster" style={{ width: '100%' }} />)}
        </div>
      )}
      {failed && (
        <div className="empty-state">
          <p>Can&apos;t reach the catalog right now.</p>
          <button data-nav className="chipbtn" onClick={retry}>Retry</button>
        </div>
      )}
      {grid}
      {items.length > 0 && !done && !stalled && (
        <div ref={sentinelRef} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
          {loading ? 'Loading more…' : null}
        </div>
      )}
      {items.length > 0 && stalled && (
        <div className="loadmore">
          <button type="button" data-nav className="chipbtn" onClick={retry}>Could not load more — retry</button>
        </div>
      )}
      {items.length === 0 && done && <div className="muted">Nothing here right now.</div>}
    </>
  );
});

export function Catalog({ type }: { type: string }): JSX.Element {
  const tab = TABS.find((t) => t.type === type) ?? TABS[0];
  const initCountry = lsGet('easyplay.country');
  const initRows = peekCache<CatalogRow[]>(catalogRowsCachePath(type, initCountry), true) ?? [];
  const [rows, setRows] = useState<CatalogRow[]>(initRows);
  const [listing, setListing] = useState('popular');
  const [lang, setLang] = useState('');
  const [genre, setGenre] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const showTop = useScrollTop();
  const closeFilters = useCallback(() => setFiltersOpen(false), []);
  useBackClose(filtersOpen, closeFilters);

  useEffect(() => {
    let alive = true;
    const cc = lsGet('easyplay.country');
    const cachedRows = peekCache<CatalogRow[]>(catalogRowsCachePath(type, cc), true) ?? [];
    setListing('popular');
    setLang('');
    setGenre('');
    setFiltersOpen(false);
    setRows(cachedRows);
    void api.catalog.rows(type, cc)
      .then((list) => { if (alive) setRows(list); })
      .catch(() => { if (alive && !cachedRows.length) setRows([]); });
    return () => { alive = false; };
  }, [type]);

  // Movies/TV ship language + genre rows from the server; Anime uses ANIME_GENRES (+ any server genre rows).
  const langOptions = useMemo(
    () => (type === 'anime' ? [] : rows.filter((r) => r.key.startsWith('lang:')).map((r) => ({ key: r.key, label: r.label, value: r.key.slice(5) }))),
    [rows, type]
  );
  const genreOptions = useMemo(() => {
    const serverGenres = rows.filter((r) => r.key.startsWith('genre:')).map((r) => r.label);
    if (type !== 'anime') return serverGenres;
    const out: string[] = [];
    for (const g of ANIME_GENRES.concat(serverGenres)) if (out.indexOf(g) < 0) out.push(g);
    return out;
  }, [rows, type]);

  const filterCount = (lang ? 1 : 0) + (genre ? 1 : 0);
  const clearFilters = useCallback(() => { setLang(''); setGenre(''); }, []);

  const feedExtra = useMemo(() => catalogFeedExtra(type, listing, lang, genre), [type, listing, lang, genre]);

  // Warm the other core listings while the visible one renders.
  useEffect(() => {
    const tmr = window.setTimeout(() => {
      for (const l of LISTINGS) {
        if (l.key === listing) continue;
        prefetchCatalogRow(type, type === 'anime' ? l.key : l.key === 'popular' ? '' : l.key);
      }
    }, 300);
    return () => window.clearTimeout(tmr);
  }, [type, listing]);

  return (
    <div className="screen">
      <h1>{tab.label}</h1>
      <div className="chip-row cat-pills">
        {LISTINGS.map((l) => (
          <button key={l.key} type="button" data-nav className={listing === l.key ? 'chipbtn on' : 'chipbtn'} onClick={() => setListing(l.key)}>
            {l.label}
          </button>
        ))}
        <button
          type="button"
          data-nav
          className={filtersOpen || filterCount ? 'chipbtn on' : 'chipbtn'}
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((open) => !open)}
        >
          Filters{filterCount ? ` (${filterCount})` : ''}
        </button>
        {filterCount > 0 && <button type="button" data-nav className="chipbtn" onClick={clearFilters}>Clear</button>}
      </div>

      {filtersOpen && (
        <div className="catalog-filters" role="group" aria-label="Filters">
          {langOptions.length > 0 && (
            <div className="catalog-filter-group">
              <span className="catalog-filter-label">Language</span>
              <div className="chip-row">
                <button type="button" data-nav className={lang === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setLang('')}>Any</button>
                {langOptions.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    data-nav
                    className={lang === o.value ? 'chipbtn on' : 'chipbtn'}
                    onClick={() => setLang(lang === o.value ? '' : o.value)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="catalog-filter-group">
            <span className="catalog-filter-label">Genre</span>
            <div className="chip-row catalog-filter-genres">
              <button type="button" data-nav className={genre === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setGenre('')}>Any</button>
              {genreOptions.map((g) => (
                <button key={g} type="button" data-nav className={genre === g ? 'chipbtn on' : 'chipbtn'} onClick={() => setGenre(genre === g ? '' : g)}>
                  {g}
                </button>
              ))}
            </div>
          </div>
          <div className="toolbar catalog-filter-foot">
            <span className="muted small">{filterCount ? `${filterCount} active` : 'No filters'}</span>
            <span className="row-spacer" />
            <button type="button" data-nav className="chipbtn" onClick={clearFilters}>Reset</button>
            <button type="button" data-nav className="chipbtn on" onClick={closeFilters}>Done</button>
          </div>
        </div>
      )}

      <CatalogGrid key={`${type}|${feedExtra}`} type={type} extra={feedExtra} />
      <ScrollTopButton show={showTop} />
    </div>
  );
}

type SiteEntry = SiteItem;
const SPORTS_SITE_BATCH = 30;

export function Platform({ id }: { id: string }): JSX.Element {
  const [brands, setBrands] = useState<Brand[]>([]);
  const [brand, setBrand] = useState('');
  const [group, setGroup] = useState('');
  const [name, setName] = useState(id);
  const [brandsLoading, setBrandsLoading] = useState(true);
  const [brandsFailed, setBrandsFailed] = useState(false);
  const [brandsTick, setBrandsTick] = useState(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const isSeriesList = id === 'filmseries' || id === 'kidseries' || id === 'matureseries';
  const seriesListTitle = id === 'filmseries' ? 'Film series' : id === 'kidseries' ? 'Kids film series' : '18+ Film series';

  useEffect(() => {
    let alive = true;
    setBrand('');
    setGroup('');
    if (isSeriesList) {
      setName(seriesListTitle);
      return () => { alive = false; };
    }
    void api.catalog.platforms(lsGet('easyplay.country'))
      .then((list) => { if (alive) setName(list.find((p) => p.id === id)?.name ?? id); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [id, isSeriesList, seriesListTitle]);

  useEffect(() => {
    let alive = true;
    setBrandsLoading(true);
    setBrandsFailed(false);
    void api.catalog.brands(id)
      .then((list) => { if (alive) setBrands(Array.isArray(list) ? list : []); })
      .catch(() => { if (alive) { setBrands([]); setBrandsFailed(true); } })
      .finally(() => { if (alive) setBrandsLoading(false); });
    return () => { alive = false; };
  }, [id, brandsTick]);

  // Two raw-cursor feeds (movies, series) run in parallel; filters apply at render.
  const movieFeed = useCatalogFeed<CatalogTitle>({
    scope: `${id}|movie`,
    autoStart: !isSeriesList,
    want: 48,
    keyOf: catalogTitleKey,
    accept: (t) => t.type === 'movie',
    fetchPage: (from, o) => api.catalog.platformList(id, 'movie', from, '', o?.priority ? { priority: o.priority } : undefined)
  });
  const seriesFeed = useCatalogFeed<CatalogTitle>({
    scope: `${id}|series`,
    autoStart: !isSeriesList,
    want: 48,
    keyOf: catalogTitleKey,
    accept: (t) => t.type === 'series',
    fetchPage: (from, o) => api.catalog.platformList(id, 'series', from, '', o?.priority ? { priority: o.priority } : undefined)
  });
  const movies = movieFeed.items;
  const series = seriesFeed.items;

  const activeBrand = useMemo(() => (brand ? brands.find((x) => x.id === brand) ?? null : null), [brand, brands]);
  const all = useMemo(() => {
    const kidsOnly = id === 'kids' ? isKidSafeTitle : null;
    if (activeBrand) {
      const list = kidsOnly ? (activeBrand.titles ?? []).filter((t) => kidsOnly(t)) : (activeBrand.titles ?? []);
      return group ? list.filter((t) => Boolean(t.tags && t.tags.includes(group))) : list;
    }
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    const add = (item: CatalogTitle): void => {
      if (kidsOnly && !kidsOnly(item)) return;
      if (!seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    };
    for (let i = 0; i < movies.length; i++) add(movies[i]);
    for (let i = 0; i < series.length; i++) add(series[i]);
    // Curated brandInfo.titles stay visible when the optional feed pages fail (or never yielded anything).
    if ((!movies.length && !series.length) || movieFeed.stalled || seriesFeed.stalled) {
      for (const b of brands) {
        const titles = b.titles ?? [];
        for (let i = 0; i < titles.length; i++) add(titles[i]);
      }
    }
    return out;
  }, [movies, series, activeBrand, brands, group, id, movieFeed.stalled, seriesFeed.stalled]);

  const canLoadMore = !activeBrand && (!movieFeed.done || !seriesFeed.done);
  const movieStalled = !activeBrand && movieFeed.stalled && !movieFeed.done;
  const seriesStalled = !activeBrand && seriesFeed.stalled && !seriesFeed.done;
  const stalled = movieStalled || seriesStalled;
  // At least one healthy feed must keep paging; a stalled sibling never disables the other.
  const autoLoad = !activeBrand && ((!movieFeed.done && !movieFeed.stalled) || (!seriesFeed.done && !seriesFeed.stalled));
  const loadingMore = movieFeed.loading || seriesFeed.loading;
  const initialLoading = !isSeriesList && all.length === 0 && !stalled && (brandsLoading || !movieFeed.done || !seriesFeed.done);
  const failed = !isSeriesList && !activeBrand && all.length === 0 && stalled && !loadingMore;

  const loadMore = useCallback((): void => {
    if (activeBrand || loadingMore) return;
    loadMoreCatalogFeeds([movieFeed, seriesFeed]);
  }, [
    activeBrand, loadingMore,
    movieFeed.done, movieFeed.stalled, movieFeed.loadMore,
    seriesFeed.done, seriesFeed.stalled, seriesFeed.loadMore
  ]);

  const retryStalled = (): void => {
    retryStalledCatalogFeeds([movieFeed, seriesFeed]);
  };
  const grid = useMemo(() => (
    <div className="poster-grid">
      {all.map((t) => <PosterCard key={t.type + ':' + t.id} t={t} />)}
    </div>
  ), [all]);

  useInfiniteSentinel(
    sentinelRef,
    autoLoad && !loadingMore,
    loadMore,
    gridPrefetchMargin(),
    `${movies.length}|${series.length}|${brand}|${group}|${movieFeed.stalled}|${seriesFeed.stalled}`
  );

  if (isSeriesList) {
    return (
      <div className="screen">
        <BackHeader title={seriesListTitle} count={brands.length} />
        {brandsLoading && <div className="muted">Loading…</div>}
        {!brandsLoading && brandsFailed && (
          <div className="empty-state">
            <p>Could not load film series.</p>
            <button data-nav className="chipbtn" onClick={() => setBrandsTick((n) => n + 1)}>Retry</button>
          </div>
        )}
        {!brandsLoading && !brandsFailed && brands.length === 0 && <div className="empty-state"><p>No film series available right now.</p></div>}
        {!brandsLoading && brands.length > 0 && (
          <div className="film-series-grid">
            {brands.map((b) => (
              <button
                key={b.id}
                type="button"
                className="brand-hub-card film-series-card"
                style={brandHubStyle(b.id, b.color)}
                aria-label={b.name}
                title={b.name}
                data-nav
                onClick={() => navigate(`/brand/${id}/${encodeURIComponent(b.id)}`)}
              >
                {b.image
                  ? <img src={b.image} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  : <span className="film-series-fallback">{b.name.slice(0, 1).toUpperCase()}</span>}
                <span className="film-series-name">{b.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="screen">
      <BackHeader
        title={name}
        count={all.length}
        brand={
          <span className="brand-header-pill" style={brandHubStyle(id)}>
            <BrandLogo id={id} name={name} />
          </span>
        }
      />
      {brands.length > 0 && (
        <div className="toolbar">
          <button data-nav className={brand === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setBrand('')}>All</button>
          {brands.map((b) => (
            <button key={b.id} data-nav className={brand === b.id ? 'chipbtn on' : 'chipbtn'} onClick={() => { setBrand(b.id); setGroup(''); }}>
              {b.name}
            </button>
          ))}
        </div>
      )}
      {activeBrand && (activeBrand.groups?.length ?? 0) > 0 && (
        <div className="toolbar">
          <span className="muted small">In {activeBrand.name}</span>
          <button data-nav className={group === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setGroup('')}>All</button>
          {(activeBrand.groups ?? []).map((g) => (
            <button key={g.id} data-nav className={group === g.id ? 'chipbtn on' : 'chipbtn'} onClick={() => setGroup(g.id)}>
              {g.name}
            </button>
          ))}
        </div>
      )}
      {initialLoading && (
        <div className="poster-grid" aria-busy="true">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="skel skel-poster" style={{ width: '100%' }} />)}
        </div>
      )}
      {!initialLoading && (
        grid
      )}
      {failed && all.length === 0 && (
        <div className="empty-state">
          <p>Could not load this catalog.</p>
          <button data-nav className="chipbtn" onClick={retryStalled}>Retry</button>
        </div>
      )}
      {!activeBrand && all.length > 0 && canLoadMore && (
        <div ref={sentinelRef} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
          {loadingMore ? 'Loading more…' : stalled ? (
            <button type="button" data-nav className="chipbtn" onClick={retryStalled}>Could not load more — retry</button>
          ) : null}
        </div>
      )}
      {!initialLoading && !failed && !all.length && !(activeBrand && all.length === 0 && canLoadMore) && (
        IS_BYO_SOURCES ? (
          <div className="empty-state">
            <p className="muted">Add your AIOMetadata manifest in Settings to browse {name} catalogs directly on this TV, or connect to your easyPLAY server.</p>
            <div className="toolbar" style={{ justifyContent: 'center' }}>
              <button className="primary" data-nav onClick={() => navigate('/settings?open=aio')}>Set up AIOMetadata</button>
              <button data-nav onClick={() => navigate('/settings?open=connection')}>Connect server</button>
            </div>
          </div>
        ) : activeBrand && all.length === 0 ? (
          <div className="muted">No titles match this filter.</div>
        ) : (
          <div className="muted">Nothing here right now.</div>
        )
      )}
    </div>
  );
}

export function Sports(): JSX.Element {
  const [sportsSites, setSportsSites] = useState<SiteEntry[]>([]);
  const [liveSites, setLiveSites] = useState<SiteEntry[]>([]);
  const [events, setEvents] = useState<SportEvent[]>([]);
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [picked, setPicked] = useState<SportEvent | null>(null);
  const [sportsLimit, setSportsLimit] = useState(SPORTS_SITE_BATCH);
  const [liveLimit, setLiveLimit] = useState(SPORTS_SITE_BATCH);
  const sportsSentinelRef = useRef<HTMLDivElement | null>(null);
  const liveSentinelRef = useRef<HTMLDivElement | null>(null);
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);
  const country = lsGet('easyplay.country');

  const reloadEvents = useCallback((force = false): void => {
    void api.sports.events(country, force).then((r) => setEvents(r.events)).catch(() => setEvents([]));
  }, [country]);

  const loadAll = useCallback((): void => {
    reloadEvents(false);
    void api.sports.channels(country).then((r) => setChannels(r.channels)).catch(() => setChannels([]));
    void api.typedSources.sites()
      .then((d) => {
        setSportsSites(((d.rows?.sports ?? []) as SiteEntry[]).filter((s) => !s.index));
        setLiveSites(((d.rows?.live ?? []) as SiteEntry[]).filter((s) => !s.index));
      })
      .catch(() => { setSportsSites([]); setLiveSites([]); });
  }, [country, reloadEvents]);

  useEffect(() => {
    setSportsLimit(SPORTS_SITE_BATCH);
    setLiveLimit(SPORTS_SITE_BATCH);
    loadAll();
  }, [loadAll]);

  useInfiniteSentinel(sportsSentinelRef, sportsLimit < sportsSites.length, () => setSportsLimit((n) => Math.min(sportsSites.length, n + SPORTS_SITE_BATCH)), '500px', sportsLimit);
  useInfiniteSentinel(liveSentinelRef, liveLimit < liveSites.length, () => setLiveLimit((n) => Math.min(liveSites.length, n + SPORTS_SITE_BATCH)), '500px', liveLimit);

  const liveEvents = useMemo(() => events.filter((e) => e.live), [events]);
  const upcomingEvents = useMemo(() => events.filter((e) => !e.live).sort((a, b) => a.start - b.start), [events]);
  const sportsGroups = useMemo(() => groupSites(sportsSites, false), [sportsSites]);
  const visibleSportsGroups = useMemo(() => {
    let rem = sportsLimit;
    return sportsGroups.reduce<Array<{ title: string; total: number; items: SiteEntry[] }>>((acc, g) => {
      if (rem <= 0) return acc;
      const items = g.items.slice(0, rem);
      rem -= items.length;
      acc.push({ title: g.title, total: g.items.length, items });
      return acc;
    }, []);
  }, [sportsGroups, sportsLimit]);

  const playChannel = (c: IptvChannel): void => {
    void api.iptv.recordHistory({ channelId: c.id, playlistId: c.playlistId, name: c.name, logo: c.logo, group: c.group }).catch(() => undefined);
    openPlayer(channelToPlayerReq(c, { site: c.group ?? 'Sports', list: channels, maxList: 200 }));
  };

  return (
    <div className="screen">
      <div className="row-title" style={{ marginTop: 0 }}>
        <h1 style={{ margin: 0 }}>Sports</h1>
        <button data-nav onClick={() => reloadEvents(true)} title="Refresh events">↻ Refresh</button>
      </div>
      <p className="muted">Live and upcoming events (next 12 hours), your sports channels, and live streaming sites.</p>

      {([
        ['Live now', liveEvents],
        ['Coming up', upcomingEvents]
      ] as const).map(([heading, list]) =>
        list.length > 0 ? (
          <div key={heading}>
            <div className="row-title"><h2>{heading}</h2><span className="muted small">{list.length}</span></div>
            <div className="row">{list.map((ev) => <SportEventCard key={ev.id} ev={ev} onPick={setPicked} />)}</div>
          </div>
        ) : null
      )}

      {channels.length > 0 && (
        <>
          <div className="row-title"><h2>Sports channels</h2><span className="muted small">{channels.length}</span></div>
          <div className="row">
            {channels.slice(0, 24).map((c) => (
              <button key={c.id} className="site-card" data-nav onClick={() => playChannel(c)}>
                {c.logo ? (
                  <img src={c.logo} alt="" loading="lazy" decoding="async" style={{ width: 42, height: 42, objectFit: 'contain', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />
                ) : (
                  <span className="site-avatar"><IconIptv size={18} /></span>
                )}
                <span>
                  <span className="sn">{c.name}</span>
                  <span className="st">{[c.group, c.country].filter(Boolean).join(' · ') || 'Sports IPTV'}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}

      {sportsSites.length > 0 && (
        <>
          <div className="row-title">
            <h2>Sports sites</h2><span className="muted small">{sportsSites.length}</span><span className="row-spacer" />
            <button className="row-more" data-nav onClick={() => navigate('/sites?cat=sports')}>View all ({sportsSites.length}) ›</button>
          </div>
          {visibleSportsGroups.map((g) => (
            <div key={g.title}>
              <div className="site-group-head"><h3>{g.title === 'Picks' ? '★ Picks' : g.title}</h3><span className="muted small">{g.total}</span></div>
              <div className="site-grid">
                {g.items.map((s) => (
                  <SiteCard key={s.url} s={s} onOpen={() => openSite(s.url, s.name, { desktop })} onOpenMirror={(u, n) => openSite(u, n, { desktop })} />
                ))}
              </div>
            </div>
          ))}
          {sportsLimit < sportsSites.length && (
            <div ref={sportsSentinelRef} className="loadmore">
              <button data-nav className="chipbtn" onClick={() => setSportsLimit((n) => n + SPORTS_SITE_BATCH)}>
                Load more sports sites ({sportsSites.length - sportsLimit} left)
              </button>
            </div>
          )}
        </>
      )}

      {liveSites.length > 0 && (
        <>
          <div className="row-title">
            <h2>Live TV sites</h2><span className="muted small">{liveSites.length}</span><span className="row-spacer" />
            <button className="row-more" data-nav onClick={() => navigate('/sites?cat=live')}>View all ({liveSites.length}) ›</button>
          </div>
          <div className="site-grid">
            {liveSites.slice(0, liveLimit).map((s) => (
              <SiteCard key={s.url} s={s} onOpen={() => openSite(s.url, s.name, { desktop })} onOpenMirror={(u, n) => openSite(u, n, { desktop })} />
            ))}
          </div>
          {liveLimit < liveSites.length && (
            <div ref={liveSentinelRef} className="loadmore">
              <button data-nav className="chipbtn" onClick={() => setLiveLimit((n) => n + SPORTS_SITE_BATCH)}>
                Load more live TV sites ({liveSites.length - liveLimit} left)
              </button>
            </div>
          )}
        </>
      )}

      {!events.length && !sportsSites.length && !liveSites.length && !channels.length && (
        <AddIndexCard
          text={import.meta.env.VITE_BYO_SOURCES === '1'
            ? 'No sports events or channels yet — connect to your easyPLAY server or add your own IPTV playlist.'
            : 'No sports events or sites yet — activate easyPLAY sources for live sports events, sites, and channels, or add an IPTV playlist.'}
          onActivated={loadAll}
        />
      )}
      <div className="toolbar">
        <button className="primary" data-nav onClick={() => navigate('/iptv')}><IconIptv size={16} /> All IPTV channels</button>
      </div>
      <SportLinkModal ev={picked} onClose={() => setPicked(null)} />
    </div>
  );
}
