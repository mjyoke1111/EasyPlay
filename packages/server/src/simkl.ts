import { APP_VERSION, type AppSettings, type MyListItem, type WatchedEntry } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

const API = 'https://api.simkl.com';
const APP_NAME = 'easyplay';

export interface SimklCode {
  user: string;
  page: string;
  interval: number;
  until: number;
}

/** Simkl watch tracking via PIN pairing flow. */
export class SimklService {
  private pending: SimklCode | null = null;

  constructor(
    private readonly settings: JsonStore<AppSettings>,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  private key(): string {
    return (this.settings.get().simklClientId ?? '').trim();
  }

  status(): { connected: boolean; hasKey: boolean } {
    return { connected: Boolean(this.settings.get().simklToken), hasKey: Boolean(this.key()) };
  }

  setClientId(id: string): void {
    this.settings.update((s) => { s.simklClientId = id.trim() || undefined; });
  }

  signOut(): void {
    this.settings.update((s) => { s.simklToken = undefined; });
  }

  async newCode(): Promise<SimklCode> {
    if (!this.key()) throw new Error('Add your Simkl client id first (simkl.com/settings/developer)');
    const res = await this.call(`/oauth/pin?${this.params()}`, { method: 'GET' });
    if (res.status !== 200) throw new Error(`Simkl PIN: HTTP ${res.status}`);
    const o = JSON.parse(res.body) as Record<string, unknown>;
    if (!o.user_code) throw new Error('Simkl did not return a code');
    this.pending = {
      user: String(o.user_code),
      page: String(o.verification_uri ?? o.verification_url ?? 'https://simkl.com/pin'),
      interval: Math.max(3, Number(o.interval ?? 5)),
      until: Date.now() + Number(o.expires_in ?? 900) * 1000
    };
    return this.pending;
  }

  async poll(): Promise<'ok' | 'wait' | 'expired' | 'error' | 'nokey'> {
    if (!this.key()) return 'nokey';
    if (!this.pending) return 'error';
    if (Date.now() > this.pending.until) return 'expired';
    try {
      const res = await this.call(`/oauth/pin/${encodeURIComponent(this.pending.user)}?${this.params()}`, { method: 'GET' });
      const o = JSON.parse(res.body || '{}') as Record<string, unknown>;
      if (o.access_token) {
        this.settings.update((s) => { s.simklToken = String(o.access_token); });
        this.pending = null;
        this.log.info('simkl paired');
        return 'ok';
      }
      if (String(o.message ?? '').toLowerCase().includes('expired') || res.status === 410) return 'expired';
      if (String(o.result ?? '') === 'KO') return 'wait';
      return res.status >= 500 ? 'wait' : 'error';
    } catch {
      return 'wait';
    }
  }

  async markWatched(o: {
    imdb: string;
    type: 'movie' | 'series';
    title?: string;
    year?: string;
    season?: number;
    episode?: number;
  }): Promise<boolean> {
    const token = this.settings.get().simklToken;
    if (!token || !this.key() || !o.imdb.startsWith('tt')) return false;
    if (o.type === 'series' && (o.season === undefined || !Number.isFinite(o.season))) return false;
    const body = o.type === 'movie'
      ? { movies: [{ title: o.title, year: Number(o.year) || undefined, ids: { imdb: o.imdb } }] }
      : {
          shows: [{
            title: o.title,
            ids: { imdb: o.imdb },
            seasons: [{
              number: Number(o.season),
              ...(o.episode !== undefined && Number.isFinite(o.episode) ? { episodes: [{ number: Number(o.episode) }] } : {})
            }]
          }]
        };
    try {
      const res = await this.call(`/sync/history?${this.params()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.status === 401) { this.signOut(); return false; }
      this.log.info({ status: res.status, imdb: o.imdb }, 'simkl marked');
      return res.status >= 200 && res.status < 300;
    } catch (err) {
      this.log.warn({ err }, 'simkl mark failed');
      return false;
    }
  }

  async removeWatched(o: { imdb: string; type: 'movie' | 'series'; season?: number; episode?: number }): Promise<boolean> {
    const token = this.settings.get().simklToken;
    if (!token || !this.key() || !o.imdb.startsWith('tt')) return false;
    // Safety guard: never wipe an entire series history when season is omitted.
    if (o.type === 'series' && (o.season === undefined || !Number.isFinite(o.season))) return false;
    const body = o.type === 'movie'
      ? { movies: [{ ids: { imdb: o.imdb } }] }
      : {
          shows: [{
            ids: { imdb: o.imdb },
            seasons: [{
              number: Number(o.season),
              ...(o.episode !== undefined && Number.isFinite(o.episode) ? { episodes: [{ number: Number(o.episode) }] } : {})
            }]
          }]
        };
    try {
      const res = await this.call(`/sync/history/remove?${this.params()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.status === 401) { this.signOut(); return false; }
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  async addToWatchlist(o: { imdb: string; type: 'movie' | 'series'; title?: string; year?: string }): Promise<boolean> {
    const token = this.settings.get().simklToken;
    if (!token || !this.key() || !o.imdb.startsWith('tt')) return false;
    const entry = { to: 'plantowatch', title: o.title, year: Number(o.year) || undefined, ids: { imdb: o.imdb } };
    const body = o.type === 'movie' ? { movies: [entry] } : { shows: [entry] };
    try {
      const res = await this.call(`/sync/add-to-list?${this.params()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.status === 401) { this.signOut(); return false; }
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  /** Pull watched movies/episodes and Plan-to-Watch list from Simkl for bidirectional sync. */
  async pullSync(): Promise<{ ok: boolean; watched: WatchedEntry[]; watchlist: MyListItem[]; error?: string }> {
    const token = this.settings.get().simklToken;
    if (!token || !this.key()) return { ok: false, watched: [], watchlist: [], error: 'Simkl not connected' };
    try {
      const res = await this.call(`/sync/all-items/?extended=full&${this.params()}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` }
      });
      if (res.status === 401) { this.signOut(); return { ok: false, watched: [], watchlist: [], error: 'Simkl session expired' }; }
      if (res.status !== 200) return { ok: false, watched: [], watchlist: [], error: `Simkl HTTP ${res.status}` };
      const parsed = parseSimklAllItems(JSON.parse(res.body || '{}') as Record<string, unknown>);
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, watched: [], watchlist: [], error: (err as Error).message };
    }
  }

  private params(): string {
    return `client_id=${encodeURIComponent(this.key())}&app-name=${APP_NAME}&app-version=${APP_VERSION}`;
  }

  private async call(
    endpoint: string,
    opts: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }
  ): Promise<{ status: number; body: string }> {
    const res = await fetchBuffer(API + endpoint, {
      method: opts.method,
      headers: { accept: 'application/json', 'user-agent': `${APP_NAME}/${APP_VERSION}`, ...opts.headers },
      body: opts.body,
      dispatcher: this.dispatcher,
      timeoutMs: 15000
    });
    return { status: res.status, body: res.body.toString('utf8') };
  }
}

export function parseSimklAllItems(raw: Record<string, unknown>): { watched: WatchedEntry[]; watchlist: MyListItem[] } {
  const watched: WatchedEntry[] = [];
  const watchlist: MyListItem[] = [];
  const nowIso = new Date().toISOString();
  const seenW = new Set<string>();
  const seenL = new Set<string>();

  const pushWatchlist = (imdb: string, type: 'movie' | 'series', title: string, year?: string, addedAt?: string) => {
    if (!imdb || seenL.has(imdb)) return;
    seenL.add(imdb);
    watchlist.push({
      key: imdb, id: imdb, type, name: title,
      poster: `https://images.metahub.space/poster/medium/${imdb}/img`,
      year, addedAt: addedAt || nowIso
    });
  };

  for (const m of Array.isArray(raw.movies) ? (raw.movies as Array<Record<string, unknown>>) : []) {
    const movie = (m.movie ?? {}) as Record<string, unknown>;
    const ids = (movie.ids ?? {}) as Record<string, unknown>;
    const imdb = String(ids.imdb ?? '').trim();
    if (!imdb.startsWith('tt')) continue;
    const title = String(movie.title ?? imdb);
    const year = movie.year ? String(movie.year) : undefined;
    const st = String(m.status ?? '').toLowerCase();
    const at = String(m.last_watched_at ?? m.added_to_watchlist_at ?? nowIso);
    if (st === 'plantowatch') pushWatchlist(imdb, 'movie', title, year, at);
    if (st === 'completed' && !seenW.has(imdb)) {
      seenW.add(imdb);
      watched.push({ key: imdb, imdb, type: 'movie', title, watchedAt: at, source: 'simkl' });
    }
  }

  const showGroups = [
    ...(Array.isArray(raw.shows) ? (raw.shows as Array<Record<string, unknown>>) : []),
    ...(Array.isArray(raw.anime) ? (raw.anime as Array<Record<string, unknown>>) : [])
  ];
  for (const s of showGroups) {
    const show = (s.show ?? {}) as Record<string, unknown>;
    const ids = (show.ids ?? {}) as Record<string, unknown>;
    const imdb = String(ids.imdb ?? '').trim();
    if (!imdb.startsWith('tt')) continue;
    const title = String(show.title ?? imdb);
    const year = show.year ? String(show.year) : undefined;
    const st = String(s.status ?? '').toLowerCase();
    const at = String(s.last_watched_at ?? s.added_to_watchlist_at ?? nowIso);
    if (st === 'plantowatch') pushWatchlist(imdb, 'series', title, year, at);
    for (const sea of Array.isArray(s.seasons) ? (s.seasons as Array<Record<string, unknown>>) : []) {
      const sNum = Number(sea.number ?? 0);
      if (!(sNum >= 1)) continue;
      for (const ep of Array.isArray(sea.episodes) ? (sea.episodes as Array<Record<string, unknown>>) : []) {
        const eNum = Number(ep.number ?? 0);
        if (!(eNum >= 1)) continue;
        const key = `${imdb}:s${sNum}:e${eNum}`;
        if (!seenW.has(key)) {
          seenW.add(key);
          watched.push({
            key, imdb, type: 'series', season: sNum, episode: eNum, title,
            watchedAt: String(ep.watched_at ?? at),
            source: 'simkl'
          });
        }
      }
    }
  }
  return { watched, watchlist };
}
