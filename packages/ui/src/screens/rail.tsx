import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ScrollRow } from '../components/ScrollRow';
import { lsGet, useInfiniteSentinel } from './shared';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';
import type { CatalogTitle } from '@easyplay/core';

const RAIL_PAGE_SIZE = 20;

function initialRailCache(type: string, extra: string): CatalogTitle[] {
  const cc = lsGet('easyplay.country');
  const cSuf = cc ? `&country=${encodeURIComponent(cc)}` : '';
  const compactKey = `/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}&compact=1${cSuf}`;
  const fullKey = `/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}${cSuf}`;
  const hit = peekCache<CatalogTitle[]>(compactKey, true) ?? peekCache<CatalogTitle[]>(fullKey, true);
  return Array.isArray(hit) ? hit : [];
}

const initialRailItems = initialRailCache;

/** Raw source page length (server pages are 50) so paging never re-fetches a cached page. */
function initialRailCursor(type: string, extra: string, seed: CatalogTitle[]): number {
  const cc = lsGet('easyplay.country');
  const cSuf = cc ? `&country=${encodeURIComponent(cc)}` : '';
  const cached = peekCache<CatalogTitle[]>(`/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}&compact=1${cSuf}`, true)
    ?? peekCache<CatalogTitle[]>(`/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}${cSuf}`, true);
  if (Array.isArray(cached) && cached.length) return cached.length;
  return seed.length >= RAIL_PAGE_SIZE ? 50 : 0;
}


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
  const seedRef = useRef<CatalogTitle[] | null>(null);
  if (seedRef.current === null) {
    seedRef.current = initialItems?.length ? initialItems : initialRailItems(type, extra);
  }
  const [items, setItems] = useState<CatalogTitle[]>(() => seedRef.current ?? []);
  const [visibleCount, setVisibleCount] = useState(RAIL_PAGE_SIZE);
  const [skip, setSkip] = useState(() => initialRailCursor(type, extra, seedRef.current ?? []));
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [near, setNear] = useState(() => (seedRef.current?.length ?? 0) > 0);
  const endRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const genRef = useRef(0);
  const prevKeyRef = useRef(`${type}|${extra}`);

  // Hydrate immediately when /api/home bootstrap delivers items for this rail.
  useEffect(() => {
    if (initialItems && initialItems.length > 0 && items.length === 0) {
      setItems(initialItems);
      setSkip(Math.max(50, initialRailCursor(type, extra, initialItems)));
      setNear(true);
    }
  }, [initialItems, items.length]);

  const loadMore = useCallback(() => {
    if (visibleCount < items.length) {
      setVisibleCount((n) => Math.min(items.length, n + RAIL_PAGE_SIZE));
      return;
    }
    if (loading || done) return;
    const gen = genRef.current;
    setLoading(true);
    void loadCatalogPage<CatalogTitle>({
      cursor: skip,
      existing: items,
      keyOf: (x) => `${x.type}:${x.id}`,
      want: RAIL_PAGE_SIZE,
      fetchPage: (from) => api.catalog.list(type, extra, from, { compact: true }),
      isCancelled: () => gen !== genRef.current
    })
      .then((res) => {
        if (gen !== genRef.current) return;
        if (res.items.length) {
          setItems((prev) => mergeCatalogItems(prev, res.items, (x) => `${x.type}:${x.id}`));
          setVisibleCount((n) => n + RAIL_PAGE_SIZE);
        }
        setSkip(res.cursor);
        if (res.done) setDone(true);
        else if (res.cursor === skip) setDone(true);
      })
      .catch(() => { /* keep done=false so the sentinel can retry */ })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [type, extra, skip, loading, done, items, visibleCount]);

  useEffect(() => {
    const key = `${type}|${extra}`;
    if (prevKeyRef.current === key) return;
    prevKeyRef.current = key;
    genRef.current += 1;
    const cached = initialItems?.length ? initialItems : initialRailItems(type, extra);
    setItems(cached);
    setVisibleCount(RAIL_PAGE_SIZE);
    setSkip(initialRailCursor(type, extra, cached));
    setDone(false);
    setLoading(false);
    setNear(cached.length > 0);
  }, [type, extra, initialItems]);

  useEffect(() => {
    const el = railRef.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: '220px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near, type, extra]);

  useEffect(() => {
    if (near && !deferLoad && !items.length && !(initialItems && initialItems.length) && !loading && !done) loadMore();
  }, [near, deferLoad, items.length, initialItems, loading, done, loadMore]);

  useInfiniteSentinel(endRef, near && !done, loadMore);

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
        {items.slice(0, visibleCount).map((item, idx) => <PosterCard key={item.id} t={item} rail eager={eagerFirst && idx < 6} />)}
        {near && (!done || visibleCount < items.length) && <div ref={endRef} style={{ minWidth: 8 }} />}
      </ScrollRow>
    </section>
  );
});
