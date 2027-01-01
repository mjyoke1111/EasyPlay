import { memo, useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import type { Brand, CatalogTitle } from '@easyplay/core';
import { ScrollRow } from '../components/ScrollRow';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { useInfiniteSentinel } from './shared';

export type KidsOrder = 'new' | 'popular' | 'rated';

/** AnantPlay's child-safe studio tiles, resolved from the existing brand collections. */
export const KIDS_STUDIOS: ReadonlyArray<readonly [platform: string, id: string]> = [
  ['dnp', 'disney'], ['dnp', 'pixar'], ['studios', 'dreamworks'], ['studios', 'illumination'],
  ['kids', 'nickelodeon'], ['kids', 'cartoonnetwork'], ['kids', 'sonyanimation'], ['kids', 'bluesky'],
  ['kids', 'aardman'], ['studios', 'ghibli']
];

export interface KidsStudioTile {
  platform: string;
  brand: Brand;
}

export function resolveKidsStudios(lists: Record<string, Brand[]>): KidsStudioTile[] {
  const out: KidsStudioTile[] = [];
  for (const [platform, id] of KIDS_STUDIOS) {
    const brand = (lists[platform] ?? []).find((b) => b.id === id);
    if (brand) out.push({ platform, brand });
  }
  return out;
}

/** Curated kid titles for one kind/order, matching AnantPlay's Brand.list ordering. */
export function kidsBrandTitles(brand: Brand | null | undefined, type: 'movie' | 'series', order: KidsOrder): CatalogTitle[] {
  const list = (brand?.titles ?? []).filter((t) => t.type === type);
  const year = (t: CatalogTitle): string => t.released.slice(0, 10) || t.year || '';
  const votes = (t: CatalogTitle): number => t.votes ?? 0;
  const rating = (t: CatalogTitle): number => parseFloat(t.rating || '0') || 0;
  if (order === 'rated') {
    return list.filter((t) => votes(t) >= 200).sort((a, b) => rating(b) - rating(a) || year(b).localeCompare(year(a)));
  }
  if (order === 'popular') {
    return [...list].sort((a, b) => votes(b) - votes(a) || (b.popularity ?? 0) - (a.popularity ?? 0) || rating(b) - rating(a));
  }
  return [...list].sort((a, b) => year(b).localeCompare(year(a)) || rating(b) - rating(a));
}

/** Fetch the weekly child-safe list from the feed collections; null until loaded or when absent. */
export function useKidsCuratedBrand(): { brand: Brand | null; loaded: boolean } {
  const [brand, setBrand] = useState<Brand | null>(() => {
    const hit = peekCache<Brand[]>('/api/catalog/brands/kidstab', true);
    return Array.isArray(hit) ? (hit[0] ?? null) : null;
  });
  const [loaded, setLoaded] = useState<boolean>(() => Array.isArray(peekCache<Brand[]>('/api/catalog/brands/kidstab', true)));
  useEffect(() => {
    let alive = true;
    let attempts = 0;
    let timer = 0;
    const load = (): void => {
      void api.catalog.brands('kidstab')
        .then((rows) => {
          if (!alive) return;
          const next = Array.isArray(rows) ? (rows[0] ?? null) : null;
          if (next) {
            setBrand(next);
            setLoaded(true);
            return;
          }
          // An empty array can be a transient mirror failure. Keep a cached
          // brand and retry with bounded backoff instead of downgrading Kids.
          if (attempts < 3) {
            attempts += 1;
            timer = window.setTimeout(load, 1200 * attempts);
            return;
          }
          setLoaded(true);
        })
        .catch(() => {
          if (!alive) return;
          setLoaded(true);
          // A transient offline/raw-feed failure must not lock Kids into the
          // sparse generic catalog for the rest of the session.
          if (attempts < 3) {
            attempts += 1;
            timer = window.setTimeout(load, 1200 * attempts);
          }
        });
    };
    const onOnline = (): void => { attempts = 0; load(); };
    load();
    window.addEventListener('online', onOnline);
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('online', onOnline);
    };
  }, []);
  return { brand, loaded };
}

/** A fully local, horizontally paging rail for curated rows (no network per page). */
export const KidsCuratedRail = memo(function KidsCuratedRail({
  title,
  items,
  sub,
  moreHref,
  initial = 15
}: {
  title: string;
  items: CatalogTitle[];
  sub?: string;
  moreHref?: string;
  initial?: number;
}): JSX.Element | null {
  const [visible, setVisible] = useState(Math.min(initial, items.length));
  const endRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { setVisible(Math.min(initial, items.length)); }, [title, items.length, initial]);
  const revealMore = (): void => setVisible((n) => Math.min(items.length, n + 30));
  useInfiniteSentinel(endRef, visible < items.length, revealMore, '600px', `${title}:${visible}:${items.length}`);
  if (!items.length) return null;
  return (
    <section className="rail-section kids-rail">
      <div className="row-title">
        <h2>{title}</h2>
        {sub && <span className="muted">{sub}</span>}
        <div className="row-spacer" />
        {moreHref && items.length > initial && (
          <button type="button" className="chipbtn row-more" data-nav onClick={() => navigate(moreHref)}>More ›</button>
        )}
      </div>
      <ScrollRow className="poster-rail kids-poster-rail">
        {items.slice(0, visible).map((t, idx) => (
          <PosterCard key={`${t.type}:${t.id}`} t={t} rail eager={idx < 4} />
        ))}
        {visible < items.length && <div ref={endRef} style={{ minWidth: 8 }} />}
      </ScrollRow>
    </section>
  );
});
