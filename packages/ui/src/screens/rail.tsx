import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ScrollRow } from '../components/ScrollRow';
import { lsGet, useInfiniteSentinel } from './shared';
import type { CatalogTitle } from '@easyplay/core';

function initialRailItems(type: string, extra: string): CatalogTitle[] {
  const cc = lsGet('easyplay.country');
  const hit = peekCache<CatalogTitle[]>(
    `/api/catalog/${type}/list?extra=${encodeURIComponent(extra)}${cc ? `&country=${encodeURIComponent(cc)}` : ''}`,
    true
  );
  return Array.isArray(hit) ? hit : [];
}

export const Rail = memo(function Rail({ title, type, extra, sub }: { title: string; type: string; extra: string; sub?: string }): JSX.Element {
  const [items, setItems] = useState<CatalogTitle[]>(() => initialRailItems(type, extra));
  const [skip, setSkip] = useState(() => (initialRailItems(type, extra).length ? 50 : 0));
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [near, setNear] = useState(() => initialRailItems(type, extra).length > 0);
  const endRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const genRef = useRef(0);

  const loadMore = useCallback(() => {
    if (loading || done) return;
    const gen = genRef.current;
    setLoading(true);
    void api.catalog.list(type, extra, skip)
      .then((more) => {
        if (gen !== genRef.current) return;
        const fresh = more.filter((m) => !items.some((x) => x.id === m.id));
        if (!more.length || !fresh.length) {
          setDone(true);
        } else {
          setItems((prev) => [...prev, ...fresh.filter((m) => !prev.some((x) => x.id === m.id))]);
          setSkip(skip + 50);
        }
      })
      .catch(() => { if (gen === genRef.current) setDone(true); })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [type, extra, skip, loading, done, items]);

  useEffect(() => {
    genRef.current += 1;
    const cached = initialRailItems(type, extra);
    setItems(cached);
    setSkip(cached.length ? 50 : 0);
    setDone(false);
    setLoading(false);
    setNear(cached.length > 0);
  }, [type, extra]);

  useEffect(() => {
    const el = railRef.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: '800px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near, type, extra]);

  useEffect(() => {
    if (near && !items.length && !loading && !done) loadMore();
  }, [near, items.length, loading, done, loadMore]);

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
        {items.map((item) => <PosterCard key={item.id} t={item} rail />)}
        {near && !done && <div ref={endRef} style={{ minWidth: 8 }} />}
      </ScrollRow>
    </section>
  );
});
