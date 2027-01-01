import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, catalogListCachePath, getPlatformInfo, hydrateCache, peekCache, peekPersonPhoto } from '../api';
import { navigate, toast, useRoute } from '../store';
import { PosterCard } from './catalog-cards';
import { BackHeader, FilterSortBar, ScrollTopButton, filterSortItems, gridPrefetchMargin, useInfiniteSentinel, useScrollTop, type SortKey } from './shared';
import { isKidSafeTitle, type CatalogTitle } from '@easyplay/core';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';

const peekListInitial = (t: string, ex: string): CatalogTitle[] | undefined =>
  peekCache<CatalogTitle[]>(catalogListCachePath(t, ex, 0), true) ??
  (ex.startsWith('person=') ? peekCache<CatalogTitle[]>(catalogListCachePath(t, ex, 0, false, true), true) : undefined);

export function ListGrid(): JSX.Element {
  const route = useRoute();
  const params = useMemo(() => new URLSearchParams((route.split('?')[1] ?? window.location.hash.split('?')[1]) ?? ''), [route]);
  const type = params.get('type') ?? 'movie';
  const extra = params.get('extra') ?? '';
  const label = params.get('label') ?? 'All';
  const kidsOnly = params.get('kids') === '1';
  const isPerson = extra.startsWith('person=');
  const personName = useMemo(() => {
    if (!isPerson) return '';
    try { return decodeURIComponent(extra.slice(7)).trim(); } catch { return extra.slice(7).trim(); }
  }, [isPerson, extra]);
  const scopeKey = `${type}|${extra}`;

  const initialCached = peekListInitial(type, extra);
  const [items, setItems] = useState<CatalogTitle[]>(() => initialCached ?? []);
  const [loadedScope, setLoadedScope] = useState(() => (initialCached?.length ? scopeKey : ''));
  const [skip, setSkip] = useState(() => initialCached?.length ?? 0);
  const [loading, setLoading] = useState(() => !(initialCached?.length));
  const [done, setDone] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [filterText, setFilterText] = useState('');
  const [personPhoto, setPersonPhoto] = useState(() => (isPerson && personName ? peekPersonPhoto(personName) : ''));
  const deferredFilter = useDeferredValue(filterText);
  const deferredSort = useDeferredValue(sortBy);
  const showTop = useScrollTop();
  const sentinel = useRef<HTMLDivElement | null>(null);
  const focusedFirstRef = useRef(false);
  const genRef = useRef(0);
  const autoSwitchedForExtraRef = useRef('');
  const manualTypeSwitchRef = useRef(false);

  const isPendingScope = loadedScope !== scopeKey;
  const scopedItems = isPendingScope ? [] : items;
  const displayedItems = useMemo(() => {
    const base = kidsOnly ? scopedItems.filter((t) => isKidSafeTitle(t)) : scopedItems;
    return filterSortItems(base, deferredFilter, deferredSort);
  }, [scopedItems, deferredFilter, deferredSort, kidsOnly]);
  const showSkeleton = (loading || isPendingScope) && !scopedItems.length;

  useEffect(() => {
    manualTypeSwitchRef.current = false;
  }, [extra]);

  useEffect(() => {
    if (!isPerson || !personName) { setPersonPhoto(''); return; }
    const memo = peekPersonPhoto(personName);
    if (memo) {
      setPersonPhoto(memo);
      return;
    }
    let alive = true;
    setPersonPhoto('');
    void api.catalog.personPhotos([personName])
      .then((map) => {
        if (!alive || !map) return;
        const url = map[personName] || Object.values(map)[0] || '';
        if (url) setPersonPhoto(url);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [isPerson, personName]);

  useEffect(() => {
    if (!isPerson || !personName || (type !== 'movie' && type !== 'series')) return;
    const altType: 'movie' | 'series' = type === 'movie' ? 'series' : 'movie';
    const tmr = window.setTimeout(() => {
      void api.catalog.list(altType, extra, 0, { priority: 'low', fastOnly: true }).catch(() => undefined);
    }, 350);
    return () => window.clearTimeout(tmr);
  }, [isPerson, personName, type, extra]);

  useEffect(() => {
    if (!isPerson || !personName) return;
    const onEnriched = (ev: Event): void => {
      const d = (ev as CustomEvent<{ type?: string; name?: string; skip?: number; items?: CatalogTitle[] }>).detail;
      if (!d || d.type !== type || !d.items?.length) return;
      if (d.skip !== undefined && d.skip !== 0) return;
      if (String(d.name ?? '').trim().toLowerCase() !== personName.toLowerCase()) return;
      setLoadedScope(scopeKey);
      setLoading(false);
      setItems((cur) => {
        const byId = new Map<string, CatalogTitle>();
        const order: string[] = [];
        for (const item of d.items!) {
          if (!item?.id || byId.has(item.id)) continue;
          byId.set(item.id, item);
          order.push(item.id);
        }
        for (const item of cur) {
          if (!item?.id || byId.has(item.id)) continue;
          byId.set(item.id, item);
          order.push(item.id);
        }
        const merged = order.map((id) => byId.get(id)!);
        hydrateCache(catalogListCachePath(type, extra, 0), merged, 300_000, true);
        return merged;
      });
    };
    window.addEventListener('easyplay:person-enriched', onEnriched);
    return () => window.removeEventListener('easyplay:person-enriched', onEnriched);
  }, [isPerson, personName, type, extra]);

  useLayoutEffect(() => {
    try { window.scrollTo(0, 0); } catch { /* ignore */ }
    const main = document.querySelector('main');
    if (main) main.scrollTop = 0;
  }, [scopeKey]);

  const fetchPage = useCallback((from: number, curItems: CatalogTitle[]): void => {
    const gen = genRef.current;
    const reqScope = scopeKey;
    setLoading(true);
    setStalled(false);
    void (async () => {
      let cursorAt = from;
      let known = curItems;
      try {
        while (gen === genRef.current) {
          const prevCursor = cursorAt;
          const res = await loadCatalogPage<CatalogTitle>({
            cursor: cursorAt,
            existing: known,
            keyOf: (x) => `${x.type}:${x.id}`,
            accept: kidsOnly ? (x) => isKidSafeTitle(x) : undefined,
            want: 50,
            fetchPage: (skip) => api.catalog.list(type, extra, skip),
            isCancelled: () => gen !== genRef.current
          });
          if (gen !== genRef.current) return;
          if (res.loadedPages === 0 || (res.cursor === cursorAt && !res.items.length && cursorAt === 0)) {
            if (
              cursorAt === 0 &&
              isPerson &&
              !manualTypeSwitchRef.current &&
              autoSwitchedForExtraRef.current !== extra &&
              (type === 'movie' || type === 'series')
            ) {
              autoSwitchedForExtraRef.current = extra;
              const altType: 'movie' | 'series' = type === 'movie' ? 'series' : 'movie';
              let altMore: CatalogTitle[];
              try {
                altMore = await api.catalog.list(altType, extra, 0);
              } catch {
                if (gen !== genRef.current) return;
                setLoadedScope(reqScope);
                setItems([]);
                setDone(true);
                return;
              }
              if (gen !== genRef.current) return;
              if (altMore.length > 0) {
                const nextHash = `#/list?type=${altType}&extra=${encodeURIComponent(extra)}&label=${encodeURIComponent(label)}`;
                if (typeof window.location.replace === 'function') window.location.replace(nextHash);
                else navigate(nextHash.slice(1));
                return;
              }
              setLoadedScope(reqScope);
              setItems([]);
              setDone(true);
              return;
            }
            setLoadedScope(reqScope);
            if (cursorAt === 0) setItems([]);
            setDone(true);
            return;
          }
          setLoadedScope(reqScope);
          if (res.items.length) {
            setItems((prev) => mergeCatalogItems(prev, res.items, (x) => `${x.type}:${x.id}`));
            known = mergeCatalogItems(known, res.items, (x) => `${x.type}:${x.id}`);
          }
          cursorAt = res.cursor;
          setSkip(cursorAt);
          if (res.done) { setDone(true); return; }
          // Per-pass budget yield with progress: keep scanning from the
          // advanced cursor. Only a no-progress pass stalls for retry.
          if (res.stoppedEarly) {
            if (res.cursor > prevCursor || res.items.length > 0) continue;
            setStalled(true);
            return;
          }
          // Sparse/filtered pass advanced the raw cursor: keep scanning
          // automatically instead of relying on a zero-item sentinel re-fire.
          if (res.items.length === 0) {
            if (res.cursor > prevCursor) continue;
            setStalled(true);
          }
          return;
        }
      } catch (err) {
        if (gen !== genRef.current) return;
        toast((err as Error).message, 'error');
        // Mark the scope loaded so the first-fetch skeleton ends, then let the
        // explicit retry button drive the next attempt (starting at skip).
        setLoadedScope(reqScope);
        // No auto retry loop: show an explicit retry button instead.
        setStalled(true);
      } finally {
        if (gen === genRef.current) setLoading(false);
      }
    })();
  }, [type, extra, scopeKey, kidsOnly, isPerson, label]);

  useEffect(() => {
    genRef.current += 1;
    const cached = peekListInitial(type, extra);
    if (cached && cached.length > 0) {
      setItems(cached);
      setLoadedScope(scopeKey);
      setSkip(cached.length);
      setLoading(false);
      setDone(false);
      setStalled(false);
    } else {
      setItems([]);
      setLoadedScope('');
      setSkip(0);
      setDone(false);
      setStalled(false);
    }
    setSortBy('default');
    setFilterText('');
    focusedFirstRef.current = false;
    if (cached && cached.length > 0) {
      const gen = genRef.current;
      void api.catalog.list(type, extra, 0)
        .then((more) => {
          if (gen !== genRef.current || !more.length) return;
          setLoadedScope(scopeKey);
          // Refresh page 0 by merging into whatever is shown: rows the user has
          // already appended stay, refreshed copies of page 0 update in place.
          setItems((prev) => mergeCatalogItems(more, prev, (x) => `${x.type}:${x.id}`));
          setSkip((cur) => Math.max(cur, more.length));
        })
        .catch(() => undefined);
      return;
    }
    fetchPage(0, []);
  }, [fetchPage, scopeKey, type, extra]);

  const loadMore = useCallback((): void => {
    if (loading || done || stalled || isPendingScope) return;
    fetchPage(skip, scopedItems);
  }, [loading, done, stalled, isPendingScope, scopedItems, skip, fetchPage]);

  const retryLoad = useCallback((): void => {
    if (loading) return;
    setStalled(false);
    fetchPage(skip, scopedItems);
  }, [loading, scopedItems, skip, fetchPage]);

  const hasItems = scopedItems.length > 0;
  useEffect(() => {
    if (!hasItems || focusedFirstRef.current) return;
    const isCoarseTouch =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    if (isCoarseTouch && !getPlatformInfo().isTv && !document.documentElement.classList.contains('input-kbd')) return;
    let timer = 0;
    const focusFirst = (): void => {
      const el = document.querySelector<HTMLElement>('.poster-grid .poster[data-nav]');
      if (!el) return;
      if (document.activeElement !== el) {
        try { el.focus({ preventScroll: true }); } catch { el.focus(); }
      }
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

  useInfiniteSentinel(sentinel, !done && !loading && !stalled && !isPendingScope, loadMore, gridPrefetchMargin(), `${scopedItems.length}:${skip}:${done}`);

  const switchPersonType = (nextType: 'movie' | 'series'): void => {
    if (type === nextType) return;
    manualTypeSwitchRef.current = true;
    const nextHash = `#/list?type=${nextType}&extra=${encodeURIComponent(extra)}&label=${encodeURIComponent(label)}`;
    if (typeof window.location.replace === 'function') window.location.replace(nextHash);
    else navigate(nextHash.slice(1));
  };

  return (
    <div className="screen">
      <BackHeader
        title={label}
        avatar={isPerson ? (
          <span className="person-header-avatar" aria-hidden="true">
            {personPhoto
              ? <img src={personPhoto} alt="" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              : <span>{label.slice(0, 1).toUpperCase()}</span>}
          </span>
        ) : undefined}
      />
      {isPerson ? (
        <div className="toolbar" style={{ margin: '6px 0 10px' }}>
          <button type="button" data-nav className={type === 'movie' ? 'chipbtn on' : 'chipbtn'} onClick={() => switchPersonType('movie')}>
            Movies
          </button>
          <button type="button" data-nav className={type === 'series' ? 'chipbtn on' : 'chipbtn'} onClick={() => switchPersonType('series')}>
            TV Shows
          </button>
          <span className="muted small" style={{ marginLeft: 'auto' }}>
            {showSkeleton ? 'Loading…' : `${displayedItems.length} shown`}
          </span>
        </div>
      ) : (
        <p className="muted small">
          {type === 'movie' ? 'Movies' : type === 'series' ? 'TV Shows' : 'Anime'} · {displayedItems.length} shown
        </p>
      )}
      <FilterSortBar filter={filterText} onFilter={setFilterText} sortBy={sortBy} onSort={setSortBy} />
      {showSkeleton ? (
        <div className="poster-grid" aria-busy="true">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="skel skel-poster" style={{ width: '100%' }} />)}
        </div>
      ) : (
        <div className="poster-grid">
          {displayedItems.map((t, idx) => <PosterCard key={t.id + t.type} t={t} eager={idx < 8} />)}
        </div>
      )}
      {(!done || stalled) && (
        <div ref={sentinel} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
          {loading && scopedItems.length > 0 ? 'Loading more…' : stalled ? (
            <button type="button" data-nav className="chipbtn" onClick={retryLoad}>
              {scopedItems.length > 0 ? 'Could not load more — retry' : 'Could not load — retry'}
            </button>
          ) : null}
        </div>
      )}
      {!displayedItems.length && !loading && !isPendingScope && (
        isPerson && (type === 'movie' || type === 'series') ? (
          <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span>No {type === 'movie' ? 'movies' : 'TV shows'} found for {label}.</span>
            <button type="button" className="chipbtn" onClick={() => switchPersonType(type === 'movie' ? 'series' : 'movie')}>
              Check {type === 'movie' ? 'TV Shows' : 'Movies'}
            </button>
          </div>
        ) : (
          <div className="muted">Nothing here right now.</div>
        )
      )}
      <ScrollTopButton show={showTop} />
    </div>
  );
}
