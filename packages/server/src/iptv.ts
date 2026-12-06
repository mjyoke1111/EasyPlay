import { createHash } from 'node:crypto';
import type { EpgProgram, IptvChannel, IptvPlaylist } from '@easyplay/core';
import { parseM3U, parseXmltv, mergeIptvCategories } from '@easyplay/core';
import { fetchBuffer, type Dispatcher, type Logger } from './util';

export interface IptvState {
  channels: Record<string, IptvChannel[]>;
  epg: Record<string, EpgProgram[]>;
}

const STB_UA =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

export class IptvService {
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
    if (playlist.epgUrl) await this.refreshEpg(playlist, onPersist);
    return channels.length;
  }

  private async loadM3U(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const res = await fetchBuffer(playlist.url!, { dispatcher: this.dispatcher });
    return parseM3U(res.body.toString('utf8')).map((e, i) => ({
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
      dispatcher: this.dispatcher
    });
    return JSON.parse(res.body.toString('utf8')) as T;
  }

  private async loadXtream(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const [live, vod] = await Promise.all([
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_live_streams'),
      this.xtreamCall<Array<Record<string, unknown>>>(playlist, 'get_vod_streams')
    ]);
    const mapEntry = (s: Record<string, unknown>, kind: 'live' | 'vod'): IptvChannel => {
      const id = String(s.stream_id);
      return {
        id: `${playlist.id}:${kind}:${id}`,
        playlistId: playlist.id,
        name: String(s.name ?? ''),
        logo: s.stream_icon ? String(s.stream_icon) : undefined,
        group: kind === 'live' ? 'Live' : 'Movies (VOD)',
        url: `${base}/${kind === 'live' ? 'live' : 'movie'}/${playlist.username}/${playlist.password}/${id}.${kind === 'live' ? 'm3u8' : 'mp4'}`
      };
    };
    return [...live.map((s) => mapEntry(s, 'live')), ...vod.map((s) => mapEntry(s, 'vod'))];
  }

  xtreamSeries(playlist: IptvPlaylist): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series');
  }

  xtreamSeriesInfo(playlist: IptvPlaylist, seriesId: string): Promise<Array<Record<string, unknown>>> {
    return this.xtreamCall(playlist, 'get_series_info', `&series_id=${seriesId}`);
  }

  private stalkerHeaders(playlist: IptvPlaylist, extra?: Record<string, string>): Record<string, string> {
    const mac = playlist.mac ?? '00:1A:79:00:00:00';
    return {
      cookie: `mac=W:${mac}; stb_lang=en; timezone=UTC`,
      'user-agent': STB_UA,
      ...extra
    };
  }

  private async loadStalker(playlist: IptvPlaylist): Promise<IptvChannel[]> {
    const base = playlist.url!.replace(/\/+$/, '');
    const stbHeaders = this.stalkerHeaders(playlist, { 'x-user-agent': 'Model: MAG250; Link: WiFi' });
    const hsRes = await fetchBuffer(`${base}/portal.php?type=stb&action=handshake&JsHttpRequest=1-xml`, {
      headers: stbHeaders,
      dispatcher: this.dispatcher
    });
    const token = ((JSON.parse(hsRes.body.toString('utf8')) as Record<string, unknown>).js as Record<string, unknown> | undefined)?.token;
    if (!token) throw new Error('stalker handshake failed');
    const res = await fetchBuffer(`${base}/portal.php?type=itv&action=get_all_channels&JsHttpRequest=1-xml`, {
      headers: { ...stbHeaders, authorization: `Bearer ${String(token)}` },
      dispatcher: this.dispatcher
    });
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
    const params = new URLSearchParams({
      type: 'itv',
      action: 'create_link',
      cmd,
      forced_storage: 'undefined',
      disable_ad: '0',
      JsHttpRequest: '1-xml'
    });
    const res = await fetchBuffer(`${base}/portal.php?${params}`, {
      headers: this.stalkerHeaders(playlist),
      dispatcher: this.dispatcher
    });
    const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
    return String((body.js as Record<string, unknown> | undefined)?.cmd ?? '').replace(/^ffmpeg\s+/, '');
  }

  async refreshEpg(playlist: IptvPlaylist, onPersist: () => void): Promise<number> {
    if (!playlist.epgUrl) return 0;
    const res = await fetchBuffer(playlist.epgUrl, { dispatcher: this.dispatcher });
    const programs = parseXmltv(res.body.toString('utf8'));
    this.state.epg[playlist.id] = programs;
    onPersist();
    this.log.info({ playlist: playlist.id, programs: programs.length }, 'epg refreshed');
    return programs.length;
  }

  channelsFor(playlistId: string): IptvChannel[] {
    return this.state.channels[playlistId] ?? [];
  }

  allChannels(): IptvChannel[] {
    return Object.values(this.state.channels).flat();
  }

  nowNext(playlistId: string, channel: IptvChannel): { now?: EpgProgram; next?: EpgProgram } {
    const epgUpper = (channel.epgName ?? '').toUpperCase();
    const progs = (this.state.epg[playlistId] ?? []).filter(
      (p) => p.channelId === channel.epgId || p.channelId.toUpperCase() === epgUpper
    );
    const nowMs = Date.now();
    return {
      now: progs.find((p) => new Date(p.start).getTime() <= nowMs && nowMs < new Date(p.stop).getTime()),
      next: progs.find((p) => new Date(p.start).getTime() > nowMs)
    };
  }
}

function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 10);
}
