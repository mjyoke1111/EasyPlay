import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCatalogPage, mergeCatalogItems, type CatalogPage } from './catalog-paging';

export interface CatalogFeedOptions<T> {
  /** Scope identity; changing it resets the feed and cancels in-flight work. */
  scope: string;
  /** Raw source page fetch for a `skip` offset. */
  fetchPage: (skip: number) => Promise<T[]>;
  keyOf: (item: T) => string;
  accept?: (item: T) => boolean;
  want?: number;
  initialItems?: readonly T[];
  /** Start loading immediately when the feed has no seed (default true). */
  autoStart?: boolean;
}

export interface CatalogFeed<T> {
  items: T[];
  loading: boolean;
  done: boolean;
  /** Last attempt failed or stopped early: show a retry, never auto-loop. */
  stalled: boolean;
  loadMore: () => void;
}

/**
 * Incremental raw-cursor feed shared by catalog rails and grids.
 *
 * `want` is a per-pass target, not a cap: every accepted row of the last batch
 * is kept, later passes continue from the raw cursor, and a source that
 * ignores `skip` or ends sets `done`. Errors and sparse-run limits set
 * `stalled` so the UI can offer an explicit retry instead of spinning.
 */
export function useCatalogFeed<T>(opts: CatalogFeedOptions<T>): CatalogFeed<T> {
  const { scope, initialItems, autoStart = true } = opts;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [items, setItems] = useState<T[]>(() => (initialItems ? [...initialItems] : []));
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [stalled, setStalled] = useState(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const cursorRef = useRef(items.length);
  const genRef = useRef(0);
  const inflightRef = useRef(false);
  const doneRef = useRef(false);
  doneRef.current = done;
  const stalledRef = useRef(false);
  stalledRef.current = stalled;

  const loadMore = useCallback((manual = false): void => {
    if (inflightRef.current || doneRef.current) return;
    if (stalledRef.current && !manual) return;
    const o = optsRef.current;
    const gen = genRef.current;
    inflightRef.current = true;
    setLoading(true);
    setStalled(false);
    void loadCatalogPage<T>({
      cursor: cursorRef.current,
      existing: itemsRef.current,
      keyOf: o.keyOf,
      accept: o.accept,
      want: o.want ?? 20,
      fetchPage: o.fetchPage,
      isCancelled: () => gen !== genRef.current
    })
      .then((res: CatalogPage<T>) => {
        if (gen !== genRef.current) return;
        cursorRef.current = res.cursor;
        if (res.items.length) {
          itemsRef.current = mergeCatalogItems(itemsRef.current, res.items, o.keyOf);
          setItems(itemsRef.current);
        }
        if (res.done) setDone(true);
        else if (res.stoppedEarly) setStalled(true);
      })
      .catch(() => { if (gen === genRef.current) setStalled(true); })
      .finally(() => {
        if (gen === genRef.current) {
          inflightRef.current = false;
          setLoading(false);
        }
      });
  }, []);

  // Scope change (navigation, title, filter): cancel stale work and reseed.
  useEffect(() => {
    genRef.current += 1;
    inflightRef.current = false;
    const seed = initialItems ? [...initialItems] : [];
    itemsRef.current = seed;
    cursorRef.current = seed.length;
    doneRef.current = false;
    stalledRef.current = false;
    setItems(seed);
    setDone(false);
    setStalled(false);
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  // First fill for an empty feed. Runs once per scope; failures set `stalled`
  // (not done) so the user's retry is the only next attempt.
  useEffect(() => {
    if (!autoStart || itemsRef.current.length > 0 || doneRef.current || stalledRef.current) return;
    loadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, autoStart]);

  return {
    items,
    loading,
    done,
    stalled,
    loadMore: useCallback(() => loadMore(true), [loadMore])
  };
}
