/** Shared bounded byte-size + entry-count + TTL LRU cache for server subsystems. */

interface LruItem<T> {
  value: T;
  bytes: number;
  at: number;
  ttlMs: number;
}

export class ByteLruCache<T> {
  private readonly map = new Map<string, LruItem<T>>();
  private totalBytes = 0;

  readonly maxItems: number;
  readonly maxBytes: number;
  readonly defaultTtlMs: number;
  readonly maxSingleBytes: number;

  constructor(opts: {
    maxItems: number;
    maxBytes: number;
    ttlMs?: number;
    maxSingleBytes?: number;
  }) {
    this.maxItems = Math.max(0, Math.floor(opts.maxItems));
    this.maxBytes = Math.max(0, Math.floor(opts.maxBytes));
    this.defaultTtlMs = Math.max(0, Math.floor(opts.ttlMs ?? 0));
    this.maxSingleBytes = opts.maxSingleBytes ?? Infinity;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.map.size;
  }

  peek(key: string): T | undefined {
    return this.map.get(key)?.value;
  }

  get(key: string, now = Date.now()): T | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.ttlMs > 0 && now - hit.at >= hit.ttlMs) {
      this.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [k, item] of this.map) {
      if (item.ttlMs > 0 && now - item.at >= item.ttlMs) {
        this.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  set(key: string, value: T, bytes: number, ttlMs = this.defaultTtlMs): boolean {
    if (bytes < 0 || bytes > this.maxSingleBytes || this.maxItems <= 0 || this.maxBytes <= 0 || bytes > this.maxBytes) {
      return false;
    }
    const now = Date.now();
    this.delete(key);
    if (this.map.size >= this.maxItems || this.totalBytes + bytes > this.maxBytes) {
      this.pruneExpired(now);
    }
    while (this.map.size >= this.maxItems || this.totalBytes + bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.map.set(key, { value, bytes, at: now, ttlMs: Math.max(0, ttlMs) });
    this.totalBytes += bytes;
    return true;
  }

  delete(key: string): boolean {
    const prev = this.map.get(key);
    if (!prev) return false;
    this.map.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}
