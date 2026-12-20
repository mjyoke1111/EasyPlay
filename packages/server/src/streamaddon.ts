import {
  APP_VERSION,
  coerceNativeStreamMeta,
  detectStreamType,
  formatQualityLabel,
  formatSizeLabel,
  hostOf,
  inferHeightFromTextLoose,
  isTrailerOrPromoLabel,
  isTrailerOrPromoUrl,
  parseStremioStreamList,
  scoreStreamForProfile,
  type SiteSubtitle,
  type StreamMetaTags,
  type StremioStreamItem
} from '@easyplay/core';
import { parseStreamMetaNative, parseStremioStreamsBatchNative } from './native';
import { fetchBuffer, type Dispatcher } from './util';
import { assertSafeUrl } from './ssrf';

const STREAM_ADDON_UA = `EasyPlay/${APP_VERSION}`;

const HEADER_KEY_RE = /^[a-z0-9-]+$/i;
const HEADER_BAD_VAL_RE = /[\r\n]/;
const FORBIDDEN_ADDON_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade']);

const MIN_MOVIE_ADDON_BYTES = 80 * 1024 * 1024;
const MIN_SERIES_ADDON_BYTES = 15 * 1024 * 1024;
const SEEDERS_FALLBACK_RE = /(?:(?:👤|🌱)\s*:?\s*(\d+)|\b(?:seeders|seeds|s:)\s*:?\s*(\d+)\b|\b(\d{1,7})\s+(?:seeders|seeds)\b)/i;

type AddonRankInfo = { score: number; seeders: number };
const addonRankMap = new WeakMap<StremioStreamItem, AddonRankInfo>();

function parseSeedersFallback(text: string): number {
  const m = SEEDERS_FALLBACK_RE.exec(text);
  const raw = m ? Number(m[1] || m[2] || m[3] || 0) : 0;
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function getAddonRank(it: StremioStreamItem): AddonRankInfo {
  const hit = addonRankMap.get(it);
  if (hit) return hit;
  const seeders = Number((it as StremioStreamItem & { seeders?: number }).seeders ?? 0) || parseSeedersFallback(`${it.label} ${it.filename ?? ''}`);
  const score = scoreStreamForProfile(
    { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: it.qualityHeight, source: it.addonHost, meta: it.meta },
    { enabled: true }
  );
  return { score, seeders };
}

function setAddonRank(it: StremioStreamItem, score: number, seeders: number): StremioStreamItem {
  addonRankMap.set(it, { score: Number.isFinite(score) ? score : 0, seeders: Number.isFinite(seeders) && seeders > 0 ? seeders : 0 });
  return it;
}

function cloneAddonItem(it: StremioStreamItem): StremioStreamItem {
  const copy = { ...it };
  const rank = addonRankMap.get(it);
  if (rank) addonRankMap.set(copy, rank);
  return copy;
}

function compareAddonItems(a: StremioStreamItem, b: StremioStreamItem): number {
  if (b.qualityHeight !== a.qualityHeight) return b.qualityHeight - a.qualityHeight;
  const ac = a.meta?.cached ? 1 : 0;
  const bc = b.meta?.cached ? 1 : 0;
  if (bc !== ac) return bc - ac;
  const ar = getAddonRank(a);
  const br = getAddonRank(b);
  if (br.score !== ar.score) return br.score - ar.score;
  return br.seeders - ar.seeders;
}

function enrichAddonHeight(item: StremioStreamItem, extraText = ''): StremioStreamItem {
  if (item.qualityHeight > 0) return item;
  const inferred = inferHeightFromTextLoose(`${item.label} ${item.filename ?? ''} ${extraText} ${item.url}`);
  if (inferred <= 0) return item;
  return { ...item, qualityHeight: inferred, qualityLabel: formatQualityLabel(inferred) };
}

function isTinyAddonSample(sizeBytes: number | null | undefined, mediaType?: 'movie' | 'series'): boolean {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return false;
  const minBytes = mediaType === 'movie' ? MIN_MOVIE_ADDON_BYTES : MIN_SERIES_ADDON_BYTES;
  return sizeBytes < minBytes;
}

/** Parse Stremio stream list using native Rust metadata parser when loaded, falling back to @easyplay/core JS. */
export function parseStremioStreamListFast(
  raw: unknown,
  addonHost: string,
  opts?: { includeInfoHash?: boolean; titleHint?: string; mediaType?: 'movie' | 'series' }
): StremioStreamItem[] {
  if (opts?.includeInfoHash) {
    return parseStremioStreamList(raw, addonHost, { includeInfoHash: true, titleHint: opts.titleHint })
      .filter((it) => !isTinyAddonSample(it.meta?.sizeBytes, opts?.mediaType))
      .map((rawIt) => {
        const it = enrichAddonHeight(rawIt);
        const seeders = parseSeedersFallback(`${it.label} ${it.filename ?? ''}`);
        const score = scoreStreamForProfile(
          { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: it.qualityHeight, source: it.addonHost, meta: it.meta },
          { enabled: true }
        );
        return setAddonRank(it, score, seeders);
      })
      .sort(compareAddonItems);
  }
  if (!raw || typeof raw !== 'object') return [];
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return [];
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  const titleHint = opts?.titleHint;
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const desc = typeof item.title === 'string' ? item.title.trim() : typeof item.description === 'string' ? item.description.trim() : '';
    const bh = item.behaviorHints as { filename?: unknown; proxyHeaders?: { request?: unknown } } | undefined;
    const filename = typeof bh?.filename === 'string' ? bh.filename.trim() : '';
    if (
      isTrailerOrPromoUrl(url, titleHint) ||
      isTrailerOrPromoLabel(name, titleHint) ||
      isTrailerOrPromoLabel(desc, titleHint) ||
      (filename && isTrailerOrPromoLabel(filename, titleHint))
    ) {
      continue;
    }
    seen.add(url);
    const label = [name, desc.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;

    const nm = parseStreamMetaNative(name, filename ? `${desc} ${filename}` : desc, url);
    if (!nm) {
      return parseStremioStreamList(raw, addonHost, { titleHint })
        .filter((it) => !isTinyAddonSample(it.meta?.sizeBytes, opts?.mediaType))
        .map((rawIt) => {
          const it = enrichAddonHeight(rawIt);
          const seeders = parseSeedersFallback(`${it.label} ${it.filename ?? ''}`);
          const score = scoreStreamForProfile(
            { url: it.url, label: it.label, quality: it.qualityLabel, qualityHeight: it.qualityHeight, source: it.addonHost, meta: it.meta },
            { enabled: true }
          );
          return setAddonRank(it, score, seeders);
        })
        .sort(compareAddonItems);
    }
    if (isTinyAddonSample(nm.sizeBytes, opts?.mediaType)) continue;

    const qualityHeight = nm.height || inferHeightFromTextLoose(`${name} ${desc} ${filename} ${url}`) || 0;
    const qualityLabel = formatQualityLabel(qualityHeight);

    const reqHdrs = bh?.proxyHeaders?.request;
    let headers: Record<string, string> | undefined;
    if (reqHdrs && typeof reqHdrs === 'object' && !Array.isArray(reqHdrs)) {
      const cleanHdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(reqHdrs as Record<string, unknown>)) {
        const key = k.trim().toLowerCase();
        if (!key || !HEADER_KEY_RE.test(key) || FORBIDDEN_ADDON_HEADERS.has(key) || typeof v !== 'string') continue;
        const val = v.trim();
        if (val && !HEADER_BAD_VAL_RE.test(val)) cleanHdrs[key] = val;
      }
      if (Object.keys(cleanHdrs).length) headers = cleanHdrs;
    }

    let subtitles: SiteSubtitle[] | undefined;
    if (Array.isArray(item.subtitles)) {
      const subs: SiteSubtitle[] = [];
      for (const s of item.subtitles) {
        if (!s || typeof s !== 'object') continue;
        const sr = s as { url?: unknown; lang?: unknown };
        const subUrl = typeof sr.url === 'string' ? sr.url.trim() : '';
        if (!/^https?:\/\//i.test(subUrl)) continue;
        const subLang = typeof sr.lang === 'string' && sr.lang.trim() ? sr.lang.trim() : undefined;
        subs.push({ url: subUrl, label: subLang ?? 'Sub', ...(subLang ? { lang: subLang } : {}) });
      }
      if (subs.length) subtitles = subs.slice(0, 20);
    }

    const detected = detectStreamType(url);
    const built: StremioStreamItem = {
      url,
      type: detected === 'unknown' ? 'hls' : detected,
      label,
      addonHost,
      qualityHeight,
      qualityLabel,
      headers,
      subtitles,
      meta: coerceNativeStreamMeta(nm)
    };
    const seeders = typeof nm.seeders === 'number' && nm.seeders > 0 ? nm.seeders : parseSeedersFallback(`${name} ${desc} ${filename}`);
    out.push(setAddonRank(built, nm.score || 0, seeders));
  }
  return out
    .sort(compareAddonItems)
    .slice(0, 24);
}

export function normalizeStreamAddonUrl(url: string): string {
  const rewritten = url.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://');
  try {
    const u = new URL(rewritten);
    const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
    return `${u.origin}${cleanPath}${u.search}`;
  } catch {
    return rewritten.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
  }
}

export function buildStreamAddonUrl(root: string, suffixPath: string): string {
  try {
    const u = new URL(root);
    const basePath = u.pathname.replace(/\/+$/, '');
    const cleanSuffix = suffixPath.startsWith('/') ? suffixPath : `/${suffixPath}`;
    return `${u.origin}${basePath}${cleanSuffix}${u.search}`;
  } catch {
    return `${root}${suffixPath}`;
  }
}

export interface NativeBatchStreamRow {
  url?: string;
  title?: string;
  name?: string;
  quality?: string;
  qualityRank?: number;
  codec?: string | null;
  hdr?: string | null;
  audio?: string | null;
  channels?: string | null;
  sizeBytes?: number | null;
  seeders?: number | null;
  source?: string | null;
  language?: string | null;
  isCached?: boolean;
  headers?: Record<string, string>;
  subtitles?: Array<{ url?: string; label?: string; lang?: string }>;
}

/** Convert Op #28 parseStremioStreamsBatchNative rows into StremioStreamItem entries. */
export function mapNativeStremioBatchRows(
  parsed: NativeBatchStreamRow[],
  addonHost: string,
  opts?: { titleHint?: string; mediaType?: 'movie' | 'series' }
): StremioStreamItem[] {
  const titleHint = opts?.titleHint;
  return parsed
    .filter((row) => {
      if (typeof row?.url !== 'string' || !/^https?:\/\//i.test(row.url)) return false;
      if (isTrailerOrPromoUrl(row.url, titleHint)) return false;
      if (isTrailerOrPromoLabel(row.name ?? '', titleHint) || isTrailerOrPromoLabel(row.title ?? '', titleHint)) return false;
      if (isTinyAddonSample(row.sizeBytes, opts?.mediaType)) return false;
      return true;
    })
    .map((row): StremioStreamItem => {
      const url = row.url!;
      const detected = detectStreamType(url);
      const name = (row.name ?? '').trim();
      const title = (row.title ?? '').trim();
      const label = [name, title.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;
      const rawHeight = Number(row.qualityRank ?? 0) || 0;
      const qualityHeight = rawHeight || inferHeightFromTextLoose(`${name} ${title} ${url}`) || 0;
      const qualityLabel = rawHeight > 0 ? (row.quality || formatQualityLabel(qualityHeight)) : formatQualityLabel(qualityHeight);
      const tags: StreamMetaTags = {};
      if (row.hdr === 'DV' || row.hdr === 'HDR10+' || row.hdr === 'HDR') tags.hdr = row.hdr;
      if (row.codec === 'HEVC' || row.codec === 'AV1' || row.codec === 'AVC') tags.codec = row.codec;
      if (
        row.audio === 'Atmos' || row.audio === 'TrueHD' || row.audio === 'DTS-HD' ||
        row.audio === 'DTS' || row.audio === 'EAC3' || row.audio === 'AC3' || row.audio === 'AAC'
      ) tags.audio = row.audio;
      if (row.channels === '7.1' || row.channels === '5.1' || row.channels === '2.0') {
        tags.channels = row.channels;
      }
      if (
        row.source === 'REMUX' || row.source === 'BluRay' || row.source === 'WEB-DL' ||
        row.source === 'WEBRip' || row.source === 'HDTV'
      ) tags.source = row.source;
      if (typeof row.sizeBytes === 'number' && row.sizeBytes > 0) {
        tags.sizeBytes = row.sizeBytes;
        tags.sizeLabel = formatSizeLabel(row.sizeBytes);
      }
      if (row.isCached) tags.cached = true;
      if (row.language) {
        const langs = row.language.split(',').map((s) => s.trim()).filter(Boolean);
        if (langs.length) tags.languages = langs;
      }
      const headers = row.headers && Object.keys(row.headers).length ? row.headers : undefined;
      let subtitles: SiteSubtitle[] | undefined;
      if (Array.isArray(row.subtitles)) {
        const subs: SiteSubtitle[] = [];
        for (const s of row.subtitles) {
          if (!s || typeof s.url !== 'string') continue;
          const subUrl = s.url.trim();
          if (!/^https?:\/\//i.test(subUrl)) continue;
          const subLang = typeof s.lang === 'string' && s.lang.trim() ? s.lang.trim() : undefined;
          const label = (typeof s.label === 'string' && s.label.trim() ? s.label.trim() : subLang) ?? 'Sub';
          subs.push({ url: subUrl, label, ...(subLang ? { lang: subLang } : {}) });
          if (subs.length >= 20) break;
        }
        if (subs.length) subtitles = subs;
      }
      const seeders = typeof row.seeders === 'number' && Number.isFinite(row.seeders) && row.seeders > 0
        ? Math.floor(row.seeders)
        : 0;
      const built: StremioStreamItem & { seeders?: number } = {
        url,
        type: detected === 'unknown' ? 'hls' : detected,
        label,
        addonHost,
        qualityHeight,
        qualityLabel,
        headers,
        subtitles,
        meta: tags,
        ...(seeders > 0 ? { seeders } : {})
      };
      const metaScore = scoreStreamForProfile(
        { url, label, quality: qualityLabel, qualityHeight, source: addonHost, meta: tags },
        { enabled: true }
      );
      return setAddonRank(built, metaScore, seeders);
    });
}

/** Single-shot batch JSON + metadata parser using Rust parseStremioStreamsBatchNative when available. */
export function parseStremioStreamJsonFast(
  rawJson: string,
  addonHost: string,
  limit = 24,
  opts?: { includeInfoHash?: boolean; titleHint?: string; mediaType?: 'movie' | 'series' }
): StremioStreamItem[] {
  const includeInfoHash = Boolean(opts?.includeInfoHash);
  const needsInfoHashPath = includeInfoHash && (rawJson.includes('"infoHash"') || rawJson.includes('magnet:'));
  if (!needsInfoHashPath) {
    const outJson = parseStremioStreamsBatchNative(rawJson, addonHost, limit, opts?.titleHint);
    if (typeof outJson === 'string' && outJson.length > 0) {
      try {
        const parsed = JSON.parse(outJson) as NativeBatchStreamRow[];
        if (Array.isArray(parsed)) return mapNativeStremioBatchRows(parsed, addonHost, opts);
      } catch { /* fall back to JS */ }
    }
  }
  return parseStremioStreamListFast(JSON.parse(rawJson), addonHost, {
    includeInfoHash,
    titleHint: opts?.titleHint,
    mediaType: opts?.mediaType
  });
}

export interface StreamAddonQuery {
  imdb?: string;
  tmdb?: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  titleHint?: string;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowLoopback?: boolean;
  includeInfoHash?: boolean;
  forceFresh?: boolean;
  /** Optional streaming callback invoked as soon as each individual addon responds with fresh items. */
  onItems?: (items: StremioStreamItem[]) => void;
}

const ADDON_CACHE_TTL_MS = 300_000;
const ADDON_CACHE_MAX = 256;
const addonStreamCache = new Map<string, { at: number; items: StremioStreamItem[] }>();
const addonStreamInflight = new Map<string, Promise<StremioStreamItem[]>>();

export async function queryStreamAddon(baseUrl: string, opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const root = normalizeStreamAddonUrl(baseUrl);
  const baseId = opts.imdb?.startsWith('tt') ? opts.imdb : opts.tmdb ? `tmdb:${opts.tmdb}` : '';
  if (!/^https?:\/\//i.test(root) || !baseId) return [];
  const allowLoopback = Boolean(opts.allowLoopback);
  const type = opts.type === 'series' ? 'series' : 'movie';
  const hasSeason = typeof opts.season === 'number' && Number.isFinite(opts.season) && opts.season >= 0;
  const hasEpisode = typeof opts.episode === 'number' && Number.isFinite(opts.episode) && opts.episode >= 0;
  const id = type === 'series' && hasSeason && hasEpisode ? `${baseId}:${opts.season}:${opts.episode}` : baseId;
  const cacheKey = `${root}\0${type}\0${id}\0${opts.includeInfoHash ? '1' : '0'}`;
  if (!opts.forceFresh) {
    const hit = addonStreamCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ADDON_CACHE_TTL_MS) {
      return hit.items.map(cloneAddonItem);
    }
    const pending = addonStreamInflight.get(cacheKey);
    if (pending) {
      return pending.then((items) => items.map(cloneAddonItem));
    }
  }
  const job = (async (): Promise<StremioStreamItem[]> => {
    try {
      assertSafeUrl(root, { allowLoopback });
      const res = await fetchBuffer(buildStreamAddonUrl(root, `/stream/${type}/${encodeURIComponent(id)}.json`), {
        headers: { accept: 'application/json', 'user-agent': STREAM_ADDON_UA },
        dispatcher: opts.dispatcher,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? 3500,
        allowLoopback
      }, 2 * 1024 * 1024);
      if (res.status >= 400 || !res.body.length) return [];
      const parsed = parseStremioStreamJsonFast(res.body.toString('utf8'), hostOf(root, 'addon'), opts.includeInfoHash ? 48 : 32, {
        includeInfoHash: opts.includeInfoHash,
        titleHint: opts.titleHint,
        mediaType: type
      });
      if (parsed.length > 0) {
        if (addonStreamCache.size >= ADDON_CACHE_MAX) {
          const oldest = addonStreamCache.keys().next().value;
          if (oldest !== undefined) addonStreamCache.delete(oldest);
        }
        addonStreamCache.set(cacheKey, { at: Date.now(), items: parsed });
      }
      return parsed;
    } catch {
      return [];
    }
  })().finally(() => {
    if (addonStreamInflight.get(cacheKey) === job) addonStreamInflight.delete(cacheKey);
  });
  if (!opts.forceFresh) addonStreamInflight.set(cacheKey, job);
  return job.then((items) => items.map(cloneAddonItem));
}

export async function queryStreamAddons(addonUrls: string[], opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const unique = [...new Set(addonUrls.map(normalizeStreamAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 24);
  if (!unique.length) return [];
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  const concurrency = Math.min(12, unique.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < unique.length) {
      if (opts.signal?.aborted) return;
      const u = unique[cursor++];
      const list = await queryStreamAddon(u, opts);
      if (!list.length) continue;
      const fresh: StremioStreamItem[] = [];
      for (const item of list) {
        const key = item.infoHash ? `ih:${item.infoHash}:${item.fileIdx ?? ''}` : item.url;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
        fresh.push(item);
      }
      if (fresh.length) {
        fresh.sort(compareAddonItems);
        try {
          opts.onItems?.(fresh);
        } catch {
          /* callback errors must not abort sibling addons */
        }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out.sort(compareAddonItems).slice(0, opts.includeInfoHash ? 36 : 24);
}

export async function probeStreamAddonManifest(
  url: string,
  dispatcher?: Dispatcher,
  opts?: { allowLoopback?: boolean }
): Promise<{ ok: boolean; name?: string; root?: string; hasStream?: boolean; error?: string }> {
  const root = normalizeStreamAddonUrl(url);
  if (!/^https?:\/\//i.test(root)) return { ok: false, error: 'Addon URL must start with http:// or https://' };
  const allowLoopback = Boolean(opts?.allowLoopback);
  try {
    assertSafeUrl(root, { allowLoopback });
    const res = await fetchBuffer(buildStreamAddonUrl(root, '/manifest.json'), {
      headers: { accept: 'application/json', 'user-agent': STREAM_ADDON_UA },
      dispatcher,
      timeoutMs: 8000,
      allowLoopback
    });
    if (res.status >= 400) return { ok: false, error: `Addon answered HTTP ${res.status}` };
    const manifest = JSON.parse(res.body.toString('utf8')) as { name?: unknown; resources?: unknown };
    const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
    const hasStream = resources.some(
      (r) => r === 'stream' || Boolean(r && typeof r === 'object' && (r as { name?: unknown }).name === 'stream')
    );
    return {
      ok: true,
      name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : hostOf(root, 'addon'),
      root,
      hasStream
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
