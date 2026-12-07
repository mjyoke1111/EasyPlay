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
const PROBE_TIMEOUT = 8000;
const CONCURRENCY = 16;
const FLUSH_BATCH = 25;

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

  markWorking(id: string): void {
    this.store.update((map) => {
      map[id] = { ...(map[id] ?? {}), ok: true, at: Date.now(), never: map[id]?.never };
    });
  }

  restore(id: string): void {
    this.store.update((map) => {
      map[id] = { ok: true, at: Date.now(), never: true };
    });
  }

  restoreAll(ids: string[]): number {
    this.store.update((map) => {
      const now = Date.now();
      for (const id of ids) map[id] = { ok: true, at: now, never: true };
    });
    return ids.length;
  }

  counts(): { checked: number; offline: number } {
    const values = Object.values(this.store.get());
    const now = Date.now();
    let offline = 0;
    for (const e of values) {
      if (!e.never && !e.ok && now - e.at < FAILING_MS) offline += 1;
    }
    return { checked: values.length, offline };
  }

  /** Build a compact health bitmask (0=unknown, 1=ok, 2=offline) in a single O(N) pass for Rust/JS arena queries. */
  buildMask(channels: IptvChannel[]): { mask: Uint8Array; offlineCount: number; workingCount: number } {
    const map = this.store.get();
    const now = Date.now();
    const mask = new Uint8Array(channels.length);
    let offlineCount = 0;
    let workingCount = 0;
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
    return { mask, offlineCount, workingCount };
  }

  progress(): CheckProgress {
    return { running: this.running, tested: this.tested, total: this.total, offline: this.counts().offline };
  }

  /** Probe M3U channels concurrently (Xtream/Stalker skipped to preserve connection limits). */
  async check(
    channels: IptvChannel[],
    playlistKinds: Record<string, string>,
    opts?: { allowLoopback?: boolean }
  ): Promise<CheckProgress> {
    if (this.running) return this.progress();
    const todo = channels.filter(
      (c) => /^https?:\/\//i.test(c.url) && (playlistKinds[c.playlistId] ?? 'm3u') === 'm3u'
    );
    this.running = true;
    this.tested = 0;
    this.total = todo.length;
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
