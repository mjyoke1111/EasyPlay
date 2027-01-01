import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';

export interface CatalogPageFetchOptions {
  priority?: 'low' | 'high';
}

export interface CatalogFeedOptions<T> {
  /** Scope identity; changing it resets the feed and cancels in-flight work. */
  scope: string;
  /** Raw source page fetch for a `skip` offset. `priority: 'low'` marks look-ahead fetches. */
  fetchPage: (skip: number, opts?: CatalogPageFetchOptions) => Promise<T[]>;
  keyOf: (item: T) => string;
  accept?: (item: T) => boolean;
  want?: number;
  initialItems?: readonly T[];
  /** Start loading immediately when the feed has no seed (default true). */
  autoStart?: boolean;
  /** Raw source pages to prefetch ahead of demand (default 1; 0 disables). */
  prefetchPages?: number;
}

const DEFAULT_PREFETCH_PAGES = 1;
const MAX_PREFETCH_PAGES = 8;

export interface CatalogFeed<T> {
  items: T[];
  loading: boolean;
  done: boolean;
  /** Last attempt failed or made no progress: show a retry, never auto-loop. */
  stalled: boolean;
  /** Auto path: no-op while stalled/loading/done. */
  loadMore: () => void;
  /** Explicit user retry (clears the stall guard). */
  retry: () => void;
}

export interface CatalogFeedPager {
  done: boolean;
  stalled: boolean;
  loadMore: () => void;
}

export interface CatalogFeedRetry {
  done: boolean;
  stalled: boolean;
  retry: () => void;
}

/** True while at least one sibling feed can still auto-page. */
export function hasLoadableCatalogFeed(feeds: readonly Pick<CatalogFeedPager, 'done' | 'stalled'>[]): boolean {
  return feeds.some((f) => !f.done && !f.stalled);
}

/** Advance every healthy sibling feed; a stalled one waits for explicit retry. */
export function loadMoreCatalogFeeds(feeds: readonly CatalogFeedPager[]): void {
  for (const f of feeds) if (!f.done && !f.stalled) f.loadMore();
}

/** Retry every stalled sibling feed that has not ended. */
export function retryStalledCatalogFeeds(feeds: readonly CatalogFeedRetry[]): void {
  for (const f of feeds) if (f.stalled && !f.done) f.retry();
}

interface FeedState<T> {
  items: T[];
  loading: boolean;
  done: boolean;
  stalled: boolean;
}

interface PageEntry<T> {
  skip: number;
  promise: Promise<T[]>;
  settled: boolean;
  failed: boolean;
  items: T[] | undefined;
}

/**
 * Pure-ish state machine behind useCatalogFeed: no React inside, so the
 * stall/retry/seed/cancel rules are unit-testable with fake timers.
 */
export function createCatalogFeed<T>(opts: CatalogFeedOptions<T> & { onChange?: (s: FeedState<T>) => void }) {
  let current: CatalogFeedOptions<T> & { onChange?: (s: FeedState<T>) => void } = opts;
  let onChange = opts.onChange;
  const gen = { n: 0 };
  let inflight = false;
  // Keys of `state.items`, maintained incrementally so demand passes never
  // rescan the whole accumulated list.
  const seenKeys = new Set<string>();
  const normalizeSeed = (initialItems?: readonly T[]): { items: T[]; raw: number } => {
    seenKeys.clear();
    if (!initialItems || !initialItems.length) return { items: [], raw: 0 };
    const seed = mergeCatalogItems(initialItems, [], current.keyOf);
    for (let i = 0; i < seed.length; i++) seenKeys.add(current.keyOf(seed[i]));
    return { items: seed, raw: initialItems.length };
  };
  const initialSeed = normalizeSeed(opts.initialItems);
  let state: FeedState<T> = {
    items: initialSeed.items,
    loading: false,
    done: false,
    stalled: false
  };
  let cursor = initialSeed.raw;

  // Look-ahead state: raw source pages fetched ahead of demand, keyed by the
  // raw `skip` offset they belong to. Entries are consumed once by a demand
  // pass so a page can never be merged twice.
  const pages = new Map<number, PageEntry<T>>();
  let prefetchGen = 0;
  let prefetchRunGen = -1;

  const emit = (patch: Partial<FeedState<T>>): void => {
    state = { ...state, ...patch };
    onChange?.(state);
  };

  const prefetchLimit = (): number => {
    const raw = current.prefetchPages ?? DEFAULT_PREFETCH_PAGES;
    if (typeof raw !== 'number' || !isFinite(raw)) return DEFAULT_PREFETCH_PAGES;
    return Math.max(0, Math.min(MAX_PREFETCH_PAGES, Math.floor(raw)));
  };

  const clearPrefetch = (): void => {
    prefetchGen += 1;
    pages.clear();
  };

  const startPageFetch = (skip: number, lowPriority: boolean): PageEntry<T> => {
    const existing = pages.get(skip);
    if (existing) return existing;
    const o = current;
    const promise = Promise.resolve().then(() =>
      lowPriority ? o.fetchPage(skip, { priority: 'low' }) : o.fetchPage(skip)
    );
    const entry: PageEntry<T> = { skip, promise, settled: false, failed: false, items: undefined };
    pages.set(skip, entry);
    promise.then(
      (items) => {
        entry.settled = true;
        entry.items = Array.isArray(items) ? items : [];
      },
      () => {
        entry.settled = true;
        entry.failed = true;
      }
    );
    return entry;
  };

  // Demand fetch: consume a prefetched (ready or in-flight) page for this exact
  // raw offset, otherwise hit the source directly. Deleting on consumption
  // keeps the buffer single-use and prevents duplicate merges.
  const demandFetchPage = (skip: number, o: typeof current): Promise<T[]> => {
    const entry = pages.get(skip);
    if (entry) {
      pages.delete(skip);
      // A prefetch that is still in flight may fail after the user reaches
      // this page. Retry once here so a background failure never turns into
      // a demand failure without a fresh attempt.
      return entry.promise.catch(() => o.fetchPage(skip));
    }
    return o.fetchPage(skip);
  };

  const runPrefetch = async (pg: number): Promise<void> => {
    try {
      while (pg === prefetchGen) {
        if (state.done || state.stalled) return;
        const limit = prefetchLimit();
        if (limit <= 0) return;
        let skip = cursor;
        let count = 0;
        let pendingEntry: PageEntry<T> | null = null;
        while (count < limit) {
          const entry = pages.get(skip);
          if (!entry) break;
          if (!entry.settled) {
            pendingEntry = entry;
            break;
          }
          if (entry.failed) {
            // A failed background fetch is not poisoning: drop it, stop the
            // scheduler, and let the next real demand retry once.
            pages.delete(skip);
            return;
          }
          const len = entry.items ? entry.items.length : 0;
          if (len === 0) return; // terminal empty page is kept for demand to consume as done
          count += 1;
          skip += len;
        }
        if (count >= limit) return;
        if (pendingEntry) {
          try {
            await pendingEntry.promise;
          } catch {
            // reconcile the failure on the next loop pass
          }
          if (pg !== prefetchGen) return;
          continue;
        }
        const next = startPageFetch(skip, true);
        try {
          await next.promise;
        } catch {
          // reconcile the failure on the next loop pass
        }
        if (pg !== prefetchGen) return;
      }
    } finally {
      if (prefetchRunGen === pg) prefetchRunGen = -1;
    }
  };

  const schedulePrefetch = (): void => {
    if (inflight || state.done || state.stalled) return;
    if (prefetchLimit() <= 0) return;
    if (prefetchRunGen === prefetchGen) return;
    const pg = prefetchGen;
    prefetchRunGen = pg;
    void runPrefetch(pg);
  };

  const request = (manual = false): void => {
    if (inflight || state.done) return;
    if (state.stalled && !manual) return;
    const myGen = gen.n;
    inflight = true;
    // Pause look-ahead while a demand pass drives the cursor; ready pages stay
    // in the buffer and in-flight ones are shared instead of re-fetched.
    prefetchGen += 1;
    emit({ loading: true, stalled: false });
    void (async () => {
      try {
        while (myGen === gen.n) {
          const o = current;
          const before = cursor;
          const res = await loadCatalogPage<T>({
            cursor: before,
            existing: state.items,
            seenKeys,
            keyOf: o.keyOf,
            accept: o.accept,
            want: o.want ?? 20,
            fetchPage: (skip) => demandFetchPage(skip, o),
            isCancelled: () => myGen !== gen.n
          });
          if (myGen !== gen.n) return;
          cursor = res.cursor;
          // loadCatalogPage already rejected existing/duplicate keys against
          // `seenKeys`, so accepted rows append directly.
          if (res.items.length) emit({ items: state.items.concat(res.items) });
          if (res.done) { emit({ done: true }); return; }
          // `stoppedEarly` is a per-pass yield point, not an error/end. Keep
          // going automatically while the pass made progress (rows added or
          // raw cursor advanced). A no-progress pass stalls for explicit retry.
          if (res.stoppedEarly) {
            if (res.cursor > before || res.items.length > 0) continue;
            emit({ stalled: true });
            return;
          }
          // A sparse/filtered pass that advanced the raw cursor is not an end:
          // keep scanning so callers never depend on an item-count change to
          // re-fire their sentinel.
          if (res.items.length === 0) {
            if (res.cursor > before) continue;
            emit({ stalled: true });
          }
          return;
        }
      } catch {
        if (myGen === gen.n) emit({ stalled: true });
      } finally {
        if (myGen === gen.n) {
          inflight = false;
          if (state.done || state.stalled || prefetchLimit() <= 0) clearPrefetch();
          else schedulePrefetch();
          emit({ loading: false });
        }
      }
    })();
  };

  return {
    get state(): FeedState<T> {
      return state;
    },
    /** Scope change: cancel in-flight work (generation bump) and reseed. */
    reset(initialItems?: readonly T[]): void {
      gen.n += 1;
      inflight = false;
      clearPrefetch();
      const seed = normalizeSeed(initialItems);
      cursor = seed.raw;
      emit({ items: seed.items, loading: false, done: false, stalled: false });
    },
    /** Late bootstrap seed: adopt only while untouched by fetching or paging. */
    adoptSeed(initialItems?: readonly T[]): boolean {
      if (!initialItems || !initialItems.length) return false;
      if (inflight || state.done || state.stalled || state.items.length > 0) return false;
      const seed = normalizeSeed(initialItems);
      cursor = seed.raw;
      emit({ items: seed.items });
      return true;
    },
    setOptions(next: CatalogFeedOptions<T> & { onChange?: (s: FeedState<T>) => void }): void {
      current = next;
      if (next.onChange) onChange = next.onChange;
    },
    request,
    /** Unmount: bump generation so a late response can never touch state. */
    dispose(): void {
      gen.n += 1;
      inflight = false;
      clearPrefetch();
    },
    get inflight(): boolean {
      return inflight;
    }
  };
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
  const [snap, setSnap] = useState<FeedState<T>>(() => ({
    items: initialItems && initialItems.length ? mergeCatalogItems(initialItems, [], opts.keyOf) : [],
    loading: false,
    done: false,
    stalled: false
  }));
  const onFeedChange = useCallback((s: FeedState<T>) => { setSnap(s); }, []);
  const ctlRef = useRef<ReturnType<typeof createCatalogFeed<T>> | null>(null);
  if (!ctlRef.current) {
    ctlRef.current = createCatalogFeed<T>({ ...opts, onChange: onFeedChange });
  }
  const ctl = ctlRef.current;
  ctl.setOptions(opts);

  // Scope change (navigation, title, filter): cancel stale work and reseed.
  const scopeRef = useRef(scope);
  useEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    ctl.reset(opts.initialItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  // Late seed (bootstrap finished after mount), only while untouched.
  const seedRef = useRef<readonly T[] | undefined>(initialItems);
  useEffect(() => {
    if (initialItems === seedRef.current) return;
    seedRef.current = initialItems;
    ctl.adoptSeed(initialItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialItems]);

  // First fill for an empty feed. Runs once per scope; failures set `stalled`
  // (not done) so the user's retry is the only next attempt.
  useEffect(() => {
    if (!autoStart || ctl.state.items.length > 0 || ctl.state.done || ctl.state.stalled) return;
    ctl.request();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, autoStart]);

  // Never let a response from an unmounted consumer touch state.
  useEffect(() => () => { ctl.dispose(); }, [ctl]);

  const loadMore = useCallback(() => { ctl.request(false); }, [ctl]);
  const retry = useCallback(() => { ctl.request(true); }, [ctl]);
  return { items: snap.items, loading: snap.loading, done: snap.done, stalled: snap.stalled, loadMore, retry };
}
