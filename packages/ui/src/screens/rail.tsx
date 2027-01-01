import { memo, useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ScrollRow } from '../components/ScrollRow';
import { lsGet, useInfiniteSentinel } from './shared';
import { useCatalogFeed } from './catalog-feed';
import type { CatalogTitle } from '@easyplay/core';

const RAIL_PAGE_SIZE = 20;

function cachedRailSeed(type: string, extra: string): CatalogTitle[] {
  const cc = lsGet('easyplay.country');
  const cSuf = cc ? `&country=${encodeURIComponent(cc)}` : '';
  const compactKey = `/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}&compact=1${cSuf}`;
  const fullKey = `/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}${cSuf}`;
  const hit = peekCache<CatalogTitle[]>(compactKey, true) ?? peekCache<CatalogTitle[]>(fullKey, true);
  return Array.isArray(hit) ? hit : [];
}

const keyOf = (x: CatalogTitle): string => `${x.type}:${x.id}`;

export const Rail = memo(function Rail({
  title,
  type,
  extra,
  sub,
  initialItems,
  deferLoad = false,
  eagerFirst = false
}: {
  title: string;
  type: string;
  extra: string;
  sub?: string;
  initialItems?: CatalogTitle[];
  deferLoad?: boolean;
  eagerFirst?: boolean;
}): JSX.Element {
  // Seed from the bootstrap list or the cached page 0 of this exact query.
  // The feed's raw cursor equals the number of rows already held, so a 24-row
  // Home seed continues at 24 instead of skipping to 50.
  const seed = initialItems?.length ? initialItems : cachedRailSeed(type, extra);
  const seedInput = useRef<CatalogTitle[]>(seed);
  seedInput.current = seed;
  const feed = useCatalogFeed<CatalogTitle>({
    // Bootstrap may deliver items after mount; include the seed size in the
    // scope so the feed adopts them and continues at the real raw cursor.
    scope: `${type}|${extra}|${seed.length}`,
    initialItems: seedInput.current,
    autoStart: !deferLoad,
    want: RAIL_PAGE_SIZE,
    keyOf,
    fetchPage: (from) => api.catalog.list(type, extra, from, { compact: true })
  });
  const { items, loading, done, stalled, loadMore } = feed;

  // Reveal already-loaded rows locally before fetching another page.
  const [visibleCount, setVisibleCount] = useState(RAIL_PAGE_SIZE);
  useEffect(() => { setVisibleCount(RAIL_PAGE_SIZE); }, [type, extra]);
  const revealMore = (): void => {
    if (visibleCount < items.length) setVisibleCount((n) => Math.min(items.length, n + RAIL_PAGE_SIZE));
    else loadMore();
  };

  const railRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(items.length > 0 || !deferLoad);
  useEffect(() => { setNear(items.length > 0 || !deferLoad); }, [items.length, deferLoad]);
  useEffect(() => {
    const el = railRef.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: '220px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near, type, extra]);

  // Auto-paging only while near and healthy; a failure needs an explicit retry
  // (no retry loop), and the sentinel re-arms whenever the visible slice grows.
  useInfiniteSentinel(endRef, near && !done && !stalled && !loading, revealMore, '600px', `${visibleCount}:${items.length}`);

  return (
    <section ref={railRef} className="rail-section">
      <div className="row-title">
        <h2>{title}</h2>
        {sub && <span className="muted">{sub}</span>}
        <div className="row-spacer" />
        <button
          className="chipbtn row-more"
          data-nav
          onClick={() => navigate(`/list?type=${type}&extra=${encodeURIComponent(extra)}&label=${encodeURIComponent(title)}`)}
        >
          More ›
        </button>
      </div>
      <ScrollRow className="poster-rail">
        {near && loading && !items.length &&
          Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}
        {items.slice(0, visibleCount).map((item, idx) => (
          <PosterCard key={`${item.type}:${item.id}`} t={item} rail eager={eagerFirst && idx < 6} />
        ))}
        {stalled && (
          <div ref={endRef}>
            <button type="button" data-nav className="chipbtn rail-retry" onClick={loadMore}>
              Could not load more — retry
            </button>
          </div>
        )}
        {near && !done && !stalled && !loading && (visibleCount < items.length ? (
          <div ref={endRef}>
            <button type="button" data-nav className="chipbtn rail-reveal" onClick={revealMore}>Show more</button>
          </div>
        ) : (
          <div ref={endRef} style={{ minWidth: 8 }} />
        ))}
      </ScrollRow>
    </section>
  );
});
