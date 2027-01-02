import {
  BUNDLED_FALLBACK_INDEX,
  EASYPLAY_INDEX_URL,
  INDEX_MIRRORS,
  hostOf,
  parseSourceIndex,
  type CatalogSourceEntry,
  type SourceIndex
} from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import { assertSafeUrl } from './ssrf';

const TTL = 12 * 3600 * 1000;
export const DEFAULT_INDEX_URL = EASYPLAY_INDEX_URL;

const isDefaultIndexUrl = (url: string): boolean =>
  url === EASYPLAY_INDEX_URL || INDEX_MIRRORS.includes(url);

export class IndexService {
  constructor(
    private readonly store: { get(): SourceIndex[]; set(v: SourceIndex[]): void; update(fn: (v: SourceIndex[]) => void): unknown },
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  list(): SourceIndex[] {
    return this.store.get();
  }

  private async fetchIndexWithFallback(
    target: string,
    allowLoopback = false
  ): Promise<{ validJson: boolean; name?: string; workingUrl?: string; sources: CatalogSourceEntry[] }> {
    const isDefault = isDefaultIndexUrl(target);
    const candidates = isDefault ? [...new Set([target, ...INDEX_MIRRORS])] : [target];
    let lastErr: Error | null = null;
    for (const u of candidates) {
      try {
        assertSafeUrl(u, { allowLoopback });
        const res = await fetchBuffer(u, { dispatcher: this.dispatcher, timeoutMs: 15_000, allowLoopback });
        if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
        const parsed = parseSourceIndex(res.body.toString('utf8'));
        if ((parsed.validJson && parsed.sources.length) || !isDefault) return parsed;
        lastErr = new Error('empty index');
      } catch (err) {
        lastErr = err as Error;
      }
    }
    if (isDefault) return parseSourceIndex(JSON.stringify(BUNDLED_FALLBACK_INDEX));
    throw lastErr ?? new Error('Could not read index');
  }

  async add(url: string, opts?: { allowLoopback?: boolean }): Promise<SourceIndex> {
    const allowLoopback = Boolean(opts?.allowLoopback);
    const target = url.trim() || DEFAULT_INDEX_URL;
    if (!/^https?:\/\//i.test(target)) throw new Error('Enter a valid http(s) index link');
    assertSafeUrl(target, { allowLoopback });
    const existing = this.store.get().find((i) => i.url === target);
    if (existing) {
      await this.refresh(existing.id, { allowLoopback });
      return this.store.get().find((i) => i.id === existing.id) as SourceIndex;
    }

    let parsed: { validJson: boolean; name?: string; workingUrl?: string; sources: CatalogSourceEntry[] };
    try {
      parsed = await this.fetchIndexWithFallback(target, allowLoopback);
    } catch (err) {
      throw new Error(`Could not read index: ${(err as Error).message.split('\n')[0]}`);
    }
    if (!parsed.validJson) throw new Error('This link does not point to a valid JSON source index');
    if (!parsed.sources.length) throw new Error('This index listed no valid sources');

    const now = new Date().toISOString();
    const index: SourceIndex = {
      id: `idx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: parsed.name || (isDefaultIndexUrl(target) ? 'easyPLAY index' : hostOf(target, target)),
      url: target,
      addedAt: now,
      fetchedAt: now,
      lastTriedAt: now,
      sources: parsed.sources,
      ...(parsed.workingUrl ? { workingUrl: parsed.workingUrl } : {})
    };
    this.store.update((list) => list.push(index));
    this.log.info({ index: index.id, sources: index.sources.length }, 'source index added');
    return this.store.get().find((i) => i.id === index.id) as SourceIndex;
  }

  workingUrls(): string[] {
    const out: string[] = [];
    for (const idx of this.store.get()) {
      if (idx.workingUrl && /^https:\/\//i.test(idx.workingUrl) && !out.includes(idx.workingUrl)) {
        out.push(idx.workingUrl);
      }
    }
    return out;
  }

  remove(id: string): boolean {
    let found = false;
    this.store.update((list) => {
      const at = list.findIndex((i) => i.id === id);
      if (at >= 0) {
        list.splice(at, 1);
        found = true;
      }
    });
    return found;
  }

  async refresh(id: string, opts?: { allowLoopback?: boolean }): Promise<SourceIndex | null> {
    const index = this.store.get().find((i) => i.id === id);
    if (!index) return null;
    const triedAt = new Date().toISOString();
    try {
      const parsed = await this.fetchIndexWithFallback(index.url, Boolean(opts?.allowLoopback));
      if (!parsed.validJson) throw new Error('not a valid index JSON');
      this.store.update((list) => {
        const target = list.find((i) => i.id === id);
        if (!target) return;
        target.lastTriedAt = triedAt;
        if (parsed.sources.length) {
          target.sources = parsed.sources;
          target.fetchedAt = triedAt;
          target.error = undefined;
          if (parsed.name) target.name = parsed.name;
          if (parsed.workingUrl) target.workingUrl = parsed.workingUrl;
        } else {
          target.error = 'this index listed no sources';
        }
      });
      this.log.info({ index: id, sources: parsed.sources.length }, 'source index refreshed');
    } catch (err) {
      this.store.update((list) => {
        const target = list.find((i) => i.id === id);
        if (target) {
          target.lastTriedAt = triedAt;
          target.error = (err as Error).message.split('\n')[0];
        }
      });
      this.log.warn({ err, index: id }, 'source index refresh failed');
    }
    return this.store.get().find((i) => i.id === id) ?? null;
  }

  async refreshStale(opts?: { allowLoopback?: boolean }): Promise<void> {
    const now = Date.now();
    const stale = this.store.get().filter((index) => {
      const fetched = index.fetchedAt ? Date.parse(index.fetchedAt) : 0;
      const tried = index.lastTriedAt ? Date.parse(index.lastTriedAt) : 0;
      const at = Math.max(Number.isFinite(fetched) ? fetched : 0, Number.isFinite(tried) ? tried : 0);
      return !at || now - at > TTL;
    });
    await Promise.allSettled(stale.map((i) => this.refresh(i.id, opts)));
  }
}
