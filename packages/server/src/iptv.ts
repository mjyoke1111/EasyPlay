import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { EpgProgram, IptvChannel, IptvPlaylist } from '@easyplay/core';
import { parseM3U, parseXmltv, mergeIptvCategories } from '@easyplay/core';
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

export class IptvService {
  private readonly epgIndex = new Map<string, Map<string, IndexedEpgItem[]>>();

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
    return parseM3U(body.toString('utf8')).map((e, i) => ({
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

  async refreshEpg(playlist: IptvPlaylist, onPersist: () => void): Promise<number> {
    if (!playlist.epgUrl) return 0;
    const res = await fetchBuffer(playlist.epgUrl, { dispatcher: this.dispatcher, timeoutMs: 30000 }, IPTV_MAX_BYTES);
    if (res.status >= 400) throw new Error(`epg HTTP ${res.status}`);
    const body = res.body.length >= 2 && res.body[0] === 0x1f && res.body[1] === 0x8b
      ? gunzipSync(res.body, { maxOutputLength: IPTV_MAX_BYTES })
      : res.body;
    const programs = parseXmltv(body.toString('utf8'));
    this.state.epg[playlist.id] = programs;
    this.epgIndex.delete(playlist.id);
    onPersist();
    this.log.info({ playlist: playlist.id, programs: programs.length }, 'epg refreshed');
    return programs.length;
  }

  private getEpgIndex(playlistId: string): Map<string, IndexedEpgItem[]> {
    let idx = this.epgIndex.get(playlistId);
    if (idx) return idx;
    idx = new Map();
    const list = this.state.epg[playlistId] ?? [];
    for (const prog of list) {
      const key = prog.channelId.toUpperCase();
      const startMs = Date.parse(prog.start) || 0;
      const stopMs = Date.parse(prog.stop) || 0;
      let arr = idx.get(key);
      if (!arr) { arr = []; idx.set(key, arr); }
      arr.push({ prog, startMs, stopMs });
    }
    for (const arr of idx.values()) arr.sort((a, b) => a.startMs - b.startMs);
    this.epgIndex.set(playlistId, idx);
    return idx;
  }

  channelsFor(playlistId: string): IptvChannel[] {
    return this.state.channels[playlistId] ?? [];
  }

  allChannels(): IptvChannel[] {
    return Object.values(this.state.channels).flat();
  }

  nowNext(playlistId: string, channel: IptvChannel): { now?: EpgProgram; next?: EpgProgram } {
    const idx = this.getEpgIndex(playlistId);
    const progs =
      (channel.epgId ? idx.get(channel.epgId.toUpperCase()) : undefined) ??
      (channel.epgName ? idx.get(channel.epgName.toUpperCase()) : undefined);
    if (!progs?.length) return {};
    const nowMs = Date.now();
    // Binary search for first programme with stopMs > nowMs
    let lo = 0, hi = progs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (progs[mid].stopMs <= nowMs) lo = mid + 1;
      else hi = mid;
    }
    let now: EpgProgram | undefined;
    let next: EpgProgram | undefined;
    for (let i = lo; i < progs.length && i < lo + 6; i++) {
      const item = progs[i];
      if (!now && item.startMs <= nowMs && nowMs < item.stopMs) now = item.prog;
      else if (item.startMs > nowMs) { next = item.prog; break; }
    }
    return { now, next };
  }
}

function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 10);
}
