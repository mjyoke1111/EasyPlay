import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { EpgProgram, IptvChannel, IptvPlaylist } from '@easyplay/core';
import { parseM3U, parseXmltv, mergeIptvCategories } from '@easyplay/core';
import { getNativeAddon } from './native';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

export interface IptvState {
  channels: Record<string, IptvChannel[]>;
  epg: Record<string, EpgProgram[]>;
}

const IPTV_MAX_BYTES = 64 * 1024 * 1024;
const STB_UA =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

interface IndexedEpgItem {
  prog: EpgProgram;
  startMs: number;
  stopMs: number;
}

interface IndexedEpgBucket {
  items: IndexedEpgItem[];
  maxDurationMs: number;
}

export class IptvService {
  private readonly epgIndex = new Map<string, Map<string, IndexedEpgBucket>>();
  private readonly nativeEpgPlaylists = new Set<string>();
  private readonly nativeEpgChannels = new Map<string, string[]>();

  constructor(
    private readonly dispatcher: Dispatcher,
    private readonly log: Logger,
    private readonly state: IptvState
  ) {}

  getState(): IptvState {
    return this.state;
  }

  async refresh(playlist: IptvPlaylist, onPersist: () => void): Promise<number> {
    const channels =
      playlist.kind === 'm3u'
        ? await this.loadM3U(playlist)
        : playlist.kind === 'xtream'
          ? await this.loadXtream(playlist)
          : await this.loadStalker(playlist);
    this.state.channels[playlist.id] = channels;
    onPersist();
    if (playlist.epgUrl) await this.refreshEpg(playlist, onPersist).catch((err) => this.log.debug({ err }, 'epg refresh skipped'));
    return channels.length;
  }

  private async loadM3U(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const res = await fetchBuffer(playlist.url!, { dispatcher: this.dispatcher, timeoutMs: 30000 }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`playlist HTTP ${res.status}`);
    const body = res.body.length >= 2 && res.body[0] === 0x1f && res.body[1] === 0x8b
      ? gunzipSync(res.body, { maxOutputLength: IPTV_MAX_BYTES })
      : res.body;
    // Empirically faster zero-slice @easyplay/core parseM3U (15.3 ms vs 42.7 ms N-API object marshaling on 25k channels)
    const entries = parseM3U(body.toString('utf8'));
    return entries.map((e, i) => ({
      id: `${playlist.id}:${hash(e.url || String(i))}`,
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
    }));
  }

  private async xtreamCall<T>(playlist: IptvPlaylist, action: string, extra = ''): Promise<T> {
    const base = playlist.url!.replace(/\/+$/, '');
    const q = `username=${encodeURIComponent(playlist.username!)}&password=${encodeURIComponent(playlist.password!)}`;
    const res = await fetchBuffer(`${base}/player_api.php?${q}&action=${action}${extra}`, {
      dispatcher: this.dispatcher,
      timeoutMs: 30000
    }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`xtream HTTP ${res.status}`);
    return JSON.parse(res.body.toString('utf8')) as T;
  }

  private async loadXtream(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const encUser = encodeURIComponent(playlist.username ?? '');
    const encPass = encodeURIComponent(playlist.password ?? '');
    const [live, vod] = await Promise.all([
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_live_streams'),
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_vod_streams')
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

  xtreamSeries(playlist: IptvPlaylist): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series');
  }

  xtreamSeriesInfo(playlist: IptvPlaylist, seriesId: string): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series_info', `&series_id=${encodeURIComponent(seriesId)}`);
  }

  private stalkerHeaders(playlist: IptvPlaylist, extra?: Record<string, string>): Record<string, string> {
    const mac = playlist.mac ?? '00:1A:79:00:00:00';
    return {
      cookie: `mac=W:${mac}; stb_lang=en; timezone=UTC`,
      'user-agent': STB_UA,
      ...extra
    };
  }

  private async stalkerToken(playlist: IptvPlaylist): Promise<{ token: string; stbHeaders: Record<string, string> }> {
    const base = playlist.url!.replace(/\/+$/, '');
    const stbHeaders = this.stalkerHeaders(playlist, { 'x-user-agent': 'Model: MAG250; Link: WiFi' });
    const hsRes = await fetchBuffer(`${base}/portal.php?type=stb&action=handshake&JsHttpRequest=1-xml`, {
      headers: stbHeaders,
      dispatcher: this.dispatcher
    });
    if (hsRes.status >= 400) throw new Error(`stalker handshake HTTP ${hsRes.status}`);
    const token = ((JSON.parse(hsRes.body.toString('utf8')) as Record<string, unknown>).js as Record<string, unknown> | undefined)?.token;
    if (!token) throw new Error('stalker handshake failed');
    return { token: String(token), stbHeaders };
  }

  private async loadStalker(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const { token, stbHeaders } = await this.stalkerToken(playlist);
    const res = await fetchBuffer(`${base}/portal.php?type=itv&action=get_all_channels&JsHttpRequest=1-xml`, {
      headers: { ...stbHeaders, authorization: `Bearer ${token}` },
      dispatcher: this.dispatcher,
      timeoutMs: 30000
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

  async stalkerLink(playlist: IptvPlaylist, cmd: string): Promise<string> {
    const base = playlist.url!.replace(/\/+$/, '');
    const { token, stbHeaders } = await this.stalkerToken(playlist);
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
      dispatcher: this.dispatcher
    });
    if (res.status >= 400) throw new Error(`stalker create_link HTTP ${res.status}`);
    const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    return String((body.js as Record<string, unknown> | undefined)?.cmd ?? '').replace(/^ffmpeg\s+/, '');
  }

  loadEpgXml(playlistId: string, xmlText: string): number {
    const native = getNativeAddon();
    if (native?.loadEpgXmltvNative && native?.epgNowNextNative && native?.epgWindowNative && native?.epgSearchNative) {
      try {
        const res = native.loadEpgXmltvNative(playlistId, xmlText);
        this.nativeEpgPlaylists.add(playlistId);
        this.epgIndex.delete(playlistId);
        delete this.state.epg[playlistId];
        // Collect up to 500 channel IDs from XMLTV for channel-less grid queries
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
    if (this.nativeEpgPlaylists.has(playlistId)) {
      return (this.nativeEpgChannels.get(playlistId) ?? []).slice(0, limit);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const p of this.state.epg[playlistId] ?? []) {
      const up = p.channelId.toUpperCase();
      if (p.channelId && !seen.has(up)) {
        seen.add(up);
        out.push(p.channelId);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  clearPlaylist(playlistId: string): void {
    this.epgIndex.delete(playlistId);
    this.nativeEpgChannels.delete(playlistId);
    if (this.nativeEpgPlaylists.delete(playlistId)) {
      try { getNativeAddon()?.clearEpgPlaylistNative?.(playlistId); } catch { /* ignore */ }
    }
    delete this.state.channels[playlistId];
    delete this.state.epg[playlistId];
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

  async refreshEpg(playlist: IptvPlaylist, onPersist: () => void): Promise<number> {
    if (!playlist.epgUrl) return 0;
    const res = await fetchBuffer(playlist.epgUrl, { dispatcher: this.dispatcher, timeoutMs: 30000 }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`epg HTTP ${res.status}`);
    const body = res.body.length >= 2 && res.body[0] === 0x1f && res.body[1] === 0x8b
      ? gunzipSync(res.body, { maxOutputLength: IPTV_MAX_BYTES })
      : res.body;
    const count = this.loadEpgXml(playlist.id, body.toString('utf8'));
    onPersist();
    this.log.info({ playlist: playlist.id, programs: count, native: this.nativeEpgPlaylists.has(playlist.id) }, 'epg refreshed');
    return count;
  }

  private getEpgIndex(playlistId: string): Map<string, IndexedEpgBucket> {
    let idx = this.epgIndex.get(playlistId);
    if (idx) return idx;
    idx = new Map();
    const list = this.state.epg[playlistId] ?? [];
    for (const prog of list) {
      const key = prog.channelId.toUpperCase();
      const startMs = Date.parse(prog.start) || 0;
      const stopMs = Date.parse(prog.stop) || 0;
      const dur = stopMs > startMs ? stopMs - startMs : 0;
      let bucket = idx.get(key);
      if (!bucket) { bucket = { items: [], maxDurationMs: 0 }; idx.set(key, bucket); }
      bucket.items.push({ prog, startMs, stopMs });
      if (dur > bucket.maxDurationMs) bucket.maxDurationMs = dur;
    }
    for (const bucket of idx.values()) bucket.items.sort((a, b) => a.startMs - b.startMs);
    this.epgIndex.set(playlistId, idx);
    return idx;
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
    const out: EpgProgram[] = [];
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
