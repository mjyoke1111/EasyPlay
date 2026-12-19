import type { EpgProgram, IptvChannel, IptvPlaylist } from '@easyplay/core';
import { mergeIptvCategories, parseXmltv, sortIptvCategories } from '@easyplay/core';
import {
  clearEpgPlaylistNative,
  clearIptvChannelsNative,
  epgChannelIdsNative,
  epgNowNextNative,
  epgSearchNative,
  epgWindowNative,
  getNativeAddon,
  loadEpgXmltvNative,
  loadIptvChannelsNative,
  queryIptvChannelsNative
} from './native';
import { assertSafeUrl } from './ssrf';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import {
  IPTV_MAX_BYTES,
  STALKER_MAC_RE,
  fetchM3UPlaylist,
  fetchStalkerChannels,
  fetchStalkerLink,
  fetchXtreamCall,
  fetchXtreamChannels,
  gunzipBoundedAsync,
  validateStalkerMac
} from './iptv-fetchers';
import {
  accumulateSemiField,
  buildEpgIndex,
  intersectSorted,
  queryEpgNowNextJs,
  queryEpgSearchJs,
  queryEpgWindowJs,
  type EpgPlaylistIndex
} from './iptv-epg';

export { STALKER_MAC_RE, validateStalkerMac };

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
  countryCounts?: Record<string, number>;
  hidden?: number;
  workingCount?: number;
}

const UNSAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function tallyCountryCodes(raw: string, counts: Record<string, number>): void {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return;
  if (!trimmed.includes(';')) {
    if (!UNSAFE_OBJ_KEYS.has(trimmed)) counts[trimmed] = (Object.prototype.hasOwnProperty.call(counts, trimmed) ? counts[trimmed] : 0) + 1;
    return;
  }
  const seen = new Set<string>();
  for (const part of trimmed.split(';')) {
    const cc = part.trim();
    if (cc && !UNSAFE_OBJ_KEYS.has(cc) && !seen.has(cc)) {
      seen.add(cc);
      counts[cc] = (Object.prototype.hasOwnProperty.call(counts, cc) ? counts[cc] : 0) + 1;
    }
  }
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
  byId: Map<string, IptvChannel>;
  jsIndex: JsChannelIndex | null;
  groups: string[];
  languages: string[];
  countries: string[];
  countryCounts: Record<string, number>;
  healthCountryCounts: WeakMap<Uint8Array, Map<number, Record<string, number>>>;
}

export class IptvService {
  private readonly epgIndex = new Map<string, EpgPlaylistIndex>();
  private readonly nativeEpgCounts = new Map<string, number>();
  private readonly nativeEpgChannels = new Map<string, string[]>();
  private readonly channelIndex = new Map<string, ChannelIndex>();
  private readonly nativeChannelPlaylists = new Set<string>();
  private readonly playlistGen = new Map<string, number>();

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly state: IptvState
  ) {}

  getState(): IptvState { return this.state; }

  private ensureJsChannelIndex(idx: ChannelIndex): JsChannelIndex {
    if (idx.jsIndex) return idx.jsIndex;
    const list = idx.channelsRef;
    const namesLower = new Array<string>(list.length);
    const byGroup = new Map<string, number[]>();
    const byLanguage = new Map<string, number[]>();
    const byCountry = new Map<string, number[]>();
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      namesLower[i] = (c.name || '').toLowerCase();
      accumulateSemiField(mergeIptvCategories(c.group || 'Other'), i, null, byGroup);
      accumulateSemiField(c.language ?? '', i, null, byLanguage);
      accumulateSemiField(c.country ?? '', i, null, byCountry);
    }
    idx.jsIndex = { namesLower, byGroup, byLanguage, byCountry };
    return idx.jsIndex;
  }

  /** Build/refresh per-playlist facets and Rust off-heap arena (skipping duplicate JS inverted index when native succeeds). */
  indexPlaylist(playlistId: string, channels?: IptvChannel[]): ChannelIndex {
    const list = channels ?? this.state.channels[playlistId] ?? [];
    const n = list.length;
    const rawGroups = new Set<string>();
    const rawLanguages = new Set<string>();
    const rawCountries = new Set<string>();
    const countryCounts: Record<string, number> = {};
    const addon = getNativeAddon();
    const useNative = Boolean(n > 0 && addon?.loadIptvChannelsNative && addon?.queryIptvChannelsNative);
    const nativePayload = useNative ? new Array<{ name: string; group: string; language: string; country: string }>(n) : null;

    const byId = new Map<string, IptvChannel>();
    const namesLower = useNative ? null : new Array<string>(n);
    const byGroup = useNative ? null : new Map<string, number[]>();
    const byLanguage = useNative ? null : new Map<string, number[]>();
    const byCountry = useNative ? null : new Map<string, number[]>();

    for (let i = 0; i < n; i++) {
      const c = list[i];
      if (c.id) byId.set(c.id, c);
      const name = c.name || '';
      if (namesLower) namesLower[i] = name.toLowerCase();
      const mergedGroup = mergeIptvCategories(c.group || 'Other');
      if (c.group !== mergedGroup) c.group = mergedGroup;
      accumulateSemiField(mergedGroup, i, rawGroups, byGroup);
      const lang = (c.language ?? '').trim();
      accumulateSemiField(lang, i, rawLanguages, byLanguage);
      const country = (c.country ?? '').trim().toUpperCase();
      accumulateSemiField(country, i, rawCountries, byCountry);
      if (country) tallyCountryCodes(country, countryCounts);
      if (nativePayload) nativePayload[i] = { name, group: mergedGroup, language: lang, country };
    }

    let nativeLoaded = false;
    if (useNative && nativePayload && loadIptvChannelsNative(playlistId, JSON.stringify(nativePayload)) !== null) {
      this.nativeChannelPlaylists.add(playlistId);
      nativeLoaded = true;
    } else if (this.nativeChannelPlaylists.delete(playlistId)) {
      clearIptvChannelsNative(playlistId);
    }

    const idx: ChannelIndex = {
      channelsRef: list,
      length: n,
      byId,
      jsIndex: !nativeLoaded && namesLower && byGroup && byLanguage && byCountry ? { namesLower, byGroup, byLanguage, byCountry } : null,
      groups: sortIptvCategories([...rawGroups]),
      languages: [...rawLanguages].sort(),
      countries: [...rawCountries].sort(),
      countryCounts,
      healthCountryCounts: new WeakMap()
    };
    this.channelIndex.set(playlistId, idx);

    for (const pid of this.channelIndex.keys()) {
      if (!(pid in this.state.channels)) {
        this.channelIndex.delete(pid);
        if (this.nativeChannelPlaylists.delete(pid)) clearIptvChannelsNative(pid);
      }
    }
    return idx;
  }

  private getCountryCounts(
    idx: ChannelIndex,
    healthMask: Uint8Array | null,
    healthMode: 0 | 1 | 2 | 3,
    offlineCount: number
  ): Record<string, number> {
    if (!healthMask || healthMode === 0 || (healthMode === 1 && offlineCount === 0)) {
      return idx.countryCounts;
    }
    let byMode = idx.healthCountryCounts.get(healthMask);
    const cached = byMode?.get(healthMode);
    if (cached) return cached;
    const counts: Record<string, number> = {};
    const list = idx.channelsRef;
    for (let i = 0; i < list.length; i++) {
      const st = healthMask[i];
      const ok = healthMode === 1 ? st !== 2 : healthMode === 2 ? st === 1 : st === 2;
      if (ok) tallyCountryCodes(list[i].country ?? '', counts);
    }
    if (!byMode) {
      byMode = new Map();
      idx.healthCountryCounts.set(healthMask, byMode);
    }
    byMode.set(healthMode, counts);
    return counts;
  }

  private ensureChannelIndex(playlistId: string): ChannelIndex {
    const list = this.state.channels[playlistId] ?? [];
    const cached = this.channelIndex.get(playlistId);
    if (cached && cached.channelsRef === list && cached.length === list.length) return cached;
    return this.indexPlaylist(playlistId, list);
  }

  async refresh(playlist: IptvPlaylist, onPersist: () => void, opts?: { allowLoopback?: boolean }): Promise<number> {
    const allowLoopback = Boolean(opts?.allowLoopback);
    const gen = this.playlistGen.get(playlist.id) ?? 0;
    const channels =
      playlist.kind === 'm3u'
        ? await fetchM3UPlaylist(this.dispatcher, playlist, allowLoopback)
        : playlist.kind === 'xtream'
          ? await fetchXtreamChannels(this.dispatcher, playlist, allowLoopback)
          : await fetchStalkerChannels(this.dispatcher, playlist, allowLoopback);
    if ((this.playlistGen.get(playlist.id) ?? 0) !== gen) return 0;
    this.state.channels[playlist.id] = channels;
    this.indexPlaylist(playlist.id, channels);
    onPersist();
    if (playlist.epgUrl && (this.playlistGen.get(playlist.id) ?? 0) === gen) {
      await this.refreshEpg(playlist, onPersist, { allowLoopback }).catch((err) => this.log.debug({ err }, 'epg refresh skipped'));
    }
    return channels.length;
  }

  xtreamSeries(playlist: IptvPlaylist, opts?: { allowLoopback?: boolean }): Promise<Array<Record<string, unknown>>> {
    return fetchXtreamCall(this.dispatcher, playlist, 'get_series', '', Boolean(opts?.allowLoopback));
  }

  xtreamSeriesInfo(playlist: IptvPlaylist, seriesId: string, opts?: { allowLoopback?: boolean }): Promise<Array<Record<string, unknown>>> {
    return fetchXtreamCall(this.dispatcher, playlist, 'get_series_info', `&series_id=${encodeURIComponent(seriesId)}`, Boolean(opts?.allowLoopback));
  }

  stalkerLink(playlist: IptvPlaylist, cmd: string, opts?: { allowLoopback?: boolean }): Promise<string> {
    return fetchStalkerLink(this.dispatcher, playlist, cmd, Boolean(opts?.allowLoopback));
  }

  loadEpgXml(playlistId: string, xmlText: string): number {
    const addon = getNativeAddon();
    if (addon?.loadEpgXmltvNative && addon?.epgNowNextNative && addon?.epgWindowNative && addon?.epgSearchNative) {
      const res = loadEpgXmltvNative(playlistId, xmlText);
      if (res) {
        this.nativeEpgCounts.set(playlistId, Math.max(0, Number(res.count) || 0));
        this.epgIndex.delete(playlistId);
        delete this.state.epg[playlistId];
        const nativeIds = epgChannelIdsNative(playlistId, 500);
        if (Array.isArray(nativeIds)) {
          this.nativeEpgChannels.set(playlistId, nativeIds);
        } else {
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
      }
    }
    const programs = parseXmltv(xmlText);
    if (this.nativeEpgCounts.delete(playlistId) || addon?.clearEpgPlaylistNative) {
      clearEpgPlaylistNative(playlistId);
    }
    this.nativeEpgChannels.delete(playlistId);
    this.state.epg[playlistId] = programs;
    this.epgIndex.delete(playlistId);
    return programs.length;
  }

  epgChannelIds(playlistId: string, limit = 500): string[] {
    const cap = Math.max(0, Math.floor(limit) || 0);
    if (cap === 0) return [];
    if (this.nativeEpgCounts.has(playlistId)) {
      const ids = epgChannelIdsNative(playlistId, cap);
      if (Array.isArray(ids)) return ids.slice(0, cap);
      return (this.nativeEpgChannels.get(playlistId) ?? []).slice(0, cap);
    }
    return this.getEpgIndexEntry(playlistId).channelIds.slice(0, cap);
  }

  clearPlaylist(playlistId: string): void {
    this.playlistGen.set(playlistId, (this.playlistGen.get(playlistId) ?? 0) + 1);
    this.channelIndex.delete(playlistId);
    if (this.nativeChannelPlaylists.delete(playlistId)) clearIptvChannelsNative(playlistId);
    this.epgIndex.delete(playlistId);
    this.nativeEpgChannels.delete(playlistId);
    if (this.nativeEpgCounts.delete(playlistId)) clearEpgPlaylistNative(playlistId);
    delete this.state.channels[playlistId];
    delete this.state.epg[playlistId];
  }

  totalChannelCount(): number {
    let total = 0;
    for (const list of Object.values(this.state.channels)) if (Array.isArray(list)) total += list.length;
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
    const limit = opts.limit === undefined ? 500 : Math.max(0, Math.min(20000, Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 500));
    const qTokens = qLower ? qLower.split(/\s+/) : [];
    const singleToken = qTokens.length === 1 ? qTokens[0] : '';
    const matchesQuery = (nameLower: string): boolean => {
      if (singleToken) return nameLower.includes(singleToken);
      for (let t = 0; t < qTokens.length; t++) if (!nameLower.includes(qTokens[t])) return false;
      return true;
    };
    const healthMode = opts.healthMode ?? 0;

    const queryOne = (pid: string, reqOffset: number, reqLimit: number): IptvChannelQueryResult => {
      const channels = this.state.channels[pid] ?? [];
      const idx = this.ensureChannelIndex(pid);
      if (!channels.length) {
        return { total: 0, channels: [] as IptvChannel[], groups: idx.groups, languages: idx.languages, countries: idx.countries, countryCounts: idx.countryCounts, hidden: 0, workingCount: 0 };
      }

      const healthInfo = opts.healthMaskFor ? opts.healthMaskFor(pid, channels) : null;
      const healthMask = healthMode > 0 && healthInfo ? healthInfo.mask : null;
      const hidden = healthInfo?.offlineCount ?? 0;
      const workingCount = healthInfo?.workingCount ?? 0;
      const countryCounts = this.getCountryCounts(idx, healthMask, healthMode, hidden);
      const visibleCountries = countryCounts === idx.countryCounts ? idx.countries : Object.keys(countryCounts).sort();
      const empty = { total: 0, channels: [] as IptvChannel[], groups: idx.groups, languages: idx.languages, countries: visibleCountries, countryCounts };

      if (this.nativeChannelPlaylists.has(pid)) {
        const maskBuf = healthMask ? Buffer.from(healthMask.buffer, healthMask.byteOffset, healthMask.byteLength) : null;
        const res = queryIptvChannelsNative(pid, {
          query: qTrim, group: gTrim, language: lTrim, country: cTrim,
          offset: reqOffset, limit: reqLimit, healthMask: maskBuf, healthMode: maskBuf ? healthMode : 0
        });
        if (res && Array.isArray(res.indices)) {
          const matched: IptvChannel[] = [];
          for (const chIdx of res.indices) if (chIdx >= 0 && chIdx < channels.length) matched.push(channels[chIdx]);
          return { total: Math.max(0, Number(res.total) || 0), channels: matched, groups: idx.groups, languages: idx.languages, countries: visibleCountries, countryCounts, hidden, workingCount };
        }
      }

      const jsIdx = this.ensureJsChannelIndex(idx);
      const passesHealth = (chIdx: number): boolean => {
        if (!healthMask || healthMode === 0) return true;
        const st = healthMask[chIdx];
        return healthMode === 1 ? st !== 2 : healthMode === 2 ? st === 1 : healthMode === 3 ? st === 2 : true;
      };

      const postingLists: number[][] = [];
      for (const [val, map] of [[gLower, jsIdx.byGroup], [lLower, jsIdx.byLanguage], [cLower, jsIdx.byCountry]] as const) {
        if (!val) continue;
        const pl = map.get(val);
        if (!pl) return { ...empty, hidden, workingCount };
        postingLists.push(pl);
      }
      let candidates: number[] | null = null;
      if (postingLists.length === 1) candidates = postingLists[0];
      else if (postingLists.length > 1) {
        postingLists.sort((a, b) => a.length - b.length);
        candidates = intersectSorted(postingLists[0], postingLists[1]);
        for (let k = 2; k < postingLists.length && candidates.length > 0; k++) candidates = intersectSorted(candidates, postingLists[k]);
      }

      if (!qLower && !healthMask) {
        if (!candidates) {
          return { total: channels.length, channels: reqLimit > 0 ? channels.slice(reqOffset, reqOffset + reqLimit) : [], groups: idx.groups, languages: idx.languages, countries: visibleCountries, countryCounts, hidden, workingCount };
        }
        const page: IptvChannel[] = [];
        const end = Math.min(candidates.length, reqOffset + reqLimit);
        for (let i = reqOffset; i < end; i++) page.push(channels[candidates[i]]);
        return { total: candidates.length, channels: page, groups: idx.groups, languages: idx.languages, countries: visibleCountries, countryCounts, hidden, workingCount };
      }

      const page: IptvChannel[] = [];
      let total = 0;
      const namesLower = jsIdx.namesLower;
      const count = candidates ? candidates.length : channels.length;
      for (let i = 0; i < count; i++) {
        const chIdx = candidates ? candidates[i] : i;
        if (passesHealth(chIdx) && (!qLower || matchesQuery(namesLower[chIdx]))) {
          if (total >= reqOffset && page.length < reqLimit) page.push(channels[chIdx]);
          total += 1;
        }
      }
      return { total, channels: page, groups: idx.groups, languages: idx.languages, countries: visibleCountries, countryCounts, hidden, workingCount };
    };

    if (playlistId) return queryOne(playlistId, offset, limit);
    const pids = Object.keys(this.state.channels).filter((id) => (this.state.channels[id]?.length ?? 0) > 0);
    if (!pids.length) return { total: 0, channels: [], groups: [], languages: [], countries: [], countryCounts: {}, hidden: 0, workingCount: 0 };
    if (pids.length === 1) return queryOne(pids[0], offset, limit);

    const mergedGroups = new Set<string>();
    const mergedLanguages = new Set<string>();
    const mergedCountries = new Set<string>();
    const mergedCountryCounts: Record<string, number> = {};
    const page: IptvChannel[] = [];
    let total = 0, hidden = 0, workingCount = 0, remainingOffset = offset;
    for (const pid of pids) {
      const remainingLimit = Math.max(0, limit - page.length);
      const sub = queryOne(pid, remainingOffset, remainingLimit);
      for (const g of sub.groups) mergedGroups.add(g);
      for (const l of sub.languages) mergedLanguages.add(l);
      for (const c of sub.countries) mergedCountries.add(c);
      if (sub.countryCounts) {
        for (const [cc, n] of Object.entries(sub.countryCounts)) {
          if (!UNSAFE_OBJ_KEYS.has(cc)) {
            mergedCountryCounts[cc] = (Object.prototype.hasOwnProperty.call(mergedCountryCounts, cc) ? mergedCountryCounts[cc] : 0) + n;
          }
        }
      }
      if (remainingLimit > 0 && sub.channels.length) page.push(...sub.channels);
      remainingOffset = Math.max(0, remainingOffset - sub.total);
      total += sub.total;
      hidden += sub.hidden ?? 0;
      workingCount += sub.workingCount ?? 0;
    }
    return {
      total, channels: page, groups: sortIptvCategories([...mergedGroups]),
      languages: [...mergedLanguages].sort(), countries: [...mergedCountries].sort(), countryCounts: mergedCountryCounts, hidden, workingCount
    };
  }

  epgTotalCount(): number {
    let total = 0;
    for (const count of this.nativeEpgCounts.values()) total += count;
    for (const [pid, list] of Object.entries(this.state.epg)) {
      if (!this.nativeEpgCounts.has(pid) && Array.isArray(list)) total += list.length;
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
    this.log.info({ playlist: playlist.id, programs: count, native: this.nativeEpgCounts.has(playlist.id) }, 'epg refreshed');
    return count;
  }

  private getEpgIndexEntry(playlistId: string): EpgPlaylistIndex {
    const list = this.state.epg[playlistId] ?? [];
    const cached = this.epgIndex.get(playlistId);
    if (cached && cached.sourceRef === list && cached.length === list.length) return cached;
    const entry = buildEpgIndex(list);
    this.epgIndex.set(playlistId, entry);
    for (const pid of this.epgIndex.keys()) if (!(pid in this.state.epg)) this.epgIndex.delete(pid);
    return entry;
  }

  channelsFor(playlistId: string): IptvChannel[] { return this.state.channels[playlistId] ?? []; }
  channelMap(playlistId: string): Map<string, IptvChannel> { return this.ensureChannelIndex(playlistId).byId; }
  channelById(playlistId: string, channelId: string): IptvChannel | undefined {
    return channelId ? this.channelMap(playlistId).get(channelId) : undefined;
  }
  allChannels(): IptvChannel[] { return Object.values(this.state.channels).flat(); }

  nowNext(playlistId: string, channel: IptvChannel, nowMs = Date.now()): { now?: EpgProgram; next?: EpgProgram } {
    if (this.nativeEpgCounts.has(playlistId)) {
      if (channel.epgId) {
        const hit = epgNowNextNative(playlistId, channel.epgId, nowMs);
        if (hit && (hit.now || hit.next)) return hit;
      }
      if (channel.epgName) {
        const hit = epgNowNextNative(playlistId, channel.epgName, nowMs);
        if (hit && (hit.now || hit.next)) return hit;
      }
      return {};
    }
    return queryEpgNowNextJs(this.getEpgIndexEntry(playlistId).buckets, channel.epgId, channel.epgName, nowMs);
  }

  epgWindow(playlistId: string, channelIds: string[], startMs: number, endMs: number): Record<string, EpgProgram[]> {
    if (!channelIds.length || !(endMs > startMs)) return {};
    if (this.nativeEpgCounts.has(playlistId)) {
      const hit = epgWindowNative(playlistId, channelIds, startMs, endMs);
      if (hit) return hit;
    }
    return queryEpgWindowJs(this.getEpgIndexEntry(playlistId).buckets, channelIds, startMs, endMs);
  }

  epgSearch(playlistId: string, query: string, limit = 50): EpgProgram[] {
    const q = query.trim();
    const cap = Math.max(1, Math.min(100, Math.floor(limit) || 50));
    if (!q) return [];
    if (this.nativeEpgCounts.has(playlistId)) {
      const hit = epgSearchNative(playlistId, q, cap);
      if (hit) return hit;
    }
    const list = this.state.epg[playlistId] ?? [];
    return queryEpgSearchJs(list.length ? this.getEpgIndexEntry(playlistId) : null, list, q, cap);
  }
}
