import { APP_VERSION, compareSemver } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

const REPO = 'mjyoke1111/EasyPlay';
const CACHE_AVAIL_MS = 30 * 60_000;
const CACHE_NONE_MS = 5 * 60_000;
const CACHE_ERR_MS = 60_000;
const RELEASE_TAG_RE = /\/releases\/tag\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i;

function extractReleaseTag(input: string): string {
  if (!input) return '';
  const m = RELEASE_TAG_RE.exec(input);
  return m ? m[1] : '';
}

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
  private cachedOk = false;
  private at = 0;
  private etag = '';

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {}

  private async checkReleasePage(current: string, checkedAt: string): Promise<UpdateInfo | null> {
    const pageRes = await fetchBuffer(
      `https://github.com/${REPO}/releases/latest`,
      {
        headers: { 'user-agent': `EasyPlay/${APP_VERSION}`, accept: 'text/html,application/xhtml+xml' },
        dispatcher: this.dispatcher,
        timeoutMs: 12000
      },
      256 * 1024
    );
    if (pageRes.status < 200 || pageRes.status >= 400) return null;
    const tag =
      extractReleaseTag(pageRes.finalUrl) ||
      extractReleaseTag(pageRes.headers['location'] ?? '') ||
      extractReleaseTag(pageRes.body.toString('utf8'));
    if (!tag) return null;
    const url =
      /^https?:\/\/github\.com\//i.test(pageRes.finalUrl) && /\/releases\/tag\//i.test(pageRes.finalUrl)
        ? pageRes.finalUrl
        : `https://github.com/${REPO}/releases/tag/v${tag}`;
    return {
      current,
      latest: tag,
      url,
      available: compare(tag, current) > 0,
      checkedAt
    };
  }

  async check(force = false): Promise<UpdateInfo> {
    const ttl = !this.cachedOk
      ? CACHE_ERR_MS
      : this.cached?.available
        ? CACHE_AVAIL_MS
        : CACHE_NONE_MS;
    if (!force && this.cached && Date.now() - this.at < ttl) return this.cached;
    const current = APP_VERSION;
    const checkedAt = new Date().toISOString();
    let info: UpdateInfo | null = null;
    let ok = false;
    let primaryErr = '';

    try {
      const headers: Record<string, string> = {
        'user-agent': `EasyPlay/${APP_VERSION}`,
        accept: 'application/vnd.github+json'
      };
      if (this.etag && this.cached && this.cachedOk) {
        headers['if-none-match'] = this.etag;
      }
      const res = await fetchBuffer(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers,
        dispatcher: this.dispatcher,
        timeoutMs: 15000
      });
      if (res.status === 304 && this.cached && this.cachedOk) {
        if (res.headers['etag']) this.etag = res.headers['etag'];
        info = { ...this.cached, checkedAt };
        ok = true;
      } else if (res.status === 404) {
        info = { current, available: false, checkedAt };
        ok = true;
      } else if (res.status === 200) {
        if (res.headers['etag']) this.etag = res.headers['etag'];
        const body = JSON.parse(res.body.toString('utf8')) as {
          tag_name?: string;
          html_url?: string;
          draft?: boolean;
          prerelease?: boolean;
        };
        if (body.draft || body.prerelease) {
          info = { current, available: false, checkedAt };
        } else {
          const latest = String(body.tag_name ?? '').replace(/^v/i, '');
          info = {
            current,
            latest: latest || undefined,
            url: body.html_url,
            available: Boolean(latest) && compare(latest, current) > 0,
            checkedAt
          };
        }
        ok = true;
      } else {
        primaryErr = `GitHub answered HTTP ${res.status}`;
      }
    } catch (err) {
      primaryErr = (err as Error).message || String(err);
    }

    if (!info) {
      try {
        const fallback = await this.checkReleasePage(current, checkedAt);
        if (fallback) {
          info = fallback;
          ok = true;
        }
      } catch (fallbackErr) {
        if (!primaryErr) primaryErr = (fallbackErr as Error).message || String(fallbackErr);
      }
    }

    if (!info) {
      const msg = primaryErr || 'GitHub update check failed';
      this.log.debug({ err: msg }, 'update check failed');
      info = {
        current,
        available: false,
        error: `Can't reach GitHub (${msg.split('\n')[0]})`,
        checkedAt
      };
    }

    this.cached = info;
    this.cachedOk = ok;
    this.at = Date.now();
    return info;
  }
}

export const compare = compareSemver;
