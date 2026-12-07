import * as crypto from 'node:crypto';
import { APP_VERSION, type AppSettings, type MyListItem, type WatchedEntry } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

const TRAKT = 'https://api.trakt.tv';
const ANILIST = 'https://graphql.anilist.co';
const MAL_API = 'https://api.myanimelist.net/v2';
const MAL_TOKEN_URL = 'https://myanimelist.net/v1/oauth2/token';
const MAL_AUTH_URL = 'https://myanimelist.net/v1/oauth2/authorize';
const UA = `EasyPlay/${APP_VERSION}`;

const randomVerifier = (): string => crypto.randomBytes(48).toString('base64url').slice(0, 64);

export interface TraktCode {
  user: string;
  device: string;
  page: string;
  interval: number;
  until: number;
}

/** Watch-tracking sync for Trakt, AniList, and MyAnimeList. */
export class TrackingService {
  private pending: TraktCode | null = null;
  private malVerifier: string | null = null;
  private malState: string | null = null;

  constructor(
    private settings: JsonStore<AppSettings>,
    private dispatcher: Dispatcher,
    private log: Logger
  ) {}

  /* ---- Trakt ---- */

  signedInTrakt(): boolean {
    return Boolean(this.settings.get().traktRefresh);
  }

  private traktPost(endpoint: string, clientId: string, body: Record<string, unknown>, token?: string) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': clientId,
      'user-agent': UA
    };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetchBuffer(`${TRAKT}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      dispatcher: this.dispatcher
    });
  }

  private saveTraktTokens(o: Record<string, unknown>): string {
    const access = String(o.access_token ?? '');
    this.settings.update((st) => {
      st.traktToken = access;
      st.traktRefresh = String(o.refresh_token ?? '');
      st.traktUntil = Date.now() + Number(o.expires_in ?? 7_776_000) * 1000;
    });
    return access;
  }

  async traktStartPairing(clientId: string, clientSecret: string): Promise<TraktCode> {
    const res = await this.traktPost('/oauth/device/code', clientId, { client_id: clientId });
    if (res.status !== 200) throw new Error(`Trakt device code: HTTP ${res.status}`);
    const o = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    this.pending = {
      user: String(o.user_code),
      device: String(o.device_code),
      page: String(o.verification_url ?? 'https://trakt.tv/activate'),
      interval: Math.max(5, Number(o.interval ?? 5)),
      until: Date.now() + Number(o.expires_in ?? 600) * 1000
    };
    this.settings.update((s) => { s.traktClientId = clientId; s.traktClientSecret = clientSecret; });
    return this.pending;
  }

  async traktPoll(): Promise<'ok' | 'wait' | 'slow' | 'expired' | 'error'> {
    const code = this.pending;
    const s = this.settings.get();
    if (!code || !s.traktClientId) return 'error';
    if (Date.now() > code.until) return 'expired';
    try {
      const res = await this.traktPost('/oauth/device/token', s.traktClientId, {
        code: code.device,
        client_id: s.traktClientId,
        client_secret: s.traktClientSecret ?? ''
      });
      if (res.status === 200) {
        this.saveTraktTokens(JSON.parse(res.body.toString('utf8')) as Record<string, unknown>);
        this.pending = null;
        this.log.info('trakt paired');
        return 'ok';
      }
      if (res.status === 400) return 'wait';
      if (res.status === 429) return 'slow';
      return res.status === 410 ? 'expired' : 'error';
    } catch {
      return 'wait';
    }
  }

  private traktRefreshInflight: Promise<string | null> | null = null;

  private async traktToken(): Promise<string | null> {
    const s = this.settings.get();
    if (!s.traktRefresh) return null;
    if (Date.now() < (s.traktUntil ?? 0) - 86_400_000) return s.traktToken ?? null;
    if (this.traktRefreshInflight) return this.traktRefreshInflight;
    this.traktRefreshInflight = (async (): Promise<string | null> => {
      try {
        const cur = this.settings.get();
        if (!cur.traktRefresh) return null;
        if (Date.now() < (cur.traktUntil ?? 0) - 86_400_000) return cur.traktToken ?? null;
        const res = await this.traktPost('/oauth/token', cur.traktClientId ?? '', {
          refresh_token: cur.traktRefresh,
          client_id: cur.traktClientId ?? '',
          client_secret: cur.traktClientSecret ?? '',
          redirect_uri: 'urn:ietf:wg:oauth:2.0:oob',
          grant_type: 'refresh_token'
        });
        if (res.status !== 200) {
          if (res.status === 400 || res.status === 401) {
            this.settings.update((st) => { st.traktToken = undefined; st.traktRefresh = undefined; });
          }
          return null;
        }
        return this.saveTraktTokens(JSON.parse(res.body.toString('utf8')) as Record<string, unknown>);
      } catch {
        return null;
      }
    })().finally(() => {
      this.traktRefreshInflight = null;
    });
    return this.traktRefreshInflight;
  }

  async traktScrobble(action: 'start' | 'pause' | 'stop', imdb: string, episode: number[] | null, progressPct: number): Promise<void> {
    if (!this.signedInTrakt() || !imdb.startsWith('tt')) return;
    const token = await this.traktToken();
    if (!token) return;
    const body: Record<string, unknown> = { progress: Math.round(Math.max(0, Math.min(100, progressPct)) * 100) / 100 };
    if (!episode) body.movie = { ids: { imdb } };
    else {
      body.show = { ids: { imdb } };
      body.episode = { season: episode[0], number: episode[1] };
    }
    try {
      const res = await this.traktPost(`/scrobble/${action}`, this.settings.get().traktClientId ?? '', body, token);
      this.log.info({ action, status: res.status }, 'trakt scrobble');
    } catch (err) {
      this.log.warn({ err }, 'trakt scrobble failed');
    }
  }

  private traktGet(endpoint: string, clientId: string, token: string) {
    return fetchBuffer(`${TRAKT}${endpoint}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': clientId,
        authorization: `Bearer ${token}`,
        'user-agent': UA
      },
      dispatcher: this.dispatcher,
      timeoutMs: 12000
    });
  }

  async traktMarkWatched(
    imdb: string,
    type: 'movie' | 'series',
    season?: number,
    episode?: number,
    watched = true
  ): Promise<boolean> {
    if (!this.signedInTrakt() || !imdb.startsWith('tt')) return false;
    // Safety guard: never accidentally wipe or mark an entire series history when season is omitted.
    if (type === 'series' && (season === undefined || season === null || !Number.isFinite(season))) return false;
    const token = await this.traktToken();
    const clientId = this.settings.get().traktClientId ?? '';
    if (!token || !clientId) return false;
    const body = type === 'movie'
      ? { movies: [{ ids: { imdb } }] }
      : {
          shows: [{
            ids: { imdb },
            seasons: [{
              number: season!,
              ...(episode !== undefined && episode !== null && Number.isFinite(episode) ? { episodes: [{ number: episode }] } : {})
            }]
          }]
        };
    try {
      const res = await this.traktPost(watched ? '/sync/history' : '/sync/history/remove', clientId, body, token);
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  async traktWatchlistAdd(imdb: string, type: 'movie' | 'series'): Promise<boolean> {
    if (!this.signedInTrakt() || !imdb.startsWith('tt')) return false;
    const token = await this.traktToken();
    const clientId = this.settings.get().traktClientId ?? '';
    if (!token || !clientId) return false;
    const body = type === 'movie' ? { movies: [{ ids: { imdb } }] } : { shows: [{ ids: { imdb } }] };
    try {
      const res = await this.traktPost('/sync/watchlist', clientId, body, token);
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  /** Pull watched movies/episodes and Watchlist from Trakt for bidirectional sync. */
  async traktPullSync(): Promise<{ ok: boolean; watched: WatchedEntry[]; watchlist: MyListItem[]; error?: string }> {
    if (!this.signedInTrakt()) return { ok: false, watched: [], watchlist: [], error: 'Trakt not connected' };
    const token = await this.traktToken();
    const clientId = this.settings.get().traktClientId ?? '';
    if (!token || !clientId) return { ok: false, watched: [], watchlist: [], error: 'Trakt token unavailable' };
    try {
      const [wMov, wShow, lMov, lShow] = await Promise.all([
        this.traktGet('/sync/watched/movies', clientId, token),
        this.traktGet('/sync/watched/shows', clientId, token),
        this.traktGet('/sync/watchlist/movies', clientId, token),
        this.traktGet('/sync/watchlist/shows', clientId, token)
      ]);
      const statuses = [wMov.status, wShow.status, lMov.status, lShow.status];
      if (statuses.every((st) => st >= 400)) {
        return { ok: false, watched: [], watchlist: [], error: `Trakt HTTP ${statuses[0]}` };
      }
      const parseArr = (r: { status: number; body: Buffer }): unknown[] => {
        if (r.status !== 200) return [];
        try { const v = JSON.parse(r.body.toString('utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
      };
      const parsed = parseTraktSyncPayloads(parseArr(wMov), parseArr(wShow), parseArr(lMov), parseArr(lShow));
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, watched: [], watchlist: [], error: (err as Error).message };
    }
  }

  /* ---- AniList ---- */

  signedInAniList(): boolean {
    return Boolean(this.settings.get().aniListToken);
  }

  async aniListWatched(anilistId: number, episode: number): Promise<void> {
    const token = this.settings.get().aniListToken;
    if (!token || !anilistId || episode <= 0) return;
    const gql = async (query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await fetchBuffer(ANILIST, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}`, 'user-agent': UA },
        body: JSON.stringify({ query, variables }),
        dispatcher: this.dispatcher
      });
      return JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    };
    try {
      const have = await gql('query($id:Int){Media(id:$id,type:ANIME){episodes mediaListEntry{progress status}}}', { id: anilistId });
      const media = ((have.data as Record<string, unknown>)?.Media ?? {}) as Record<string, unknown>;
      const entry = media.mediaListEntry as { progress?: number } | null | undefined;
      if (entry && (entry.progress ?? 0) >= episode) return;
      const total = Number(media.episodes ?? 0);
      await gql(
        'mutation($id:Int,$p:Int,$s:MediaListStatus){SaveMediaListEntry(mediaId:$id,progress:$p,status:$s){id}}',
        { id: anilistId, p: episode, s: total > 0 && episode >= total ? 'COMPLETED' : 'CURRENT' }
      );
      this.log.info({ anilistId, episode }, 'anilist progress saved');
    } catch (err) {
      this.log.warn({ err }, 'anilist progress failed');
    }
  }

  /* ---- MyAnimeList ---- */

  signedInMal(): boolean {
    return Boolean(this.settings.get().malToken);
  }

  async malWatched(malId: number, episode: number): Promise<void> {
    const s = this.settings.get();
    let token = s.malToken;
    if (!token || !malId || episode <= 0) return;
    if (Date.now() >= (s.malUntil ?? 0) - 86_400_000 && s.malRefresh) {
      try {
        const form = new URLSearchParams({
          client_id: s.malClientId ?? '',
          grant_type: 'refresh_token',
          refresh_token: s.malRefresh
        });
        const res = await fetchBuffer(MAL_TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
          body: form.toString(),
          dispatcher: this.dispatcher
        });
        if (res.status === 200) {
          const o = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
          token = String(o.access_token ?? '');
          this.settings.update((st) => {
            st.malToken = token;
            st.malRefresh = String(o.refresh_token ?? s.malRefresh);
            st.malUntil = Date.now() + Number(o.expires_in ?? 2_678_400) * 1000;
          });
        }
      } catch { /* keep old token */ }
    }
    try {
      const form = new URLSearchParams({ num_watched_episodes: String(episode), status: 'watching' });
      const res = await fetchBuffer(`${MAL_API}/anime/${malId}/my_list_status`, {
        method: 'PUT',
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${token}`, 'user-agent': UA },
        body: form.toString(),
        dispatcher: this.dispatcher
      });
      this.log.info({ malId, episode, status: res.status }, 'mal progress');
    } catch (err) {
      this.log.warn({ err }, 'mal progress failed');
    }
  }

  malAuthUrl(clientId: string, redirectUri: string): string {
    this.malVerifier = randomVerifier();
    this.malState = randomVerifier().slice(0, 16);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      code_challenge: this.malVerifier,
      code_challenge_method: 'plain',
      state: this.malState,
      redirect_uri: redirectUri
    });
    return `${MAL_AUTH_URL}?${params}`;
  }

  async malExchange(code: string, redirectUri: string, state?: string): Promise<boolean> {
    if (!this.malVerifier) throw new Error('no MAL sign-in in progress — press Connect again');
    if (!this.malState || !state || state !== this.malState) throw new Error('the sign-in state did not match');
    const form = new URLSearchParams({
      client_id: this.settings.get().malClientId ?? '',
      code,
      code_verifier: this.malVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    });
    const res = await fetchBuffer(MAL_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      dispatcher: this.dispatcher,
      timeoutMs: 20000
    });
    if (res.status >= 400) throw new Error(`MAL refused the code (HTTP ${res.status})`);
    const o = JSON.parse(res.body.toString('utf8')) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!o.access_token) throw new Error('MAL sent no access token');
    this.settings.update((s) => {
      s.malToken = o.access_token;
      s.malRefresh = o.refresh_token;
      s.malUntil = Date.now() + Number(o.expires_in ?? 2_592_000) * 1000;
    });
    this.malVerifier = null;
    this.malState = null;
    this.log.info('mal paired');
    return true;
  }

  status(): { trakt: boolean; anilist: boolean; mal: boolean } {
    return { trakt: this.signedInTrakt(), anilist: this.signedInAniList(), mal: this.signedInMal() };
  }
}

export function parseTraktSyncPayloads(
  watchedMovies: unknown[],
  watchedShows: unknown[],
  watchlistMovies: unknown[],
  watchlistShows: unknown[]
): { watched: WatchedEntry[]; watchlist: MyListItem[] } {
  const watched: WatchedEntry[] = [];
  const watchlist: MyListItem[] = [];
  const nowIso = new Date().toISOString();
  const seenW = new Set<string>();
  const seenL = new Set<string>();

  for (const item of watchedMovies) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const m = (row.movie ?? {}) as Record<string, unknown>;
    const imdb = String(((m.ids ?? {}) as Record<string, unknown>).imdb ?? '').trim();
    if (!imdb.startsWith('tt') || seenW.has(imdb)) continue;
    seenW.add(imdb);
    watched.push({ key: imdb, imdb, type: 'movie', title: String(m.title ?? imdb), watchedAt: String(row.last_watched_at ?? nowIso), source: 'trakt' });
  }
  for (const item of watchedShows) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const sh = (row.show ?? {}) as Record<string, unknown>;
    const imdb = String(((sh.ids ?? {}) as Record<string, unknown>).imdb ?? '').trim();
    if (!imdb.startsWith('tt')) continue;
    const title = String(sh.title ?? imdb);
    for (const sea of Array.isArray(row.seasons) ? (row.seasons as Array<Record<string, unknown>>) : []) {
      const sNum = Number(sea.number ?? 0);
      if (!(sNum >= 1)) continue;
      for (const ep of Array.isArray(sea.episodes) ? (sea.episodes as Array<Record<string, unknown>>) : []) {
        const eNum = Number(ep.number ?? 0);
        if (!(eNum >= 1)) continue;
        const key = `${imdb}:s${sNum}:e${eNum}`;
        if (seenW.has(key)) continue;
        seenW.add(key);
        watched.push({ key, imdb, type: 'series', season: sNum, episode: eNum, title, watchedAt: String(ep.last_watched_at ?? row.last_watched_at ?? nowIso), source: 'trakt' });
      }
    }
  }
  const addList = (arr: unknown[], type: 'movie' | 'series') => {
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const media = (type === 'movie' ? row.movie : row.show) as Record<string, unknown> | undefined;
      if (!media) continue;
      const imdb = String(((media.ids ?? {}) as Record<string, unknown>).imdb ?? '').trim();
      if (!imdb.startsWith('tt') || seenL.has(imdb)) continue;
      seenL.add(imdb);
      watchlist.push({
        key: imdb, id: imdb, type, name: String(media.title ?? imdb),
        poster: `https://images.metahub.space/poster/medium/${imdb}/img`,
        year: media.year ? String(media.year) : undefined,
        addedAt: String(row.listed_at ?? nowIso)
      });
    }
  };
  addList(watchlistMovies, 'movie');
  addList(watchlistShows, 'series');
  return { watched, watchlist };
}
