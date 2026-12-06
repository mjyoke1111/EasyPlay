import type { AppSettings } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import type { JsonStore } from './storage';

const API = 'https://api.simkl.com';
const APP_NAME = 'easyplay';
const APP_VERSION = '1.0.0';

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
      if (o.device_code) return 'expired';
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
    const body = o.type === 'movie'
      ? { movies: [{ title: o.title, year: Number(o.year) || undefined, ids: { imdb: o.imdb } }] }
      : { shows: [{ title: o.title, ids: { imdb: o.imdb }, seasons: [{ number: Number(o.season ?? 1), episodes: [{ number: Number(o.episode ?? 1) }] }] }] };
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
