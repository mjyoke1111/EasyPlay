/**
 * Shared incremental catalog paging.
 *
 * The cursor is a RAW offset into the source list, not the number of items
 * visible after filtering (Kids safety, duplicate removal). A filtered-out page
 * therefore still advances the raw cursor and is never fetched again.
 */
export interface CatalogPage<T> {
  items: T[];
  cursor: number;
  loadedPages: number;
  /** The source reported its end (empty page, or it ignored the cursor). */
  done: boolean;
  /**
   * Per-pass yield point: the bounded page/empty-page budget ran out while the
   * source still returned data and the raw cursor advanced. Callers auto-continue
   * from the returned cursor; this is not an error or an end.
   */
  stoppedEarly: boolean;
}

export interface CatalogPageOptions<T> {
  cursor: number;
  existing: readonly T[];
  fetchPage: (skip: number) => Promise<T[]>;
  keyOf: (item: T) => string;
  /**
   * Optional key set of `existing` kept by long-lived callers. When supplied,
   * `existing` is not rescanned and keys of newly accepted rows are added only
   * after a successful (non-cancelled) pass, so a failed pass can be retried.
   */
  seenKeys?: Set<string>;
  accept?: (item: T) => boolean;
  want?: number;
  /** Upper bound for consecutive pages that yield no new accepted items. */
  maxEmptyPages?: number;
  /** Hard safety bound on requests in ONE pass (not a source cap). */
  maxPages?: number;
  isCancelled?: () => boolean;
}

// Finite per-pass budgets keep one pass from monopolizing a TV/WebView; a
// sparse pass yields with `stoppedEarly` and the caller auto-continues from the
// returned raw cursor. The repeat-page check remains the true non-progress guard.
export const CATALOG_MAX_EMPTY_PAGES = 8;
export const CATALOG_MAX_PAGES_PER_PASS = 12;

/** Shared item identity for catalog cards/feeds. */
export const catalogTitleKey = (item: { type: string; id: string }): string => `${item.type}:${item.id}`;

/**
 * Fetch until `want` new accepted items are found, the source ends, or the
 * per-pass request/empty-page budget is exhausted.
 * Throws the fetch error without advancing the cursor so the UI can retry.
 */
export async function loadCatalogPage<T>(opts: CatalogPageOptions<T>): Promise<CatalogPage<T>> {
  const want = Math.max(1, opts.want ?? 20);
  const maxEmpty = Math.max(1, opts.maxEmptyPages ?? CATALOG_MAX_EMPTY_PAGES);
  const maxPages = Math.max(1, opts.maxPages ?? CATALOG_MAX_PAGES_PER_PASS);
  const seen = new Set<string>();
  const baseSeen = opts.seenKeys;
  if (!baseSeen) for (const item of opts.existing) seen.add(opts.keyOf(item));
  const added: T[] = [];
  const addedKeys: string[] = [];
  let cursor = Math.max(0, opts.cursor);
  let pages = 0;
  let emptyPages = 0;
  let done = false;
  let stoppedEarly = false;
  const seenSignatures = new Set<string>();

  while (!done) {
    if (opts.isCancelled?.()) return { items: [], cursor: opts.cursor, loadedPages: pages, done: false, stoppedEarly: false };
    if (pages >= maxPages) { stoppedEarly = added.length < want; break; }
    const before = cursor;
    const raw = await opts.fetchPage(before);
    if (opts.isCancelled?.()) return { items: [], cursor: opts.cursor, loadedPages: pages, done: false, stoppedEarly: false };
    pages += 1;
    if (!Array.isArray(raw) || raw.length === 0) {
      done = true;
      break;
    }
    const rawKeys = new Array<string>(raw.length);
    for (let i = 0; i < raw.length; i++) rawKeys[i] = opts.keyOf(raw[i]);
    // A source that ignores the skip cursor returns the same page again. Stop
    // on any exact repeat (consecutive or alternating), not just the previous
    // page, instead of re-fetching a loop for the whole budget.
    const signature = rawKeys.join('\u0001');
    const repeated = signature.length > 0 && seenSignatures.has(signature);
    if (signature.length > 0) seenSignatures.add(signature);
    cursor = before + raw.length;
    let fresh = 0;
    for (let i = 0; i < raw.length; i++) {
      const key = rawKeys[i];
      if (!key || seen.has(key) || (baseSeen && baseSeen.has(key))) continue;
      seen.add(key);
      if (opts.accept && !opts.accept(raw[i])) continue;
      added.push(raw[i]);
      addedKeys.push(key);
      fresh += 1;
    }
    if (fresh === 0) emptyPages += 1;
    else emptyPages = 0;
    if (repeated) { done = true; break; }
    if (added.length >= want) break;
    if (emptyPages >= maxEmpty) { stoppedEarly = true; break; }
  }
  if (opts.isCancelled?.()) return { items: [], cursor: opts.cursor, loadedPages: pages, done: false, stoppedEarly: false };
  if (baseSeen) for (const key of addedKeys) baseSeen.add(key);
  return { items: added, cursor, loadedPages: pages, done, stoppedEarly };
}

/** Merge pages while preserving order and dropping duplicate keys. */
export function mergeCatalogItems<T>(
  existing: readonly T[],
  incoming: readonly T[],
  keyOf: (item: T) => string
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of existing) {
    const key = keyOf(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  for (const item of incoming) {
    const key = keyOf(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
