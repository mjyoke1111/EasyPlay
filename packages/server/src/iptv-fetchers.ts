import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { IptvChannel, IptvPlaylist } from '@easyplay/core';
import { mergeIptvCategories, parseM3U } from '@easyplay/core';
import { parseM3uNative } from './native';
import { assertSafeUrl } from './ssrf';
import { fetchBuffer, type Dispatcher } from './util';

export const STALKER_MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
export const IPTV_MAX_BYTES = 64 * 1024 * 1024;
const ASYNC_GUNZIP_THRESHOLD = 64 * 1024;
const STB_UA =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

export function validateStalkerMac(raw?: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return '00:1A:79:00:00:00';
  if (!STALKER_MAC_RE.test(clean)) {
    throw new Error('invalid Stalker MAC address (expected XX:XX:XX:XX:XX:XX)');
  }
  return clean.toUpperCase();
}

export function gunzipBoundedAsync(buf: Buffer, maxOutputLength = IPTV_MAX_BYTES): Promise<Buffer> {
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

function hashId(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 10);
}

export async function fetchM3UPlaylist(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  allowLoopback = false
): Promise<IptvChannel[]> {
  assertSafeUrl(playlist.url!, { allowLoopback });
  const res = await fetchBuffer(playlist.url!, { dispatcher, timeoutMs: 30000, allowLoopback }, IPTV_MAX_BYTES);
  if (res.status >= 400) throw new Error(`playlist HTTP ${res.status}`);
  const body = await gunzipBoundedAsync(res.body, IPTV_MAX_BYTES);
  const m3uText = body.toString('utf8');
  const entries = parseM3uNative(m3uText) ?? parseM3U(m3uText);
  const seenIds = new Map<string, number>();
  return entries.map((e, i) => {
    const baseId = `${playlist.id}:${hashId(e.url || String(i))}`;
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

export async function fetchXtreamCall<T>(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  action: string,
  extra = '',
  allowLoopback = false
): Promise<T> {
  const base = playlist.url!.replace(/\/+$/, '');
  const targetUrl = `${base}/player_api.php?username=${encodeURIComponent(playlist.username!)}&password=${encodeURIComponent(playlist.password!)}&action=${action}${extra}`;
  assertSafeUrl(targetUrl, { allowLoopback });
  const res = await fetchBuffer(targetUrl, { dispatcher, timeoutMs: 30000, allowLoopback }, IPTV_MAX_BYTES);
  if (res.status >= 400) throw new Error(`xtream HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8')) as T;
}

export async function fetchXtreamChannels(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  allowLoopback = false
): Promise<IptvChannel[]> {
  const base = playlist.url!.replace(/\/+$/, '');
  const encUser = encodeURIComponent(playlist.username ?? '');
  const encPass = encodeURIComponent(playlist.password ?? '');
  const [live, vod] = await Promise.all([
    fetchXtreamCall<Array<Record<string, unknown>>>(dispatcher, playlist, 'get_live_streams', '', allowLoopback),
    fetchXtreamCall<Array<Record<string, unknown>>>(dispatcher, playlist, 'get_vod_streams', '', allowLoopback)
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
  return [
    ...(Array.isArray(live) ? live : []).map((s) => mapEntry(s, 'live')),
    ...(Array.isArray(vod) ? vod : []).map((s) => mapEntry(s, 'vod'))
  ];
}

function stalkerHeaders(playlist: IptvPlaylist, extra?: Record<string, string>): Record<string, string> {
  return {
    cookie: `mac=W:${validateStalkerMac(playlist.mac)}; stb_lang=en; timezone=UTC`,
    'user-agent': STB_UA,
    ...extra
  };
}

async function fetchStalkerToken(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  allowLoopback = false
): Promise<{ token: string; stbHeaders: Record<string, string> }> {
  const base = playlist.url!.replace(/\/+$/, '');
  const targetUrl = `${base}/portal.php?type=stb&action=handshake&JsHttpRequest=1-xml`;
  assertSafeUrl(targetUrl, { allowLoopback });
  const stbHeaders = stalkerHeaders(playlist, { 'x-user-agent': 'Model: MAG250; Link: WiFi' });
  const hsRes = await fetchBuffer(targetUrl, { headers: stbHeaders, dispatcher, allowLoopback });
  if (hsRes.status >= 400) throw new Error(`stalker handshake HTTP ${hsRes.status}`);
  const token = ((JSON.parse(hsRes.body.toString('utf8')) as Record<string, unknown>).js as Record<string, unknown> | undefined)?.token;
  if (!token) throw new Error('stalker handshake failed');
  return { token: String(token), stbHeaders };
}

export async function fetchStalkerChannels(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  allowLoopback = false
): Promise<IptvChannel[]> {
  const base = playlist.url!.replace(/\/+$/, '');
  const { token, stbHeaders } = await fetchStalkerToken(dispatcher, playlist, allowLoopback);
  const res = await fetchBuffer(`${base}/portal.php?type=itv&action=get_all_channels&JsHttpRequest=1-xml`, {
    headers: { ...stbHeaders, authorization: `Bearer ${token}` },
    dispatcher,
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

export async function fetchStalkerLink(
  dispatcher: Dispatcher,
  playlist: IptvPlaylist,
  cmd: string,
  allowLoopback = false
): Promise<string> {
  const base = playlist.url!.replace(/\/+$/, '');
  const { token, stbHeaders } = await fetchStalkerToken(dispatcher, playlist, allowLoopback);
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
    dispatcher,
    allowLoopback
  });
  if (res.status >= 400) throw new Error(`stalker create_link HTTP ${res.status}`);
  const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
  return String((body.js as Record<string, unknown> | undefined)?.cmd ?? '').replace(/^ffmpeg\s+/, '');
}
