import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type Brand as BrandInfo, type CatalogTitle } from '@easyplay/core';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ChipBar, gridPrefetchMargin, useInfiniteSentinel } from './shared';
import { useCatalogFeed, type CatalogFeed } from './catalog-feed';
import { BrandLogo, brandHubStyle } from '../brand-logos';

const KIDS_PLATFORMS = new Set(['kids', 'kidseries']);
/** Brand feeds are published in fixed 100-item windows (`brand-<kind>-N.json`). */
const BRAND_PAGE = 100;
const KIND_OPTS: ReadonlyArray<readonly ['all' | 'movie' | 'series', string]> = [
  ['all', 'All'],
  ['movie', 'Movies'],
  ['series', 'TV Shows']
];

const titleKey = (t: CatalogTitle): string => `${t.type}:${t.id}`;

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
    keyOf: titleKey,
    accept: (t) => t.type === 'movie',
    fetchPage: (from) => api.catalog.list('movie', `brand=${id}/movie`, from)
  });
  const seriesFeed = useCatalogFeed<CatalogTitle>({
    scope: `${platform}|${id}|series`,
    autoStart: enabledS,
    want: BRAND_PAGE,
    keyOf: titleKey,
    accept: (t) => t.type === 'series',
    fetchPage: (from) => api.catalog.list('series', `brand=${id}/series`, from)
  });
  const movieMore = movieFeed.loadMore;
  const seriesMore = seriesFeed.loadMore;
  useEffect(() => {
    if (enabledM && !movieFeed.loading && !movieFeed.done && !movieFeed.stalled && movieFeed.items.length === 0) movieMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledM, movieFeed.items.length, movieFeed.loading, movieFeed.done, movieFeed.stalled]);
  useEffect(() => {
    if (enabledS && !seriesFeed.loading && !seriesFeed.done && !seriesFeed.stalled && seriesFeed.items.length === 0) seriesMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledS, seriesFeed.items.length, seriesFeed.loading, seriesFeed.done, seriesFeed.stalled]);

  const rawMovies = movieFeed.items;
  const rawSeries = seriesFeed.items;

  const baseTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    for (const t of [...rawMovies, ...rawSeries, ...(brandInfo?.titles ?? [])]) {
      if (!t.id || seen.has(titleKey(t))) continue;
      seen.add(titleKey(t));
      out.push(t);
    }
    return out;
  }, [rawMovies, rawSeries, brandInfo]);

  const visible = useMemo(
    () => baseTitles.filter((t) =>
      (kind === 'all' || t.type === kind) &&
      (!group || (t.tags ?? []).includes(group)) &&
      (!kidsSafe || isKidSafeTitle(t, platform === 'kidseries' || platform === 'kids'))
    ),
    [baseTitles, kind, group, kidsSafe]
  );

  const feeds: Array<{ kind: 'movie' | 'series'; feed: CatalogFeed<CatalogTitle> }> = [
    ...(kind !== 'series' ? [{ kind: 'movie' as const, feed: movieFeed }] : []),
    ...(kind !== 'movie' ? [{ kind: 'series' as const, feed: seriesFeed }] : [])
  ];
  const canLoadMore = feeds.some((f) => !f.feed.done);
  const stalled = feeds.filter((f) => f.feed.stalled);
  const loadingAny = feeds.some((f) => f.feed.loading);
  const anyError = brandsError || (rawMovies.length === 0 && movieFeed.stalled) || (rawSeries.length === 0 && seriesFeed.stalled);

  const retryStalled = (): void => {
    for (const f of stalled) f.feed.retry();
  };

  const loadMore = useCallback((): void => {
    if (loadingAny || !canLoadMore || stalled.length > 0) return;
    for (const f of feeds) if (!f.feed.done) f.feed.loadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingAny, canLoadMore, stalled.length, kind]);

  // Sentinel auto-paging re-arms as the raw rows grow; a failed/stopped feed
  // needs a manual retry (no infinite retry loop).
  useInfiniteSentinel(
    sentinelRef,
    canLoadMore && !loadingAny && stalled.length === 0 && !anyError,
    loadMore,
    gridPrefetchMargin(),
    `${kind}|${rawMovies.length}|${rawSeries.length}|${group}|${brandInfo?.titles?.length ?? 0}`
  );

  const groups = brandInfo?.groups ?? [];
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
      {groups.length > 0 && (
        <ChipBar items={[['', 'All groups'], ...groups.map((g) => [g.id, g.name] as const)]} active={group} onSelect={setGroup} />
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
          <p>{stalled.length > 0 ? 'No titles match this filter yet — more titles may exist.' : 'No titles match this filter.'}</p>
          {stalled.length > 0 && (
            <button data-nav className="chipbtn" onClick={retryStalled}>Load more</button>
          )}
        </div>
      )}
      {!(brandsError && brands.length === 0) && !anyError && !loadingAny && visible.length === 0 && baseTitles.length === 0 && !canLoadMore && (
        <div className="empty-state"><p>Nothing in this brand right now.</p></div>
      )}
      {visible.length > 0 && (
        <div className="poster-grid">
          {visible.map((t) => <PosterCard key={`${t.type}:${t.id}`} t={t} />)}
        </div>
      )}
      {!(brandsError && brands.length === 0) && canLoadMore && (
        <div ref={sentinelRef} className="loadmore">
          {loadingAny ? <span className="muted small">Loading more…</span> : stalled.length > 0 ? (
            <button data-nav className="chipbtn" onClick={retryStalled}>Could not load more — retry</button>
          ) : null}
        </div>
      )}
    </div>
  );
}
