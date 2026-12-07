import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOCKED_HOSTS } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import { getNativeAddon } from './native';

/** Domain blocklist: HaGeZi Pro mini + pop-up-ads wildcard lists, refreshed weekly. */
const SOURCES = [
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.mini-onlydomains.txt',
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/popupads-onlydomains.txt'
];
const WEEK = 7 * 24 * 3600 * 1000;
const SEED_ARRAY = [...BLOCKED_HOSTS];

export class Blocklist {
  private readonly file: string;
  private hosts = new Set<string>(BLOCKED_HOSTS);
  private useNative = false;
  private lastLoad = 0;

  constructor(
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger
  ) {
    this.file = path.join(dataDir, 'blocklist.txt');
    const native = getNativeAddon();
    const canNative = Boolean(native?.loadBlocklistNative && native?.isHostBlockedNative && native?.blocklistSizeNative);
    try {
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        if (canNative) {
          const n = native!.loadBlocklistNative!(text, SEED_ARRAY);
          if (n >= SEED_ARRAY.length) {
            this.useNative = true;
            this.hosts.clear(); // Free V8 Set memory — domains now live in Rust native memory
          }
        } else {
          const set = read(text, new Set(this.hosts));
          if (set.size > this.hosts.size) this.hosts = set;
        }
        this.lastLoad = fs.statSync(this.file).mtimeMs;
      } else if (canNative) {
        native!.loadBlocklistNative!('', SEED_ARRAY);
        this.useNative = true;
        this.hosts.clear();
      }
    } catch { /* keep embedded */ }
    if (!this.lastLoad || Date.now() - this.lastLoad > WEEK) void this.refresh();
  }

  /** Fetch weekly lists in parallel; keeps existing set if response is too small/offline. */
  async refresh(): Promise<boolean> {
    const parts: string[] = [];
    const results = await Promise.allSettled(
      SOURCES.map((url) => fetchBuffer(url, { dispatcher: this.dispatcher, timeoutMs: 30000 }))
    );
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value.status < 400) parts.push(r.value.body.toString('utf8'));
      else if (r.status === 'rejected') this.log.debug({ err: r.reason }, 'blocklist source failed');
    }
    if (!parts.length) return false;
    const combined = parts.join('\n');
    const native = getNativeAddon();
    if (native?.loadBlocklistNative && native?.isHostBlockedNative && native?.blocklistSizeNative) {
      // Quick line count guard before replacing live native set
      const estLines = combined.split('\n').length;
      if (estLines < 10000) return false;
      const count = native.loadBlocklistNative(combined, SEED_ARRAY);
      if (count < 10000) return false;
      this.useNative = true;
      this.hosts.clear();
      this.lastLoad = Date.now();
      this.persistAsync(combined);
      this.log.info({ domains: count, native: true }, 'blocklist refreshed');
      return true;
    }
    const fresh = read(combined, new Set<string>(BLOCKED_HOSTS));
    if (fresh.size < 10000) return false;
    this.hosts = fresh;
    this.useNative = false;
    this.lastLoad = Date.now();
    this.persistAsync([...fresh].join('\n'));
    this.log.info({ domains: fresh.size }, 'blocklist refreshed');
    return true;
  }

  private persistAsync(content: string): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    void fs.promises.writeFile(tmp, content)
      .then(() => fs.promises.rename(tmp, this.file))
      .catch(() => fs.promises.unlink(tmp).catch(() => undefined));
  }

  size(): number {
    if (this.useNative) {
      const n = getNativeAddon()?.blocklistSizeNative?.();
      if (typeof n === 'number') return n;
    }
    return this.hosts.size;
  }

  /** True for the host or any parent domain on the list. */
  blocked(host: string): boolean {
    if (this.useNative) {
      const fn = getNativeAddon()?.isHostBlockedNative;
      if (fn) return fn(host);
    }
    const h = host.toLowerCase().replace(/\.+$/, '');
    if (this.hosts.has(h)) return true;
    const lastDot = h.lastIndexOf('.');
    if (lastDot <= 0) return false;
    for (let pos = h.indexOf('.'); pos !== -1 && pos < lastDot; pos = h.indexOf('.', pos + 1)) {
      if (this.hosts.has(h.slice(pos + 1))) return true;
    }
    return false;
  }
}

/** Zero-array line scanner: trims whitespace/\r, lowercases, and skips blank/comment lines. */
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
    if (s < e && text.charCodeAt(s) !== 35) {
      const line = s === 0 && e === len ? text : text.slice(s, e);
      into.add(line.toLowerCase());
    }
    start = end + 1;
  }
  return into;
}
