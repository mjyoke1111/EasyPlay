import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { Agent } from 'undici';
import {
  DEFAULT_SETTINGS,
  matchDebridCloudTitle,
  parseM3U,
  type AppSettings,
  type CatalogTitle,
  type DebridCloudItem,
  type IptvPlaylist,
  type WatchedEntry
} from '@easyplay/core';
import { rewriteAndExtractM3u8Js, rewriteM3u8Js } from '../src/proxy';
import { getNativeAddon, isNativeLoaded, matchDebridCloudBatchNative, nativeOpsCount } from '../src/native';
import { convertSubtitleTextToVtt } from '../src/subtitles';
import { unpackPngTs } from '../src/unpng';
import { Blocklist } from '../src/hagezi';
import { clearCatalogSearchCorpora, searchCatalogTitles } from '../src/catalog-search';
import {
  buildStreamAddonUrl,
  mapNativeStremioBatchRows,
  normalizeStreamAddonUrl,
  parseStremioStreamListFast
} from '../src/streamaddon';
import { IptvService, type IptvState } from '../src/iptv';
import { ChannelHealth, type ChannelCheck } from '../src/health';
import { mountIptvRoutes } from '../src/routes/iptv';
import { fetchM3UPlaylist } from '../src/iptv-fetchers';
import { isMaskedPlaylistPassword, mergePlaylistsList, sanitizeIptvPlaylist } from '../src/sync';
import { DebridService } from '../src/debrid';
import { resolveInfoHashOnProvider } from '../src/debrid-providers';
import { probeManifestText, probeStreamQuality } from '../src/engine/racer-probe';
import { StreamRacer } from '../src/engine/racer';
import { SiteManager } from '../src/engine/manager';
import { buildEpisodeCalendar, ProfileManager, WatchedManager, type ProfileSnapshot } from '../src/nuvio-features';
import { JsonStore } from '../src/storage';
import { CatalogService } from '../src/catalog';
import { fetchRawPersonCredits } from '../src/catalog-people';
import { mountCatalogRoutes } from '../src/routes/catalog';
import { PrecompressedCache } from '../src/compress';
import express from 'express';
import type { Logger } from '../src/util';

const noopLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined
} as unknown as Logger;

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildPngWithChunks(chunks: Array<{ type: string; data: Buffer }>): Buffer {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const all = [{ type: 'IHDR', data: ihdrData }, ...chunks, { type: 'IEND', data: Buffer.alloc(0) }];
  const parts: Buffer[] = [PNG_SIG];
  for (const ch of all) {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(ch.data.length, 0);
    const typeBuf = Buffer.from(ch.type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    parts.push(lenBuf, typeBuf, ch.data, crcBuf);
  }
  return Buffer.concat(parts);
}

test('hls BOM stripping and master variant gating in rewriteM3u8Js & rewriteAndExtractM3u8Js', () => {
  const baseUrl = 'https://cdn.example.test/vod/master.m3u8';
  const bomMaster = [
    '\uFEFF#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160',
    '2160p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080',
    '1080p/index.m3u8'
  ].join('\n');

  const rewritten = rewriteM3u8Js(bomMaster, baseUrl, 'UA/1', 'https://cdn.example.test/', '', '', '');
  const firstLine = rewritten.split('\n')[0];
  assert.equal(firstLine.includes('/api/proxy'), false, 'BOM-prefixed #EXTM3U must not be rewritten as a proxy URL');
  assert.equal(firstLine, '\uFEFF#EXTM3U');

  const extracted = rewriteAndExtractM3u8Js(bomMaster, baseUrl, 'UA/1', 'https://cdn.example.test/', '', '', '', 20);
  const extractedFirst = extracted.rewritten.split('\n')[0];
  assert.equal(extractedFirst.includes('/api/proxy'), false);
  assert.equal(extractedFirst, '\uFEFF#EXTM3U');
  assert.equal(extracted.isMaster, true);
  assert.deepEqual(extracted.segUrls, [], 'Master variant playlists must not populate segUrls');
  assert.match(extracted.rewritten, /\/api\/proxy\?url=.*2160p%2Findex\.m3u8/);
});

test('Debrid cloud matching Op #34 parity, diacritics, SxxExx/ranges/NxN & DebridService fallback', async () => {
  const cloudItems: DebridCloudItem[] = [
    {
      id: 'c0',
      provider: 'realdebrid',
      name: 'Amélie.2001.2160p.HDR10+.BluRay.HEVC.TrueHD.mkv',
      sizeBytes: 18 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/amelie-4k.mkv',
      meta: { cached: true }
    },
    {
      id: 'c1',
      provider: 'realdebrid',
      name: 'Severance.S02E05.2160p.WEB-DL.HEVC.mkv',
      sizeBytes: 9 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/sev-s2e5.mkv',
      meta: { cached: true }
    },
    {
      id: 'c2',
      provider: 'torbox',
      name: 'Severance.S02E04-E06.1080p.WEB-DL.mkv',
      sizeBytes: 6 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/sev-range.mkv'
    },
    {
      id: 'c3',
      provider: 'torbox',
      name: 'Severance.2x05.720p.WEB-DL.mkv',
      sizeBytes: 2 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/sev-2x05.mkv'
    },
    {
      id: 'c4',
      provider: 'realdebrid',
      name: 'Severance.S02E09.1080p.WEB-DL.mkv',
      sizeBytes: 3 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/sev-s2e9.mkv'
    },
    {
      id: 'c5',
      provider: 'realdebrid',
      name: 'Amelie.1080p.downloading.mkv',
      sizeBytes: 3 * 1024 ** 3,
      status: 'downloading'
    },
    {
      id: 'c6',
      provider: 'realdebrid',
      name: 'Documenting.The.Making.Of.Amelie.2001.1080p.mkv',
      sizeBytes: 3 * 1024 ** 3,
      status: 'ready',
      streamUrl: 'https://cdn.example.test/doc-amelie.mkv'
    }
  ];

  const mv = matchDebridCloudTitle(cloudItems, 'Amelie');
  assert.equal(mv[0].id, 'c0', 'Release-prefix exact title must beat extra prefix words');
  assert.equal(mv.some((x) => x.id === 'c5'), false);

  const ep5 = matchDebridCloudTitle(cloudItems, 'Severance', 2, 5);
  assert.deepEqual(
    ep5.map((x) => x.id),
    ['c1', 'c2', 'c3']
  );

  // Verify native Op #34 parity when compiled native binary includes Op #34
  const addon = getNativeAddon();
  if (isNativeLoaded() && typeof addon?.matchDebridCloudBatchNative === 'function') {
    assert.ok(nativeOpsCount() >= 34);
    const lite = JSON.stringify(
      cloudItems.map((it) => ({
        name: it.name,
        status: it.status,
        streamUrl: it.streamUrl,
        ...(it.meta ? { meta: { cached: Boolean(it.meta.cached) } } : {})
      }))
    );
    const natMv = matchDebridCloudBatchNative(lite, 'Amelie');
    assert.deepEqual(
      natMv?.map((i) => cloudItems[i].id),
      mv.map((x) => x.id)
    );
    const natEp5 = matchDebridCloudBatchNative(lite, 'Severance', 2, 5);
    assert.deepEqual(
      natEp5?.map((i) => cloudItems[i].id),
      ep5.map((x) => x.id)
    );
  }

  // Verify DebridService falls back seamlessly when native is disabled
  const prevDisable = process.env.EASYPLAY_DISABLE_NATIVE;
  process.env.EASYPLAY_DISABLE_NATIVE = '1';
  try {
    const settings: AppSettings = { ...DEFAULT_SETTINGS, debrid: { realdebrid: { apiKey: 'tok', enabled: true } } };
    const debrid = new DebridService(() => settings, noopLog);
    (debrid as unknown as { listCloud: () => Promise<DebridCloudItem[]> }).listCloud = async () => cloudItems;
    const resolved = await debrid.resolveForTitle('Severance', 2, 5);
    assert.deepEqual(
      resolved.map((x) => x.id),
      ['c1', 'c2', 'c3']
    );
  } finally {
    if (prevDisable === undefined) delete process.env.EASYPLAY_DISABLE_NATIVE;
    else process.env.EASYPLAY_DISABLE_NATIVE = prevDisable;
  }
});

test('streamaddon URL query normalization, buildStreamAddonUrl, titleHint & subtitles extraction', () => {
  assert.equal(
    normalizeStreamAddonUrl('stremio://addon.example.test/cfg/manifest.json?token=abc&x=1'),
    'https://addon.example.test/cfg?token=abc&x=1'
  );
  assert.equal(
    buildStreamAddonUrl('https://addon.example.test/cfg?token=abc', '/stream/movie/tt1234.json'),
    'https://addon.example.test/cfg/stream/movie/tt1234.json?token=abc'
  );

  const rawPayload = {
    streams: [
      {
        name: '[RD+] 1080p HDR10 Plus DDP5.1',
        title: 'Dune.Part.Two.2024.1080p.HDR10 Plus.DDP5.1.mkv',
        url: 'https://cdn.example.test/dune.mkv',
        subtitles: [{ url: 'https://subs.example.test/en.vtt', lang: 'eng' }]
      },
      {
        name: 'Official Trailer 1080p',
        title: 'Dune Official Trailer',
        url: 'https://cdn.example.test/dune-trailer.mp4'
      }
    ]
  };
  const parsed = parseStremioStreamListFast(rawPayload, 'addon.example.test', { titleHint: 'Dune Part Two' });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, 'https://cdn.example.test/dune.mkv');
  assert.equal(parsed[0].subtitles?.[0]?.url, 'https://subs.example.test/en.vtt');
  assert.equal(parsed[0].subtitles?.[0]?.lang, 'eng');

  // Trailer title allowlist when titleHint actually contains Trailer (e.g., Trailer Park Boys)
  const allowPayload = {
    streams: [
      {
        name: 'Stream 1080p',
        title: 'Trailer.Park.Boys.S01E01.1080p.mkv',
        url: 'https://cdn.example.test/tpb-s01e01.mkv'
      }
    ]
  };
  const allowed = parseStremioStreamListFast(allowPayload, 'addon.example.test', { titleHint: 'Trailer Park Boys' });
  assert.equal(allowed.length, 1);

  const mapped = mapNativeStremioBatchRows(
    [
      {
        url: 'https://cdn.example.test/mapped.mkv',
        name: 'Movie 4K',
        title: 'Movie.2160p',
        qualityRank: 2160,
        quality: '4K',
        hdr: 'HDR10+',
        audio: 'EAC3',
        channels: '5.1',
        subtitles: [{ url: 'https://subs.example.test/s.vtt', label: 'eng', lang: 'eng' }]
      }
    ],
    'addon.test'
  );
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].meta?.channels, '5.1');
  assert.equal(mapped[0].subtitles?.[0]?.url, 'https://subs.example.test/s.vtt');
});

test('IPTV BOM + tvg-id country, per-instance EPG counts, clearEpgPlaylistNative, O(1) channelMap & password masking', async () => {
  const m3uWithBom = [
    '\uFEFF#EXTM3U',
    '#EXTINF:-1 tvg-id="BBC1.uk@HD" group-title="News;Entertainment" tvg-language="English",BBC One HD',
    'https://stream.example.test/bbc1.m3u8'
  ].join('\n');

  const srv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/x-mpegurl');
    res.end(m3uWithBom);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const dispatcher = new Agent();
  const prevDisable = process.env.EASYPLAY_DISABLE_NATIVE;
  process.env.EASYPLAY_DISABLE_NATIVE = '1';

  try {
    const playlist: IptvPlaylist = {
      id: 'pl-bom',
      name: 'Test Xtream',
      kind: 'xtream',
      url: `http://127.0.0.1:${port}/list.m3u`,
      username: 'alice',
      password: 'super-secret-password',
      enabled: true
    };
    const coreParsed = parseM3U(m3uWithBom);
    assert.equal(coreParsed.length, 1);
    const channels = await fetchM3UPlaylist(dispatcher, playlist, true);
    assert.equal(channels.length, 1);
    assert.equal(channels[0].name, 'BBC One HD');

    const masked = sanitizeIptvPlaylist(playlist);
    assert.equal(isMaskedPlaylistPassword(masked.password), true);
    assert.notEqual(masked.password, 'super-secret-password');

    // Sync merge must preserve stored secret when incoming has masked bullets and strip literal bullets on new entries
    const merged = mergePlaylistsList(
      [playlist],
      [
        { ...masked, name: 'Test Xtream Renamed', updatedAt: new Date(Date.now() + 60_000).toISOString() },
        { id: 'pl-new', name: 'New Xtream', kind: 'xtream', url: `http://127.0.0.1:${port}/new.m3u`, username: 'bob', password: masked.password }
      ]
    );
    assert.equal(merged.next[0].password, 'super-secret-password');
    assert.equal(merged.next[1].password, undefined);

    // Per-instance EPG counts and O(1) channelMap / channelById lookup
    const state1: IptvState = { channels: { [playlist.id]: channels }, epg: {} };
    const state2: IptvState = { channels: {}, epg: {} };
    const svc1 = new IptvService(dispatcher, noopLog, state1);
    const svc2 = new IptvService(dispatcher, noopLog, state2);
    svc1.indexPlaylist(playlist.id, channels);
    assert.equal(svc1.channelById(playlist.id, channels[0].id)?.name, 'BBC One HD');
    assert.equal(svc1.channelMap(playlist.id).get(channels[0].id)?.url, channels[0].url);

    const xmltv = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<tv>',
      '  <programme start="20261217000000 +0000" stop="20261217235900 +0000" channel="BBC1.uk@HD">',
      '    <title lang="en">Six O Clock News</title>',
      '    <desc>Evening bulletin</desc>',
      '  </programme>',
      '</tv>'
    ].join('\n');
    const loadedCount = svc1.loadEpgXml(playlist.id, xmltv);
    assert.equal(loadedCount, 1);
    assert.equal(svc1.epgTotalCount(), 1);
    assert.equal(svc2.epgTotalCount(), 0, 'Separate IptvService instance must have independent EPG count');
  } finally {
    if (prevDisable === undefined) delete process.env.EASYPLAY_DISABLE_NATIVE;
    else process.env.EASYPLAY_DISABLE_NATIVE = prevDisable;
    await dispatcher.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('subtitles ASS [Events] & !isSrtHead guard + crlf normalization; unpng + hagezi + catalog full-scan fingerprint', () => {
  // SRT mentioning [Script Info] or Dialogue: in body must NOT misclassify as ASS
  const srtTricky = '1\r\n00:00:01,000 --> 00:00:03,000\r\n[Script Info] Dialogue: Hello\r\n';
  const vttFromSrt = convertSubtitleTextToVtt(srtTricky);
  assert.ok(vttFromSrt.startsWith('WEBVTT\n'));
  assert.ok(vttFromSrt.includes('00:00:01.000 --> 00:00:03.000'));
  assert.ok(!vttFromSrt.includes('\r'));

  // ASS starting with [Events] (no [Script Info]) must convert as ASS
  const assEventsOnly = '[Events]\rFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\rDialogue: 0,0:00:02.00,0:00:05.50,Default,,0,0,0,,Line 1\\NLine 2\r';
  const vttFromAss = convertSubtitleTextToVtt(assEventsOnly);
  assert.ok(vttFromAss.includes('00:00:02.000 --> 00:00:05.500'));
  assert.ok(vttFromAss.includes('Line 1\nLine 2'));
  assert.ok(!vttFromAss.includes('\r'));

  // unpng compressed iTXt fallback path
  const tsPayload = Buffer.alloc(188 * 4);
  for (let i = 0; i < 4; i++) tsPayload[i * 188] = 0x47;
  const zPayload = zlib.deflateSync(Buffer.from(tsPayload.toString('base64'), 'ascii'));
  const itxtData = Buffer.concat([Buffer.from('Comment\0\x01\x00\0\0', 'latin1'), zPayload]);
  const pngBuf = buildPngWithChunks([{ type: 'iTXt', data: itxtData }]);
  const prevDisable = process.env.EASYPLAY_DISABLE_NATIVE;
  process.env.EASYPLAY_DISABLE_NATIVE = '1';
  try {
    const unpacked = unpackPngTs(pngBuf);
    assert.ok(unpacked && unpacked.equals(tsPayload));
  } finally {
    if (prevDisable === undefined) delete process.env.EASYPLAY_DISABLE_NATIVE;
    else process.env.EASYPLAY_DISABLE_NATIVE = prevDisable;
  }

  // hagezi seed fallback works even without native
  const blDir = makeTmpDir('ep-v39-hagezi-');
  try {
    const bl = new Blocklist(blDir, new Agent(), noopLog, { nativeHooks: { modLoad: undefined } });
    assert.equal(bl.blocked('doubleclick.net'), true);
    assert.equal(bl.blocked('safe-video-cdn.example.org'), false);
  } finally {
    fs.rmSync(blDir, { recursive: true, force: true });
  }

  // catalog-search full-scan fingerprint catches mutation past item 32
  const mkTitle = (id: string, name: string): CatalogTitle => ({
    id,
    tmdb: '',
    type: 'movie',
    name,
    year: '2024',
    released: '',
    rating: '',
    poster: '',
    background: '',
    overview: '',
    runtime: '',
    genres: '',
    trailer: '',
    anime: false,
    episodes: []
  });
  const catalog: CatalogTitle[] = Array.from({ length: 650 }, (_, i) => mkTitle(`tt${1000 + i}`, `Filler Movie Title ${i}`));
  const firstRun = searchCatalogTitles(catalog, 'ZetaUniqueQuery');
  assert.equal(firstRun.length, 0);
  catalog[500] = mkTitle('tt9999', 'ZetaUniqueQuery Special');
  const secondRun = searchCatalogTitles(catalog, 'ZetaUniqueQuery');
  assert.equal(secondRun.length, 1);
  assert.equal(secondRun[0].id, 'tt9999');
  clearCatalogSearchCorpora();
});

test('Debrid resolveInfoHash: no negative cache on transient/abort, filename in cacheKey, ref-count coalesce, fileIdx match, RD cleanup, TorBox checkcached', async () => {
  const hash = '0123456789abcdef0123456789abcdef01234567';
  let mode: '500' | 'ok' = '500';
  let rdDeletedId = '';
  let infoCallCount = 0;

  const mockSrv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const url = req.url || '';
    if (url.startsWith('/rd/torrents/addMagnet')) {
      res.end(JSON.stringify({ id: 't_rd_1' }));
      return;
    }
    if (url.startsWith('/rd/torrents/info/t_rd_1')) {
      infoCallCount++;
      if (mode === '500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'transient' }));
        return;
      }
      res.end(
        JSON.stringify({
          status: 'downloaded',
          files: [
            { id: 10, path: '/First.mkv', bytes: 200_000_000, selected: 1 },
            { id: 25, path: '/Second.mkv', bytes: 150_000_000, selected: 1 }
          ],
          links: ['https://rd.example/link10', 'https://rd.example/link25']
        })
      );
      return;
    }
    if (url.startsWith('/rd/torrents/delete/')) {
      rdDeletedId = url.split('/').pop() || '';
      res.statusCode = 204;
      res.end();
      return;
    }
    if (url.startsWith('/rd/unrestrict/link')) {
      res.end(
        JSON.stringify({
          download: 'https://cdn.example.test/rd-stream.mkv',
          filename: 'Second.mkv',
          filesize: 150_000_000
        })
      );
      return;
    }
    if (url.startsWith('/tb/api/torrents/checkcached')) {
      res.end(JSON.stringify({ data: { [hash]: false } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', r));
  const port = (mockSrv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      debrid: { realdebrid: { apiKey: 'rd-secret-key', enabled: true } }
    };
    const svc = new DebridService(() => settings, noopLog, {
      allowLoopback: true,
      baseUrls: { realdebrid: `${base}/rd` }
    });

    // 1. Transient 500 throws during post-addMagnet -> triggers fire-and-forget RD cleanup and is NOT negative-cached
    const first = await svc.resolveInfoHash(hash, { filename: 'First.mkv', allowLoopback: true });
    assert.equal(first, null);
    for (let i = 0; i < 40 && rdDeletedId !== 't_rd_1'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(rdDeletedId, 't_rd_1', 'RD post-addMagnet error must clean up torrent');

    // Retry immediately -> must NOT hit negative cache
    mode = 'ok';
    const retryHit = await svc.resolveInfoHash(hash, { filename: 'First.mkv', allowLoopback: true });
    assert.ok(retryHit?.url.includes('rd-stream.mkv'));
    const callsBeforeDiffFile = infoCallCount;

    // 2. Different filename must use a distinct cache key
    const diffFileHit = await svc.resolveInfoHash(hash, { filename: 'Second.mkv', allowLoopback: true });
    assert.ok(diffFileHit?.url.includes('rd-stream.mkv'));
    assert.ok(infoCallCount > callsBeforeDiffFile, 'Different filename must not reuse prior infoHash cache entry');

    // 3. TorBox falsy checkcached value must miss instead of throwing/creating torrent
    const tbMiss = await resolveInfoHashOnProvider(
      {
        requestJson: async (u) => {
          const r = await fetch(u);
          return { status: r.status, data: await r.json().catch(() => null) };
        },
        unrestrictUrl: async () => ({ url: '', provider: 'torbox', streamType: 'mp4' })
      },
      'torbox',
      'tb-key',
      `${base}/tb`,
      hash,
      `magnet:?xt=urn:btih:${hash}`,
      { fileIdx: 25, allowLoopback: true },
      true
    );
    assert.equal(tbMiss, null);

    // 4. Coalesced infoHash ref-counting: aborting waiter 1 does not kill waiter 2
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let resolveDelayed!: (v: unknown) => void;
    const delayed = new Promise((r) => { resolveDelayed = r; });
    const origReq = (svc as unknown as { requestJson: (u: string, o?: unknown) => Promise<unknown> }).requestJson;
    (svc as unknown as { requestJson: (u: string, o?: unknown) => Promise<unknown> }).requestJson = async (u, o) => {
      if (u.includes('/torrents/info/')) await delayed;
      return origReq.call(svc, u, o);
    };
    const p1 = svc.resolveInfoHash(hash, { filename: 'WaiterTest.mkv', signal: ac1.signal, allowLoopback: true });
    const p2 = svc.resolveInfoHash(hash, { filename: 'WaiterTest.mkv', signal: ac2.signal, allowLoopback: true });
    await new Promise((r) => setTimeout(r, 20));
    ac1.abort();
    assert.equal(await p1, null);
    resolveDelayed(undefined);
    const r2 = await p2;
    assert.ok(r2?.url.includes('rd-stream.mkv'), 'Sibling waiter must resolve despite first waiter aborting');
  } finally {
    await new Promise<void>((r) => mockSrv.close(() => r()));
  }
});

test('racer-probe handles truncated 4K VOD, child >= 400 failure, deferred onManifest, and AdaptationSet DASH heights', async () => {
  const longLines = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:4'];
  while (longLines.join('\n').length < 260 * 1024) {
    longLines.push('#EXTINF:4.000,', `https://cdn.example.test/seg_${longLines.length}_0123456789abcdef0123456789abcdef.ts`);
  }
  const longVod = longLines.join('\n');
  const shortVod = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXTINF:10.0,', 'seg0.ts', '#EXT-X-ENDLIST'].join('\n');

  const srv = http.createServer((req, res) => {
    if (req.url === '/long-vod.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(longVod);
      return;
    }
    if (req.url === '/short-vod.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(shortVod);
      return;
    }
    if (req.url === '/master-dead-child.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160\n/dead-child.m3u8\n');
      return;
    }
    if (req.url === '/dead-child.m3u8') {
      res.statusCode = 404;
      res.end('missing');
      return;
    }
    if (req.url === '/master-valid.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160\n/valid-child.m3u8\n');
      return;
    }
    if (req.url === '/valid-child.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(longVod);
      return;
    }
    if (req.url === '/adaptationset.mpd') {
      res.setHeader('content-type', 'application/dash+xml');
      res.end(
        '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H45M0S">' +
          '<Period><AdaptationSet width="3840" height="2160" codecs="hev1.1.6.L150">' +
          '<Representation id="v4k" bandwidth="4500000"/>' +
          '</AdaptationSet></Period></MPD>'
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const dispatcher = new Agent();

  try {
    // 1. Truncated 4K VOD without #EXT-X-ENDLIST must NOT false-reject as trailer
    const rLong = await probeStreamQuality(`${base}/long-vod.m3u8`, 'hls', {}, {
      dispatcher,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(rLong.ok, true);
    assert.equal(Boolean(rLong.durationRejected), false);

    // 2. Short VOD must fail AND must NOT call onManifest
    const seenInvalid: string[] = [];
    const rShort = await probeStreamQuality(`${base}/short-vod.m3u8`, 'hls', {}, {
      dispatcher,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie',
      onManifest: (u: string) => seenInvalid.push(u)
    });
    assert.equal(rShort.ok, false);
    assert.equal(rShort.durationRejected, true);
    assert.equal(seenInvalid.length, 0);

    // 3. Master whose child variant returns 404 must fail probe AND must NOT seed manifest
    const rDead = await probeStreamQuality(`${base}/master-dead-child.m3u8`, 'hls', {}, {
      dispatcher,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie',
      onManifest: (u: string) => seenInvalid.push(u)
    });
    assert.equal(rDead.ok, false);
    assert.equal(rDead.status, 404);
    assert.equal(seenInvalid.length, 0);

    // 4. Valid master + child invokes onManifest for BOTH master & child variant
    const seeded: string[] = [];
    const rValid = await probeStreamQuality(`${base}/master-valid.m3u8`, 'hls', {}, {
      dispatcher,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie',
      onManifest: (u) => seeded.push(u)
    });
    assert.equal(rValid.ok, true);
    assert.ok(seeded.includes(`${base}/master-valid.m3u8`));
    assert.ok(seeded.includes(`${base}/valid-child.m3u8`));

    // 5. DASH uses AdaptationSet-inherited width/height (2160) instead of overwriting with raw bitrate inference (1080)
    const dashProbe = await probeStreamQuality(`${base}/adaptationset.mpd`, 'dash', {}, {
      dispatcher,
      allowLoopback: true,
      enforceMinDuration: true,
      mediaType: 'movie'
    });
    assert.equal(dashProbe.ok, true);
    assert.equal(dashProbe.height, 2160);
    assert.equal(probeManifestText(
      '<MPD type="static"><Period><AdaptationSet width="3840" height="2160"><Representation bandwidth="4500000"/></AdaptationSet></Period></MPD>',
      `${base}/adaptationset.mpd`
    ).maxHeight, 2160);
  } finally {
    await dispatcher.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('StreamRacer ref-counts coalesced waiters, honors checkCache profile/maxQuality & SiteManager Signal', async () => {
  const tmp = makeTmpDir('ep-v39-racer-');
  const dispatcher = new Agent();
  const blocklist = new Blocklist(tmp, dispatcher, noopLog, { nativeHooks: { modLoad: undefined } });
  const siteMgr = new SiteManager(tmp, blocklist, noopLog, () => undefined);

  const longVod = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:10', '#EXTINF:2000.0,', 'seg0.ts', '#EXT-X-ENDLIST'].join('\n');
  const srv = http.createServer((req, res) => {
    if (req.url === '/stream-4k.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x2160\n/child-4k.m3u8\n');
      return;
    }
    if (req.url === '/stream-1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n/child-1080.m3u8\n');
      return;
    }
    if (req.url === '/child-4k.m3u8' || req.url === '/child-1080.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(longVod);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  try {
    const racer = new StreamRacer(siteMgr, dispatcher, blocklist, noopLog, () => undefined, () => ({}), () => false);

    // 1. Coalesced race waiter ref-counting
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = racer.race({
      sites: [],
      cacheKey: 'coalesce-1',
      title: 'Test Movie',
      allowLoopback: true,
      signal: ac1.signal,
      resolveDebridStreams: async (sig) => {
        await new Promise((r) => setTimeout(r, 80));
        if (sig.aborted) return [];
        return [{ url: `${base}/stream-1080.m3u8`, label: 'Test.Movie.1080p.WEB-DL.mkv', provider: 'realdebrid' }];
      }
    });
    const p2 = racer.race({
      sites: [],
      cacheKey: 'coalesce-1',
      title: 'Test Movie',
      allowLoopback: true,
      signal: ac2.signal,
      resolveDebridStreams: async () => []
    });
    ac1.abort();
    const r1 = await p1;
    const r2 = await p2;
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'Race canceled');
    assert.equal(r2.ok, true);
    assert.equal(r2.winner?.url, `${base}/stream-1080.m3u8`);

    // 2. checkCache respects maxQuality & autoPlayProfile DV restriction
    racer.putCache(
      'cache-qual-1',
      {
        url: `${base}/stream-4k.m3u8`,
        type: 'hls',
        host: 'realdebrid',
        siteUrl: `${base}/stream-4k.m3u8`,
        pageUrl: `${base}/stream-4k.m3u8`,
        qualityHeight: 2160,
        qualityLabel: '4K',
        bandwidth: 8_000_000,
        ttfbMs: 5,
        elapsedMs: 10,
        score: 900,
        via: 'addon',
        meta: { hdr: 'DV', cached: true }
      },
      [
        {
          url: `${base}/stream-1080.m3u8`,
          type: 'hls',
          host: 'torbox',
          siteUrl: `${base}/stream-1080.m3u8`,
          pageUrl: `${base}/stream-1080.m3u8`,
          qualityHeight: 1080,
          qualityLabel: '1080p',
          bandwidth: 3_000_000,
          ttfbMs: 5,
          elapsedMs: 12,
          score: 700,
          via: 'addon',
          meta: { hdr: 'HDR10+', cached: true }
        }
      ],
      true
    );

    const cappedHit = await racer.checkCache('cache-qual-1', 1080, Date.now(), undefined, true);
    assert.equal(cappedHit?.winner.qualityHeight, 1080, 'checkCache must skip cached 4K when maxQuality is 1080');

    const dvAvoidHit = await racer.checkCache('cache-qual-1', 2160, Date.now(), undefined, true, {
      enabled: true,
      maxResolution: 2160,
      avoidDolbyVision: true,
      preferHdr: true,
      preferCached: true,
      maxSizeGb: 0,
      preferredAudio: '',
      preferDebrid: true
    });
    assert.equal(dvAvoidHit?.winner.meta?.hdr, 'HDR10+', 'checkCache must filter out DV winner when avoidDolbyVision is set');

    // 3. SiteManager.open aborts cleanly on pre-aborted AbortSignal before launching Chromium
    const abortedAc = new AbortController();
    abortedAc.abort();
    await assert.rejects(() => siteMgr.open({ url: `${base}/stream-1080.m3u8`, allowLoopback: true }, undefined, abortedAc.signal));
  } finally {
    await siteMgr.closeAll().catch(() => undefined);
    await dispatcher.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ProfileManager.remove rejects prototype pollution keys and buildEpisodeCalendar bounds slow meta calls', async () => {
  const tmp = makeTmpDir('ep-v39-nuvio-');
  try {
    const settings = new JsonStore<AppSettings>(tmp, 'settings', structuredClone(DEFAULT_SETTINGS));
    const vault = new JsonStore<Record<string, ProfileSnapshot>>(tmp, 'profiles-vault', {});
    const mylist = new JsonStore(tmp, 'mylist', []);
    const cont = new JsonStore(tmp, 'continue', []);
    const favorites = new JsonStore(tmp, 'favorites', []);
    const resume = new JsonStore(tmp, 'resume', {});
    const watchedStore = new JsonStore<Record<string, WatchedEntry>>(tmp, 'watched', {});

    const pm = new ProfileManager(settings, vault, { mylist, cont, favorites, resume, watched: watchedStore });
    assert.throws(() => pm.remove('__proto__'), /Invalid profile id/);
    assert.throws(() => pm.remove('constructor'), /Invalid profile id/);
    assert.throws(() => pm.remove('default'), /Main profile cannot be deleted/);

    let maxInFlight = 0;
    let inFlight = 0;
    const nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
    const fakeLib = {
      listContinue: () => Array.from({ length: 12 }, (_, i) => ({ type: 'series' as const, id: `tt100${i}`, name: `Show ${i}` })),
      listMyList: () => []
    };
    const fakeCatalog = {
      meta: async (_type: string, id: string) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return {
          id,
          name: id,
          episodes: [{ season: 1, number: 1, title: 'Ep 1', released: '2026-12-17T18:00:00Z' }]
        };
      }
    };
    const wm = new WatchedManager(watchedStore);
    const events = await buildEpisodeCalendar(fakeLib as never, fakeCatalog as never, wm, nowMs);
    assert.equal(events.length, 12);
    assert.ok(maxInFlight <= 5, `buildEpisodeCalendar concurrency must be bounded <= 5, got ${maxInFlight}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CatalogService.meta resolves TMDB metadata beyond 350ms when Cinemeta returns null meta or bad JSON', async () => {
  const tmp = makeTmpDir('ep-v39-catmeta-');
  const dispatcher = new Agent();
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    const cat = new CatalogService(tmp, dispatcher, noopLog);
    const catInternals = cat as unknown as {
      get: (fullUrl: string, keep?: boolean, force?: boolean) => Promise<string | null>;
    };
    catInternals.get = async (fullUrl: string) => {
      if (fullUrl.includes('v3-cinemeta.strem.io/meta/movie/tt9992001.json')) {
        return JSON.stringify({ meta: null });
      }
      if (fullUrl.includes('tmdb.elfhosted.com/meta/movie/tt9992001.json')) {
        return await new Promise<string | null>((resolve) => {
          const t = setTimeout(() => {
            resolve(JSON.stringify({
              meta: { id: 'tmdb:603', imdb_id: 'tt9992001', type: 'movie', name: 'Server Delayed TMDB Hit', releaseInfo: '1999' }
            }));
          }, 450);
          timers.push(t);
        });
      }
      if (fullUrl.includes('v3-cinemeta.strem.io/meta/movie/tt9992002.json')) {
        return '{invalid json';
      }
      if (fullUrl.includes('tmdb.elfhosted.com/meta/movie/tt9992002.json')) {
        return JSON.stringify({
          meta: { id: 'tmdb:604', imdb_id: 'tt9992002', type: 'movie', name: 'Server Bad JSON Fallback', releaseInfo: '2003' }
        });
      }
      return null;
    };

    const m1 = await cat.meta('movie', 'tt9992001');
    assert.equal(m1?.name, 'Server Delayed TMDB Hit');

    const m2 = await cat.meta('movie', 'tt9992002');
    assert.equal(m2?.name, 'Server Bad JSON Fallback');
  } finally {
    for (const t of timers) clearTimeout(t);
    await dispatcher.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fetchRawPersonCredits queries P725 voice credits, keeps wikidataDone=false on failure, and CatalogService falls back cleanly', async () => {
  const { MockAgent } = await import('undici');
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();

  let sparqlUrlSeen = '';
  const wikiPool = mockAgent.get('https://www.wikidata.org');
  wikiPool.intercept({ path: /\/w\/api\.php/ }).reply(429, 'rate limited');

  const tvPool = mockAgent.get('https://api.tvmaze.com');
  tvPool.intercept({ path: /\/search\/people/ }).reply(200, JSON.stringify([{ person: { id: 77, name: 'Voice Star' } }]), {
    headers: { 'content-type': 'application/json' }
  });
  tvPool.intercept({ path: /\/people\/77\/castcredits/ }).reply(200, JSON.stringify([
    { _embedded: { show: { name: 'Animated Series', premiered: '2021-03-01', externals: { imdb: 'tt9111111' } } } }
  ]), { headers: { 'content-type': 'application/json' } });

  const failedWiki = await fetchRawPersonCredits(mockAgent, 'series', 'Voice Star');
  assert.equal(failedWiki.wikidataDone, false, 'wikidataDone must remain false when Wikidata returns 429');
  assert.equal(failedWiki.tvmazeDone, true, 'tvmazeDone should be true when TVMaze returned shows');
  assert.equal(failedWiki.items.length, 1);

  // Now simulate recovery with wdt:P725 voice actor UNION query
  wikiPool.intercept({ path: /\/w\/api\.php/ }).reply(200, JSON.stringify({
    search: [{ id: 'Q999', description: 'American actor and voice actor' }]
  }), { headers: { 'content-type': 'application/json' } });
  const sparqlPool = mockAgent.get('https://query.wikidata.org');
  sparqlPool.intercept({
    path: (p) => {
      sparqlUrlSeen = decodeURIComponent(p);
      return p.startsWith('/sparql');
    }
  }).reply(200, JSON.stringify({
    results: {
      bindings: [
        {
          imdb: { value: 'tt9222222' },
          label: { value: 'Animated Feature' },
          date: { value: '2023-05-01T00:00:00Z' },
          inst: { value: 'http://www.wikidata.org/entity/Q11424' }
        }
      ]
    }
  }), { headers: { 'content-type': 'application/json' } });

  const tmp = makeTmpDir('ep-v39-person-');
  try {
    const cat = new CatalogService(tmp, mockAgent, noopLog);
    (cat as unknown as { putParsed: (k: string, v: unknown) => void }).putParsed('personRaw:voice star', failedWiki);
    // Switching from series (TVMaze-only) to movie must re-try Wikidata because failedWiki.wikidataDone === false
    const movies = await cat.personCredits('movie', 'Voice Star', 0);
    assert.ok(sparqlUrlSeen.includes('wdt:P725'), 'SPARQL query must include wdt:P725 voice actor credits');
    assert.equal(movies.length, 1);
    assert.equal(movies[0]?.id, 'tt9222222');

    // Cinemeta search fallback when Wikidata returns 429 on movies, ranking acting credits before actor documentaries
    const fbMock = new MockAgent();
    fbMock.disableNetConnect();
    fbMock.get('https://www.wikidata.org').intercept({ path: /\/w\/api\.php/ }).reply(429, 'blocked');
    const fbCatOffline = new CatalogService(tmp, fbMock, noopLog);
    (fbCatOffline as unknown as { get: (u: string) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (fullUrl.includes('v3-cinemeta.strem.io/catalog/movie/top/search=Keanu%20Reeves.json')) {
        return JSON.stringify({
          metas: [
            { id: 'tt33996183', name: 'Keanu Reeves: The One and Only', releaseInfo: '2024', type: 'movie' },
            { id: 'tt0133093', name: 'The Matrix', releaseInfo: '1999', type: 'movie' },
            { id: 'tt10366206', name: 'John Wick: Chapter 4', releaseInfo: '2023', type: 'movie' }
          ]
        });
      }
      return null;
    };
    const keanuMovies = await fbCatOffline.personCredits('movie', 'Keanu Reeves', 0);
    assert.deepEqual(
      keanuMovies.map((m) => m.id),
      ['tt0133093', 'tt10366206', 'tt33996183'],
      'Fallback must return acting credits ranked before actor-named documentary'
    );
    await fbMock.close();
  } finally {
    await mockAgent.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GET /api/catalog/:type/list skips catalogResponseCache on empty person= response', async () => {
  let calls = 0;
  const catalogResponseCache = new PrecompressedCache(16, 1024 * 1024, 60_000);
  const app = express();
  const fakeCtx = {
    catalog: {
      aio: { homeRows: async () => [], validate: async () => ({ ok: false }) },
      rows: () => [],
      list: async () => {
        calls += 1;
        if (calls === 1) return [];
        return [{
          id: 'tt0133093', tmdb: '603', type: 'movie', name: 'The Matrix',
          year: '1999', released: '1999-03-31', rating: '8.7', poster: '', background: '',
          overview: '', runtime: '', genres: '', trailer: '', anime: false, episodes: []
        }];
      }
    }
  };
  mountCatalogRoutes(app as never, {
    ctx: fakeCtx as never,
    catalogResponseCache,
    getCatalogRev: () => 'rev1',
    probedCatalogAddons: new Set<string>()
  } as never);

  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const r1 = await fetch(`${base}/api/catalog/movie/list?extra=person%3DKeanu%20Reeves`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await r1.json(), []);

    const r2 = await fetch(`${base}/api/catalog/movie/list?extra=person%3DKeanu%20Reeves`);
    assert.equal(r2.status, 200);
    const data2 = await r2.json() as Array<{ id: string }>;
    assert.equal(data2.length, 1);
    assert.equal(data2[0]?.id, 'tt0133093');
    assert.equal(calls, 2, 'Empty person=[] response must NOT be served from catalogResponseCache');

    const r3 = await fetch(`${base}/api/catalog/movie/list?extra=person%3DKeanu%20Reeves`);
    assert.equal(r3.status, 200);
    assert.equal(calls, 2, 'Non-empty person response SHOULD be served from catalogResponseCache');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('CatalogService.castMeta, /api/catalog/:type/cast/:id, /api/catalog/people/photos, and curated rated work end-to-end', async () => {
  const { MockAgent } = await import('undici');
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();

  mockAgent.get('https://tmdb.elfhosted.com').intercept({ path: /\/meta\/movie\/tt1951264\.json/ }).reply(
    200,
    JSON.stringify({
      meta: {
        app_extras: {
          cast: [
            { name: 'Jennifer Lawrence', character: 'Katniss Everdeen', photo: 'https://img.example/jlaw.jpg' },
            { name: 'Josh Hutcherson', character: 'Peeta Mellark' }
          ]
        }
      }
    }),
    { headers: { 'content-type': 'application/json' } }
  );

  mockAgent.get('https://en.wikipedia.org').intercept({ path: /\/api\/rest_v1\/page\/summary\/Josh_Hutcherson/ }).reply(
    200,
    JSON.stringify({
      type: 'standard',
      description: 'American actor',
      thumbnail: { source: 'https://upload.wikimedia.org/josh.jpg' }
    }),
    { headers: { 'content-type': 'application/json' } }
  );

  mockAgent.get('https://en.wikipedia.org').intercept({ path: /\/api\/rest_v1\/page\/summary\/Liam_Hemsworth/ }).reply(
    200,
    JSON.stringify({
      type: 'standard',
      description: 'Australian actor',
      thumbnail: { source: 'https://upload.wikimedia.org/liam.jpg' }
    }),
    { headers: { 'content-type': 'application/json' } }
  );

  mockAgent.get('https://v3-cinemeta.strem.io').intercept({ path: /\/catalog\/movie\/imdbRating\.json/ }).reply(
    200,
    JSON.stringify({
      metas: [
        { id: 'tt0111161', name: 'The Shawshank Redemption', releaseInfo: '1994', imdbRating: '9.3', type: 'movie' },
        { id: 'tt0068646', name: 'The Godfather', releaseInfo: '1972', imdbRating: '9.2', type: 'movie' }
      ]
    }),
    { headers: { 'content-type': 'application/json' } }
  );

  const tmp = makeTmpDir('ep-v39-cast-');
  const app = express();
  const cat = new CatalogService(tmp, mockAgent, noopLog);
  mountCatalogRoutes(app as never, {
    ctx: { catalog: cat, dispatcher: mockAgent } as never,
    catalogResponseCache: new PrecompressedCache(16, 1024 * 1024, 60_000),
    getCatalogRev: () => 'rev-cast',
    probedCatalogAddons: new Set<string>()
  } as never);

  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const castRes = await fetch(`${base}/api/catalog/movie/cast/tt1951264?names=${encodeURIComponent('Jennifer Lawrence|Josh Hutcherson')}`);
    assert.equal(castRes.status, 200);
    const castBody = await castRes.json() as Array<{ name: string; character?: string; photo?: string }>;
    assert.equal(castBody.length, 2);
    assert.equal(castBody[0]?.photo, 'https://img.example/jlaw.jpg');
    assert.equal(castBody[1]?.photo, 'https://upload.wikimedia.org/josh.jpg');

    const photosRes = await fetch(`${base}/api/catalog/people/photos?names=${encodeURIComponent('Liam Hemsworth')}`);
    assert.equal(photosRes.status, 200);
    const photosBody = await photosRes.json() as Record<string, string>;
    assert.equal(photosBody['Liam Hemsworth'], 'https://upload.wikimedia.org/liam.jpg');

    const rated = await cat.curated('movie', 'rated', '', 0);
    assert.equal(rated.length, 2);
    assert.equal(rated[0]?.id, 'tt0111161');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await mockAgent.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('IPTV countryCounts, onlyUnchecked health check, history country/url & pin country', async () => {
  const tmp = makeTmpDir('ep-v39-iptv-cc-');
  let probeHits = 0;
  const mediaSrv = http.createServer((req, res) => {
    probeHits += 1;
    if (req.url === '/ok') { res.writeHead(200); res.end(); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => mediaSrv.listen(0, '127.0.0.1', r));
  const mPort = (mediaSrv.address() as { port: number }).port;
  const dispatcher = new Agent();

  const playlistsStore = new JsonStore<IptvPlaylist[]>(tmp, 'iptv', [
    { id: 'pl-1', name: 'World', kind: 'm3u', url: `http://127.0.0.1:${mPort}/list.m3u`, enabled: true }
  ]);
  const iptvStateStore = new JsonStore<IptvState>(tmp, 'iptv-state', {
    channels: {
      'pl-1': [
        { id: 'c1', playlistId: 'pl-1', name: 'US One', url: `http://127.0.0.1:${mPort}/ok`, group: 'News', country: 'us' },
        { id: 'c2', playlistId: 'pl-1', name: 'US Two', url: `http://127.0.0.1:${mPort}/ok`, group: 'Sports', country: 'US;CA;us' },
        { id: 'c3', playlistId: 'pl-1', name: 'BD One', url: `http://127.0.0.1:${mPort}/dead`, group: 'Entertainment', country: 'BD' }
      ]
    },
    epg: {}
  });
  const settingsStore = new JsonStore<AppSettings>(tmp, 'settings', { ...DEFAULT_SETTINGS, hideOffline: true });
  const healthStore = new JsonStore<Record<string, ChannelCheck>>(tmp, 'health', {
    c3: { ok: false, at: Date.now() },
    c1: { ok: true, at: Date.now() }
  });
  const pinsStore = new JsonStore<Array<{ id: string; name: string; country?: string }>>(tmp, 'pins', []);
  const histStore = new JsonStore<Array<{ channelId: string; country?: string; url?: string }>>(tmp, 'hist', []);
  const iptv = new IptvService(dispatcher, noopLog, iptvStateStore.get());
  iptv.indexPlaylist('pl-1', iptvStateStore.get().channels['pl-1']);
  const health = new ChannelHealth(healthStore, dispatcher, noopLog);

  const app = express();
  app.use(express.json());
  mountIptvRoutes(app as never, {
    ctx: {
      iptv,
      iptvState: iptvStateStore,
      playlists: playlistsStore,
      settings: settingsStore,
      health,
      pins: pinsStore,
      iptvHistory: histStore,
      log: noopLog
    } as never,
    proxy: { prewarm: () => undefined } as never,
    refreshOnePlaylist: async () => 0
  } as never);

  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  try {
    // hideOffline hides c3 (BD) so countryCounts reflects only US (2) and CA (1), deduped per channel
    const hideRes = await (await fetch(`${base}/api/iptv/channels?playlistId=pl-1`)).json() as {
      countryCounts: Record<string, number>;
      countries: string[];
      hidden: number;
      workingCount: number;
    };
    assert.deepEqual(hideRes.countryCounts, { US: 2, CA: 1 });
    assert.deepEqual(hideRes.countries, ['CA', 'US']);
    assert.equal(hideRes.hidden, 1);
    assert.equal(hideRes.workingCount, 1);

    // Filtered by country=US still returns full playlist countryCounts
    const filteredRes = await (await fetch(`${base}/api/iptv/channels?playlistId=pl-1&country=US`)).json() as {
      channels: Array<{ id: string }>;
      countryCounts: Record<string, number>;
    };
    assert.equal(filteredRes.channels.length, 2);
    assert.deepEqual(filteredRes.countryCounts, { US: 2, CA: 1 });

    // show=all reveals BD, show=working shows only US:1, show=offline shows only BD:1
    const allRes = await (await fetch(`${base}/api/iptv/channels?playlistId=pl-1&show=all`)).json() as { countryCounts: Record<string, number> };
    assert.deepEqual(allRes.countryCounts, { US: 2, CA: 1, BD: 1 });
    const workRes = await (await fetch(`${base}/api/iptv/channels?playlistId=pl-1&show=working`)).json() as { countryCounts: Record<string, number> };
    assert.deepEqual(workRes.countryCounts, { US: 1 });
    const offRes = await (await fetch(`${base}/api/iptv/channels?playlistId=pl-1&show=offline`)).json() as { countryCounts: Record<string, number> };
    assert.deepEqual(offRes.countryCounts, { BD: 1 });

    // onlyUnchecked skips fresh c1 & c3 and probes only c2 (1 hit)
    const chk = await (await fetch(`${base}/api/iptv/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playlistId: 'pl-1', onlyUnchecked: true })
    })).json() as { started: boolean; tested: number; total: number };
    assert.equal(chk.started, true);
    assert.equal(chk.tested, 2);
    assert.equal(chk.total, 3);
    for (let i = 0; i < 40 && health.progress().running; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(probeHits, 1);

    // Calling onlyUnchecked again when all fresh returns started=false without probing
    const chk2 = await (await fetch(`${base}/api/iptv/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playlistId: 'pl-1', onlyUnchecked: true })
    })).json() as { started: boolean; tested: number; total: number };
    assert.equal(chk2.started, false);
    assert.equal(chk2.tested, 3);
    assert.equal(chk2.total, 3);
    assert.equal(probeHits, 1);

    // onlyUnchecked respects hideOffline: false
    settingsStore.set({ ...DEFAULT_SETTINGS, hideOffline: false });
    const chkOff = await (await fetch(`${base}/api/iptv/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playlistId: 'pl-1', onlyUnchecked: true })
    })).json() as { started: boolean };
    assert.equal(chkOff.started, false);

    // History persists country + safe http(s) url and rejects javascript:
    const hOk = await (await fetch(`${base}/api/iptv/history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channelId: 'c1', playlistId: 'pl-1', name: 'US One', country: 'us', url: 'https://live.example/us1.m3u8' })
    })).json() as { country?: string; url?: string };
    assert.equal(hOk.country, 'US');
    assert.equal(hOk.url, 'https://live.example/us1.m3u8');

    const hBad = await (await fetch(`${base}/api/iptv/history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channelId: 'c2', playlistId: 'pl-1', name: 'Bad', country: 'bd', url: 'javascript:alert(1)' })
    })).json() as { country?: string; url?: string };
    assert.equal(hBad.country, 'BD');
    assert.equal(hBad.url, undefined);

    // Pin persists country
    const pinRes = await (await fetch(`${base}/api/iptv/pins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'World · US', playlistId: 'pl-1', country: 'us' })
    })).json() as { pin: { country?: string } };
    assert.equal(pinRes.pin.country, 'US');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mediaSrv.close(() => r()));
    await dispatcher.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('instant-load: personCredits fastOnly, non-blocking >=1 hit + person:enriched, and meta late meta:enriched', async () => {
  const { MockAgent } = await import('undici');
  const { CatalogService } = await import('../src/catalog.js');
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  let wikidataCalls = 0;
  mockAgent.get('https://www.wikidata.org').intercept({ path: /\/w\/api\.php/ }).reply(200, JSON.stringify({
    search: [{ id: 'Q555', description: 'American actor' }]
  }), { headers: { 'content-type': 'application/json' } }).times(4);
  mockAgent.get('https://query.wikidata.org').intercept({
    path: (p) => { wikidataCalls += 1; return p.startsWith('/sparql'); }
  }).reply(200, JSON.stringify({
    results: {
      bindings: [
        { imdb: { value: 'tt0999001' }, label: { value: 'Wiki Upgraded Film' }, date: { value: '2024-01-01T00:00:00Z' }, inst: { value: 'http://www.wikidata.org/entity/Q11424' } }
      ]
    }
  }), { headers: { 'content-type': 'application/json' } }).delay(260).times(4);

  const tmp = makeTmpDir('ep-instant-');
  const events: Array<{ event: string; data: unknown }> = [];
  try {
    const cat = new CatalogService(tmp, mockAgent, noopLog);
    cat.setEventEmitter((event: string, data: unknown) => events.push({ event, data }));
    (cat as unknown as { get: (u: string) => Promise<string | null> }).get = async (fullUrl: string) => {
      if (fullUrl.includes('v3-cinemeta.strem.io/catalog/movie/top/search=Fast%20Star.json')) {
        return JSON.stringify({ metas: [{ id: 'tt0133093', name: 'The Matrix', releaseInfo: '1999', type: 'movie' }] });
      }
      if (fullUrl.includes('v3-cinemeta.strem.io/meta/movie/tt1111111.json')) {
        return JSON.stringify({ meta: { id: 'tt1111111', name: 'Fast Movie', year: '2025', type: 'movie', genres: ['Action'] } });
      }
      if (fullUrl.includes('tmdb.elfhosted.com/meta/movie/tt1111111.json')) {
        await new Promise((r) => setTimeout(r, 260));
        return JSON.stringify({ meta: { id: 'tmdb:777', ageRating: 'PG-13', app_extras: { cast: [{ name: 'Lead Actor', photo: 'https://img.example/lead.jpg' }] } } });
      }
      return null;
    };

    const fastList = await cat.personCredits('movie', 'Fast Star', 0, { fastOnly: true });
    assert.equal(fastList.length, 1);
    assert.equal(fastList[0]?.id, 'tt0133093');
    assert.equal(wikidataCalls, 0, 'fastOnly must never hit Wikidata');

    const t0 = Date.now();
    const initial = await cat.personCredits('movie', 'Fast Star', 0);
    const elapsed = Date.now() - t0;
    assert.equal(initial[0]?.id, 'tt0133093');
    assert.ok(elapsed < 240, `Expected non-blocking return on >=1 fast hit, got ${elapsed}ms`);

    const m0 = Date.now();
    const fastMeta = await cat.meta('movie', 'tt1111111');
    const metaElapsed = Date.now() - m0;
    assert.equal(fastMeta?.name, 'Fast Movie');
    assert.ok(metaElapsed < 240, `Expected non-blocking meta return on slow TMDB, got ${metaElapsed}ms`);

    await new Promise((r) => setTimeout(r, 420));
    assert.ok(events.some((e) => e.event === 'person:enriched'), 'Expected person:enriched event after late Wikidata');
    assert.ok(events.some((e) => e.event === 'meta:enriched'), 'Expected meta:enriched event after late TMDB');
  } finally {
    await mockAgent.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('instant-load: GET /api/site/race/cached and POST /api/proxy/prewarm', async () => {
  const { siteRoutes } = await import('../src/engine/routes.js');
  const { mountMediaRoutes } = await import('../src/routes/media.js');
  const app = express();
  app.use(express.json());
  const prewarmed: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fakeWinner = {
    url: 'https://cdn.example/master.m3u8', host: 'cdn.example', type: 'hls',
    qualityHeight: 2160, qualityLabel: '4K', ttfbMs: 120, via: 'cache'
  };
  app.use(siteRoutes({ available: () => false, why: () => '', list: () => [] } as never, {
    racer: {
      peekCached: (k: string) => (k === 'tt1:movie:1:1' ? { winner: fakeWinner, backups: [] } : null)
    } as never
  }));
  mountMediaRoutes(app as never, {
    ctx: {
      settings: { get: () => ({ ...DEFAULT_SETTINGS }) },
      downloads: { list: () => [] },
      clients: { list: () => [] },
      site: { setOnManifest: () => undefined },
      dispatcher: new Agent()
    } as never,
    proxy: Object.assign((_req: unknown, res: express.Response) => res.end(), {
      prewarm: (url: string, headers?: Record<string, string>) => { prewarmed.push({ url, headers }); },
      prewarmStream: async () => true,
      seedManifest: () => undefined
    }),
    watchParty: {} as never,
    localMedia: {} as never,
    debrid: { hasEnabledProvider: () => false } as never,
    nuvioSvc: { queryPlugins: async () => [] } as never
  } as never);

  const srv = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const hit = await (await fetch(`${base}/api/site/race/cached?cacheKey=tt1:movie:1:1`)).json() as { hit: boolean; winner?: { host: string } };
    assert.equal(hit.hit, true);
    assert.equal(hit.winner?.host, 'cdn.example');

    const miss = await (await fetch(`${base}/api/site/race/cached?cacheKey=nope`)).json() as { hit: boolean; backups: unknown[] };
    assert.equal(miss.hit, false);
    assert.deepEqual(miss.backups, []);

    const bad = await fetch(`${base}/api/proxy/prewarm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'javascript:alert(1)' })
    });
    assert.equal(bad.status, 400);

    const ok = await fetch(`${base}/api/proxy/prewarm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn.example/video.m3u8', headers: { Referer: 'https://ref.example/', 'X-Evil': 'drop' } })
    });
    assert.equal(ok.status, 202);
    assert.equal(prewarmed.length, 1);
    assert.deepEqual(prewarmed[0]?.headers, { referer: 'https://ref.example/' });
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
