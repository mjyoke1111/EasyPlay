import { memo, useMemo, useRef } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type CatalogTitle } from '@easyplay/core';
import { ScrollRow } from '../components/ScrollRow';
import { PosterCard } from './catalog-cards';
import { useCatalogFeed } from './catalog-feed';
import { catalogTitleKey } from './catalog-paging';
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
  const feed = useCatalogFeed<CatalogTitle>({
    scope: `${type}|${extra}|${allowAnimation ? 1 : 0}`,
    autoStart: true,
    want: 20,
    keyOf: catalogTitleKey,
    accept: (entry) => (type === 'anime' || entry.type === type) && isKidSafeTitle(entry, allowAnimation),
    fetchPage: (from, o) => api.catalog.list(type, extra, from, o?.priority ? { compact: true, priority: o.priority } : { compact: true })
  });
  const { items, loading, done, stalled, loadMore, retry } = feed;
  const endRef = useRef<HTMLDivElement | null>(null);
  useInfiniteSentinel(endRef, !done && !stalled && !loading, loadMore, '600px', items.length);
  const cards = useMemo(
    () => items.map((entry, idx) => <PosterCard key={catalogTitleKey(entry)} t={entry} rail eager={idx < 4} />),
    [items]
  );

  // Keep the rail mounted while loading or after an error so a user can retry;
  // only collapse it once the source actually ends with no eligible title.
  if (done && items.length === 0) return null;

  return (
    <section className="rail-section kids-rail" id={id}>
      {heading && (
        <div className="row-title">
          <h2>{title}</h2>
          {sub && <span className="muted">{sub}</span>}
        </div>
      )}
      <ScrollRow className="poster-rail kids-poster-rail">
        {!items.length && loading && Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}
        {cards}
        {stalled && (
          <div ref={endRef}>
            <button type="button" data-nav className="chipbtn rail-retry" onClick={retry}>
              {items.length ? 'Could not load more — retry' : 'Could not load this row — retry'}
            </button>
          </div>
        )}
        {!done && !stalled && !loading && <div ref={endRef} style={{ minWidth: 8 }} />}
      </ScrollRow>
    </section>
  );
});
