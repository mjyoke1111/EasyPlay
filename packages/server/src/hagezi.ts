import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOCKED_HOSTS } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import * as nativeMod from './native';
import { getNativeAddon } from './native';

type ModLoadBlocklistFn = (text: string, minDomains?: number) => number | null;
type ExtendedNativeMod = typeof nativeMod & {
  loadBlocklistNative?: ModLoadBlocklistFn;
};

/** Domain blocklist: HaGeZi Pro mini + pop-up-ads wildcard lists, refreshed weekly. */
const SOURCES = [
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.mini-onlydomains.txt',
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/popupads-onlydomains.txt'
];
const WEEK = 7 * 24 * 3600 * 1000;
const MIN_REFRESH_DOMAINS = 10000;
const HOSTS_PREFIX_RE = /^(?:0\.0\.0\.0|127\.0\.0\.1)\s+/;
const SEED_ARRAY = [...BLOCKED_HOSTS].map((h) => normalizeDomain(h)).filter(Boolean);
let blocklistTmpSeq = 0;

export interface BlocklistOptions {
  sources?: string[];
  allowLoopback?: boolean;
  nativeHooks?: {
    getAddon?: typeof getNativeAddon;
    modLoad?: ModLoadBlocklistFn;
  };
}

function normalizeDomain(raw: string): string {
  let s = 0;
  let e = raw.length;
  while (s < e && raw.charCodeAt(s) <= 32) s += 1;
  while (e > s && (raw.charCodeAt(e - 1) <= 32 || raw.charCodeAt(e - 1) === 46)) e -= 1;
  if (s >= e) return '';
  return (s === 0 && e === raw.length ? raw : raw.slice(s, e)).toLowerCase();
}

export function parseBlocklistLine(raw: string): string {
  const len = raw.length;
  let s = 0;
  let e = len;
  while (s < e && raw.charCodeAt(s) <= 32) s += 1;
  while (e > s && raw.charCodeAt(e - 1) <= 32) e -= 1;
  if (s >= e || raw.charCodeAt(s) === 35 /* # */) return '';
  let line = s === 0 && e === len ? raw : raw.slice(s, e);
  if (line === '0.0.0.0' || line === '127.0.0.1') return '';
  // Parity with Rust adblock.rs: require whitespace after hosts-format prefix and strip inline # comments
  if (HOSTS_PREFIX_RE.test(line)) {
    line = line.replace(HOSTS_PREFIX_RE, '');
  }
  const hashIdx = line.indexOf('#');
  if (hashIdx !== -1) line = line.slice(0, hashIdx);
  if (!line) return '';
  return normalizeDomain(line);
}

/** Zero-array domain line counter with early exit once `threshold` valid entries are seen. */
function hasAtLeastDomains(text: string, threshold: number): boolean {
  const len = text.length;
  let start = 0;
  let count = 0;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    let s = start;
    let e = end;
    while (s < e && text.charCodeAt(s) <= 32) s += 1;
    while (e > s && text.charCodeAt(e - 1) <= 32) e -= 1;
    if (s < e && text.charCodeAt(s) !== 35 /* # */) {
      const domain = parseBlocklistLine(s === 0 && e === len ? text : text.slice(s, e));
      if (domain) {
        count += 1;
        if (count >= threshold) return true;
      }
    }
    start = end + 1;
  }
  return count >= threshold;
}

export class Blocklist {
  private readonly file: string;
  private readonly sources: string[];
  private readonly allowLoopback: boolean;
  private readonly getAddon: typeof getNativeAddon;
  private readonly getModLoad: () => ModLoadBlocklistFn | undefined;
  private hosts = new Set<string>(SEED_ARRAY);
  private useNative = false;
  private lastLoad = 0;
  private refreshInflight: Promise<boolean> | null = null;

  constructor(
    dataDir: string,
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    opts?: BlocklistOptions
  ) {
    this.file = path.join(dataDir, 'blocklist.txt');
    this.sources = opts?.sources?.length ? opts.sources : SOURCES;
    this.allowLoopback = Boolean(opts?.allowLoopback);
    this.getAddon = opts?.nativeHooks?.getAddon ?? getNativeAddon;
    const injectedModLoad = opts?.nativeHooks && 'modLoad' in opts.nativeHooks ? opts.nativeHooks.modLoad : undefined;
    const hasInjectedModLoad = Boolean(opts?.nativeHooks && 'modLoad' in opts.nativeHooks);
    this.getModLoad = () => (hasInjectedModLoad ? injectedModLoad : (nativeMod as ExtendedNativeMod).loadBlocklistNative);
    const native = this.getAddon();
    const modLoad = this.getModLoad();
    const canNative = Boolean((typeof modLoad === 'function' || native?.loadBlocklistNative) && native?.isHostBlockedNative && native?.blocklistSizeNative);
    const loadNativeWithSeeds = (text: string, minDomains = 0): number | null => {
      if (typeof modLoad === 'function') {
        const merged = text ? `${SEED_ARRAY.join('\n')}\n${text}` : SEED_ARRAY.join('\n');
        const n = modLoad(merged, minDomains);
        if (typeof n === 'number') {
          return n >= Math.max(minDomains, SEED_ARRAY.length) ? n : null;
        }
      }
      if (native?.loadBlocklistNative) {
        const n = native.loadBlocklistNative(text, SEED_ARRAY, minDomains);
        if (typeof n === 'number' && n >= Math.max(minDomains, SEED_ARRAY.length)) return n;
      }
      return null;
    };
    try {
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        if (canNative) {
          try {
            const n = loadNativeWithSeeds(text, 0);
            if (n !== null) {
              this.useNative = true;
              this.hosts.clear(); // Free V8 Set memory — domains now live in Rust native memory
            } else {
              const set = read(text, new Set(this.hosts));
              if (set.size > this.hosts.size) this.hosts = set;
            }
          } catch {
            const set = read(text, new Set(this.hosts));
            if (set.size > this.hosts.size) this.hosts = set;
          }
        } else {
          const set = read(text, new Set(this.hosts));
          if (set.size > this.hosts.size) this.hosts = set;
        }
        this.lastLoad = fs.statSync(this.file).mtimeMs;
      } else if (canNative) {
        try {
          if (loadNativeWithSeeds('', 0) !== null) {
            this.useNative = true;
            this.hosts.clear();
          }
        } catch { /* keep JS Set fallback */ }
      }
    } catch { /* keep embedded */ }
    if (!this.lastLoad || Date.now() - this.lastLoad > WEEK) void this.refresh();
  }

  /** Fetch weekly lists in parallel; keeps existing set if response is too small/offline. */
  async refresh(): Promise<boolean> {
    if (this.refreshInflight) return this.refreshInflight;
    const job = (async (): Promise<boolean> => {
      const parts: string[] = [];
      const results = await Promise.allSettled(
        this.sources.map((url) => fetchBuffer(url, { dispatcher: this.dispatcher, timeoutMs: 30000, allowLoopback: this.allowLoopback }))
      );
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value.status < 400) parts.push(r.value.body.toString('utf8'));
        else if (r.status === 'rejected') this.log.debug({ err: r.reason }, 'blocklist source failed');
      }
      if (!parts.length) return false;
      const combined = parts.join('\n');
      const native = this.getAddon();
      const modLoad = this.getModLoad();
      if ((typeof modLoad === 'function' || native?.loadBlocklistNative) && native?.isHostBlockedNative && native?.blocklistSizeNative) {
        // Zero-allocation real-domain line count guard before replacing live native set
        if (!hasAtLeastDomains(combined, MIN_REFRESH_DOMAINS)) return false;
        try {
          let count: number | null = null;
          if (typeof modLoad === 'function') {
            count = modLoad(`${SEED_ARRAY.join('\n')}\n${combined}`, MIN_REFRESH_DOMAINS);
            // If modLoad returned a numeric count (e.g. 0 when unique domains < MIN_REFRESH_DOMAINS),
            // preserve the live blocklist — NEVER fall through to native.loadBlocklistNative without minDomains!
            if (typeof count === 'number') {
              if (count >= MIN_REFRESH_DOMAINS) {
                this.useNative = true;
                this.hosts.clear();
                this.lastLoad = Date.now();
                this.persistAsync(combined);
                this.log.info({ domains: count, native: true }, 'blocklist refreshed');
                return true;
              }
              return false;
            }
          }
          // Only fall back to direct addon call when modLoad itself is unavailable / not loaded
          if (native?.loadBlocklistNative) {
            count = native.loadBlocklistNative(combined, SEED_ARRAY, MIN_REFRESH_DOMAINS);
            if (typeof count === 'number' && count >= MIN_REFRESH_DOMAINS) {
              this.useNative = true;
              this.hosts.clear();
              this.lastLoad = Date.now();
              this.persistAsync(combined);
              this.log.info({ domains: count, native: true }, 'blocklist refreshed');
              return true;
            }
            return false;
          }
          return false;
        } catch { /* fall through to JS Set fallback */ }
      }
      const fresh = read(combined, new Set<string>(SEED_ARRAY));
      if (fresh.size < MIN_REFRESH_DOMAINS) return false;
      this.hosts = fresh;
      this.useNative = false;
      this.lastLoad = Date.now();
      this.persistAsync([...fresh].join('\n'));
      this.log.info({ domains: fresh.size }, 'blocklist refreshed');
      return true;
    })().finally(() => {
      if (this.refreshInflight === job) this.refreshInflight = null;
    });
    this.refreshInflight = job;
    return job;
  }

  private persistAsync(content: string): void {
    const tmp = `${this.file}.${process.pid}.${++blocklistTmpSeq}.tmp`;
    void fs.promises.writeFile(tmp, content)
      .then(() => fs.promises.rename(tmp, this.file))
      .catch(() => fs.promises.unlink(tmp).catch(() => undefined));
  }

  size(): number {
    if (this.useNative) {
      try {
        const n = this.getAddon()?.blocklistSizeNative?.();
        if (typeof n === 'number') return n;
      } catch { /* fall back to JS Set size */ }
    }
    return this.hosts.size;
  }

  /** True for the host or any parent domain on the list (Set-backed; immune to prototype pollution). */
  blocked(host: string): boolean {
    if (typeof host !== 'string' || !host) return false;
    if (this.useNative) {
      const fn = this.getAddon()?.isHostBlockedNative;
      if (fn) {
        try {
          return fn(host);
        } catch { /* fall back to JS Set */ }
      }
    }
    const h = normalizeDomain(host);
    if (!h) return false;
    if (this.hosts.has(h)) return true;
    const lastDot = h.lastIndexOf('.');
    if (lastDot <= 0) return false;
    for (let pos = h.indexOf('.'); pos !== -1 && pos < lastDot; pos = h.indexOf('.', pos + 1)) {
      if (this.hosts.has(h.slice(pos + 1))) return true;
    }
    return false;
  }
}

/** Zero-array line scanner with Rust parity: trims whitespace/\r, strips hosts prefixes, skips blank/comment lines. */
function read(text: string, into: Set<string>): Set<string> {
  const len = text.length;
  let start = 0;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    const domain = parseBlocklistLine(start === 0 && end === len ? text : text.slice(start, end));
    if (domain) into.add(domain);
    start = end + 1;
  }
  return into;
}
