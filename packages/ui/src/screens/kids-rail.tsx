import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type CatalogTitle } from '@easyplay/core';
import { ScrollRow } from '../components/ScrollRow';
import { PosterCard } from './catalog-cards';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';
import { useInfiniteSentinel } from './shared';

/**
 * A horizontally scrolling Kids rail that only renders family-safe titles.
 * Unknown ratings are allowed only when the title itself is tagged Family/Kids.
 * Paging follows the raw source cursor so filtered-out pages are skipped without
 * re-fetching them, and there is no fixed item cap.
 */
export const KidsRail = memo(function KidsRail({
  title,
  type,
  extra,
  sub,
  heading = true,
  allowAnimation = false,
  id
}: {
  title: string;
  type: string;
  extra: string;
  sub?: string;
  heading?: boolean;
  allowAnimation?: boolean;
  id?: string;
}): JSX.Element | null {
  const [items, setItems] = useState<CatalogTitle[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const cursorRef = useRef(0);
  const genRef = useRef(0);
  const loadingRef = useRef(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef<CatalogTitle[]>([]);
  itemsRef.current = items ?? [];

  const loadMore = useCallback(() => {
    if (loadingRef.current) return;
    const gen = genRef.current;
    loadingRef.current = true;
    setLoading(true);
    void loadCatalogPage<CatalogTitle>({
      cursor: cursorRef.current,
      existing: itemsRef.current,
      keyOf: (x) => `${x.type}:${x.id}`,
      want: 20,
      accept: (entry) => isKidSafeTitle(entry, allowAnimation),
      fetchPage: (from) => api.catalog.list(type, extra, from, { compact: true }),
      isCancelled: () => gen !== genRef.current
    })
      .then((res) => {
        if (gen !== genRef.current) return;
        cursorRef.current = res.cursor;
        if (res.items.length) setItems((prev) => mergeCatalogItems(prev ?? [], res.items, (x) => `${x.type}:${x.id}`));
        else if (itemsRef.current.length === 0) setItems([]);
        if (res.done || res.cursor === 0) setDone(true);
      })
      .catch(() => {
        if (gen === genRef.current && itemsRef.current.length === 0) setItems([]);
      })
      .finally(() => {
        if (gen === genRef.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      });
  }, [type, extra, allowAnimation]);

  useEffect(() => {
    genRef.current += 1;
    cursorRef.current = 0;
    loadingRef.current = false;
    setItems(null);
    setDone(false);
    setLoading(false);
    loadMore();
    return () => { genRef.current += 1; };
  }, [loadMore]);

  useInfiniteSentinel(endRef, !done && items !== null, loadMore, '600px', items?.length ?? 0);

  if (items && items.length === 0) return null;

  return (
    <section className="rail-section kids-rail" id={id}>
      {heading && (
        <div className="row-title">
          <h2>{title}</h2>
          {sub && <span className="muted">{sub}</span>}
        </div>
      )}
      <ScrollRow className="poster-rail kids-poster-rail">
        {items === null && Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}
        {items !== null && items.map((entry, idx) => (
          <PosterCard key={`${entry.type}:${entry.id}`} t={entry} rail eager={idx < 4} />
        ))}
        {items !== null && loading && Array.from({ length: 3 }, (_, i) => <div key={`sk-${i}`} className="skel skel-poster" />)}
        {items !== null && !done && <div ref={endRef} style={{ minWidth: 8 }} />}
      </ScrollRow>
    </section>
  );
});
