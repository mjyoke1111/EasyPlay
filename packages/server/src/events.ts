import type { SiteSource, SportEvent, AppSettings } from '@easyplay/core';
import { scoreEvent, parseScoredEvents, parseEventsJson } from '@easyplay/core';
import type { JsonStore } from './storage';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

export { scoreEvent, parseScoredEvents, parseEventsJson };

const REFRESH_MS = 30 * 60 * 1000;

interface CachedFeed {
  rawText: string;
  updatedAt: number;
}

/** Live sports events: fetches configured `events` sources in parallel and caches for 30m. */
export class EventsService {
  private feeds = new Map<string, CachedFeed>();
  private lastFetchAt = 0;

  constructor(
    private readonly sources: JsonStore<SiteSource[]>,
    private readonly settings: JsonStore<AppSettings>,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  clear(): void {
    this.feeds.clear();
    this.lastFetchAt = 0;
  }

  private eventSources(): SiteSource[] {
    const adult = Boolean(this.settings.get().showAdult);
    return this.sources
      .get()
      .filter((s) => s.enabled !== false && s.type === 'events' && (adult || !s.adult) && /^https?:\/\//i.test(s.url));
  }

  async refresh(force = false, opts?: { allowLoopback?: boolean }): Promise<void> {
    const list = this.eventSources();
    if (!list.length) {
      this.feeds.clear();
      return;
    }
    if (!force && this.lastFetchAt && Date.now() - this.lastFetchAt < REFRESH_MS && this.feeds.size > 0) return;
    const next = new Map<string, CachedFeed>();
    const allowLoopback = Boolean(opts?.allowLoopback);
    const results = await Promise.allSettled(
      list.map((src) => fetchBuffer(src.url, { dispatcher: this.dispatcher, timeoutMs: 15_000, allowLoopback }))
    );
    results.forEach((r, idx) => {
      const url = list[idx].url;
      if (r.status === 'fulfilled') {
        if (r.value.status < 400) next.set(url, { rawText: r.value.body.toString('utf8'), updatedAt: Date.now() });
      } else {
        this.log.warn({ err: r.reason, url }, 'sports events fetch failed');
        const old = this.feeds.get(url);
        if (old) next.set(url, old);
      }
    });
    this.feeds = next;
    this.lastFetchAt = Date.now();
  }

  async list(
    country = '',
    forceRefresh = false,
    opts?: { allowLoopback?: boolean }
  ): Promise<{ events: SportEvent[]; updatedAt: string | null }> {
    await this.refresh(forceRefresh, opts);
    const nowSec = Math.floor(Date.now() / 1000);
    const byKey = new Map<string, { event: SportEvent; score: number }>();
    for (const feed of this.feeds.values()) {
      for (const entry of parseScoredEvents(feed.rawText, country, nowSec)) {
        const k = `${entry.event.title.toLowerCase()}|${entry.event.start}`;
        const prev = byKey.get(k);
        if (!prev || entry.score > prev.score) byKey.set(k, entry);
      }
    }
    const all = [...byKey.values()].sort((a, b) => {
      if (a.event.live !== b.event.live) return a.event.live ? -1 : 1;
      return a.event.live
        ? b.score - a.score || a.event.start - b.event.start
        : a.event.start - b.event.start || b.score - a.score;
    });
    return {
      events: all.map((x) => x.event),
      updatedAt: this.lastFetchAt ? new Date(this.lastFetchAt).toISOString() : null
    };
  }
}
