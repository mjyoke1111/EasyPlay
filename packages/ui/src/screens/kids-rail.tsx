import { memo, useEffect, useState } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type CatalogTitle } from '@easyplay/core';
import { ScrollRow } from '../components/ScrollRow';
import { PosterCard } from './catalog-cards';

/**
 * A horizontally scrolling Kids rail that only renders family-safe titles.
 * Unknown ratings are allowed only when the title itself is tagged Family/Kids.
 */
export const KidsRail = memo(function KidsRail({
  title,
  type,
  extra,
  sub,
  heading = true,
  allowAnimation = false
}: {
  title: string;
  type: string;
  extra: string;
  sub?: string;
  heading?: boolean;
  allowAnimation?: boolean;
}): JSX.Element | null {
  const [items, setItems] = useState<CatalogTitle[] | null>(null);

  useEffect(() => {
    let alive = true;
    setItems(null);
    void api.catalog.list(type, extra)
      .then((list) => {
        if (!alive) return;
        const seen = new Set<string>();
        const safe: CatalogTitle[] = [];
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          if (!entry || !entry.id || seen.has(entry.id)) continue;
          if (!isKidSafeTitle(entry, allowAnimation)) continue;
          seen.add(entry.id);
          safe.push(entry);
          if (safe.length >= 30) break;
        }
        setItems(safe);
      })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [type, extra, allowAnimation]);

  if (items && items.length === 0) return null;

  return (
    <section className="rail-section kids-rail">
      {heading && (
        <div className="row-title">
          <h2>{title}</h2>
          {sub && <span className="muted">{sub}</span>}
        </div>
      )}
      <ScrollRow className="poster-rail">
        {items === null && Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" />)}
        {items !== null && items.map((entry, idx) => (
          <PosterCard key={`${entry.type}:${entry.id}`} t={entry} rail eager={idx < 4} />
        ))}
      </ScrollRow>
    </section>
  );
});
