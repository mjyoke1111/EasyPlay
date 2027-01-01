import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';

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

/** True while at least one sibling feed can still auto-page. */
export function hasLoadableCatalogFeed(feeds: readonly Pick<CatalogFeedPager, 'done' | 'stalled'>[]): boolean {
  return feeds.some((f) => !f.done && !f.stalled);
}

/** Advance every healthy sibling feed; a stalled one waits for explicit retry. */
export function loadMoreCatalogFeeds(feeds: readonly CatalogFeedPager[]): void {
  for (const f of feeds) if (!f.done && !f.stalled) f.loadMore();
}

interface FeedState<T> {
  items: T[];
  loading: boolean;
  done: boolean;
  stalled: boolean;
}

/**
 * Pure-ish state machine behind useCatalogFeed: no React inside, so the
 * stall/retry/seed/cancel rules are unit-testable with fake timers.
 */
export function createCatalogFeed<T>(opts: CatalogFeedOptions<T> & { onChange?: (s: FeedState<T>) => void }) {
  let current = opts;
  const gen = { n: 0 };
  let inflight = false;
  let state: FeedState<T> = {
    items: opts.initialItems ? [...opts.initialItems] : [],
    loading: false,
    done: false,
    stalled: false
  };
  let cursor = state.items.length;

  const emit = (patch: Partial<FeedState<T>>): void => {
    state = { ...state, ...patch };
    current.onChange?.(state);
  };

  const request = (manual = false): void => {
    if (inflight || state.done) return;
    if (state.stalled && !manual) return;
    const myGen = gen.n;
    inflight = true;
    emit({ loading: true, stalled: false });
    void (async () => {
      try {
        while (myGen === gen.n) {
          const o = current;
          const before = cursor;
          const res = await loadCatalogPage<T>({
            cursor: before,
            existing: state.items,
            keyOf: o.keyOf,
            accept: o.accept,
            want: o.want ?? 20,
            fetchPage: o.fetchPage,
            isCancelled: () => myGen !== gen.n
          });
          if (myGen !== gen.n) return;
          cursor = res.cursor;
          if (res.items.length) emit({ items: mergeCatalogItems(state.items, res.items, o.keyOf) });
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
      const seed = initialItems ? [...initialItems] : [];
      cursor = seed.length;
      emit({ items: seed, loading: false, done: false, stalled: false });
    },
    /** Late bootstrap seed: adopt only while untouched by fetching or paging. */
    adoptSeed(initialItems?: readonly T[]): boolean {
      if (!initialItems || !initialItems.length) return false;
      if (inflight || state.done || state.stalled || state.items.length > 0) return false;
      const seed = [...initialItems];
      cursor = seed.length;
      emit({ items: seed });
      return true;
    },
    setOptions(next: CatalogFeedOptions<T> & { onChange?: (s: FeedState<T>) => void }): void {
      current = next;
    },
    request,
    /** Unmount: bump generation so a late response can never touch state. */
    dispose(): void {
      gen.n += 1;
      inflight = false;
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
    items: initialItems ? [...initialItems] : [],
    loading: false,
    done: false,
    stalled: false
  }));
  const ctlRef = useRef<ReturnType<typeof createCatalogFeed<T>> | null>(null);
  if (!ctlRef.current) {
    ctlRef.current = createCatalogFeed<T>({ ...opts, onChange: (s) => setSnap({ ...s }) });
  }
  const ctl = ctlRef.current;
  ctl.setOptions({ ...opts, onChange: (s) => setSnap({ ...s }) });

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
