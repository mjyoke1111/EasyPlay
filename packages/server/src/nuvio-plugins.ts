import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  APP_VERSION,
  formatQualityLabel,
  hostOf,
  inferHeightFromTextLoose,
  isTrailerOrPromoLabel,
  isTrailerOrPromoUrl,
  parseStremioStreamList,
  scoreStreamForProfile,
  type NuvioPluginConfig,
  type NuvioScraperEntry,
  type StremioStreamItem
} from '@easyplay/core';
import { fetchBuffer, type Dispatcher } from './util';
import { assertSafeUrl, isBlockedUrlTarget, Semaphore } from './ssrf';

const NUVIO_UA = `EasyPlay/${APP_VERSION}`;
const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_SUBREQUESTS_PER_SCRAPER = 12;
const SCRIPT_CACHE_TTL_MS = 30 * 60_000;
const SCRIPT_CACHE_MAX = 64;
const QUERY_CACHE_TTL_MS = 5 * 60_000;
const QUERY_CACHE_MAX = 256;
const MAX_ACTIVE_SCRAPERS = 16;

function compareNuvioItems(a: StremioStreamItem, b: StremioStreamItem): number {
  if (b.qualityHeight !== a.qualityHeight) return b.qualityHeight - a.qualityHeight;
  const ac = a.meta?.cached ? 1 : 0;
  const bc = b.meta?.cached ? 1 : 0;
  if (bc !== ac) return bc - ac;
  const as = scoreStreamForProfile(
    { url: a.url, label: a.label, quality: a.qualityLabel, qualityHeight: a.qualityHeight, source: a.addonHost, meta: a.meta },
    { enabled: true }
  );
  const bs = scoreStreamForProfile(
    { url: b.url, label: b.label, quality: b.qualityLabel, qualityHeight: b.qualityHeight, source: b.addonHost, meta: b.meta },
    { enabled: true }
  );
  return bs - as;
}

const GITHUB_BLOB_RE = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/blob\/([^/\s]+)\/(.+)$/i;
const GITHUB_REPO_RE = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i;

export interface NuvioPluginProbeResult {
  ok: boolean;
  kind?: 'repo' | 'script';
  name?: string;
  url?: string;
  scrapers?: NuvioScraperEntry[];
  error?: string;
}

export interface NuvioPluginQueryOptions {
  tmdb?: string;
  imdb?: string;
  mediaType: 'movie' | 'series';
  season?: number;
  episode?: number;
  titleHint?: string;
  allowLoopback?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onItems?: (items: StremioStreamItem[]) => void;
}

/** Normalize `nuvio://`, `stremio://`, and GitHub `/blob/` links to direct raw HTTP(S) URLs. */
export function normalizeNuvioPluginUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/^(?:nuvio|stremio):\/\//i, 'https://');
  const blob = GITHUB_BLOB_RE.exec(trimmed);
  if (blob) {
    return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`;
  }
  return trimmed;
}

function resolveRelativeUrl(baseUrl: string, rel: string): string {
  try {
    return new URL(rel, baseUrl).toString();
  } catch {
    return '';
  }
}

function slugId(raw: string, fallback: string): string {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return s || fallback;
}

function parseNuvioManifestScrapers(
  manifest: Record<string, unknown>,
  manifestUrl: string
): NuvioScraperEntry[] {
  const list = Array.isArray(manifest.scrapers)
    ? manifest.scrapers
    : Array.isArray(manifest.providers)
      ? manifest.providers
      : [];
  const out: NuvioScraperEntry[] = [];
  const seen = new Set<string>();
  for (let idx = 0; idx < list.length; idx++) {
    const raw = list[idx];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const rawHref =
      (typeof item.url === 'string' && item.url.trim()) ||
      (typeof item.filename === 'string' && item.filename.trim()) ||
      (typeof item.file === 'string' && item.file.trim()) ||
      (typeof item.script === 'string' && item.script.trim()) ||
      '';
    if (!rawHref) continue;
    const resolved = normalizeNuvioPluginUrl(resolveRelativeUrl(manifestUrl, rawHref));
    if (!/^https?:\/\//i.test(resolved) || seen.has(resolved)) continue;
    seen.add(resolved);
    const id = slugId(String(item.id ?? item.name ?? ''), `scraper-${idx + 1}`);
    const name = String(item.name ?? item.id ?? `Scraper ${idx + 1}`).trim().slice(0, 80);
    const supportedTypes = Array.isArray(item.supportedTypes)
      ? item.supportedTypes.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 6)
      : Array.isArray(item.types)
        ? item.types.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 6)
        : ['movie', 'tv'];
    out.push({
      id,
      name,
      url: resolved,
      enabled: item.enabled !== false,
      supportedTypes,
      ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim().slice(0, 160) } : {}),
      ...(typeof item.logo === 'string' && /^https?:\/\//i.test(item.logo.trim()) ? { logo: item.logo.trim() } : {}),
      ...(typeof item.version === 'string' && item.version.trim() ? { version: item.version.trim().slice(0, 24) } : {})
    });
    if (out.length >= 32) break;
  }
  return out;
}

/** Check whether a JSON object looks like a Nuvio JS scraper repository manifest (`scrapers[]` or `providers[]`). */
export function isNuvioPluginManifestObject(obj: Record<string, unknown>): boolean {
  const arr = Array.isArray(obj.scrapers) ? obj.scrapers : Array.isArray(obj.providers) ? obj.providers : null;
  if (!arr || !arr.length) return false;
  return arr.some((x) => {
    if (!x || typeof x !== 'object') return false;
    const r = x as Record<string, unknown>;
    return typeof r.filename === 'string' || typeof r.url === 'string' || typeof r.file === 'string' || typeof r.script === 'string';
  });
}

function scraperSupportsMediaType(scraper: NuvioScraperEntry, mediaType: 'movie' | 'series'): boolean {
  const types = scraper.supportedTypes;
  if (!Array.isArray(types) || !types.length) return true;
  if (mediaType === 'movie') return types.includes('movie') || types.includes('movies') || types.includes('all');
  return types.includes('tv') || types.includes('series') || types.includes('show') || types.includes('anime') || types.includes('all');
}

function preferredTypeArg(scraper: NuvioScraperEntry, mediaType: 'movie' | 'series'): string {
  if (mediaType === 'movie') return 'movie';
  const types = scraper.supportedTypes ?? [];
  if (types.includes('series') && !types.includes('tv')) return 'series';
  return 'tv';
}

export class NuvioPluginService {
  private scriptCache = new Map<string, { code: string; at: number }>();
  private queryCache = new Map<string, { at: number; items: StremioStreamItem[] }>();
  private queryInflight = new Map<string, Promise<StremioStreamItem[]>>();
  private readonly defaultTimeoutMs: number;
  private readonly dispatcher?: Dispatcher;

  constructor(opts?: { timeoutMs?: number; dispatcher?: Dispatcher }) {
    this.defaultTimeoutMs = Math.max(800, Math.min(opts?.timeoutMs ?? 5500, 12_000));
    this.dispatcher = opts?.dispatcher;
  }

  clearCache(): void {
    this.scriptCache.clear();
    this.queryCache.clear();
  }

  /** Probe a Nuvio plugin repo (`manifest.json`, `providers.json`, GitHub repo URL) or single `.js` scraper URL. */
  async probePluginUrl(
    rawUrl: string,
    opts?: { allowLoopback?: boolean }
  ): Promise<NuvioPluginProbeResult> {
    const normalized = normalizeNuvioPluginUrl(rawUrl);
    if (!/^https?:\/\//i.test(normalized)) {
      return { ok: false, error: 'Plugin URL must start with http://, https://, or nuvio://' };
    }
    const allowLoopback = Boolean(opts?.allowLoopback);

    // GitHub repo shorthand (https://github.com/user/repo) -> try manifest.json / providers.json on main & master
    const ghRepo = GITHUB_REPO_RE.exec(normalized);
    if (ghRepo) {
      const [, owner, repo] = ghRepo;
      const candidates = [
        `https://raw.githubusercontent.com/${owner}/${repo}/main/manifest.json`,
        `https://raw.githubusercontent.com/${owner}/${repo}/master/manifest.json`,
        `https://raw.githubusercontent.com/${owner}/${repo}/main/providers.json`,
        `https://raw.githubusercontent.com/${owner}/${repo}/master/providers.json`
      ];
      const results = await Promise.allSettled(
        candidates.map((cand) => this.probePluginUrl(cand, { allowLoopback }))
      );
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value.ok) return r.value;
      }
      return { ok: false, error: `Could not find manifest.json or providers.json in GitHub repository ${owner}/${repo}` };
    }

    try {
      assertSafeUrl(normalized, { allowLoopback });
      const res = await fetchBuffer(normalized, {
        headers: { accept: 'application/json, application/javascript, text/javascript, text/plain, */*', 'user-agent': NUVIO_UA },
        dispatcher: this.dispatcher,
        timeoutMs: 12_000,
        allowLoopback
      }, MAX_SCRIPT_BYTES);
      if (res.status >= 400 || !res.body.length) {
        return { ok: false, error: `Plugin URL answered HTTP ${res.status}` };
      }
      const text = res.body.toString('utf8').trim();

      // 1. Try JSON manifest (Nuvio scrapers[] / providers[])
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && isNuvioPluginManifestObject(parsed)) {
            const scrapers = parseNuvioManifestScrapers(parsed, normalized);
            if (!scrapers.length) {
              return { ok: false, error: 'Nuvio manifest contains no valid scraper URLs' };
            }
            const name =
              (typeof parsed.name === 'string' && parsed.name.trim()) ||
              hostOf(normalized, 'Nuvio Plugins');
            return { ok: true, kind: 'repo', name: name.slice(0, 80), url: normalized, scrapers };
          }
          return { ok: false, error: 'JSON is not a Nuvio plugin repository (missing scrapers[] or providers[])' };
        } catch {
          return { ok: false, error: 'Plugin manifest is not valid JSON' };
        }
      }

      // 2. Single JavaScript scraper file (.js or text exposing getStreams)
      if (/\.m?js(\?|#|$)/i.test(normalized) || /\bgetStreams\b/.test(text)) {
        if (!/\bgetStreams\b/.test(text)) {
          return { ok: false, error: 'JavaScript file does not define a getStreams() function' };
        }
        const filename = (() => {
          try {
            const p = new URL(normalized).pathname.split('/').pop() || 'scraper.js';
            return p.replace(/\.m?js$/i, '') || 'Nuvio Scraper';
          } catch {
            return 'Nuvio Scraper';
          }
        })();
        const id = slugId(filename, 'nuvio-script');
        const entry: NuvioScraperEntry = {
          id,
          name: filename.slice(0, 80),
          url: normalized,
          enabled: true,
          supportedTypes: ['movie', 'tv']
        };
        return { ok: true, kind: 'script', name: entry.name, url: normalized, scrapers: [entry] };
      }

      return { ok: false, error: 'URL is neither a Nuvio manifest.json nor a getStreams JavaScript scraper' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  private async fetchScriptCode(url: string, allowLoopback: boolean, signal?: AbortSignal): Promise<string | null> {
    const cached = this.scriptCache.get(url);
    if (cached && Date.now() - cached.at < SCRIPT_CACHE_TTL_MS) return cached.code;
    if (isBlockedUrlTarget(url, { allowLoopback })) return null;
    try {
      const res = await fetchBuffer(url, {
        headers: { accept: 'application/javascript, text/javascript, text/plain, */*', 'user-agent': NUVIO_UA },
        dispatcher: this.dispatcher,
        signal,
        timeoutMs: 6000,
        allowLoopback
      }, MAX_SCRIPT_BYTES);
      if (res.status >= 400 || !res.body.length) return null;
      const code = res.body.toString('utf8');
      if (this.scriptCache.size >= SCRIPT_CACHE_MAX) {
        const oldest = this.scriptCache.keys().next().value;
        if (oldest) this.scriptCache.delete(oldest);
      }
      this.scriptCache.set(url, { code, at: Date.now() });
      return code;
    } catch {
      return null;
    }
  }

  /** Execute one Nuvio JS scraper inside an isolated Worker Thread sandbox with SSRF-guarded fetch. */
  async runScraper(
    scraper: NuvioScraperEntry,
    opts: NuvioPluginQueryOptions
  ): Promise<StremioStreamItem[]> {
    const tmdbId = String(opts.tmdb ?? '').trim();
    const idArg = tmdbId || String(opts.imdb ?? '').trim();
    if (!idArg || opts.signal?.aborted) return [];
    const cacheKey = `${scraper.url}\0${opts.mediaType}\0${tmdbId}\0${String(opts.imdb ?? '').trim()}\0${opts.season ?? ''}\0${opts.episode ?? ''}`;
    const cached = this.queryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < QUERY_CACHE_TTL_MS) {
      return cached.items.map((it) => ({ ...it }));
    }
    const inflight = this.queryInflight.get(cacheKey);
    if (inflight) {
      return inflight.then((items) => items.map((it) => ({ ...it })));
    }
    const allowLoopback = Boolean(opts.allowLoopback);
    const job = this.runScraperUncached(scraper, idArg, allowLoopback, opts)
      .then((items) => {
        if (items.length > 0) {
          if (this.queryCache.size >= QUERY_CACHE_MAX) {
            const oldest = this.queryCache.keys().next().value;
            if (oldest !== undefined) this.queryCache.delete(oldest);
          }
          this.queryCache.set(cacheKey, { at: Date.now(), items });
        }
        return items;
      })
      .finally(() => {
        if (this.queryInflight.get(cacheKey) === job) this.queryInflight.delete(cacheKey);
      });
    this.queryInflight.set(cacheKey, job);
    return job.then((items) => items.map((it) => ({ ...it })));
  }

  private async runScraperUncached(
    scraper: NuvioScraperEntry,
    idArg: string,
    allowLoopback: boolean,
    opts: NuvioPluginQueryOptions
  ): Promise<StremioStreamItem[]> {
    const code = await this.fetchScriptCode(scraper.url, allowLoopback, opts.signal);
    if (!code || opts.signal?.aborted) return [];

    const timeoutMs = Math.max(800, Math.min(opts.timeoutMs ?? this.defaultTimeoutMs, 12_000));
    const workerPath = path.join(__dirname, 'nuvio-plugin-worker.js');

    const rawStreams = await new Promise<unknown[]>((resolve) => {
      let settled = false;
      let fetchCount = 0;
      const scraperAc = new AbortController();
      const worker = new Worker(workerPath, {
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
        workerData: {
          code,
          tmdbId: idArg,
          mediaType: preferredTypeArg(scraper, opts.mediaType),
          season: opts.season,
          episode: opts.episode,
          userConfig: {},
          timeoutMs
        }
      });

      const finish = (list: unknown[]): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        scraperAc.abort();
        void worker.terminate().catch(() => undefined);
        resolve(list);
      };

      const onAbort = (): void => finish([]);
      if (opts.signal?.aborted) {
        finish([]);
        return;
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => finish([]), timeoutMs);
      timer.unref?.();

      worker.on('message', (msg: unknown) => {
        if (!msg || typeof msg !== 'object') return;
        const m = msg as Record<string, unknown>;
        if (m.type === 'done') {
          finish(Array.isArray(m.streams) ? m.streams : []);
          return;
        }
        if (m.type === 'error') {
          finish([]);
          return;
        }
        if (m.type === 'fetch' && typeof m.id === 'number') {
          const reqId = m.id;
          const targetUrl = String(m.url ?? '').trim();
          if (fetchCount >= MAX_SUBREQUESTS_PER_SCRAPER) {
            worker.postMessage({ type: 'fetchResult', id: reqId, ok: false, status: 0, statusText: '', url: targetUrl, headers: {}, bodyBase64: '', error: 'Subrequest limit exceeded' });
            return;
          }
          fetchCount += 1;
          void (async () => {
            try {
              assertSafeUrl(targetUrl, { allowLoopback });
              const rawHeaders = m.headers && typeof m.headers === 'object' ? (m.headers as Record<string, unknown>) : {};
              const cleanHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(rawHeaders)) {
                const key = k.trim().toLowerCase();
                if (!key || key === 'host' || key === 'content-length' || key === 'connection' || typeof v !== 'string') continue;
                if (!/[\r\n\0]/.test(v)) cleanHeaders[key] = v;
              }
              if (!cleanHeaders['user-agent']) cleanHeaders['user-agent'] = NUVIO_UA;
              const method = typeof m.method === 'string' && /^(GET|POST|HEAD|PUT|DELETE|PATCH)$/i.test(m.method) ? m.method.toUpperCase() : 'GET';
              const body = typeof m.body === 'string' && method !== 'GET' && method !== 'HEAD' ? m.body : undefined;
              const reqTimeout = Math.min(timeoutMs, Math.max(1000, Number(m.timeoutMs) || timeoutMs));
              const resp = await fetchBuffer(targetUrl, {
                method,
                headers: cleanHeaders,
                body,
                dispatcher: this.dispatcher,
                signal: scraperAc.signal,
                timeoutMs: reqTimeout,
                allowLoopback
              }, MAX_FETCH_BYTES);
              if (!settled) {
                worker.postMessage({
                  type: 'fetchResult',
                  id: reqId,
                  ok: resp.status >= 200 && resp.status < 300,
                  status: resp.status,
                  statusText: '',
                  url: resp.finalUrl || targetUrl,
                  headers: resp.headers,
                  bodyBase64: resp.body.toString('base64')
                });
              }
            } catch (err) {
              if (!settled) {
                worker.postMessage({
                  type: 'fetchResult',
                  id: reqId,
                  ok: false,
                  status: 0,
                  statusText: '',
                  url: targetUrl,
                  headers: {},
                  bodyBase64: '',
                  error: (err as Error).message
                });
              }
            }
          })();
        }
      });

      worker.on('error', () => finish([]));
      worker.on('exit', () => finish([]));
    });

    if (!rawStreams.length) return [];

    // Normalize Nuvio scraper output objects into Stremio-compatible stream rows so all tags, headers & subtitles work identically.
    const normalizedStreams = rawStreams
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .map((s) => {
        const name = String(s.name ?? scraper.name).trim();
        const quality =
          typeof s.quality === 'string'
            ? s.quality.trim()
            : typeof s.quality === 'number' && Number.isFinite(s.quality) && s.quality > 0
              ? `${Math.round(s.quality)}p`
              : '';
        const size = typeof s.size === 'string' ? s.size.trim() : '';
        const baseTitle = String(s.title ?? s.description ?? '').trim();
        const titleParts = [baseTitle, quality, size].filter(Boolean);
        const headers = s.headers && typeof s.headers === 'object' && !Array.isArray(s.headers)
          ? (s.headers as Record<string, unknown>)
          : undefined;
        return {
          ...s,
          name,
          title: titleParts.join(' · ') || scraper.name,
          ...(headers ? { behaviorHints: { ...(s.behaviorHints as Record<string, unknown> | undefined), proxyHeaders: { request: headers } } } : {})
        };
      });

    const minSampleBytes = opts.mediaType === 'series' ? 15 * 1024 * 1024 : 80 * 1024 * 1024;
    const addonHost = `nuvio:${slugId(scraper.name, hostOf(scraper.url, 'plugin'))}`;
    return parseStremioStreamList({ streams: normalizedStreams }, addonHost, { includeInfoHash: true, titleHint: opts.titleHint })
      .filter((it) => {
        if (isTrailerOrPromoUrl(it.url, opts.titleHint)) return false;
        if (isTrailerOrPromoLabel(it.label, opts.titleHint)) return false;
        if (it.filename && isTrailerOrPromoLabel(it.filename, opts.titleHint)) return false;
        const sz = it.meta?.sizeBytes;
        if (typeof sz === 'number' && Number.isFinite(sz) && sz > 0 && sz < minSampleBytes) return false;
        return true;
      })
      .map((it) => {
        if (it.qualityHeight > 0) return it;
        const inferred = inferHeightFromTextLoose(`${it.label} ${it.filename ?? ''} ${it.url}`);
        return inferred > 0 ? { ...it, qualityHeight: inferred, qualityLabel: formatQualityLabel(inferred) } : it;
      })
      .sort(compareNuvioItems);
  }

  /** Query all enabled Nuvio JS scrapers in parallel with streaming `onItems` fan-in. */
  async queryPlugins(
    plugins: NuvioPluginConfig[],
    opts: NuvioPluginQueryOptions
  ): Promise<StremioStreamItem[]> {
    const scrapers: NuvioScraperEntry[] = [];
    const seenUrl = new Set<string>();
    for (const p of plugins) {
      if (!p || !p.enabled || !Array.isArray(p.scrapers)) continue;
      for (const s of p.scrapers) {
        if (!s || !s.enabled || !/^https?:\/\//i.test(s.url) || seenUrl.has(s.url)) continue;
        if (!scraperSupportsMediaType(s, opts.mediaType)) continue;
        seenUrl.add(s.url);
        scrapers.push(s);
        if (scrapers.length >= MAX_ACTIVE_SCRAPERS) break;
      }
      if (scrapers.length >= MAX_ACTIVE_SCRAPERS) break;
    }
    if (!scrapers.length) return [];

    const out: StremioStreamItem[] = [];
    const seen = new Set<string>();
    const sem = new Semaphore(8, Math.max(32, scrapers.length));
    await Promise.all(
      scrapers.map(async (sc) => {
        let release: (() => void) | undefined;
        try {
          release = await sem.acquire(opts.signal);
        } catch {
          return;
        }
        try {
          const list = await this.runScraper(sc, opts);
          if (!list.length) return;
          const fresh: StremioStreamItem[] = [];
          for (const item of list) {
            const key = item.infoHash ? `ih:${item.infoHash}:${item.fileIdx ?? ''}` : item.url;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
            fresh.push(item);
          }
          if (fresh.length) {
            fresh.sort(compareNuvioItems);
            try { opts.onItems?.(fresh); } catch { /* ignore callback error */ }
          }
        } finally {
          release();
        }
      })
    );
    return out.sort(compareNuvioItems).slice(0, 32);
  }
}
