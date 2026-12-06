import { APP_VERSION } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

const REPO = 'mjyoke1111/EasyPlay';
const CACHE_MS = 3600_000;

export interface UpdateInfo {
  current: string;
  latest?: string;
  url?: string;
  available: boolean;
  checkedAt?: string;
  error?: string;
}

export class UpdateService {
  private cached: UpdateInfo | null = null;
  private at = 0;

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  async check(force = false): Promise<UpdateInfo> {
    if (!force && this.cached && Date.now() - this.at < CACHE_MS) return this.cached;
    const current = APP_VERSION;
    const checkedAt = new Date().toISOString();
    let info: UpdateInfo;
    try {
      const res = await fetchBuffer(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { 'user-agent': `EasyPlay/${APP_VERSION}`, accept: 'application/vnd.github+json' },
        dispatcher: this.dispatcher,
        timeoutMs: 15000
      });
      if (res.status === 404) {
        info = { current, available: false, checkedAt };
      } else if (res.status !== 200) {
        throw new Error(`GitHub answered HTTP ${res.status}`);
      } else {
        const body = JSON.parse(res.body.toString('utf8')) as { tag_name?: string; html_url?: string };
        const latest = String(body.tag_name ?? '').replace(/^v/i, '');
        info = {
          current,
          latest: latest || undefined,
          url: body.html_url,
          available: Boolean(latest) && compare(latest, current) > 0,
          checkedAt
        };
      }
    } catch (err) {
      this.log.debug({ err }, 'update check failed');
      info = {
        current,
        available: false,
        error: `Can't reach GitHub (${(err as Error).message.split('\n')[0]})`,
        checkedAt
      };
    }
    this.cached = info;
    this.at = Date.now();
    return info;
  }
}

/** 1 when a is newer than b, -1 when older, 0 when equal (numeric parts). */
export function compare(a: string, b: string): number {
  const pa = a.split(/[.\-+]/).map((n) => Number(n) || 0);
  const pb = b.split(/[.\-+]/).map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
