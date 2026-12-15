import type { EpgProgram } from '@easyplay/core';

export const MAX_EPG_SEARCH_HAYSTACK = 150_000;

export interface IndexedEpgItem {
  prog: EpgProgram;
  startMs: number;
  stopMs: number;
}

export interface IndexedEpgBucket {
  items: IndexedEpgItem[];
  maxDurationMs: number;
}

export interface EpgPlaylistIndex {
  sourceRef: EpgProgram[];
  length: number;
  buckets: Map<string, IndexedEpgBucket>;
  channelIds: string[];
  searchHaystack?: string[];
}

export function addPosting(map: Map<string, number[]>, key: string, idx: number): void {
  let list = map.get(key);
  if (!list) {
    list = [idx];
    map.set(key, list);
  } else if (list[list.length - 1] !== idx) {
    list.push(idx);
  }
}

export function accumulateSemiField(
  raw: string,
  idx: number,
  rawSet?: Set<string> | null,
  postingMap?: Map<string, number[]> | null
): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (!trimmed.includes(';')) {
    rawSet?.add(trimmed);
    if (postingMap) addPosting(postingMap, trimmed.toLowerCase(), idx);
    return;
  }
  for (const part of trimmed.split(';')) {
    const clean = part.trim();
    if (!clean) continue;
    rawSet?.add(clean);
    if (postingMap) addPosting(postingMap, clean.toLowerCase(), idx);
  }
}

/** Galloping / two-pointer intersection of two strictly ascending channel index lists. */
export function intersectSorted(a: number[], b: number[]): number[] {
  if (!a.length || !b.length) return [];
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  const out: number[] = [];
  if (large.length > small.length * 8) {
    let lo = 0;
    const n = large.length;
    for (let i = 0; i < small.length && lo < n; i++) {
      const target = small[i];
      if (large[lo] > target) continue;
      let step = 1;
      while (lo + step < n && large[lo + step] < target) {
        lo += step;
        step <<= 1;
      }
      let hi = Math.min(n - 1, lo + step);
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = large[mid];
        if (v === target) { out.push(target); lo = mid + 1; break; }
        if (v < target) lo = mid + 1;
        else hi = mid - 1;
      }
    }
    return out;
  }
  let i = 0, j = 0;
  while (i < small.length && j < large.length) {
    const va = small[i], vb = large[j];
    if (va === vb) { out.push(va); i++; j++; }
    else if (va < vb) i++;
    else j++;
  }
  return out;
}

export function buildEpgIndex(list: EpgProgram[]): EpgPlaylistIndex {
  const buckets = new Map<string, IndexedEpgBucket>();
  const channelIds: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const prog = list[i];
    if (!prog.channelId) continue;
    const key = prog.channelId.toUpperCase();
    const parsedStart = Date.parse(prog.start);
    const parsedStop = Date.parse(prog.stop);
    const startMs = Number.isFinite(parsedStart) ? parsedStart : 0;
    const stopMs = Number.isFinite(parsedStop) ? parsedStop : 0;
    const dur = stopMs > startMs ? stopMs - startMs : 0;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { items: [], maxDurationMs: 0 };
      buckets.set(key, bucket);
      if (channelIds.length < 500) channelIds.push(prog.channelId);
    }
    bucket.items.push({ prog, startMs, stopMs });
    if (dur > bucket.maxDurationMs) bucket.maxDurationMs = dur;
  }
  for (const bucket of buckets.values()) bucket.items.sort((a, b) => a.startMs - b.startMs);
  return { sourceRef: list, length: list.length, buckets, channelIds };
}

export function findEpgStartIdx(progs: IndexedEpgItem[], floorMs: number): number {
  let lo = 0, hi = progs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (progs[mid].startMs < floorMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function queryEpgNowNextJs(
  buckets: Map<string, IndexedEpgBucket>,
  epgId: string | undefined,
  epgName: string | undefined,
  nowMs: number
): { now?: EpgProgram; next?: EpgProgram } {
  const bucket =
    (epgId ? buckets.get(epgId.toUpperCase()) : undefined) ??
    (epgName ? buckets.get(epgName.toUpperCase()) : undefined);
  if (!bucket?.items.length) return {};
  const progs = bucket.items;
  let now: EpgProgram | undefined;
  let next: EpgProgram | undefined;
  for (let i = findEpgStartIdx(progs, nowMs - bucket.maxDurationMs); i < progs.length; i++) {
    const item = progs[i];
    if (!now && item.startMs <= nowMs && nowMs < item.stopMs) now = item.prog;
    else if (item.startMs > nowMs) { next = item.prog; break; }
  }
  return { now, next };
}

export function queryEpgWindowJs(
  buckets: Map<string, IndexedEpgBucket>,
  channelIds: string[],
  startMs: number,
  endMs: number
): Record<string, EpgProgram[]> {
  const grid: Record<string, EpgProgram[]> = {};
  for (const cid of channelIds) {
    const bucket = buckets.get(cid.toUpperCase());
    if (!bucket?.items.length) continue;
    const progs = bucket.items;
    const matched: EpgProgram[] = [];
    for (let i = findEpgStartIdx(progs, startMs - bucket.maxDurationMs); i < progs.length; i++) {
      const item = progs[i];
      if (item.startMs >= endMs) break;
      if (item.stopMs > startMs) matched.push(item.prog);
    }
    if (matched.length) grid[cid] = matched;
  }
  return grid;
}

export function queryEpgSearchJs(
  entry: EpgPlaylistIndex | null,
  list: EpgProgram[],
  query: string,
  cap: number
): EpgProgram[] {
  if (!list.length) return [];
  const qLower = query.toLowerCase();
  const out: EpgProgram[] = [];
  if (entry && list.length <= MAX_EPG_SEARCH_HAYSTACK) {
    let haystack = entry.searchHaystack;
    if (!haystack) {
      haystack = new Array<string>(list.length);
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        haystack[i] = p.desc ? `${p.title}\0${p.desc}`.toLowerCase() : p.title.toLowerCase();
      }
      entry.searchHaystack = haystack;
    }
    for (let i = 0; i < haystack.length; i++) {
      if (haystack[i].includes(qLower)) {
        out.push(list[i]);
        if (out.length >= cap) break;
      }
    }
    return out;
  }
  for (const prog of list) {
    if (prog.title.toLowerCase().includes(qLower) || (prog.desc && prog.desc.toLowerCase().includes(qLower))) {
      out.push(prog);
      if (out.length >= cap) break;
    }
  }
  return out;
}
