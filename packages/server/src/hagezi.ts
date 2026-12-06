import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOCKED_HOSTS } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

/** Domain blocklist: HaGeZi Pro mini + pop-up-ads wildcard lists, refreshed weekly. */
const SOURCES = [
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.mini-onlydomains.txt',
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/popupads-onlydomains.txt'
];
const WEEK = 7 * 24 * 3600 * 1000;

export class Blocklist {
  private readonly file: string;
  private hosts = new Set<string>(BLOCKED_HOSTS);
  private lastLoad = 0;

  constructor(
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {
    this.file = path.join(dataDir, 'blocklist.txt');
    try {
      if (fs.existsSync(this.file)) {
        const set = read(fs.readFileSync(this.file, 'utf8'), new Set(this.hosts));
        if (set.size > this.hosts.size) this.hosts = set;
        this.lastLoad = fs.statSync(this.file).mtimeMs;
      }
    } catch { /* keep embedded */ }
    if (!this.lastLoad || Date.now() - this.lastLoad > WEEK) void this.refresh();
  }

  /** Fetch weekly lists in parallel; keeps existing set if response is too small/offline. */
  async refresh(): Promise<boolean> {
    const fresh = new Set<string>();
    const results = await Promise.allSettled(
      SOURCES.map((url) => fetchBuffer(url, { dispatcher: this.dispatcher, timeoutMs: 30000 }))
    );
    for (const r of results) {
      if (r.status === 'fulfilled') read(r.value.body.toString('utf8'), fresh);
      else this.log.debug({ err: r.reason }, 'blocklist source failed');
    }
    if (fresh.size < 10000) return false;
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, [...fresh].join('\n'));
      fs.renameSync(tmp, this.file);
    } catch { /* non-fatal */ }
    this.hosts = fresh;
    this.lastLoad = Date.now();
    this.log.info({ domains: fresh.size }, 'blocklist refreshed');
    return true;
  }

  size(): number {
    return this.hosts.size;
  }

  /** True for the host or any parent domain on the list. */
  blocked(host: string): boolean {
    const h = host.toLowerCase();
    if (this.hosts.has(h)) return true;
    const lastDot = h.lastIndexOf('.');
    if (lastDot <= 0) return false;
    for (let pos = h.indexOf('.'); pos !== -1 && pos < lastDot; pos = h.indexOf('.', pos + 1)) {
      if (this.hosts.has(h.slice(pos + 1))) return true;
    }
    return false;
  }
}

/** Zero-array line scanner: trims whitespace/\r and skips blank/comment lines. */
function read(text: string, into: Set<string>): Set<string> {
  const len = text.length;
  let start = 0;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    let s = start;
    let e = end;
    while (s < e && text.charCodeAt(s) <= 32) s += 1;
    while (e > s && text.charCodeAt(e - 1) <= 32) e -= 1;
    if (s < e && text.charCodeAt(s) !== 35) into.add(s === 0 && e === len ? text : text.slice(s, e));
    start = end + 1;
  }
  return into;
}
