import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { api, catalogListCachePath, catalogRowsCachePath, isDesktop, desktopBridge, peekCache, prefetchCatalogRow } from '../api';
import { toast, openPlayer, navigate } from '../store';
import { IconIptv } from '../icons';
import { Rail } from './rail';
import { SiteCard, AllSitesCard, groupSites, SiteKindChips, siteKindOf as classifySiteKind, type SiteItem } from '../components/SiteCard';
import {
  AddIndexCard, BackHeader, FilterSortBar, IS_BYO_SOURCES, ScrollTopButton,
  channelToPlayerReq, filterSortItems, lsGet, openSite, useInfiniteSentinel, useScrollTop, type SortKey
} from './shared';
import { ANIME_GENRES, type CatalogTitle, type Brand, type SportEvent, type IptvChannel } from '@easyplay/core';
import { PosterCard, formatEventTime, openSportLink, SportEventCard, SportLinkModal } from './catalog-cards';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { SeriesRail } from './series-rail';
import { useCatalogFeed } from './catalog-feed';
export { PosterCard, formatEventTime, openSportLink, SportEventCard, SportLinkModal };

const TABS = [
  { type: 'movie', label: 'Movies', row: 'movies' },
  { type: 'series', label: 'TV Shows', row: 'tv' },
  { type: 'anime', label: 'Anime', row: 'anime' }
] as const;

type SiteEntry = SiteItem;
const SPORTS_SITE_BATCH = 30;

export function Catalog({ type }: { type: string }): JSX.Element {
  const tab = TABS.find((t) => t.type === type) ?? TABS[0];
  const initCountry = lsGet('easyplay.country');
  const initRows = peekCache<Array<{ key: string; label: string; extra: string; anime?: boolean }>>(catalogRowsCachePath(type, initCountry), true) ?? [];
  const initFirstExtra = initRows[0]?.extra;
  const initFirstItems = initFirstExtra !== undefined
    ? peekCache<CatalogTitle[]>(catalogListCachePath(type, initFirstExtra, 0), true) ?? null
    : null;
  const [sites, setSites] = useState<SiteEntry[]>(() => (peekCache<{ rows?: Record<string, SiteEntry[]> }>('/api/sources/sites', true)?.rows?.[tab.row] ?? []));
  const [rows, setRows] = useState<Array<{ key: string; label: string; extra: string; anime?: boolean }>>(initRows);
  const [showAdult, setShowAdult] = useState(false);
  const [animeGenre, setAnimeGenre] = useState('');
  const [row, setRow] = useState('');
  const [items, setItems] = useState<CatalogTitle[] | null>(initFirstItems);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const [skip, setSkip] = useState(0);
  const [exhausted, setExhausted] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [filterText, setFilterText] = useState('');
  const deferredFilter = useDeferredValue(filterText);
  const deferredSort = useDeferredValue(sortBy);
  const showTop = useScrollTop();
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const genRef = useRef(0);
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);

  useEffect(() => {
    let alive = true;
    if (type !== 'movie') return () => { alive = false; };
    void api.settings.get()
      .then((s) => { if (alive) setShowAdult(Boolean((s as { showAdult?: boolean }).showAdult)); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [type]);

  useEffect(() => {
    let alive = true;
    const cc = lsGet('easyplay.country');
    const cachedRows = peekCache<Array<{ key: string; label: string; extra: string; anime?: boolean }>>(catalogRowsCachePath(type, cc), true) ?? [];
    setRow('');
    setRows(cachedRows);
    const firstCached = cachedRows[0]
      ? peekCache<CatalogTitle[]>(catalogListCachePath(type, cachedRows[0].extra, 0), true) ?? null
      : null;
    setItems(firstCached);
    setSkip(0);
    setExhausted(false);
    setSortBy('default');
    setFilterText('');
    void api.catalog.rows(type, cc)
      .then((list) => { if (alive) { setRows(list); setFailed(false); } })
      .catch(() => { if (alive && !cachedRows.length) setRows([]); });
    return () => { alive = false; };
  }, [type, tick]);

  useEffect(() => {
    let alive = true;
    void api.typedSources.sites()
      .then((data) => { if (alive) setSites(data.rows?.[tab.row] ?? []); })
      .catch(() => { if (alive) setSites([]); });
    return () => { alive = false; };
  }, [tab.row]);

  const activeRow = useMemo(() => rows.find((r) => r.key === (row || rows[0]?.key || '')) ?? null, [rows, row]);
  useEffect(() => { setLangGenre(''); }, [activeRow?.key]);

  useEffect(() => {
    if (!activeRow) return;
    const gen = ++genRef.current;
    const cached = tick === 0
      ? peekCache<CatalogTitle[]>(catalogListCachePath(type, activeRow.extra, 0), true)
      : undefined;
    const hasSeed = Boolean(cached && cached.length > 0);
    setLoading(!hasSeed);
    setItems(hasSeed ? cached! : null);
    setExhausted(false);
    setSkip(0);
    setFailed(false);
    void api.catalog.list(type, activeRow.extra)
      .then((list) => {
        if (gen !== genRef.current) return;
        setItems(list);
        if (!list.length) setExhausted(true);
      })
      .catch((err) => {
        if (gen !== genRef.current) return;
        if (!hasSeed) setFailed(true);
        toast((err as Error).message, 'error');
      })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [type, activeRow, tick]);

  useEffect(() => {
    if (!rows.length || !items?.length) return;
    const candidates = rows.filter((r) => r.key !== activeRow?.key && !r.key.startsWith('lang:')).slice(0, 3);
    if (!candidates.length) return;
    const tmr = window.setTimeout(() => {
      for (const r of candidates) prefetchCatalogRow(type, r.extra);
    }, 300);
    return () => window.clearTimeout(tmr);
  }, [type, rows, activeRow?.key, items?.length]);

  const loadMore = useCallback((): void => {
    if (!activeRow || loading || exhausted || !items) return;
    const gen = genRef.current;
    const next = skip + 50;
    setLoading(true);
    void api.catalog.list(type, activeRow.extra, next)
      .then((more) => {
        if (gen !== genRef.current) return;
        const seen = new Set(items.map((x) => x.id));
        const fresh = more.filter((m) => !seen.has(m.id));
        if (!more.length || !fresh.length) setExhausted(true);
        else {
          setItems((prev) => {
            if (!prev) return fresh;
            const prevIds = new Set(prev.map((x) => x.id));
            return [...prev, ...fresh.filter((m) => !prevIds.has(m.id))];
          });
          setSkip(next);
        }
      })
      .catch(() => { if (gen === genRef.current) setExhausted(true); })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [activeRow, loading, exhausted, items, skip, type]);

  useInfiniteSentinel(sentinelRef, items !== null && !exhausted, loadMore, '600px', items?.length ?? 0);

  const langRow = activeRow?.key.startsWith('lang:') ? activeRow : null;
  const displayedItems = useMemo(() => (items ? filterSortItems(items, deferredFilter, deferredSort) : null), [items, deferredFilter, deferredSort]);
  const cleanSites = useMemo(() => sites.filter((s) => !s.index), [sites]);
  const showAllSites = cleanSites.length > 16;
  const [siteKind, setSiteKind] = useState('best');
  const [siteKindLimit, setSiteKindLimit] = useState(10);
  const [langGenre, setLangGenre] = useState('');
  const siteKindCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of cleanSites) {
      const k = classifySiteKind(s);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  }, [cleanSites]);
  const visibleSites = useMemo(() => {
    if (siteKind === 'best') return showAllSites ? cleanSites.slice(0, 14) : cleanSites;
    return cleanSites.filter((s) => classifySiteKind(s) === siteKind).slice(0, siteKindLimit);
  }, [cleanSites, siteKind, siteKindLimit, showAllSites]);

  return (
    <div className="screen">
      <h1>{tab.label}</h1>
      {type === 'anime' && (
        <>
          <div className="chip-row" style={{ marginBottom: 10 }}>
            <button type="button" data-nav className={animeGenre === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setAnimeGenre('')}>All genres</button>
            {ANIME_GENRES.map((g) => (
              <button key={g} type="button" data-nav className={animeGenre === g ? 'chipbtn on' : 'chipbtn'} onClick={() => setAnimeGenre(animeGenre === g ? '' : g)}>{g}</button>
            ))}
          </div>
          {animeGenre && (
            <div className="anime-genre-rails">
              <Rail title={`${animeGenre} · New`} type="anime" extra={`animegenre=${encodeURIComponent(animeGenre)}&sort=new`} />
              <Rail title={`${animeGenre} · Top rated`} type="anime" extra={`animegenre=${encodeURIComponent(animeGenre)}&sort=rated`} />
              <Rail title={`${animeGenre} · Classics`} type="anime" extra={`animegenre=${encodeURIComponent(animeGenre)}&sort=classics`} />
              <Rail title={`${animeGenre} · Popular`} type="anime" extra={`animegenre=${encodeURIComponent(animeGenre)}&sort=popular`} />
            </div>
          )}
        </>
      )}

      {type === 'movie' && (
        <div className="film-series-rails">
          <SeriesRail platform="filmseries" title="Film series" />
          <SeriesRail platform="filmseries" title="Dark & Twisted" genre="Dark & Twisted" limit={12} />
          {showAdult && <SeriesRail platform="matureseries" title="18+ Film series" limit={12} />}
        </div>
      )}

      <div className="chip-row cat-pills">
        {rows.map((r) => (
          <button
            key={r.key}
            data-nav
            className={activeRow?.key === r.key ? 'chipbtn on' : 'chipbtn'}
            onMouseEnter={() => prefetchCatalogRow(type, r.extra)}
            onFocus={() => prefetchCatalogRow(type, r.extra)}
            onTouchStart={() => prefetchCatalogRow(type, r.extra)}
            onClick={() => setRow(r.key)}
          >
            {r.label}
          </button>
        ))}
      </div>

      {langRow ? (
        <>
          <div className="chip-row" style={{ marginBottom: 10 }}>
            <button data-nav className={langGenre === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setLangGenre('')}>All genres</button>
            {rows.filter((r) => r.key.startsWith('genre:')).map((r) => (
              <button key={r.label} data-nav className={langGenre === r.label ? 'chipbtn on' : 'chipbtn'} onClick={() => setLangGenre(langGenre === r.label ? '' : r.label)}>
                {r.label}
              </button>
            ))}
          </div>
          {(() => {
            const base = langRow.extra + (langGenre ? `&genre=${encodeURIComponent(langGenre)}` : '');
            const label = langGenre ? `${langRow.label} · ${langGenre}` : langRow.label;
            return [
              [`${label} · New`, `${base}&sort=new`],
              [`${label} · Top rated`, `${base}&sort=rated`],
              [`${label} · Classics`, `${base}&sort=classics`],
              [label, base]
            ].map(([title, extra]) => <Rail key={title} title={title} type={type} extra={extra} />);
          })()}
        </>
      ) : (
        <>
          <FilterSortBar filter={filterText} onFilter={setFilterText} sortBy={sortBy} onSort={setSortBy} />
          {items === null && loading && (
            <div className="poster-grid">
              {Array.from({ length: 12 }, (_, i) => <div key={i} className="skel skel-poster" style={{ width: '100%' }} />)}
            </div>
          )}
          {failed && (
            <div className="empty-state">
              <p>Can&apos;t reach the catalog right now.</p>
              <button data-nav className="chipbtn" onClick={() => setTick((n) => n + 1)}>Retry</button>
            </div>
          )}
          {displayedItems !== null && (
            <div className="poster-grid">
              {displayedItems.map((t, idx) => <PosterCard key={t.id + t.type} t={t} eager={idx < 8} />)}
            </div>
          )}
          {items !== null && !exhausted && (
            <div ref={sentinelRef} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
              {loading ? 'Loading more…' : ''}
            </div>
          )}
          {displayedItems !== null && !displayedItems.length && <div className="muted">Nothing here right now.</div>}
        </>
      )}

      <ScrollTopButton show={showTop} />

      <div className="row-title" style={{ marginTop: 24 }}><h2>Watch on</h2></div>
      {cleanSites.length > 0 ? (
        <>
          <SiteKindChips total={cleanSites.length} counts={siteKindCounts} active={siteKind} onChange={(k) => { setSiteKind(k); setSiteKindLimit(10); }} />
          <div className="row">
            {visibleSites.map((s) => (
              <SiteCard key={s.url} s={s} slim onOpen={() => openSite(s.url, s.name, { manual: true, scanServers: true, desktop })} />
            ))}
            {siteKind !== 'best' && cleanSites.filter((s) => classifySiteKind(s) === siteKind).length > visibleSites.length && (
              <button data-nav className="site-card slim all-card" onClick={() => setSiteKindLimit((n) => n + 10)}>
                <span className="sn">More ({cleanSites.filter((s) => classifySiteKind(s) === siteKind).length - visibleSites.length}) ›</span>
              </button>
            )}
            {siteKind === 'best' && showAllSites && <AllSitesCard slim count={cleanSites.length} onClick={() => navigate(`/sites?cat=${tab.row}`)} />}
          </div>
        </>
      ) : (
        <p className="muted small">
          {IS_BYO_SOURCES
            ? 'No sites added yet — connect to your easyPLAY server or add your own sources in Settings → Sources.'
            : 'No site list imported yet — Settings → Sources → “Import shared catalog” adds the streaming sites.'}
        </p>
      )}
    </div>
  );
}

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
    want: 20,
    keyOf: (x) => `${x.type}:${x.id}`,
    fetchPage: (from) => api.catalog.platformList(id, 'movie', from)
  });
  const seriesFeed = useCatalogFeed<CatalogTitle>({
    scope: `${id}|series`,
    autoStart: !isSeriesList,
    want: 20,
    keyOf: (x) => `${x.type}:${x.id}`,
    fetchPage: (from) => api.catalog.platformList(id, 'series', from)
  });
  const movies = movieFeed.items;
  const series = seriesFeed.items;

  const activeBrand = useMemo(() => (brand ? brands.find((x) => x.id === brand) ?? null : null), [brand, brands]);
  const all = useMemo(() => {
    if (activeBrand) {
      const list = activeBrand.titles ?? [];
      return group ? list.filter((t) => (t.tags ?? []).includes(group)) : list;
    }
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    const src: CatalogTitle[] = [...movies, ...series];
    if (!src.length) {
      for (const b of brands) {
        for (const item of b.titles ?? []) src.push(item);
      }
    }
    for (const item of src) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [movies, series, activeBrand, brands, group]);

  const canLoadMore = !activeBrand && (!movieFeed.done || !seriesFeed.done);
  const stalled = !activeBrand && (movieFeed.stalled || seriesFeed.stalled);
  const loadingMore = movieFeed.loading || seriesFeed.loading;
  const initialLoading = !isSeriesList && movies.length === 0 && series.length === 0 && loadingMore;
  const failed = !isSeriesList && movies.length === 0 && series.length === 0 && stalled && !loadingMore;

  const loadMore = useCallback((): void => {
    if (activeBrand || loadingMore || !canLoadMore || stalled) return;
    if (!movieFeed.done) movieFeed.loadMore();
    if (!seriesFeed.done) seriesFeed.loadMore();
  }, [activeBrand, loadingMore, canLoadMore, stalled, movieFeed.done, seriesFeed.done, movieFeed.loadMore, seriesFeed.loadMore]);

  const retryStalled = (): void => {
    if (movieFeed.stalled && !movieFeed.done) movieFeed.loadMore();
    if (seriesFeed.stalled && !seriesFeed.done) seriesFeed.loadMore();
  };

  useInfiniteSentinel(
    sentinelRef,
    canLoadMore && !loadingMore && !stalled,
    loadMore,
    '600px',
    `${movies.length}|${series.length}|${brand}|${group}`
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
        <div className="poster-grid">
          {all.map((t) => <PosterCard key={t.id + t.type} t={t} />)}
        </div>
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
          ) : (
            <button type="button" data-nav className="chipbtn" onClick={loadMore}>Load more</button>
          )}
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

  useInfiniteSentinel(sportsSentinelRef, sportsLimit < sportsSites.length, () => setSportsLimit((n) => Math.min(sportsSites.length, n + SPORTS_SITE_BATCH)), '500px');
  useInfiniteSentinel(liveSentinelRef, liveLimit < liveSites.length, () => setLiveLimit((n) => Math.min(liveSites.length, n + SPORTS_SITE_BATCH)), '500px');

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
