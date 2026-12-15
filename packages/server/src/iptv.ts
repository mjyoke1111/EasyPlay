import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { EpgProgram, IptvChannel, IptvPlaylist } from '@easyplay/core';
import { parseM3U, parseXmltv, mergeIptvCategories, sortIptvCategories } from '@easyplay/core';
import * as nativeMod from './native';
import { getNativeAddon, type EasyPlayNativeAddon } from './native';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import { assertSafeUrl } from './ssrf';

export const STALKER_MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

export function validateStalkerMac(raw?: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return '00:1A:79:00:00:00';
  if (!STALKER_MAC_RE.test(clean)) {
    throw new Error('invalid Stalker MAC address (expected XX:XX:XX:XX:XX:XX)');
  }
  return clean.toUpperCase();
}

export interface IptvState {
  channels: Record<string, IptvChannel[]>;
  epg: Record<string, EpgProgram[]>;
}

export interface IptvHealthMask {
  mask: Uint8Array;
  offlineCount: number;
  workingCount: number;
}

export interface IptvChannelQuery {
  q?: string;
  group?: string;
  language?: string;
  country?: string;
  offset?: number;
  limit?: number;
  /** 0=all, 1=hideOffline, 2=workingOnly, 3=offlineOnly */
  healthMode?: 0 | 1 | 2 | 3;
  healthMaskFor?: (playlistId: string, channels: IptvChannel[]) => IptvHealthMask | null;
}

export interface IptvChannelQueryResult {
  total: number;
  channels: IptvChannel[];
  groups: string[];
  languages: string[];
  countries: string[];
  hidden?: number;
  workingCount?: number;
}

type IptvNativeAddon = EasyPlayNativeAddon & {
  loadIptvChannelsNative?: (playlistId: string, channelsJson: string) => number;
  clearIptvChannelsNative?: (playlistId: string) => void;
  queryIptvChannelsNative?: (
    playlistId: string,
    query: string,
    group: string,
    language: string,
    country: string,
    offset: number,
    limit: number,
    healthMask?: Buffer | Uint8Array | null,
    healthMode?: number | null
  ) => { total: number; indices: number[] };
  epgChannelIdsNative?: (playlistId: string, limit?: number) => string[];
};

type ExtendedNativeMod = typeof nativeMod & {
  queryIptvChannelsNative?: (
    playlistId: string,
    opts: {
      query?: string;
      group?: string;
      language?: string;
      country?: string;
      offset?: number;
      limit?: number;
      healthMask?: Buffer | Uint8Array | null;
      healthMode?: number | null;
    }
  ) => { total: number; indices: number[] } | null;
  epgChannelIdsNative?: (playlistId: string, limit?: number) => string[] | null;
};

const IPTV_MAX_BYTES = 64 * 1024 * 1024;
const ASYNC_GUNZIP_THRESHOLD = 64 * 1024;
const MAX_EPG_SEARCH_HAYSTACK = 150_000;
const STB_UA =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

function gunzipBoundedAsync(buf: Buffer, maxOutputLength = IPTV_MAX_BYTES): Promise<Buffer> {
  if (buf.length < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) return Promise.resolve(buf);
  if (buf.length <= ASYNC_GUNZIP_THRESHOLD) {
    return Promise.resolve(zlib.gunzipSync(buf, { maxOutputLength }));
  }
  return new Promise<Buffer>((resolve, reject) => {
    zlib.gunzip(buf, { maxOutputLength }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

interface IndexedEpgItem {
  prog: EpgProgram;
  startMs: number;
  stopMs: number;
}

interface IndexedEpgBucket {
  items: IndexedEpgItem[];
  maxDurationMs: number;
}

interface EpgPlaylistIndex {
  sourceRef: EpgProgram[];
  length: number;
  buckets: Map<string, IndexedEpgBucket>;
  channelIds: string[];
  searchHaystack?: string[];
}

interface JsChannelIndex {
  namesLower: string[];
  byGroup: Map<string, number[]>;
  byLanguage: Map<string, number[]>;
  byCountry: Map<string, number[]>;
}

interface ChannelIndex {
  channelsRef: IptvChannel[];
  length: number;
  jsIndex: JsChannelIndex | null;
  groups: string[];
  languages: string[];
  countries: string[];
}

function addPosting(map: Map<string, number[]>, key: string, idx: number): void {
  let list = map.get(key);
  if (!list) {
    list = [idx];
    map.set(key, list);
  } else if (list[list.length - 1] !== idx) {
    list.push(idx);
  }
}

/** Galloping / two-pointer intersection of two strictly ascending channel index lists. */
function intersectSorted(a: number[], b: number[]): number[] {
  if (!a.length || !b.length) return [];
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  const out: number[] = [];
  if (large.length > small.length * 8) {
    let lo = 0;
    const n = large.length;
    for (let i = 0; i < small.length && lo < n; i++) {
      const target = small[i];
      if (large[lo] > target) continue;
      let step = 1;
      while (lo + step < n && large[lo + step] < target) {
        lo += step;
        step <<= 1;
      }
      let hi = Math.min(n - 1, lo + step);
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = large[mid];
        if (v === target) {
          out.push(target);
          lo = mid + 1;
          break;
        }
        if (v < target) lo = mid + 1;
        else hi = mid - 1;
      }
    }
    return out;
  }
  let i = 0;
  let j = 0;
  while (i < small.length && j < large.length) {
    const va = small[i];
    const vb = large[j];
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

export class IptvService {
  private readonly epgIndex = new Map<string, EpgPlaylistIndex>();
  private readonly nativeEpgPlaylists = new Set<string>();
  private readonly nativeEpgChannels = new Map<string, string[]>();
  private readonly channelIndex = new Map<string, ChannelIndex>();
  private readonly nativeChannelPlaylists = new Set<string>();
  private readonly playlistGen = new Map<string, number>();

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly state: IptvState
  ) {}

  getState(): IptvState {
    return this.state;
  }

  private buildJsChannelIndex(list: IptvChannel[]): JsChannelIndex {
    const n = list.length;
    const namesLower = new Array<string>(n);
    const byGroup = new Map<string, number[]>();
    const byLanguage = new Map<string, number[]>();
    const byCountry = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const c = list[i];
      namesLower[i] = (c.name || '').toLowerCase();
      const mergedGroup = mergeIptvCategories(c.group || 'Other');
      for (const rawPart of mergedGroup.split(';')) {
        const part = rawPart.trim();
        if (!part) continue;
        addPosting(byGroup, part.toLowerCase(), i);
      }
      const lang = (c.language ?? '').trim();
      if (lang) {
        if (lang.includes(';')) {
          for (const rawPart of lang.split(';')) {
            const part = rawPart.trim();
            if (!part) continue;
            addPosting(byLanguage, part.toLowerCase(), i);
          }
        } else {
          addPosting(byLanguage, lang.toLowerCase(), i);
        }
      }
      const country = (c.country ?? '').trim();
      if (country) {
        if (country.includes(';')) {
          for (const rawPart of country.split(';')) {
            const part = rawPart.trim();
            if (!part) continue;
            addPosting(byCountry, part.toLowerCase(), i);
          }
        } else {
          addPosting(byCountry, country.toLowerCase(), i);
        }
      }
    }
    return { namesLower, byGroup, byLanguage, byCountry };
  }

  private ensureJsChannelIndex(idx: ChannelIndex): JsChannelIndex {
    if (!idx.jsIndex) {
      idx.jsIndex = this.buildJsChannelIndex(idx.channelsRef);
    }
    return idx.jsIndex;
  }

  /** Build/refresh per-playlist facets and Rust off-heap arena (skipping duplicate JS inverted index when native succeeds). */
  indexPlaylist(playlistId: string, channels?: IptvChannel[]): ChannelIndex {
    const list = channels ?? this.state.channels[playlistId] ?? [];
    const n = list.length;
    const rawGroups = new Set<string>();
    const rawLanguages = new Set<string>();
    const rawCountries = new Set<string>();
    const native = getNativeAddon() as IptvNativeAddon | null;
    const useNative = Boolean(n > 0 && native?.loadIptvChannelsNative && native?.queryIptvChannelsNative);
    const nativePayload = useNative ? new Array<{ name: string; group: string; language: string; country: string }>(n) : null;

    // Collect facets (and build native payload or JS inverted index in one pass)
    const namesLower = useNative ? null : new Array<string>(n);
    const byGroup = useNative ? null : new Map<string, number[]>();
    const byLanguage = useNative ? null : new Map<string, number[]>();
    const byCountry = useNative ? null : new Map<string, number[]>();

    for (let i = 0; i < n; i++) {
      const c = list[i];
      const name = c.name || '';
      if (namesLower) namesLower[i] = name.toLowerCase();
      const mergedGroup = mergeIptvCategories(c.group || 'Other');
      if (c.group !== mergedGroup) {
        c.group = mergedGroup;
      }
      for (const rawPart of mergedGroup.split(';')) {
        const part = rawPart.trim();
        if (!part) continue;
        rawGroups.add(part);
        if (byGroup) addPosting(byGroup, part.toLowerCase(), i);
      }
      const lang = (c.language ?? '').trim();
      if (lang) {
        if (lang.includes(';')) {
          for (const rawPart of lang.split(';')) {
            const part = rawPart.trim();
            if (!part) continue;
            rawLanguages.add(part);
            if (byLanguage) addPosting(byLanguage, part.toLowerCase(), i);
          }
        } else {
          rawLanguages.add(lang);
          if (byLanguage) addPosting(byLanguage, lang.toLowerCase(), i);
        }
      }
      const country = (c.country ?? '').trim();
      if (country) {
        if (country.includes(';')) {
          for (const rawPart of country.split(';')) {
            const part = rawPart.trim();
            if (!part) continue;
            rawCountries.add(part);
            if (byCountry) addPosting(byCountry, part.toLowerCase(), i);
          }
        } else {
          rawCountries.add(country);
          if (byCountry) addPosting(byCountry, country.toLowerCase(), i);
        }
      }
      if (nativePayload) {
        nativePayload[i] = { name, group: mergedGroup, language: lang, country };
      }
    }

    let nativeLoaded = false;
    if (useNative && nativePayload) {
      try {
        native!.loadIptvChannelsNative!(playlistId, JSON.stringify(nativePayload));
        this.nativeChannelPlaylists.add(playlistId);
        nativeLoaded = true;
      } catch {
        this.nativeChannelPlaylists.delete(playlistId);
      }
    } else if (this.nativeChannelPlaylists.delete(playlistId)) {
      try { native?.clearIptvChannelsNative?.(playlistId); } catch { /* ignore */ }
    }

    const idx: ChannelIndex = {
      channelsRef: list,
      length: n,
      jsIndex: nativeLoaded
        ? null
        : namesLower && byGroup && byLanguage && byCountry
          ? { namesLower, byGroup, byLanguage, byCountry }
          : null,
      groups: sortIptvCategories([...rawGroups]),
      languages: [...rawLanguages].sort(),
      countries: [...rawCountries].sort()
    };
    this.channelIndex.set(playlistId, idx);

    // Prune any orphaned channel indexes no longer present in state
    for (const pid of this.channelIndex.keys()) {
      if (!(pid in this.state.channels)) {
        this.channelIndex.delete(pid);
        if (this.nativeChannelPlaylists.delete(pid)) {
          try { native?.clearIptvChannelsNative?.(pid); } catch { /* ignore */ }
        }
      }
    }
    return idx;
  }

  private ensureChannelIndex(playlistId: string): ChannelIndex {
    const list = this.state.channels[playlistId] ?? [];
    const cached = this.channelIndex.get(playlistId);
    if (cached && cached.channelsRef === list && cached.length === list.length) {
      return cached;
    }
    return this.indexPlaylist(playlistId, list);
  }

  async refresh(playlist: IptvPlaylist, onPersist: () => void, opts?: { allowLoopback?: boolean }): Promise<number> {
    const allowLoopback = Boolean(opts?.allowLoopback);
    const gen = this.playlistGen.get(playlist.id) ?? 0;
    const channels =
      playlist.kind === 'm3u'
        ? await this.loadM3U(playlist, allowLoopback)
        : playlist.kind === 'xtream'
          ? await this.loadXtream(playlist, allowLoopback)
          : await this.loadStalker(playlist, allowLoopback);
    if ((this.playlistGen.get(playlist.id) ?? 0) !== gen) return 0;
    this.state.channels[playlist.id] = channels;
    this.indexPlaylist(playlist.id, channels);
    onPersist();
    if (playlist.epgUrl && (this.playlistGen.get(playlist.id) ?? 0) === gen) {
      await this.refreshEpg(playlist, onPersist, { allowLoopback }).catch((err) => this.log.debug({ err }, 'epg refresh skipped'));
    }
    return channels.length;
  }

  private async loadM3U(playlist: IptvPlaylist, allowLoopback = false): Promise<IptvChannel[]> {
    assertSafeUrl(playlist.url!, { allowLoopback });
    const res = await fetchBuffer(playlist.url!, { dispatcher: this.dispatcher, timeoutMs: 30000, allowLoopback }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`playlist HTTP ${res.status}`);
    const body = await gunzipBoundedAsync(res.body, IPTV_MAX_BYTES);
    // Empirically faster zero-slice @easyplay/core parseM3U (15.3 ms vs 42.7 ms N-API object marshaling on 25k channels)
    const entries = parseM3U(body.toString('utf8'));
    const seenIds = new Map<string, number>();
    return entries.map((e, i) => {
      const baseId = `${playlist.id}:${hash(e.url || String(i))}`;
      const dup = seenIds.get(baseId) ?? 0;
      seenIds.set(baseId, dup + 1);
      return {
        id: dup === 0 ? baseId : `${baseId}#${dup}`,
        playlistId: playlist.id,
        name: e.name,
        logo: e.logo,
        group: e.group ? mergeIptvCategories(e.group) : undefined,
        language: e.language,
        country: e.country,
        url: e.url,
        userAgent: e.userAgent,
        referrer: e.referrer,
        epgId: e.epgId,
        epgName: e.epgName
      };
    });
  }

  private async xtreamCall<T>(playlist: IptvPlaylist, action: string, extra = '', allowLoopback = false): Promise<T> {
    const base = playlist.url!.replace(/\/+$/, '');
    const targetUrl = `${base}/player_api.php?username=${encodeURIComponent(playlist.username!)}&password=${encodeURIComponent(playlist.password!)}&action=${action}${extra}`;
    assertSafeUrl(targetUrl, { allowLoopback });
    const res = await fetchBuffer(targetUrl, {
      dispatcher: this.dispatcher,
      timeoutMs: 30000,
      allowLoopback
    }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`xtream HTTP ${res.status}`);
    return JSON.parse(res.body.toString('utf8')) as T;
  }

  private async loadXtream(playlist: IptvPlaylist, allowLoopback = false): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const encUser = encodeURIComponent(playlist.username ?? '');
    const encPass = encodeURIComponent(playlist.password ?? '');
    const [live, vod] = await Promise.all([
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_live_streams', '', allowLoopback),
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_vod_streams', '', allowLoopback)
    ]);
    const mapEntry = (s: Record<string, unknown>, kind: 'live' | 'vod'): IptvChannel => {
      const id = encodeURIComponent(String(s.stream_id ?? ''));
      return {
        id: `${playlist.id}:${kind}:${id}`,
        playlistId: playlist.id,
        name: String(s.name ?? ''),
        logo: s.stream_icon ? String(s.stream_icon) : undefined,
        group: kind === 'live' ? 'Live' : 'Movies (VOD)',
        url: `${base}/${kind === 'live' ? 'live' : 'movie'}/${encUser}/${encPass}/${id}.${kind === 'live' ? 'm3u8' : 'mp4'}`
      };
    };
    return [...(Array.isArray(live) ? live : []).map((s) => mapEntry(s, 'live')), ...(Array.isArray(vod) ? vod : []).map((s) => mapEntry(s, 'vod'))];
  }

  xtreamSeries(playlist: IptvPlaylist, opts?: { allowLoopback?: boolean }): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series', '', Boolean(opts?.allowLoopback));
  }

  xtreamSeriesInfo(playlist: IptvPlaylist, seriesId: string, opts?: { allowLoopback?: boolean }): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series_info', `&series_id=${encodeURIComponent(seriesId)}`, Boolean(opts?.allowLoopback));
  }

  private stalkerHeaders(playlist: IptvPlaylist, extra?: Record<string, string>): Record<string, string> {
    const mac = validateStalkerMac(playlist.mac);
    return {
      cookie: `mac=W:${mac}; stb_lang=en; timezone=UTC`,
      'user-agent': STB_UA,
      ...extra
    };
  }

  private async stalkerToken(playlist: IptvPlaylist, allowLoopback = false): Promise<{ token: string; stbHeaders: Record<string, string> }> {
    const base = playlist.url!.replace(/\/+$/, '');
    const targetUrl = `${base}/portal.php?type=stb&action=handshake&JsHttpRequest=1-xml`;
    assertSafeUrl(targetUrl, { allowLoopback });
    const stbHeaders = this.stalkerHeaders(playlist, { 'x-user-agent': 'Model: MAG250; Link: WiFi' });
    const hsRes = await fetchBuffer(targetUrl, {
      headers: stbHeaders,
      dispatcher: this.dispatcher,
      allowLoopback
    });
    if (hsRes.status >= 400) throw new Error(`stalker handshake HTTP ${hsRes.status}`);
    const token = ((JSON.parse(hsRes.body.toString('utf8')) as Record<string, unknown>).js as Record<string, unknown> | undefined)?.token;
    if (!token) throw new Error('stalker handshake failed');
    return { token: String(token), stbHeaders };
  }

  private async loadStalker(playlist: IptvPlaylist, allowLoopback = false): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const { token, stbHeaders } = await this.stalkerToken(playlist, allowLoopback);
    const res = await fetchBuffer(`${base}/portal.php?type=itv&action=get_all_channels&JsHttpRequest=1-xml`, {
      headers: { ...stbHeaders, authorization: `Bearer ${token}` },
      dispatcher: this.dispatcher,
      timeoutMs: 30000,
      allowLoopback
    }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`stalker channels HTTP ${res.status}`);
    const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    const data = ((body.js as Record<string, unknown> | undefined)?.data ?? []) as Array<Record<string, unknown>>;
    return data.map((ch) => ({
      id: `${playlist.id}:stalker:${ch.id}`,
      playlistId: playlist.id,
      name: String(ch.name ?? ''),
      logo: ch.logo ? String(ch.logo) : undefined,
      group: 'Stalker',
      url: String(ch.cmd ?? '').replace(/^ffmpeg\s+/, '')
    }));
  }

  async stalkerLink(playlist: IptvPlaylist, cmd: string, opts?: { allowLoopback?: boolean }): Promise<string> {
    const allowLoopback = Boolean(opts?.allowLoopback);
    const base = playlist.url!.replace(/\/+$/, '');
    const { token, stbHeaders } = await this.stalkerToken(playlist, allowLoopback);
    const params = new URLSearchParams({
      type: 'itv',
      action: 'create_link',
      cmd,
      forced_storage: 'undefined',
      disable_ad: '0',
      JsHttpRequest: '1-xml'
    });
    const res = await fetchBuffer(`${base}/portal.php?${params}`, {
      headers: { ...stbHeaders, authorization: `Bearer ${token}` },
      dispatcher: this.dispatcher,
      allowLoopback
    });
    if (res.status >= 400) throw new Error(`stalker create_link HTTP ${res.status}`);
    const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    return String((body.js as Record<string, unknown> | undefined)?.cmd ?? '').replace(/^ffmpeg\s+/, '');
  }

  loadEpgXml(playlistId: string, xmlText: string): number {
    const native = getNativeAddon() as IptvNativeAddon | null;
    if (native?.loadEpgXmltvNative && native?.epgNowNextNative && native?.epgWindowNative && native?.epgSearchNative) {
      try {
        const res = native.loadEpgXmltvNative(playlistId, xmlText);
        this.nativeEpgPlaylists.add(playlistId);
        this.epgIndex.delete(playlistId);
        delete this.state.epg[playlistId];
        // Prefer Rust epgChannelIdsNative (O(channels), zero 100 MB XML regex rescan!)
        const modIdsFn = (nativeMod as ExtendedNativeMod).epgChannelIdsNative;
        const addonIdsFn = native.epgChannelIdsNative;
        let nativeIds: string[] | null = null;
        if (typeof modIdsFn === 'function') {
          try { nativeIds = modIdsFn(playlistId, 500); } catch { /* ignore */ }
        }
        if (!nativeIds && typeof addonIdsFn === 'function') {
          try { nativeIds = addonIdsFn(playlistId, 500); } catch { /* ignore */ }
        }
        if (Array.isArray(nativeIds)) {
          this.nativeEpgChannels.set(playlistId, nativeIds);
        } else {
          // Pure-JS fallback only when loaded native addon lacks epgChannelIdsNative
          const chIds: string[] = [];
          const seen = new Set<string>();
          const re = /<programme\b[^>]*\bchannel="([^"]+)"/gi;
          let m: RegExpExecArray | null;
          while ((m = re.exec(xmlText)) !== null && chIds.length < 500) {
            const cid = m[1].trim();
            const up = cid.toUpperCase();
            if (cid && !seen.has(up)) { seen.add(up); chIds.push(cid); }
          }
          this.nativeEpgChannels.set(playlistId, chIds);
        }
        return res.count;
      } catch { /* fall back to JS XMLTV parser */ }
    }
    const programs = parseXmltv(xmlText);
    this.nativeEpgPlaylists.delete(playlistId);
    this.nativeEpgChannels.delete(playlistId);
    this.state.epg[playlistId] = programs;
    this.epgIndex.delete(playlistId);
    return programs.length;
  }

  epgChannelIds(playlistId: string, limit = 500): string[] {
    const cap = Math.max(0, Math.floor(limit) || 0);
    if (cap === 0) return [];
    if (this.nativeEpgPlaylists.has(playlistId)) {
      const modIdsFn = (nativeMod as ExtendedNativeMod).epgChannelIdsNative;
      if (typeof modIdsFn === 'function') {
        try {
          const ids = modIdsFn(playlistId, cap);
          if (Array.isArray(ids)) return ids.slice(0, cap);
        } catch { /* fall through */ }
      }
      const addonIdsFn = (getNativeAddon() as IptvNativeAddon | null)?.epgChannelIdsNative;
      if (typeof addonIdsFn === 'function') {
        try {
          const ids = addonIdsFn(playlistId, cap);
          if (Array.isArray(ids)) return ids.slice(0, cap);
        } catch { /* fall through */ }
      }
      return (this.nativeEpgChannels.get(playlistId) ?? []).slice(0, cap);
    }
    return this.getEpgIndexEntry(playlistId).channelIds.slice(0, cap);
  }

  clearPlaylist(playlistId: string): void {
    this.playlistGen.set(playlistId, (this.playlistGen.get(playlistId) ?? 0) + 1);
    const native = getNativeAddon() as IptvNativeAddon | null;
    this.channelIndex.delete(playlistId);
    if (this.nativeChannelPlaylists.delete(playlistId)) {
      try { native?.clearIptvChannelsNative?.(playlistId); } catch { /* ignore */ }
    }
    this.epgIndex.delete(playlistId);
    this.nativeEpgChannels.delete(playlistId);
    if (this.nativeEpgPlaylists.delete(playlistId)) {
      try { native?.clearEpgPlaylistNative?.(playlistId); } catch { /* ignore */ }
    }
    delete this.state.channels[playlistId];
    delete this.state.epg[playlistId];
  }

  /** O(playlists) total channel count across all loaded playlists without flattening arrays. */
  totalChannelCount(): number {
    let total = 0;
    for (const list of Object.values(this.state.channels)) {
      if (Array.isArray(list)) total += list.length;
    }
    return total;
  }

  /** Fast indexed IPTV channel search & facet filtering (Rust off-heap arena or JS inverted index). */
  queryChannels(playlistId: string, opts: IptvChannelQuery = {}): IptvChannelQueryResult {
    const qTrim = (opts.q ?? '').trim();
    const gTrim = (opts.group ?? '').trim();
    const lTrim = (opts.language ?? '').trim();
    const cTrim = (opts.country ?? '').trim();
    const qLower = qTrim.toLowerCase();
    const gLower = gTrim.toLowerCase();
    const lLower = lTrim.toLowerCase();
    const cLower = cTrim.toLowerCase();
    const offset = Math.max(0, Number.isFinite(opts.offset) ? Math.floor(opts.offset!) : 0);
    const limit = opts.limit === undefined
      ? 500
      : Math.max(0, Math.min(2000, Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 500));
    const qTokens = qLower ? qLower.split(/\s+/) : [];
    const singleToken = qTokens.length === 1 ? qTokens[0] : '';
    const matchesQuery = (nameLower: string): boolean => {
      if (singleToken) return nameLower.includes(singleToken);
      for (let t = 0; t < qTokens.length; t++) {
        if (!nameLower.includes(qTokens[t])) return false;
      }
      return true;
    };

    const healthMode = opts.healthMode ?? 0;

    const queryOne = (pid: string, reqOffset: number, reqLimit: number): IptvChannelQueryResult => {
      const channels = this.state.channels[pid] ?? [];
      const idx = this.ensureChannelIndex(pid);
      if (!channels.length) {
        return { total: 0, channels: [], groups: idx.groups, languages: idx.languages, countries: idx.countries, hidden: 0, workingCount: 0 };
      }

      const healthInfo = opts.healthMaskFor ? opts.healthMaskFor(pid, channels) : null;
      const healthMask = healthMode > 0 && healthInfo ? healthInfo.mask : null;
      const hidden = healthInfo?.offlineCount ?? 0;
      const workingCount = healthInfo?.workingCount ?? 0;

      if (this.nativeChannelPlaylists.has(pid)) {
        const maskBuf = healthMask
          ? Buffer.from(healthMask.buffer, healthMask.byteOffset, healthMask.byteLength)
          : null;
        const modFn = (nativeMod as ExtendedNativeMod).queryIptvChannelsNative;
        if (typeof modFn === 'function') {
          try {
            const res = modFn(pid, {
              query: qTrim,
              group: gTrim,
              language: lTrim,
              country: cTrim,
              offset: reqOffset,
              limit: reqLimit,
              healthMask: maskBuf,
              healthMode: maskBuf ? healthMode : 0
            });
            if (res && Array.isArray(res.indices)) {
              const matched: IptvChannel[] = [];
              for (const chIdx of res.indices) {
                if (chIdx >= 0 && chIdx < channels.length) matched.push(channels[chIdx]);
              }
              return {
                total: Math.max(0, Number(res.total) || 0),
                channels: matched,
                groups: idx.groups,
                languages: idx.languages,
                countries: idx.countries,
                hidden,
                workingCount
              };
            }
          } catch { /* fall through to addon / JS */ }
        }
        const fn = (getNativeAddon() as IptvNativeAddon | null)?.queryIptvChannelsNative;
        if (fn && (!maskBuf || fn.length >= 9)) {
          try {
            const res = maskBuf
              ? fn(pid, qTrim, gTrim, lTrim, cTrim, reqOffset, reqLimit, maskBuf, healthMode)
              : fn(pid, qTrim, gTrim, lTrim, cTrim, reqOffset, reqLimit);
            const matched: IptvChannel[] = [];
            for (const chIdx of res.indices) {
              if (chIdx >= 0 && chIdx < channels.length) matched.push(channels[chIdx]);
            }
            return {
              total: Math.max(0, Number(res.total) || 0),
              channels: matched,
              groups: idx.groups,
              languages: idx.languages,
              countries: idx.countries,
              hidden,
              workingCount
            };
          } catch { /* fall back to JS inverted index */ }
        }
      }

      const jsIdx = this.ensureJsChannelIndex(idx);
      const passesHealth = (chIdx: number): boolean => {
        if (!healthMask || healthMode === 0) return true;
        const st = healthMask[chIdx];
        if (healthMode === 1) return st !== 2;
        if (healthMode === 2) return st === 1;
        if (healthMode === 3) return st === 2;
        return true;
      };

      const postingLists: number[][] = [];
      if (gLower) {
        const list = jsIdx.byGroup.get(gLower);
        if (!list) return { total: 0, channels: [], groups: idx.groups, languages: idx.languages, countries: idx.countries, hidden, workingCount };
        postingLists.push(list);
      }
      if (lLower) {
        const list = jsIdx.byLanguage.get(lLower);
        if (!list) return { total: 0, channels: [], groups: idx.groups, languages: idx.languages, countries: idx.countries, hidden, workingCount };
        postingLists.push(list);
      }
      if (cLower) {
        const list = jsIdx.byCountry.get(cLower);
        if (!list) return { total: 0, channels: [], groups: idx.groups, languages: idx.languages, countries: idx.countries, hidden, workingCount };
        postingLists.push(list);
      }

      let candidates: number[] | null = null;
      if (postingLists.length === 1) {
        candidates = postingLists[0];
      } else if (postingLists.length > 1) {
        postingLists.sort((a, b) => a.length - b.length);
        candidates = intersectSorted(postingLists[0], postingLists[1]);
        for (let k = 2; k < postingLists.length && candidates.length > 0; k++) {
          candidates = intersectSorted(candidates, postingLists[k]);
        }
      }

      if (!qLower && !healthMask) {
        if (!candidates) {
          return {
            total: channels.length,
            channels: reqLimit > 0 ? channels.slice(reqOffset, reqOffset + reqLimit) : [],
            groups: idx.groups,
            languages: idx.languages,
            countries: idx.countries,
            hidden,
            workingCount
          };
        }
        const page: IptvChannel[] = [];
        const end = Math.min(candidates.length, reqOffset + reqLimit);
        for (let i = reqOffset; i < end; i++) page.push(channels[candidates[i]]);
        return {
          total: candidates.length,
          channels: page,
          groups: idx.groups,
          languages: idx.languages,
          countries: idx.countries,
          hidden,
          workingCount
        };
      }

      const page: IptvChannel[] = [];
      let total = 0;
      const namesLower = jsIdx.namesLower;
      if (candidates) {
        for (let i = 0; i < candidates.length; i++) {
          const chIdx = candidates[i];
          if (passesHealth(chIdx) && (!qLower || matchesQuery(namesLower[chIdx]))) {
            if (total >= reqOffset && page.length < reqLimit) page.push(channels[chIdx]);
            total += 1;
          }
        }
      } else {
        for (let i = 0; i < channels.length; i++) {
          if (passesHealth(i) && (!qLower || matchesQuery(namesLower[i]))) {
            if (total >= reqOffset && page.length < reqLimit) page.push(channels[i]);
            total += 1;
          }
        }
      }
      return {
        total,
        channels: page,
        groups: idx.groups,
        languages: idx.languages,
        countries: idx.countries,
        hidden,
        workingCount
      };
    };

    if (playlistId) return queryOne(playlistId, offset, limit);

    const pids = Object.keys(this.state.channels).filter((id) => (this.state.channels[id]?.length ?? 0) > 0);
    if (!pids.length) return { total: 0, channels: [], groups: [], languages: [], countries: [], hidden: 0, workingCount: 0 };
    if (pids.length === 1) return queryOne(pids[0], offset, limit);

    const mergedGroups = new Set<string>();
    const mergedLanguages = new Set<string>();
    const mergedCountries = new Set<string>();
    const page: IptvChannel[] = [];
    let total = 0;
    let hidden = 0;
    let workingCount = 0;
    let remainingOffset = offset;
    for (const pid of pids) {
      const remainingLimit = Math.max(0, limit - page.length);
      const sub = queryOne(pid, remainingOffset, remainingLimit);
      for (const g of sub.groups) mergedGroups.add(g);
      for (const l of sub.languages) mergedLanguages.add(l);
      for (const c of sub.countries) mergedCountries.add(c);
      if (remainingLimit > 0 && sub.channels.length) page.push(...sub.channels);
      remainingOffset = Math.max(0, remainingOffset - sub.total);
      total += sub.total;
      hidden += sub.hidden ?? 0;
      workingCount += sub.workingCount ?? 0;
    }
    return {
      total,
      channels: page,
      groups: sortIptvCategories([...mergedGroups]),
      languages: [...mergedLanguages].sort(),
      countries: [...mergedCountries].sort(),
      hidden,
      workingCount
    };
  }

  epgTotalCount(): number {
    let total = 0;
    const nativeCount = getNativeAddon()?.epgTotalCountNative;
    if (nativeCount && this.nativeEpgPlaylists.size > 0) {
      try { total += nativeCount(); } catch { /* ignore */ }
    }
    for (const [pid, list] of Object.entries(this.state.epg)) {
      if (!this.nativeEpgPlaylists.has(pid) && Array.isArray(list)) total += list.length;
    }
    return total;
  }

  async refreshEpg(playlist: IptvPlaylist, onPersist: () => void, opts?: { allowLoopback?: boolean }): Promise<number> {
    if (!playlist.epgUrl) return 0;
    const allowLoopback = Boolean(opts?.allowLoopback);
    const gen = this.playlistGen.get(playlist.id) ?? 0;
    assertSafeUrl(playlist.epgUrl, { allowLoopback });
    const res = await fetchBuffer(playlist.epgUrl, { dispatcher: this.dispatcher, timeoutMs: 30000, allowLoopback }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`epg HTTP ${res.status}`);
    const body = await gunzipBoundedAsync(res.body, IPTV_MAX_BYTES);
    if ((this.playlistGen.get(playlist.id) ?? 0) !== gen) return 0;
    const count = this.loadEpgXml(playlist.id, body.toString('utf8'));
    onPersist();
    this.log.info({ playlist: playlist.id, programs: count, native: this.nativeEpgPlaylists.has(playlist.id) }, 'epg refreshed');
    return count;
  }

  private getEpgIndexEntry(playlistId: string): EpgPlaylistIndex {
    const list = this.state.epg[playlistId] ?? [];
    const cached = this.epgIndex.get(playlistId);
    if (cached && cached.sourceRef === list && cached.length === list.length) return cached;

    const buckets = new Map<string, IndexedEpgBucket>();
    const channelIds: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const prog = list[i];
      if (!prog.channelId) continue;
      const key = prog.channelId.toUpperCase();
      const parsedStart = Date.parse(prog.start);
      const parsedStop = Date.parse(prog.stop);
      const startMs = Number.isFinite(parsedStart) ? parsedStart : 0;
      const stopMs = Number.isFinite(parsedStop) ? parsedStop : 0;
      const dur = stopMs > startMs ? stopMs - startMs : 0;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { items: [], maxDurationMs: 0 };
        buckets.set(key, bucket);
        if (channelIds.length < 500) channelIds.push(prog.channelId);
      }
      bucket.items.push({ prog, startMs, stopMs });
      if (dur > bucket.maxDurationMs) bucket.maxDurationMs = dur;
    }
    for (const bucket of buckets.values()) bucket.items.sort((a, b) => a.startMs - b.startMs);

    const entry: EpgPlaylistIndex = { sourceRef: list, length: list.length, buckets, channelIds };
    this.epgIndex.set(playlistId, entry);
    // Prune orphaned EPG indexes to keep memory bounded
    for (const pid of this.epgIndex.keys()) {
      if (!(pid in this.state.epg)) this.epgIndex.delete(pid);
    }
    return entry;
  }

  private getEpgIndex(playlistId: string): Map<string, IndexedEpgBucket> {
    return this.getEpgIndexEntry(playlistId).buckets;
  }

  channelsFor(playlistId: string): IptvChannel[] {
    return this.state.channels[playlistId] ?? [];
  }

  allChannels(): IptvChannel[] {
    return Object.values(this.state.channels).flat();
  }

  nowNext(playlistId: string, channel: IptvChannel, nowMs = Date.now()): { now?: EpgProgram; next?: EpgProgram } {
    if (this.nativeEpgPlaylists.has(playlistId)) {
      const fn = getNativeAddon()?.epgNowNextNative;
      if (fn) {
        try {
          if (channel.epgId) {
            const hit = fn(playlistId, channel.epgId, nowMs);
            if (hit.now || hit.next) return hit;
          }
          if (channel.epgName) {
            const hit = fn(playlistId, channel.epgName, nowMs);
            if (hit.now || hit.next) return hit;
          }
          return {};
        } catch { /* fall back to JS */ }
      }
    }
    const idx = this.getEpgIndex(playlistId);
    const bucket =
      (channel.epgId ? idx.get(channel.epgId.toUpperCase()) : undefined) ??
      (channel.epgName ? idx.get(channel.epgName.toUpperCase()) : undefined);
    if (!bucket?.items.length) return {};
    const progs = bucket.items;
    // Monotonic binary search on startMs using maxDurationMs floor (handles overlapping intervals safely)
    const floor = nowMs - bucket.maxDurationMs;
    let lo = 0, hi = progs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (progs[mid].startMs < floor) lo = mid + 1;
      else hi = mid;
    }
    let now: EpgProgram | undefined;
    let next: EpgProgram | undefined;
    for (let i = lo; i < progs.length; i++) {
      const item = progs[i];
      if (!now && item.startMs <= nowMs && nowMs < item.stopMs) now = item.prog;
      else if (item.startMs > nowMs) { next = item.prog; break; }
    }
    return { now, next };
  }

  /** Time-window EPG grid for a set of channel IDs (native Rust accelerated with JS binary-search fallback). */
  epgWindow(playlistId: string, channelIds: string[], startMs: number, endMs: number): Record<string, EpgProgram[]> {
    if (!channelIds.length || !(endMs > startMs)) return {};
    if (this.nativeEpgPlaylists.has(playlistId)) {
      const fn = getNativeAddon()?.epgWindowNative;
      if (fn) {
        try {
          return fn(playlistId, channelIds, startMs, endMs);
        } catch { /* fall back to JS */ }
      }
    }
    const idx = this.getEpgIndex(playlistId);
    const grid: Record<string, EpgProgram[]> = {};
    for (const cid of channelIds) {
      const bucket = idx.get(cid.toUpperCase());
      if (!bucket?.items.length) continue;
      const progs = bucket.items;
      const floor = startMs - bucket.maxDurationMs;
      let lo = 0, hi = progs.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (progs[mid].startMs < floor) lo = mid + 1;
        else hi = mid;
      }
      const matched: EpgProgram[] = [];
      for (let i = lo; i < progs.length; i++) {
        const item = progs[i];
        if (item.startMs >= endMs) break;
        if (item.stopMs > startMs) matched.push(item.prog);
      }
      if (matched.length) grid[cid] = matched;
    }
    return grid;
  }

  /** Case-insensitive EPG programme search across title & description (native Rust accelerated with JS fallback). */
  epgSearch(playlistId: string, query: string, limit = 50): EpgProgram[] {
    const q = query.trim();
    const cap = Math.max(1, Math.min(100, Math.floor(limit) || 50));
    if (!q) return [];
    if (this.nativeEpgPlaylists.has(playlistId)) {
      const fn = getNativeAddon()?.epgSearchNative;
      if (fn) {
        try {
          return fn(playlistId, q, cap);
        } catch { /* fall back to JS */ }
      }
    }
    const qLower = q.toLowerCase();
    const list = this.state.epg[playlistId] ?? [];
    if (!list.length) return [];
    const out: EpgProgram[] = [];
    // Lazily pre-lowercase search haystacks for bounded lists to avoid per-query allocations
    if (list.length <= MAX_EPG_SEARCH_HAYSTACK) {
      const entry = this.getEpgIndexEntry(playlistId);
      let haystack = entry.searchHaystack;
      if (!haystack) {
        haystack = new Array<string>(list.length);
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          haystack[i] = p.desc ? `${p.title}\0${p.desc}`.toLowerCase() : p.title.toLowerCase();
        }
        entry.searchHaystack = haystack;
      }
      for (let i = 0; i < haystack.length; i++) {
        if (haystack[i].includes(qLower)) {
          out.push(list[i]);
          if (out.length >= cap) break;
        }
      }
      return out;
    }
    for (const prog of list) {
      if (prog.title.toLowerCase().includes(qLower) || (prog.desc && prog.desc.toLowerCase().includes(qLower))) {
        out.push(prog);
        if (out.length >= cap) break;
      }
    }
    return out;
  }
}

function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 10);
}
