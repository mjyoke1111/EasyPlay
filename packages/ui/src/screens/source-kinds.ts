/**
 * "Watch on" source chips for a title.
 *
 * Mirrors the upstream AnantPlay grouping (TitleActivity.siteChips / chipName):
 *  - Best holds every source that opens THIS title directly, plus favourites.
 *  - Every remaining provider appears under exactly one section chip, using the
 *    source's own group from the sites feed.
 *  - Counts are the real lengths of each chip's list.
 *  - SITES_SHOWN = 10: the first chip shows ten sources, "More" adds ten in place.
 */

export const SITES_SHOWN = 10;

export interface TitleSourceEntry {
  /** Stable identity of the source card. */
  key: string;
  /** Normalized host, or another stable identifier. */
  host: string;
  url: string;
  group?: string;
  /** Title-compatible deep link (or otherwise playable directly for this title). */
  direct: boolean;
  favorited: boolean;
}

export interface SourceChip<T extends TitleSourceEntry = TitleSourceEntry> {
  /** `best` or a feed group name. */
  id: string;
  /** Short display label ("Best", "All-in-one", "One server"…). */
  label: string;
  items: T[];
}

/** Short, plain chip names; unknown sections drop a trailing " Streaming". */
export function sourceGroupLabel(section: string): string {
  switch (section) {
    case 'Stream Aggregators': return 'All-in-one';
    case 'P-Stream Forks': return 'P-Stream';
    case 'Dedicated-Server': return 'One server';
    case 'Multi-Server': return 'Many servers';
    case 'Free w/ Ads': return 'Free with ads';
    case 'Video Streaming': return 'Video sites';
    case 'Classics / Public Domain': return 'Classics';
    case 'Film Archives': return 'Archives';
    case 'Cartoon Streaming': return 'Cartoons';
    case 'TV Streaming': return 'TV shows';
    default: return section.replace(/ Streaming$/, '');
  }
}

export const SOURCE_GROUP_ORDER: readonly string[] = [
  'Stream Aggregators',
  'Dedicated-Server',
  'Multi-Server',
  'Free w/ Ads',
  'Video Streaming',
  'Cartoon Streaming',
  'TV Streaming',
  'Film Archives',
  'Classics / Public Domain',
  'P-Stream Forks'
];

/**
 * Build the source chips for the title page.
 * `feedOrder` is the order groups appear in the sites feed; unlisted groups
 * follow in that same first-seen order.
 */
export function buildSourceChips<T extends TitleSourceEntry>(entries: readonly T[], feedOrder: readonly string[] = []): SourceChip<T>[] {
  const best: T[] = [];
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const group of SOURCE_GROUP_ORDER) order.push(group);
  for (const group of feedOrder) if (group && order.indexOf(group) < 0) order.push(group);
  const seen = new Set<string>();

  for (const entry of entries) {
    if (!entry || !entry.key || seen.has(entry.key)) continue;
    seen.add(entry.key);
    if (entry.direct || entry.favorited) {
      best.push(entry);
      continue;
    }
    const group = (entry.group || '').trim() || 'Other';
    let list = groups.get(group);
    if (!list) {
      list = [];
      groups.set(group, list);
      if (order.indexOf(group) < 0) order.push(group);
    }
    list.push(entry);
  }

  // Any remaining entry that was direct/favorited is NOT duplicated under a group chip.
  const chips: SourceChip<T>[] = [];
  if (best.length) chips.push({ id: 'best', label: 'Best', items: best });
  for (const group of order) {
    const list = groups.get(group);
    if (list && list.length) chips.push({ id: group, label: sourceGroupLabel(group), items: list });
  }
  if (!chips.length) chips.push({ id: 'best', label: 'Best', items: [] });
  return chips;
}

/** How many cards of the selected chip are visible (10, then +10 in place). */
export function visibleSourceCount(total: number, limit: number): number {
  return Math.max(0, Math.min(total, limit));
}

/** Raw-cursor advance for a "More" press; never exceeds the chip length. */
export function nextShowLimit(total: number, current: number): number {
  if (current >= total) return total;
  return Math.min(total, Math.max(SITES_SHOWN, current + SITES_SHOWN));
}
