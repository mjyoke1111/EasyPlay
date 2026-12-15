import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { toast, useRoute } from '../store';
import { PosterCard } from './catalog-cards';
import { BackHeader, FilterSortBar, ScrollTopButton, filterSortItems, useInfiniteSentinel, useScrollTop, type SortKey } from './shared';
import type { CatalogTitle } from '@easyplay/core';

const MAX_ITEMS = 1000;

export function ListGrid(): JSX.Element {
  const route = useRoute();
  const params = useMemo(() => new URLSearchParams((route.split('?')[1] ?? window.location.hash.split('?')[1]) ?? ''), [route]);
  const type = params.get('type') ?? 'movie';
  const extra = params.get('extra') ?? '';
  const label = params.get('label') ?? 'All';

  const [items, setItems] = useState<CatalogTitle[]>([]);
  const [skip, setSkip] = useState(0);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [filterText, setFilterText] = useState('');
  const showTop = useScrollTop();
  const sentinel = useRef<HTMLDivElement | null>(null);
  const focusedFirstRef = useRef(false);
  const genRef = useRef(0);

  const displayedItems = useMemo(() => filterSortItems(items, filterText, sortBy), [items, filterText, sortBy]);

  useEffect(() => {
    genRef.current += 1;
    setItems([]);
    setSkip(0);
    setDone(false);
    setLoading(false);
    setSortBy('default');
    setFilterText('');
    focusedFirstRef.current = false;
  }, [type, extra]);

  const load = useCallback((from: number): void => {
    if (loading || done || from >= MAX_ITEMS) return;
    const gen = genRef.current;
    setLoading(true);
    void api.catalog.list(type, extra, from)
      .then((more) => {
        if (gen !== genRef.current) return;
        if (!more.length) {
          setDone(true);
          return;
        }
        const seen = new Set(items.map((x) => x.id));
        const fresh = more.filter((m) => !seen.has(m.id));
        const merged = [...items, ...fresh].slice(0, MAX_ITEMS);
        setItems(merged);
        if (!fresh.length || merged.length >= MAX_ITEMS) setDone(true);
        setSkip(from + more.length);
      })
      .catch((err) => {
        if (gen !== genRef.current) return;
        toast((err as Error).message, 'error');
        setDone(true);
      })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [type, extra, loading, done, items]);

  useEffect(() => {
    if (!items.length && !loading && !done) load(0);
  }, [items.length, loading, done, load]);

  const hasItems = items.length > 0;
  useEffect(() => {
    if (!hasItems || focusedFirstRef.current) return;
    let timer = 0;
    const focusFirst = (): void => {
      const el = document.querySelector<HTMLElement>('.poster-grid .poster[data-nav]');
      if (!el) return;
      if (document.activeElement !== el) el.focus();
      if (document.activeElement === el) focusedFirstRef.current = true;
    };
    focusFirst();
    const raf = window.requestAnimationFrame(() => {
      focusFirst();
      timer = window.setTimeout(focusFirst, 80);
    });
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [hasItems, type, extra]);

  useInfiniteSentinel(sentinel, !done, () => load(skip), '600px', items.length);

  return (
    <div className="screen">
      <BackHeader title={label} />
      <p className="muted small">
        {type === 'movie' ? 'Movies' : type === 'series' ? 'TV Shows' : 'Anime'} · {displayedItems.length} shown
      </p>
      <FilterSortBar filter={filterText} onFilter={setFilterText} sortBy={sortBy} onSort={setSortBy} />
      <div className="poster-grid">
        {displayedItems.map((t) => <PosterCard key={t.id + t.type} t={t} />)}
      </div>
      {!done && (
        <div ref={sentinel} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
          {loading ? 'Loading more…' : ''}
        </div>
      )}
      {!displayedItems.length && !loading && <div className="muted">Nothing here right now.</div>}
      <ScrollTopButton show={showTop} />
    </div>
  );
}
