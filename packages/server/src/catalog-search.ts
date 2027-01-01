import { stripDiacriticsLower, type CatalogTitle } from '@easyplay/core';
import {
  clearSearchCorpusNative,
  fuzzyScoreBatchNative,
  getNativeAddon,
  loadSearchCorpusNative,
  querySearchCorpusNative
} from './native';

const normalizedTitleKeys = new WeakMap<CatalogTitle, string>();
const MAX_NATIVE_SEARCH_CORPORA = 16;
const loadedNativeCorpora = new Map<string, { corpusId: string; count: number }>();
const titleArrayFingerprintCache = new WeakMap<CatalogTitle[], { fp: string; len: number; sampleCheck: number }>();
let nativeCorpusSeq = 0;

function quickSampleCheck(titles: CatalogTitle[]): number {
  const n = titles.length;
  let h = (2166136261 ^ n) >>> 0;
  for (let idx = 0; idx < n; idx++) {
    const name = titles[idx]?.name ?? '';
    const l = name.length;
    const c0 = l > 0 ? name.charCodeAt(0) : 0;
    const c1 = l > 1 ? name.charCodeAt(l - 1) : 0;
    h = Math.imul(h ^ ((l << 16) ^ (c0 << 8) ^ c1), 16777619) >>> 0;
  }
  return h;
}

function fingerprintCatalogTitles(titles: CatalogTitle[]): string {
  const n = titles.length;
  if (n > 512) {
    const sampleCheck = quickSampleCheck(titles);
    const cached = titleArrayFingerprintCache.get(titles);
    if (cached && cached.len === n && cached.sampleCheck === sampleCheck) return cached.fp;
    let h1 = (2166136261 ^ n) >>> 0;
    let h2 = (0x811c9dc5 ^ Math.imul(n, 2654435761)) >>> 0;
    for (let i = 0; i < n; i++) {
      const name = titles[i]?.name ?? '';
      const len = name.length;
      h1 = Math.imul(h1 ^ len, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (len + i), 2246822519) >>> 0;
      const step = len <= 16 ? 1 : Math.max(1, len >> 3);
      for (let j = 0; j < len; j += step) {
        const c = name.charCodeAt(j);
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ ((c << 3) ^ j), 2246822519) >>> 0;
      }
      if (len > 16) {
        const last = name.charCodeAt(len - 1);
        h1 = Math.imul(h1 ^ last, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ last, 2246822519) >>> 0;
      }
    }
    const fp = `${n}:${h1.toString(36)}:${h2.toString(36)}`;
    titleArrayFingerprintCache.set(titles, { fp, len: n, sampleCheck });
    return fp;
  }

  let h1 = (2166136261 ^ n) >>> 0;
  let h2 = (0x811c9dc5 ^ Math.imul(n, 2654435761)) >>> 0;
  for (let i = 0; i < n; i++) {
    const name = titles[i]?.name ?? '';
    h1 = Math.imul(h1 ^ name.length, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (name.length + i), 2246822519) >>> 0;
    for (let j = 0; j < name.length; j++) {
      const c = name.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ ((c << 5) ^ j), 2246822519) >>> 0;
    }
  }
  return `${n}:${h1.toString(36)}:${h2.toString(36)}`;
}

/** Release all cached persistent off-heap catalog search corpora from the native addon. */
export function clearCatalogSearchCorpora(): void {
  for (const entry of loadedNativeCorpora.values()) clearSearchCorpusNative(entry.corpusId);
  loadedNativeCorpora.clear();
}

function normalizeTitleKey(raw: string): string {
  return stripDiacriticsLower(raw.trim()).replace(/\s+/g, ' ');
}

function getNormalizedTitleKey(title: CatalogTitle): string {
  let key = normalizedTitleKeys.get(title);
  if (key === undefined) {
    key = normalizeTitleKey(title.name || '');
    normalizedTitleKeys.set(title, key);
  }
  return key;
}

function isTitleWordSep(code: number): boolean {
  return code <= 47 || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);
}

function findWordBoundaryPos(hay: string, needle: string): number {
  if (!needle) return 0;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const pos = hay.indexOf(needle, from);
    if (pos === -1) return -1;
    if (pos === 0 || isTitleWordSep(hay.charCodeAt(pos - 1))) return pos;
    from = pos + 1;
  }
  return -1;
}

function scoreTokenJs(key: string, tok: string): { score: number; pos: number } | null {
  const tlen = tok.length;
  if (!tlen) return { score: 0, pos: 0 };
  if (key.length < tlen) return null;
  if (key.startsWith(tok)) {
    const whole = key.length === tlen || isTitleWordSep(key.charCodeAt(tlen));
    return { score: whole ? 150 : 120, pos: 0 };
  }
  const wbPos = findWordBoundaryPos(key, tok);
  if (wbPos !== -1) {
    const whole = wbPos + tlen === key.length || isTitleWordSep(key.charCodeAt(wbPos + tlen));
    return { score: (whole ? 120 : 100) - Math.min(60, wbPos) * 0.25, pos: wbPos };
  }
  const subPos = key.indexOf(tok);
  if (subPos !== -1) return { score: 70 - Math.min(60, subPos) * 0.25, pos: subPos };

  let firstPos = 0, prevIdx = -1, consecutive = 0, boundaryHits = 0, gaps = 0, kStart = 0;
  for (let ti = 0; ti < tlen; ti++) {
    const tc = tok.charCodeAt(ti);
    let found = -1;
    for (let ki = kStart; ki < key.length; ki++) {
      if (key.charCodeAt(ki) === tc) { found = ki; break; }
    }
    if (found === -1) return null;
    if (ti === 0) firstPos = found;
    else if (found === prevIdx + 1) consecutive += 1;
    else gaps += found - prevIdx - 1;
    if (found === 0 || isTitleWordSep(key.charCodeAt(found - 1))) boundaryHits += 1;
    prevIdx = found;
    kStart = found + 1;
  }
  return { score: Math.max(5, Math.min(55, 20 + consecutive * 8 + boundaryHits * 10 - Math.min(40, gaps) * 0.5)), pos: firstPos };
}

function queryTokens(qNorm: string): string[] {
  return qNorm.indexOf(' ') === -1 ? [qNorm] : qNorm.split(' ').filter(Boolean);
}

function scoreNormalizedTitleJs(qNorm: string, key: string, preTokens?: string[]): number {
  if (!key || !qNorm) return 0;
  const tokens = preTokens ?? queryTokens(qNorm);
  if (!tokens.length) return 0;

  let tokenSum = 0, prevPos = -1, inOrder = true;
  for (let i = 0; i < tokens.length; i++) {
    const hit = scoreTokenJs(key, tokens[i]);
    if (!hit) return 0;
    tokenSum += hit.score;
    if (prevPos !== -1 && hit.pos < prevPos) inOrder = false;
    prevPos = hit.pos;
  }

  let fullBonus = 0;
  if (key === qNorm) fullBonus = 1000;
  else if (key.startsWith(qNorm)) fullBonus = 500;
  else {
    const wbPos = findWordBoundaryPos(key, qNorm);
    if (wbPos !== -1) fullBonus = 350 - Math.min(80, wbPos) * 0.5;
    else {
      const subPos = key.indexOf(qNorm);
      if (subPos !== -1) fullBonus = 250 - Math.min(80, subPos) * 0.5;
    }
  }
  return fullBonus + tokenSum + (tokens.length > 1 && inOrder ? 15 : 0) + 20 / (1 + Math.max(0, key.length - qNorm.length) * 0.05);
}

export function scoreTitleMatchJs(qNorm: string, key: string): number {
  return scoreNormalizedTitleJs(normalizeTitleKey(qNorm), normalizeTitleKey(key));
}

function mapScoredHits(scored: Array<{ index: number; score: number }>, titles: CatalogTitle[], cap: number): CatalogTitle[] {
  const out: CatalogTitle[] = [];
  for (const hit of scored) {
    if (hit && hit.score > 0 && hit.index >= 0 && hit.index < titles.length) {
      out.push(titles[hit.index]);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/** Fast catalog title search & ranking using persistent Rust off-heap search corpus or batch/JS scorer. */
export function searchCatalogTitles(titles: CatalogTitle[], query: string, limit = 50): CatalogTitle[] {
  const qNorm = normalizeTitleKey(query);
  const cap = Math.max(1, Math.min(500, Math.floor(limit) || 50));
  if (!qNorm || !titles.length) return titles.slice(0, cap);

  let keys: string[] | null = null;
  const ensureKeys = (): string[] => {
    if (!keys) {
      keys = new Array<string>(titles.length);
      for (let i = 0; i < titles.length; i++) keys[i] = getNormalizedTitleKey(titles[i]);
    }
    return keys;
  };

  const native = getNativeAddon();
  if (typeof native?.loadSearchCorpusNative === 'function' && typeof native?.querySearchCorpusNative === 'function') {
    const fp = fingerprintCatalogTitles(titles);
    let entry = loadedNativeCorpora.get(fp);
    if (entry && entry.count === titles.length) {
      loadedNativeCorpora.delete(fp);
      loadedNativeCorpora.set(fp, entry);
    } else {
      const list = ensureKeys();
      if (loadedNativeCorpora.size >= MAX_NATIVE_SEARCH_CORPORA) {
        const oldestKey = loadedNativeCorpora.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = loadedNativeCorpora.get(oldestKey);
          loadedNativeCorpora.delete(oldestKey);
          if (oldest) clearSearchCorpusNative(oldest.corpusId);
        }
      }
      const corpusId = `catalog:${++nativeCorpusSeq}`;
      const loaded = loadSearchCorpusNative(corpusId, JSON.stringify(list));
      if (loaded === list.length) {
        entry = { corpusId, count: loaded };
        loadedNativeCorpora.set(fp, entry);
      } else {
        clearSearchCorpusNative(corpusId);
        entry = undefined;
      }
    }
    if (entry) {
      const scored = querySearchCorpusNative(entry.corpusId, qNorm, cap);
      if (Array.isArray(scored)) return mapScoredHits(scored, titles, cap);
    }
  }

  const keyList = ensureKeys();
  const batchScored = fuzzyScoreBatchNative(qNorm, keyList, cap);
  if (Array.isArray(batchScored)) return mapScoredHits(batchScored, titles, cap);

  const hits: Array<{ idx: number; score: number }> = [];
  const tokens = queryTokens(qNorm);
  for (let i = 0; i < keyList.length; i++) {
    const score = scoreNormalizedTitleJs(qNorm, keyList[i], tokens);
    if (score > 0) hits.push({ idx: i, score });
  }
  hits.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const n = Math.min(cap, hits.length);
  const out = new Array<CatalogTitle>(n);
  for (let i = 0; i < n; i++) out[i] = titles[hits[i].idx];
  return out;
}
