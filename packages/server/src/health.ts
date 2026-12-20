import type { IptvChannel } from '@easyplay/core';
import type { JsonStore } from './storage';
import { streamRequest, type Dispatcher, type Logger } from './util';

/** Background channel health probe: working channels stay trusted 7d, failing hidden 2d. */
export interface ChannelCheck {
  ok: boolean;
  at: number;
  ms?: number;
  never?: boolean;
}

export interface CheckProgress {
  running: boolean;
  tested: number;
  total: number;
  offline: number;
}

const WORKING_MS = 7 * 24 * 3600 * 1000;
const FAILING_MS = 2 * 24 * 3600 * 1000;
const PROBE_TIMEOUT = 4500;
const CONCURRENCY = 16;
const FLUSH_BATCH = 150;

export class ChannelHealth {
  private running = false;
  private tested = 0;
  private total = 0;

  constructor(
    private readonly store: JsonStore<Record<string, ChannelCheck>>,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly onProgress: (p: CheckProgress) => void = () => undefined
  ) {}

  entry(id: string): ChannelCheck | undefined {
    return this.store.get()[id];
  }

  working(id: string): boolean {
    const e = this.entry(id);
    return Boolean(e?.ok && Date.now() - e.at < WORKING_MS);
  }

  offline(id: string): boolean {
    const e = this.entry(id);
    return Boolean(e && !e.never && !e.ok && Date.now() - e.at < FAILING_MS);
  }

  isFresh(id: string): boolean {
    const e = this.entry(id);
    if (!e) return false;
    if (e.never) return true;
    const age = Date.now() - e.at;
    return e.ok ? age < WORKING_MS : age < FAILING_MS;
  }

  private countsCache: { at: number; checked: number; offline: number } | null = null;
  private version = 0;
  private maskCache = new WeakMap<
    IptvChannel[],
    { version: number; at: number; res: { mask: Uint8Array; offlineCount: number; workingCount: number } }
  >();

  private touch(): void {
    this.version += 1;
    this.countsCache = null;
  }

  markWorking(id: string): void {
    this.store.update((map) => {
      map[id] = { ...(map[id] ?? {}), ok: true, at: Date.now(), never: map[id]?.never };
    });
    this.touch();
  }

  restore(id: string): void {
    this.store.update((map) => {
      map[id] = { ok: true, at: Date.now(), never: true };
    });
    this.touch();
  }

  restoreAll(ids: string[]): number {
    this.store.update((map) => {
      const now = Date.now();
      for (const id of ids) map[id] = { ok: true, at: now, never: true };
    });
    this.touch();
    return ids.length;
  }

  counts(): { checked: number; offline: number } {
    const now = Date.now();
    if (this.countsCache && now - this.countsCache.at < 1000) return { checked: this.countsCache.checked, offline: this.countsCache.offline };
    const values = Object.values(this.store.get());
    let offline = 0;
    for (const e of values) {
      if (!e.never && !e.ok && now - e.at < FAILING_MS) offline += 1;
    }
    this.countsCache = { at: now, checked: values.length, offline };
    return { checked: values.length, offline };
  }

  /** Build a compact health bitmask (0=unknown, 1=ok, 2=offline), cached O(1) by channel array & health version. */
  buildMask(channels: IptvChannel[]): { mask: Uint8Array; offlineCount: number; workingCount: number } {
    const now = Date.now();
    const cached = this.maskCache.get(channels);
    if (cached && cached.version === this.version && now - cached.at < 30_000) {
      return cached.res;
    }
    const map = this.store.get();
    let hasEntries = false;
    for (const _ in map) {
      hasEntries = true;
      break;
    }
    const mask = new Uint8Array(channels.length);
    let offlineCount = 0;
    let workingCount = 0;
    if (hasEntries) {
      for (let i = 0; i < channels.length; i++) {
        const e = map[channels[i].id];
        if (!e) continue;
        if (e.ok && now - e.at < WORKING_MS) {
          mask[i] = 1;
          workingCount += 1;
        } else if (!e.never && !e.ok && now - e.at < FAILING_MS) {
          mask[i] = 2;
          offlineCount += 1;
        }
      }
    }
    const res = { mask, offlineCount, workingCount };
    this.maskCache.set(channels, { version: this.version, at: now, res });
    return res;
  }

  progress(): CheckProgress {
    return { running: this.running, tested: this.tested, total: this.total, offline: this.counts().offline };
  }

  /** Probe M3U channels concurrently (Xtream/Stalker skipped to preserve connection limits). */
  async check(
    channels: IptvChannel[],
    playlistKinds: Record<string, string>,
    opts?: { allowLoopback?: boolean; onlyUnchecked?: boolean }
  ): Promise<CheckProgress> {
    if (this.running) return this.progress();
    const allM3u = channels.filter(
      (c) => /^https?:\/\//i.test(c.url) && (playlistKinds[c.playlistId] ?? 'm3u') === 'm3u'
    );
    const todo = opts?.onlyUnchecked ? allM3u.filter((c) => !this.isFresh(c.id)) : allM3u;
    if (opts?.onlyUnchecked && todo.length === 0) {
      this.total = allM3u.length;
      this.tested = allM3u.length;
      return this.progress();
    }
    this.running = true;
    this.total = allM3u.length;
    this.tested = opts?.onlyUnchecked ? allM3u.length - todo.length : 0;
    this.emit();

    const pending = new Map<string, { ok: boolean; at: number }>();
    const flushPending = (): void => {
      if (pending.size === 0) return;
      const batch = [...pending.entries()];
      pending.clear();
      this.store.update((map) => {
        for (const [id, r] of batch) {
          map[id] = { ...(map[id] ?? {}), ok: r.ok, at: r.at, never: map[id]?.never };
        }
      });
      this.touch();
    };

    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < todo.length) {
        const channel = todo[index++];
        const ok = await this.probe(channel, Boolean(opts?.allowLoopback));
        pending.set(channel.id, { ok, at: Date.now() });
        if (pending.size >= FLUSH_BATCH) flushPending();
        this.tested += 1;
        if (this.tested % 10 === 0 || this.tested === this.total) this.emit();
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length || 1) }, worker));
    } finally {
      flushPending();
      this.running = false;
    }
    this.emit();
    this.log.info({ tested: this.tested, offline: this.counts().offline }, 'channel check done');
    return this.progress();
  }

  /** Probe via HEAD first, falling back to a 1-byte Range GET only on 405/501. */
  private async probe(channel: IptvChannel, allowLoopback = false): Promise<boolean> {
    const headers: Record<string, string> = {};
    if (channel.userAgent) headers['user-agent'] = channel.userAgent;
    if (channel.referrer) headers.referer = channel.referrer;
    try {
      let res = await streamRequest(channel.url, {
        method: 'HEAD',
        headers,
        dispatcher: this.dispatcher,
        timeoutMs: PROBE_TIMEOUT,
        allowLoopback
      });
      if (res.body) void res.body.cancel().catch(() => undefined);
      if (res.status === 405 || res.status === 501) {
        res = await streamRequest(channel.url, {
          method: 'GET',
          headers: { ...headers, range: 'bytes=0-0' },
          dispatcher: this.dispatcher,
          timeoutMs: PROBE_TIMEOUT,
          allowLoopback
        });
        if (res.body) void res.body.cancel().catch(() => undefined);
      }
      return res.status > 0 && res.status < 400;
    } catch {
      return false;
    }
  }

  private emit(): void {
    this.onProgress(this.progress());
  }
}
