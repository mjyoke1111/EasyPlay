import {
  APP_VERSION,
  detectStreamType,
  hostOf,
  parseStremioStreamList,
  type SiteSubtitle,
  type StreamMetaTags,
  type StremioStreamItem
} from '@easyplay/core';
import * as nativeMod from './native';
import { getNativeAddon, type NativeStreamMeta } from './native';
import { fetchBuffer, type Dispatcher } from './util';
import { assertSafeUrl } from './ssrf';

type ExtendedNativeMod = typeof nativeMod & {
  parseStremioStreamsBatchNative?: (streamsJson: string, addonHost: string, limit?: number) => string | null;
};

type ExtendedNativeAddon = NonNullable<ReturnType<typeof getNativeAddon>> & {
  parseStremioStreamsBatchNative?: (streamsJson: string, addonHost: string, limit?: number) => string | null;
};

const STREAM_ADDON_UA = `EasyPlay/${APP_VERSION}`;

const HEADER_KEY_RE = /^[a-z0-9-]+$/i;
const HEADER_BAD_VAL_RE = /[\r\n]/;
const FORBIDDEN_ADDON_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade']);

function formatSizeLabel(bytes?: number): string | undefined {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb % 1 === 0 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function nativeMetaToTags(n: NativeStreamMeta): StreamMetaTags {
  const tags: StreamMetaTags = {};
  if (n.hdr === 'DV' || n.hdr === 'HDR10+' || n.hdr === 'HDR') tags.hdr = n.hdr;
  if (n.codec === 'HEVC' || n.codec === 'AV1' || n.codec === 'AVC') tags.codec = n.codec;
  if (
    n.audio === 'Atmos' || n.audio === 'TrueHD' || n.audio === 'DTS-HD' ||
    n.audio === 'DTS' || n.audio === 'EAC3' || n.audio === 'AC3' || n.audio === 'AAC'
  ) {
    tags.audio = n.audio;
  }
  if (
    n.source === 'REMUX' || n.source === 'BluRay' || n.source === 'WEB-DL' ||
    n.source === 'WEBRip' || n.source === 'HDTV'
  ) {
    tags.source = n.source;
  }
  if (n.sizeBytes && n.sizeBytes > 0) {
    tags.sizeBytes = n.sizeBytes;
    tags.sizeLabel = formatSizeLabel(n.sizeBytes);
  }
  if (n.cached) tags.cached = true;
  if (Array.isArray(n.languages) && n.languages.length) tags.languages = n.languages.slice(0, 4);
  return tags;
}

/** Parse Stremio stream list using native Rust metadata parser when loaded, falling back to @easyplay/core JS. */
export function parseStremioStreamListFast(
  raw: unknown,
  addonHost: string,
  opts?: { includeInfoHash?: boolean }
): StremioStreamItem[] {
  if (opts?.includeInfoHash) {
    return parseStremioStreamList(raw, addonHost, { includeInfoHash: true });
  }
  const nativeMeta = getNativeAddon()?.parseStreamMetaNative;
  if (!nativeMeta) return parseStremioStreamList(raw, addonHost);
  if (!raw || typeof raw !== 'object') return [];
  const streams = (raw as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) return [];
  const out: Array<StremioStreamItem & { _score: number }> = [];
  const seen = new Set<string>();
  for (const entry of streams) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const desc = typeof item.title === 'string' ? item.title.trim() : typeof item.description === 'string' ? item.description.trim() : '';
    const label = [name, desc.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;

    let nm: NativeStreamMeta | null = null;
    try { nm = nativeMeta(name, desc, url); } catch { /* fall back */ }
    if (!nm) return parseStremioStreamList(raw, addonHost);

    const qualityHeight = nm.height || 0;
    const qualityLabel = qualityHeight >= 2160 ? '4K' : qualityHeight > 0 ? `${qualityHeight}p` : 'Auto';

    const reqHdrs = (item.behaviorHints as { proxyHeaders?: { request?: unknown } } | undefined)?.proxyHeaders?.request;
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
    out.push({
      url,
      type: detected === 'unknown' ? 'hls' : detected,
      label,
      addonHost,
      qualityHeight,
      qualityLabel,
      headers,
      subtitles,
      meta: nativeMetaToTags(nm),
      _score: nm.score || 0
    });
  }
  return out
    .sort((a, b) => (b.qualityHeight !== a.qualityHeight ? b.qualityHeight - a.qualityHeight : b._score - a._score))
    .slice(0, 24)
    .map(({ _score: _s, ...rest }) => rest);
}

export function normalizeStreamAddonUrl(url: string): string {
  return url.trim().replace(/^(?:stremio|nuvio):\/\//i, 'https://').replace(/\/+$/, '').replace(/\/manifest\.json$/i, '');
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
  sizeBytes?: number | null;
  source?: string | null;
  language?: string | null;
  isCached?: boolean;
  headers?: Record<string, string>;
}

/** Convert Op #28 parseStremioStreamsBatchNative rows into StremioStreamItem entries. */
export function mapNativeStremioBatchRows(parsed: NativeBatchStreamRow[], addonHost: string): StremioStreamItem[] {
  return parsed
    .filter((row) => typeof row?.url === 'string' && /^https?:\/\//i.test(row.url))
    .map((row): StremioStreamItem => {
      const url = row.url!;
      const detected = detectStreamType(url);
      const name = (row.name ?? '').trim();
      const title = (row.title ?? '').trim();
      const label = [name, title.split('\n')[0]].filter(Boolean).join(' · ').slice(0, 96) || addonHost;
      const qualityHeight = Number(row.qualityRank ?? 0) || 0;
      const qualityLabel = row.quality || (qualityHeight >= 2160 ? '4K' : qualityHeight > 0 ? `${qualityHeight}p` : 'Auto');
      const tags: StreamMetaTags = {};
      if (row.hdr === 'DV' || row.hdr === 'HDR10+' || row.hdr === 'HDR') tags.hdr = row.hdr;
      if (row.codec === 'HEVC' || row.codec === 'AV1' || row.codec === 'AVC') tags.codec = row.codec;
      if (
        row.audio === 'Atmos' || row.audio === 'TrueHD' || row.audio === 'DTS-HD' ||
        row.audio === 'DTS' || row.audio === 'EAC3' || row.audio === 'AC3' || row.audio === 'AAC'
      ) tags.audio = row.audio;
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
      return {
        url,
        type: detected === 'unknown' ? 'hls' : detected,
        label,
        addonHost,
        qualityHeight,
        qualityLabel,
        headers,
        meta: tags
      };
    });
}

/** Single-shot batch JSON + metadata parser using Rust parseStremioStreamsBatchNative when available. */
export function parseStremioStreamJsonFast(
  rawJson: string,
  addonHost: string,
  limit = 24,
  opts?: { includeInfoHash?: boolean }
): StremioStreamItem[] {
  const includeInfoHash = Boolean(opts?.includeInfoHash);
  const needsInfoHashPath = includeInfoHash && (rawJson.includes('"infoHash"') || rawJson.includes('magnet:'));
  const modFn = (nativeMod as ExtendedNativeMod).parseStremioStreamsBatchNative;
  const addonFn = (getNativeAddon() as ExtendedNativeAddon | null)?.parseStremioStreamsBatchNative;
  const batchFn = typeof modFn === 'function' ? modFn : typeof addonFn === 'function' ? addonFn : null;
  if (batchFn && !needsInfoHashPath && !rawJson.includes('"subtitles"')) {
    try {
      const outJson = batchFn(rawJson, addonHost, limit);
      if (typeof outJson === 'string' && outJson.length > 0) {
        const parsed = JSON.parse(outJson) as NativeBatchStreamRow[];
        if (Array.isArray(parsed)) {
          return mapNativeStremioBatchRows(parsed, addonHost);
        }
      }
    } catch { /* fall back to JS */ }
  }
  return parseStremioStreamListFast(JSON.parse(rawJson), addonHost, { includeInfoHash });
}

export interface StreamAddonQuery {
  imdb?: string;
  tmdb?: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowLoopback?: boolean;
  includeInfoHash?: boolean;
  forceFresh?: boolean;
  /** Optional streaming callback invoked as soon as each individual addon responds with fresh items. */
  onItems?: (items: StremioStreamItem[]) => void;
}

const ADDON_CACHE_TTL_MS = 120_000;
const ADDON_CACHE_MAX = 128;
const addonStreamCache = new Map<string, { at: number; items: StremioStreamItem[] }>();
const addonStreamInflight = new Map<string, Promise<StremioStreamItem[]>>();

export async function queryStreamAddon(baseUrl: string, opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const root = normalizeStreamAddonUrl(baseUrl);
  const baseId = opts.imdb?.startsWith('tt') ? opts.imdb : opts.tmdb ? `tmdb:${opts.tmdb}` : '';
  if (!/^https?:\/\//i.test(root) || !baseId) return [];
  const allowLoopback = Boolean(opts.allowLoopback);
  const type = opts.type === 'series' ? 'series' : 'movie';
  const id = type === 'series' && opts.season && opts.episode ? `${baseId}:${opts.season}:${opts.episode}` : baseId;
  const cacheKey = `${root}\0${type}\0${id}\0${opts.includeInfoHash ? '1' : '0'}`;
  if (!opts.forceFresh) {
    const hit = addonStreamCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ADDON_CACHE_TTL_MS) {
      return hit.items.map((it) => ({ ...it }));
    }
    const pending = addonStreamInflight.get(cacheKey);
    if (pending) {
      return pending.then((items) => items.map((it) => ({ ...it })));
    }
  }
  const job = (async (): Promise<StremioStreamItem[]> => {
    try {
      assertSafeUrl(root, { allowLoopback });
      const res = await fetchBuffer(`${root}/stream/${type}/${encodeURIComponent(id)}.json`, {
        headers: { accept: 'application/json', 'user-agent': STREAM_ADDON_UA },
        dispatcher: opts.dispatcher,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? 3500,
        allowLoopback
      }, 2 * 1024 * 1024);
      if (res.status >= 400 || !res.body.length) return [];
      const parsed = parseStremioStreamJsonFast(res.body.toString('utf8'), hostOf(root, 'addon'), opts.includeInfoHash ? 32 : 24, {
        includeInfoHash: opts.includeInfoHash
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
  return job.then((items) => items.map((it) => ({ ...it })));
}

export async function queryStreamAddons(addonUrls: string[], opts: StreamAddonQuery): Promise<StremioStreamItem[]> {
  const unique = [...new Set(addonUrls.map(normalizeStreamAddonUrl).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 24);
  if (!unique.length) return [];
  const out: StremioStreamItem[] = [];
  const seen = new Set<string>();
  const concurrency = Math.min(8, unique.length);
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
        fresh.sort((a, b) => b.qualityHeight - a.qualityHeight);
        try {
          opts.onItems?.(fresh);
        } catch {
          /* callback errors must not abort sibling addons */
        }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out.sort((a, b) => b.qualityHeight - a.qualityHeight).slice(0, opts.includeInfoHash ? 36 : 24);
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
    const res = await fetchBuffer(`${root}/manifest.json`, {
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
