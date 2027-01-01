import type { CatalogTitle } from '@easyplay/core';

export type KidsCatalogType = 'movie' | 'series';

export interface KidsGridSpec {
  type: KidsCatalogType;
  extra: string;
  title: string;
  emptyText: string;
  retryText: string;
  allowAnimation: boolean;
}

/** Dedicated unbounded Kids streams (curated brand prefix + Family catalog tail). */
export const KIDS_CATALOG_GRIDS: readonly KidsGridSpec[] = [
  {
    type: 'movie',
    extra: 'kids=movie',
    title: 'All Movies',
    emptyText: 'No family-rated movies in the catalog right now.',
    retryText: 'Could not load family movies — retry',
    allowAnimation: false
  },
  {
    type: 'series',
    extra: 'kids=series',
    title: 'All TV',
    emptyText: 'No family-rated TV shows in the catalog right now.',
    retryText: 'Could not load family TV — retry',
    allowAnimation: true
  }
];

export function kidsCatalogGrid(type: KidsCatalogType): KidsGridSpec {
  for (const spec of KIDS_CATALOG_GRIDS) if (spec.type === type) return spec;
  return KIDS_CATALOG_GRIDS[0];
}

export function kidsCatalogExtra(type: KidsCatalogType): string {
  return kidsCatalogGrid(type).extra;
}

/**
 * The server/standalone `kids=` stream already guarantees safety: the curated
 * brand prefix is trusted and the Family suffix is filtered with
 * `isKidSafeTitle`. The grid only needs to enforce the requested media type.
 */
export function isKidsGridTitle(type: KidsCatalogType, title: CatalogTitle): boolean {
  return title.type === type;
}
