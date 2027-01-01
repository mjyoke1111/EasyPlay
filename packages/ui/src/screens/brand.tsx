import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type Brand as BrandInfo, type CatalogTitle } from '@easyplay/core';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ChipBar, gridPrefetchMargin, useInfiniteSentinel } from './shared';
import { hasLoadableCatalogFeed, loadMoreCatalogFeeds, retryStalledCatalogFeeds, useCatalogFeed } from './catalog-feed';
import { catalogTitleKey } from './catalog-paging';
import { BrandLogo, brandHubStyle } from '../brand-logos';

const KIDS_PLATFORMS = new Set(['kids', 'kidseries']);
/** Brand feeds are published in fixed 100-item windows (`brand-<kind>-N.json`). */
const BRAND_PAGE = 100;
const KIND_OPTS: ReadonlyArray<readonly ['all' | 'movie' | 'series', string]> = [
  ['all', 'All'],
  ['movie', 'Movies'],
  ['series', 'TV Shows']
];

export function Brand({ platform, id }: { platform: string; id: string }): JSX.Element {
  const [brandInfo, setBrandInfo] = useState<BrandInfo | null>(null);
  const [kind, setKind] = useState<'all' | 'movie' | 'series'>('all');
  const [group, setGroup] = useState('');
  const [brands, setBrands] = useState<BrandInfo[]>([]);
  const [brandsError, setBrandsError] = useState(false);
  const [reload, setReload] = useState(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Navigating to another brand resets the filter chips.
  useEffect(() => { setKind('all'); setGroup(''); }, [platform, id]);

  useEffect(() => {
    let alive = true;
    setBrandInfo(null);
    setBrands([]);
    setBrandsError(false);
    void api.catalog.brands(platform)
      .then((rows) => {
        if (!alive) return;
        const list = Array.isArray(rows) ? rows : [];
        setBrands(list);
        setBrandInfo(list.find((b) => b.id === id) ?? null);
      })
      .catch(() => { if (alive) setBrandsError(true); });
    return () => { alive = false; };
  }, [platform, id, reload]);

  const kidsSafe = KIDS_PLATFORMS.has(platform);
  const enabledM = kind !== 'series';
  const enabledS = kind !== 'movie';

  // Both raw feeds start once per scope (autoStart). These extra calls only
  // start a kind whose filter was switched to after the scope change.
  const movieFeed = useCatalogFeed<CatalogTitle>({
    scope: `${platform}|${id}|movie`,
    autoStart: enabledM,
    want: BRAND_PAGE,
    keyOf: catalogTitleKey,
    accept: (t) => t.type === 'movie',
    fetchPage: (from, o) => api.catalog.list('movie', `brand=${id}/movie`, from, o?.priority ? { priority: o.priority } : undefined)
  });
  const seriesFeed = useCatalogFeed<CatalogTitle>({
    scope: `${platform}|${id}|series`,
    autoStart: enabledS,
    want: BRAND_PAGE,
    keyOf: catalogTitleKey,
    accept: (t) => t.type === 'series',
    fetchPage: (from, o) => api.catalog.list('series', `brand=${id}/series`, from, o?.priority ? { priority: o.priority } : undefined)
  });
  const rawMovies = movieFeed.items;
  const rawSeries = seriesFeed.items;

  const baseTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    const add = (list: readonly CatalogTitle[]): void => {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t.id) continue;
        const key = catalogTitleKey(t);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
      }
    };
    add(rawMovies);
    add(rawSeries);
    if (brandInfo?.titles) add(brandInfo.titles);
    return out;
  }, [rawMovies, rawSeries, brandInfo]);

  const visible = useMemo(
    () => baseTitles.filter((t) =>
      (kind === 'all' || t.type === kind) &&
      (!group || Boolean(t.tags && t.tags.includes(group))) &&
      (!kidsSafe || isKidSafeTitle(t, kidsSafe))
    ),
    [baseTitles, kind, group, kidsSafe]
  );

  const pagerFeeds = kind === 'series' ? [seriesFeed] : kind === 'movie' ? [movieFeed] : [movieFeed, seriesFeed];
  const canLoadMore = pagerFeeds.some((f) => !f.done);
  const anyStalled = pagerFeeds.some((f) => f.stalled);
  const loadingAny = pagerFeeds.some((f) => f.loading);
  const canAutoLoad = hasLoadableCatalogFeed(pagerFeeds);
  const anyError = brandsError || (!canAutoLoad && anyStalled && baseTitles.length === 0);

  const retryStalled = (): void => {
    retryStalledCatalogFeeds(pagerFeeds);
  };

  const loadMore = (): void => {
    if (!canLoadMore) return;
    loadMoreCatalogFeeds(pagerFeeds);
  };

  // Sentinel auto-paging re-arms as the raw rows grow; a failed/stopped feed
  // needs a manual retry (no infinite retry loop), but a healthy sibling keeps
  // paging even while the other sibling is stalled.
  useInfiniteSentinel(
    sentinelRef,
    canAutoLoad && !brandsError,
    loadMore,
    gridPrefetchMargin(),
    `${kind}|${rawMovies.length}|${rawSeries.length}|${group}|${brandInfo?.titles?.length ?? 0}|${movieFeed.loading}|${seriesFeed.loading}|${movieFeed.stalled}|${seriesFeed.stalled}`
  );

  const groups = brandInfo?.groups;
  const groupOptions = useMemo(
    () => (groups && groups.length ? [['', 'All groups'] as const, ...groups.map((g) => [g.id, g.name] as const)] : []),
    [groups]
  );
  const grid = useMemo(() => (visible.length > 0 ? (
    <div className="poster-grid">
      {visible.map((t) => <PosterCard key={catalogTitleKey(t)} t={t} />)}
    </div>
  ) : null), [visible]);
  return (
    <div className="screen">
      <div className="toolbar">
        <button data-nav className="chipbtn" onClick={() => navigate(`/platform/${platform}`)}>‹ {platform}</button>
        <span className="brand-header-pill" style={brandHubStyle(id, brandInfo?.color)}>
          <BrandLogo id={id} name={brandInfo?.name || id} color={brandInfo?.color} />
        </span>
        <h1 className="sr-only">{brandInfo?.name || 'Brand'}</h1>
        <span className="muted small">{visible.length}</span>
      </div>
      <ChipBar items={KIND_OPTS} active={kind} onSelect={setKind} />
      {groups && groups.length > 0 && (
        <ChipBar items={groupOptions} active={group} onSelect={setGroup} />
      )}
      {brandsError && brands.length === 0 && (
        <div className="empty-state">
          <p>Could not load this brand.</p>
          <button data-nav className="chipbtn" onClick={() => setReload((n) => n + 1)}>Retry</button>
        </div>
      )}
      {!(brandsError && brands.length === 0) && loadingAny && visible.length === 0 && (
        <div className="muted">Loading…</div>
      )}
      {!(brandsError && brands.length === 0) && anyError && visible.length === 0 && (
        <div className="empty-state">
          <p>Could not load this brand.</p>
          <button data-nav className="chipbtn" onClick={retryStalled}>Retry</button>
        </div>
      )}
      {!(brandsError && brands.length === 0) && !anyError && !loadingAny && visible.length === 0 && baseTitles.length > 0 && (
        <div className="empty-state">
          <p>{anyStalled ? 'No titles match this filter yet — more titles may exist.' : 'No titles match this filter.'}</p>
          {anyStalled && (
            <button data-nav className="chipbtn" onClick={retryStalled}>Load more</button>
          )}
        </div>
      )}
      {!(brandsError && brands.length === 0) && !anyError && !loadingAny && visible.length === 0 && baseTitles.length === 0 && !canLoadMore && (
        <div className="empty-state"><p>Nothing in this brand right now.</p></div>
      )}
      {grid}
      {!(brandsError && brands.length === 0) && canLoadMore && (
        <div ref={sentinelRef} className="loadmore">
          {loadingAny ? <span className="muted small">Loading more…</span> : anyStalled ? (
            <button data-nav className="chipbtn" onClick={retryStalled}>Could not load more — retry</button>
          ) : null}
        </div>
      )}
    </div>
  );
}
