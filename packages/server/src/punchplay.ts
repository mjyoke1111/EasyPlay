import * as crypto from 'node:crypto';
import { APP_VERSION, type AppSettings } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

const CLIENT_ID = 'ppc_3776d09af94f4f1806dc2188';
const API = 'https://punchplay.tv/api/platform/v1';
const SCOPE = 'profile:read playback:read playback:write history:read history:write';

export interface PunchPlayCode {
  user: string;
  device: string;
  page: string;
  interval: number;
  until: number;
}

/** PunchPlay watch tracker (device-code auth + ordered playback event queue). */
export class PunchPlayService {
  private pending: PunchPlayCode | null = null;
  private queue: Promise<void> = Promise.resolve();
  private startedSession = '';

  constructor(
    private settings: JsonStore<AppSettings>,
    private dispatcher: Dispatcher,
    private log: Logger
  ) {}

  signedIn(): boolean { return Boolean(this.settings.get().ppRefresh); }
  status(): boolean { return this.signedIn(); }

  signOut(): void {
    this.settings.update((s) => { s.ppToken = undefined; s.ppRefresh = undefined; s.ppUntil = undefined; });
  }

  async newCode(): Promise<PunchPlayCode> {
    const res = await this.call('/auth/device/code', { client_id: CLIENT_ID, scope: SCOPE }, null);
    if (res.status !== 200) throw new Error(`PunchPlay device code: HTTP ${res.status}`);
    const o = JSON.parse(res.body) as Record<string, unknown>;
    this.pending = {
      user: String(o.user_code),
      device: String(o.device_code),
      page: String(o.verification_uri ?? 'https://punchplay.tv/link'),
      interval: Math.max(5, Number(o.interval ?? 5)),
      until: Date.now() + Number(o.expires_in ?? 600) * 1000
    };
    return this.pending;
  }

  async poll(): Promise<'ok' | 'wait' | 'expired' | 'error'> {
    const code = this.pending;
    if (!code) return 'error';
    if (Date.now() > code.until) return 'expired';
    try {
      const res = await this.call(
        '/auth/device/token',
        { client_id: CLIENT_ID, device_code: code.device, device_id: this.device(), device_name: 'easyPLAY (desktop)' },
        null
      );
      const o = JSON.parse(res.body || '{}') as Record<string, unknown>;
      if (res.status === 200 && o.refresh_token) {
        this.keep(o as Record<string, string>);
        this.pending = null;
        this.log.info('punchplay paired');
        return 'ok';
      }
      if (res.status === 429) {
        code.interval = Math.max(code.interval, res.retryAfter);
        return 'wait';
      }
      const err = String(o.error ?? '');
      if (err === 'authorization_pending') return 'wait';
      if (err === 'slow_down') { code.interval += 5; return 'wait'; }
      if (err === 'expired') return 'expired';
      return res.status >= 500 ? 'wait' : 'error';
    } catch {
      return 'wait';
    }
  }

  private keep(o: Record<string, string>): void {
    this.settings.update((s) => {
      s.ppToken = o.access_token;
      s.ppRefresh = o.refresh_token;
      s.ppUntil = Date.now() + Number(o.expires_in ?? 3600) * 1000;
    });
  }

  private device(): string {
    const existing = this.settings.get().ppDevice;
    if (existing) return existing;
    const d = crypto.randomUUID();
    this.settings.update((st) => { st.ppDevice = d; });
    return d;
  }

  private refreshInflight: Promise<string | null> | null = null;

  private async token(renew: boolean): Promise<string | null> {
    const s = this.settings.get();
    if (!this.signedIn()) return null;
    if (!renew && Date.now() < (s.ppUntil ?? 0) - 60_000) return s.ppToken ?? null;
    if (this.refreshInflight) return this.refreshInflight;
    this.refreshInflight = (async (): Promise<string | null> => {
      try {
        const cur = this.settings.get();
        if (!cur.ppRefresh) return null;
        if (!renew && Date.now() < (cur.ppUntil ?? 0) - 60_000) return cur.ppToken ?? null;
        const res = await this.call('/auth/refresh', { client_id: CLIENT_ID, refresh_token: cur.ppRefresh }, null);
        const o = JSON.parse(res.body || '{}') as Record<string, unknown>;
        if (res.status === 200 && o.refresh_token) {
          this.keep(o as Record<string, string>);
          return String(o.access_token);
        }
        if (res.status === 400 || res.status === 401) this.signOut();
        return null;
      } catch {
        return null;
      }
    })().finally(() => {
      this.refreshInflight = null;
    });
    return this.refreshInflight;
  }

  scrobble(
    action: 'start' | 'pause' | 'stop',
    imdb: string,
    title: string,
    episode: number[] | null,
    positionMs: number,
    durationMs: number,
    session: string
  ): void {
    if (!this.signedIn() || !imdb.startsWith('tt') || durationMs <= 0 || (episode !== null && episode[1] < 1)) return;
    const act = action === 'start' && session === this.startedSession ? 'resume' : action;
    if (action === 'start') this.startedSession = session;
    const at = Date.now();
    const progress = Math.max(0, Math.min(1, positionMs / durationMs));
    this.queue = this.queue.then(async () => {
      try {
        const body: Record<string, unknown> = {
          event_id: crypto.randomUUID(),
          event_created_at: at,
          media_type: episode === null ? 'movie' : 'episode',
          title: title?.trim() || imdb,
          imdb_id: imdb,
          progress: Math.round(progress * 10000) / 10000,
          position_seconds: Math.floor(positionMs / 1000),
          duration_seconds: Math.floor(durationMs / 1000),
          device_id: this.device(),
          playback_session_id: session,
          client_version: '1.0.0',
          ...(episode ? { season: episode[0], episode: episode[1] } : {}),
          ...(act === 'stop' ? { watched_threshold: 0.8 } : {})
        };
        let renew = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const t = await this.token(renew);
          if (!t) return;
          const res = await this.call(`/playback/${act}`, body, t);
          this.log.info({ act, status: res.status }, 'punchplay scrobble');
          if (res.status === 401 && attempt === 0) { renew = true; continue; }
          if (res.status === 429 && attempt === 0) {
            await new Promise((r) => setTimeout(r, Math.min(60, res.retryAfter) * 1000));
            continue;
          }
          return;
        }
      } catch (err) {
        this.log.warn({ err }, 'punchplay scrobble failed');
      }
    });
  }

  private async call(endpoint: string, body: Record<string, unknown>, token: string | null) {
    const headers: Record<string, string> = {
      'user-agent': `EasyPlay/${APP_VERSION}`,
      accept: 'application/json',
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    };
    try {
      const res = await fetchBuffer(API + endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        dispatcher: this.dispatcher,
        timeoutMs: 15000
      });
      return { status: res.status, retryAfter: Number(res.headers['retry-after'] ?? 5) || 5, body: res.body.toString('utf8') };
    } catch (err) {
      this.log.debug({ err, path: endpoint }, 'punchplay call failed');
      return { status: 503, retryAfter: 5, body: '{}' };
    }
  }
}
