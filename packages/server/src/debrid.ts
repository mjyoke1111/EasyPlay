import {
  APP_VERSION,
  matchDebridCloudTitle,
  sanitizeDebridSettings,
  type AppSettings,
  type DebridCloudItem,
  type DebridProvider,
  type SanitizedDebridAccount
} from '@easyplay/core';
import { isNativeLoaded, matchDebridCloudBatchNative } from './native';
import {
  DEBRID_API_BASES,
  PROVIDERS,
  buildMagnetUri,
  cloneCloudItems,
  fetchProviderCloud,
  isProvider,
  parseHttpUrl,
  redactSecret,
  resolveInfoHashOnProvider,
  safeJsonParse,
  sortCloudItems,
  testProviderAccount,
  unrestrictProviderUrl,
  type DebridAccountTestResult,
  type DebridDriverCtx,
  type DebridInfoHashResolveOptions,
  type DebridInfoHashResolveResult,
  type DebridUnrestrictResult
} from './debrid-providers';
import { fetchBuffer, setBoundedMap, type Dispatcher } from './util';

export {
  DEBRID_API_BASES,
  type DebridAccountTestResult,
  type DebridUnrestrictResult,
  type DebridInfoHashResolveOptions,
  type DebridInfoHashResolveResult
};

const CLOUD_CACHE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const USER_AGENT = `EasyPlay/${APP_VERSION}`;
const INFOHASH_VALID_RE = /^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i;

export interface DebridServiceOptions {
  baseUrls?: Partial<Record<DebridProvider, string>>;
  timeoutMs?: number;
  dispatcher?: Dispatcher;
  allowLoopback?: boolean;
}

export interface DebridLogger {
  info: Function;
  warn: Function;
  error: Function;
}

interface CloudCacheEntry {
  items: DebridCloudItem[];
  at: number;
  key: string;
}

interface CoalescedInflight<T> {
  promise: Promise<T>;
  waiters: Set<{ aborted: boolean }>;
  ac: AbortController;
}

function joinCoalescedInflight<T>(
  entry: CoalescedInflight<T>,
  signal?: AbortSignal,
  abortedValue?: { useValue: true; value: T }
): Promise<T> {
  if (signal?.aborted) {
    return abortedValue ? Promise.resolve(abortedValue.value) : Promise.reject(new Error('Aborted'));
  }
  const token = { aborted: false };
  entry.waiters.add(token);
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters.delete(token);
    });
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (token.aborted) return;
      token.aborted = true;
      entry.waiters.delete(token);
      if (entry.waiters.size === 0) entry.ac.abort();
      if (abortedValue) resolve(abortedValue.value);
      else reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        entry.waiters.delete(token);
        if (!token.aborted) resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        entry.waiters.delete(token);
        if (!token.aborted) reject(err);
      }
    );
  });
}

export class DebridService {
  private cloudCache = new Map<DebridProvider, CloudCacheEntry>();
  private cloudInflight = new Map<string, Promise<DebridCloudItem[]>>();
  private unrestrictCache = new Map<string, { at: number; result: DebridUnrestrictResult }>();
  private unrestrictInflight = new Map<string, CoalescedInflight<DebridUnrestrictResult>>();
  private infoHashCache = new Map<string, { at: number; result: DebridInfoHashResolveResult | null }>();
  private infoHashInflight = new Map<string, CoalescedInflight<DebridInfoHashResolveResult | null>>();
  private static readonly UNRESTRICT_CACHE_TTL_MS = 10 * 60_000;
  private static readonly UNRESTRICT_CACHE_MAX = 256;
  private static readonly INFOHASH_MISS_TTL_MS = 2 * 60_000;

  private readonly driverCtx: DebridDriverCtx = {
    requestJson: (url, opts) => this.requestJson(url, opts),
    unrestrictUrl: (provider, link, opts) => this.unrestrictUrl(provider, link, opts)
  };

  constructor(
    private getSettings: () => AppSettings,
    private log: DebridLogger,
    private opts?: DebridServiceOptions
  ) {}

  /** Fast O(1) check whether at least one Debrid provider is enabled with an API key. */
  hasEnabledProvider(): boolean {
    return PROVIDERS.some((p) => Boolean(this.getEnabledKey(p)));
  }

  /** Return sanitized per-provider Debrid status with masked keys; never leaks raw secrets. */
  status(): Record<DebridProvider, SanitizedDebridAccount> {
    return sanitizeDebridSettings(this.getSettings().debrid);
  }

  /** Clear the in-memory cloud, unrestrict, and infoHash caches (all providers or a specific provider). */
  invalidateCache(provider?: DebridProvider): void {
    if (provider && isProvider(provider)) {
      this.cloudCache.delete(provider);
      const prefix = `${provider}\0`;
      for (const k of this.unrestrictCache.keys()) {
        if (k.startsWith(prefix)) this.unrestrictCache.delete(k);
      }
      this.infoHashCache.clear();
      return;
    }
    this.cloudCache.clear();
    this.unrestrictCache.clear();
    this.infoHashCache.clear();
  }

  private baseUrlFor(provider: DebridProvider): string {
    if (!isProvider(provider)) throw new Error(`Unsupported Debrid provider: ${String(provider)}`);
    const override = this.opts?.baseUrls?.[provider];
    if (typeof override === 'string' && override.trim()) {
      const valid = parseHttpUrl(override);
      if (!valid) throw new Error(`Invalid base URL configured for ${provider}`);
      return valid.replace(/\/+$/, '');
    }
    return DEBRID_API_BASES[provider];
  }

  private timeoutMs(): number {
    const t = this.opts?.timeoutMs;
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS;
  }

  private getEnabledKey(provider: DebridProvider): string | null {
    const cfg = this.getSettings().debrid?.[provider];
    if (!cfg || !cfg.enabled || typeof cfg.apiKey !== 'string') return null;
    const key = cfg.apiKey.trim();
    return key || null;
  }

  private async requestJson(
    url: string,
    opts: { method?: 'GET' | 'POST' | 'DELETE'; headers?: Record<string, string>; body?: string; allowLoopback?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<{ status: number; data: unknown }> {
    const allowLoopback = Boolean(opts.allowLoopback ?? this.opts?.allowLoopback ?? (this.opts?.baseUrls && Object.keys(this.opts.baseUrls).length > 0));
    const res = await fetchBuffer(
      url,
      {
        method: opts.method ?? 'GET',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...(opts.headers ?? {}) },
        body: opts.body,
        timeoutMs: opts.timeoutMs ?? this.timeoutMs(),
        signal: opts.signal,
        dispatcher: this.opts?.dispatcher,
        allowLoopback
      },
      MAX_RESPONSE_BYTES
    );
    return { status: res.status, data: safeJsonParse(res.body) };
  }

  /** Verify Debrid credentials against the provider's lightweight user/account endpoint. */
  async testAccount(provider: DebridProvider, apiKey: string): Promise<DebridAccountTestResult> {
    if (!isProvider(provider)) return { ok: false, provider, error: 'Unsupported Debrid provider' };
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) return { ok: false, provider, error: 'API key is required' };
    try {
      return await testProviderAccount(this.driverCtx, provider, this.baseUrlFor(provider), key);
    } catch (err) {
      const msg = redactSecret((err as Error)?.message || 'Connection failed', key);
      this.log.warn({ provider, err: msg }, 'debrid account test failed');
      return { ok: false, provider, error: msg };
    }
  }

  /** Fetch user cloud items in parallel across enabled providers (60s in-memory cache per provider). */
  async listCloud(provider?: DebridProvider, forceRefresh = false): Promise<DebridCloudItem[]> {
    const targets: DebridProvider[] = provider ? (isProvider(provider) ? [provider] : []) : [...PROVIDERS];
    const configured: Array<{ provider: DebridProvider; key: string }> = [];
    for (const p of targets) {
      const key = this.getEnabledKey(p);
      if (key) configured.push({ provider: p, key });
    }
    if (configured.length === 0) return [];

    const now = Date.now();
    const lists = await Promise.all(
      configured.map(async ({ provider: p, key }) => {
        const cached = this.cloudCache.get(p);
        if (!forceRefresh && cached && cached.key === key && now - cached.at < CLOUD_CACHE_TTL_MS) {
          return cloneCloudItems(cached.items);
        }
        const inflightKey = `${p}:${key}`;
        let job = !forceRefresh ? this.cloudInflight.get(inflightKey) : undefined;
        if (!job) {
          job = fetchProviderCloud(this.driverCtx, p, this.baseUrlFor(p), key)
            .then((items) => {
              this.cloudCache.set(p, { items, at: Date.now(), key });
              return items;
            })
            .finally(() => {
              if (this.cloudInflight.get(inflightKey) === job) this.cloudInflight.delete(inflightKey);
            });
          this.cloudInflight.set(inflightKey, job);
        }
        try {
          return cloneCloudItems(await job);
        } catch (err) {
          this.log.warn({ provider: p, err: redactSecret((err as Error)?.message || 'Cloud fetch failed', key) }, 'debrid cloud list failed');
          return [];
        }
      })
    );

    return sortCloudItems(lists.flat());
  }

  /** Resolve a Debrid link into a direct playable HTTP/HTTPS stream URL (SSRF-validated). */
  async unrestrictUrl(
    provider: DebridProvider,
    link: string,
    opts?: { allowLoopback?: boolean; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<DebridUnrestrictResult> {
    if (!isProvider(provider)) throw new Error(`Unsupported Debrid provider: ${String(provider)}`);
    const key = this.getEnabledKey(provider);
    if (!key) throw new Error(`Debrid provider ${provider} is not configured or enabled`);
    const trimmedLink = typeof link === 'string' ? link.trim() : '';
    if (!trimmedLink) throw new Error('Link is required to unrestrict');
    if (opts?.signal?.aborted) throw new Error('Aborted');

    const base = this.baseUrlFor(provider);
    const allowLoopback = Boolean(opts?.allowLoopback ?? this.opts?.allowLoopback);
    const cacheKey = `${provider}\0${key.slice(-8)}\0${allowLoopback ? '1' : '0'}\0${trimmedLink}`;
    const cached = this.unrestrictCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DebridService.UNRESTRICT_CACHE_TTL_MS) return cached.result;
    if (cached) this.unrestrictCache.delete(cacheKey);
    const existing = this.unrestrictInflight.get(cacheKey);
    if (existing) return joinCoalescedInflight(existing, opts?.signal);

    const sharedAc = new AbortController();
    const entry: CoalescedInflight<DebridUnrestrictResult> = {
      ac: sharedAc,
      waiters: new Set(),
      promise: Promise.resolve({} as DebridUnrestrictResult)
    };
    const work = unrestrictProviderUrl(this.driverCtx, provider, key, base, trimmedLink, allowLoopback, {
      signal: sharedAc.signal,
      timeoutMs: opts?.timeoutMs
    })
      .then((res) => {
        setBoundedMap(this.unrestrictCache, cacheKey, { at: Date.now(), result: res }, DebridService.UNRESTRICT_CACHE_MAX);
        return res;
      })
      .finally(() => {
        if (this.unrestrictInflight.get(cacheKey) === entry) this.unrestrictInflight.delete(cacheKey);
      });
    entry.promise = work;
    this.unrestrictInflight.set(cacheKey, entry);
    return joinCoalescedInflight(entry, opts?.signal);
  }

  /** Match personal Debrid cloud items against a movie/series title and optional season/episode. */
  async resolveForTitle(title: string, season?: number, episode?: number): Promise<DebridCloudItem[]> {
    const cleaned = typeof title === 'string' ? title.trim() : '';
    if (!cleaned) return [];
    const cloud = await this.listCloud();
    if (!cloud.length) return [];
    if (isNativeLoaded()) {
      const liteJson = JSON.stringify(
        cloud.map((it) => ({
          name: it.name,
          status: it.status,
          streamUrl: it.streamUrl,
          ...(it.meta ? { meta: { cached: Boolean(it.meta.cached) } } : {})
        }))
      );
      const indices = matchDebridCloudBatchNative(liteJson, cleaned, season, episode);
      if (Array.isArray(indices)) {
        const out: DebridCloudItem[] = [];
        for (let i = 0; i < indices.length; i++) {
          const item = cloud[indices[i]];
          if (item) out.push(item);
        }
        return out;
      }
    }
    return matchDebridCloudTitle(cloud, cleaned, season, episode);
  }

  /** Resolve a raw Stremio P2P `infoHash` into an instant cached direct HTTPS stream URL. */
  async resolveInfoHash(rawHash: string, opts?: DebridInfoHashResolveOptions): Promise<DebridInfoHashResolveResult | null> {
    const hash = typeof rawHash === 'string' ? rawHash.trim().toLowerCase() : '';
    if (!INFOHASH_VALID_RE.test(hash)) return null;
    if (opts?.signal?.aborted) return null;

    const enabled = PROVIDERS.filter((p) => Boolean(this.getEnabledKey(p)));
    if (!enabled.length) return null;

    const allowLoopback = Boolean(opts?.allowLoopback ?? this.opts?.allowLoopback);
    const normFile = typeof opts?.filename === 'string' ? opts.filename.trim().toLowerCase() : '';
    const cacheKey = `${enabled.join(',')}\0${hash}\0${opts?.fileIdx ?? ''}\0${normFile}\0${opts?.season ?? ''}x${opts?.episode ?? ''}\0${allowLoopback ? '1' : '0'}`;
    const cached = this.infoHashCache.get(cacheKey);
    if (cached) {
      const ttl = cached.result ? DebridService.UNRESTRICT_CACHE_TTL_MS : DebridService.INFOHASH_MISS_TTL_MS;
      if (Date.now() - cached.at < ttl) return cached.result;
      this.infoHashCache.delete(cacheKey);
    }
    const existing = this.infoHashInflight.get(cacheKey);
    if (existing) return joinCoalescedInflight(existing, opts?.signal, { useValue: true, value: null });

    const sharedAc = new AbortController();
    const entry: CoalescedInflight<DebridInfoHashResolveResult | null> = {
      ac: sharedAc,
      waiters: new Set(),
      promise: Promise.resolve(null)
    };
    let hadTransientError = false;
    const sharedOpts: DebridInfoHashResolveOptions = { ...(opts ?? {}), signal: sharedAc.signal };

    const work = (async (): Promise<DebridInfoHashResolveResult | null> => {
      const magnet = buildMagnetUri(hash, opts?.sources);
      if (sharedAc.signal.aborted) return null;
      if (enabled.length === 1) {
        const provider = enabled[0];
        const key = this.getEnabledKey(provider);
        if (!key) return null;
        try {
          return await resolveInfoHashOnProvider(this.driverCtx, provider, key, this.baseUrlFor(provider), hash, magnet, sharedOpts, allowLoopback);
        } catch (err) {
          hadTransientError = true;
          if (!sharedAc.signal.aborted) {
            this.log.warn({ provider, hash: hash.slice(0, 8), err: redactSecret((err as Error).message, key) }, 'debrid infoHash resolve skipped');
          }
          return null;
        }
      }
      const raceAc = new AbortController();
      const onSharedAbort = (): void => raceAc.abort();
      sharedAc.signal.addEventListener('abort', onSharedAbort, { once: true });
      const raceOpts: DebridInfoHashResolveOptions = { ...sharedOpts, signal: raceAc.signal };
      try {
        return await Promise.any(
          enabled.map(async (provider) => {
            const key = this.getEnabledKey(provider);
            if (!key) throw new Error('missing key');
            try {
              const hit = await resolveInfoHashOnProvider(this.driverCtx, provider, key, this.baseUrlFor(provider), hash, magnet, raceOpts, allowLoopback);
              if (hit) {
                raceAc.abort();
                return hit;
              }
              throw new Error('miss');
            } catch (err) {
              if ((err as Error)?.message !== 'miss') hadTransientError = true;
              if (!raceAc.signal.aborted && (err as Error)?.message !== 'miss') {
                this.log.warn({ provider, hash: hash.slice(0, 8), err: redactSecret((err as Error).message, key) }, 'debrid infoHash resolve skipped');
              }
              throw err;
            }
          })
        );
      } catch {
        return null;
      } finally {
        sharedAc.signal.removeEventListener('abort', onSharedAbort);
      }
    })()
      .then((res) => {
        if (!sharedAc.signal.aborted && (res !== null || !hadTransientError)) {
          setBoundedMap(this.infoHashCache, cacheKey, { at: Date.now(), result: res }, DebridService.UNRESTRICT_CACHE_MAX);
        }
        return res;
      })
      .finally(() => {
        if (this.infoHashInflight.get(cacheKey) === entry) this.infoHashInflight.delete(cacheKey);
      });

    entry.promise = work;
    this.infoHashInflight.set(cacheKey, entry);
    return joinCoalescedInflight(entry, opts?.signal, { useValue: true, value: null });
  }
}
