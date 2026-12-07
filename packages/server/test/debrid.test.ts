import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { Agent } from 'undici';
import { DEFAULT_SETTINGS, type AppSettings, type AutoPlayProfile, type DebridProvider } from '@easyplay/core';
import { DebridService } from '../src/debrid.js';
import { Blocklist } from '../src/hagezi.js';
import { scoreRaceCandidate, StreamRacer } from '../src/engine/racer.js';
import { createLogger } from '../src/util.js';

const GB = 1024 * 1024 * 1024;

const RD_KEY = 'rd_valid_secret_key_1234';
const TB_KEY = 'tb_valid_secret_key_5678';
const AD_KEY = 'ad_valid_secret_key_9012';
const PM_KEY = 'pm_valid_secret_key_3456';

let mockSrv: http.Server;
let mockBase = '';
let dispatcher: Agent;

const hits = {
  rdDownloads: 0,
  rdTorrents: 0,
  tbMyList: 0,
  adMagnetStatus: 0,
  pmListAll: 0
};

function resetHits(): void {
  hits.rdDownloads = 0;
  hits.rdTorrents = 0;
  hits.tbMyList = 0;
  hits.adMagnetStatus = 0;
  hits.pmListAll = 0;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const fakeBlocklist = { blocked: () => false } as unknown as Blocklist;

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    debrid: {
      realdebrid: { enabled: true, apiKey: RD_KEY, label: 'Home RD' },
      torbox: { enabled: true, apiKey: TB_KEY, label: 'My TorBox' },
      alldebrid: { enabled: true, apiKey: AD_KEY },
      premiumize: { enabled: true, apiKey: PM_KEY }
    },
    ...overrides
  };
}

function makeService(getSettings: () => AppSettings): DebridService {
  return new DebridService(getSettings, createLogger('silent'), {
    baseUrls: {
      realdebrid: `${mockBase}/rd`,
      torbox: `${mockBase}/tb`,
      alldebrid: `${mockBase}/ad`,
      premiumize: `${mockBase}/pm`
    },
    timeoutMs: 4000
  });
}

before(async () => {
  dispatcher = new Agent();
  mockSrv = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsed.pathname;
    const auth = String(req.headers.authorization ?? '');
    const sendJson = (status: number, data: unknown): void => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    };

    /* ---- Real-Debrid mock ---- */
    if (pathname === '/rd/user' && req.method === 'GET') {
      if (auth !== `Bearer ${RD_KEY}`) {
        sendJson(401, { error: 'bad_token', error_code: 8 });
        return;
      }
      sendJson(200, {
        id: 101,
        username: 'rd_cinephile',
        type: 'premium',
        premium: 864000,
        expiration: '2027-06-15T00:00:00.000Z'
      });
      return;
    }
    if (pathname === '/rd/downloads' && req.method === 'GET') {
      if (auth !== `Bearer ${RD_KEY}`) {
        sendJson(401, { error: 'bad_token' });
        return;
      }
      hits.rdDownloads += 1;
      sendJson(200, [
        {
          id: 'dl-dune',
          filename: 'Dune.Part.Two.2024.2160p.WEB-DL.DV.Atmos.HEVC.mkv',
          filesize: 18 * GB,
          link: 'https://real-debrid.com/d/DUNE_ORIG',
          download: 'https://download.real-debrid.com/d/DUNE_DIRECT/Dune.Part.Two.2024.2160p.WEB-DL.DV.Atmos.HEVC.mkv',
          generated: '2026-12-06T20:00:00.000Z'
        }
      ]);
      return;
    }
    if (pathname === '/rd/torrents' && req.method === 'GET') {
      if (auth !== `Bearer ${RD_KEY}`) {
        sendJson(401, { error: 'bad_token' });
        return;
      }
      hits.rdTorrents += 1;
      sendJson(200, [
        {
          id: 'tor-bb',
          filename: 'Breaking.Bad.S01E02.1080p.BluRay.x265.DTS-HD.mkv',
          bytes: 4 * GB,
          status: 'downloaded',
          added: '2026-12-05T15:00:00.000Z',
          links: ['https://real-debrid.com/d/BB_S01E02']
        },
        {
          id: 'tor-dl',
          filename: 'Dune.Part.Two.2024.1080p.Downloading.mkv',
          bytes: 8 * GB,
          status: 'downloading',
          added: '2026-12-07T01:00:00.000Z',
          links: []
        },
        {
          id: 'tor-err',
          filename: 'Dead.Release.2024.1080p.mkv',
          bytes: 2 * GB,
          status: 'magnet_error',
          added: '2026-12-04T01:00:00.000Z',
          links: []
        }
      ]);
      return;
    }
    if (pathname === '/rd/unrestrict/link' && req.method === 'POST') {
      if (auth !== `Bearer ${RD_KEY}`) {
        sendJson(401, { error: 'bad_token' });
        return;
      }
      const body = new URLSearchParams(await readBody(req));
      const link = body.get('link') ?? '';
      if (link === 'https://real-debrid.com/d/BAD_SCHEME') {
        sendJson(200, {
          id: 'bad',
          filename: 'evil.mkv',
          filesize: 1000,
          download: 'javascript:alert(1)'
        });
        return;
      }
      sendJson(200, {
        id: 'ok-rd',
        filename: 'Breaking.Bad.S01E02.1080p.BluRay.x265.mkv',
        filesize: 4 * GB,
        download: 'https://download.real-debrid.com/d/UNLOCKED/Breaking.Bad.S01E02.1080p.BluRay.x265.mkv'
      });
      return;
    }

    /* ---- TorBox mock ---- */
    if (pathname === '/tb/user/me' && req.method === 'GET') {
      if (auth !== `Bearer ${TB_KEY}`) {
        sendJson(401, { success: false, detail: 'Invalid API key' });
        return;
      }
      sendJson(200, {
        success: true,
        detail: 'User retrieved',
        data: {
          id: 42,
          email: 'tb_member@example.test',
          plan: 2,
          is_subscribed: true,
          premium_expires_at: '2027-08-01T00:00:00.000Z'
        }
      });
      return;
    }
    if (pathname === '/tb/torrents/mylist' && req.method === 'GET') {
      if (auth !== `Bearer ${TB_KEY}`) {
        sendJson(401, { success: false, detail: 'Unauthorized' });
        return;
      }
      hits.tbMyList += 1;
      sendJson(200, {
        success: true,
        data: [
          {
            id: 700,
            name: 'Severance.S02.1080p.WEB-DL.DDP5.1.H265',
            size: 12 * GB,
            download_finished: true,
            download_present: true,
            download_state: 'cached',
            created_at: '2026-12-06T12:00:00.000Z',
            files: [
              { id: 1, name: 'Severance.S02/Severance.S02E05.1080p.WEB-DL.EAC3.HEVC.mkv', short_name: 'Severance.S02E05.1080p.WEB-DL.EAC3.HEVC.mkv', size: 3 * GB },
              { id: 2, name: 'Severance.S02/info.nfo', short_name: 'info.nfo', size: 1200 }
            ]
          }
        ]
      });
      return;
    }
    if (pathname === '/tb/torrents/requestdl' && req.method === 'GET') {
      const token = parsed.searchParams.get('token') ?? '';
      if (token !== TB_KEY && auth !== `Bearer ${TB_KEY}`) {
        sendJson(401, { success: false, detail: 'Bad token' });
        return;
      }
      const tid = parsed.searchParams.get('torrent_id') ?? '';
      const fid = parsed.searchParams.get('file_id') ?? '';
      if (tid === '999') {
        sendJson(200, { success: true, data: 'file:///etc/passwd' });
        return;
      }
      sendJson(200, {
        success: true,
        data: `https://cdn.torbox.app/dl/${tid}/${fid || '0'}/Severance.S02E05.1080p.mkv`
      });
      return;
    }

    /* ---- AllDebrid mock ---- */
    if (pathname === '/ad/user' && req.method === 'GET') {
      const agent = parsed.searchParams.get('agent');
      if (agent !== 'EasyPlay' || auth !== `Bearer ${AD_KEY}`) {
        sendJson(200, { status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'Invalid AllDebrid key' } });
        return;
      }
      sendJson(200, {
        status: 'success',
        data: {
          user: {
            username: 'ad_streamer',
            isPremium: true,
            premiumUntil: 1810000000
          }
        }
      });
      return;
    }
    if (pathname === '/ad/magnet/status' && req.method === 'GET') {
      if (parsed.searchParams.get('agent') !== 'EasyPlay' || auth !== `Bearer ${AD_KEY}`) {
        sendJson(200, { status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'Invalid key' } });
        return;
      }
      hits.adMagnetStatus += 1;
      sendJson(200, {
        status: 'success',
        data: {
          magnets: [
            {
              id: 88,
              filename: 'The.Matrix.1999.2160p.HDR10+.BluRay.TrueHD.mkv',
              size: 22 * GB,
              status: 'Ready',
              statusCode: 4,
              completionDate: 1796500000,
              links: [
                {
                  link: 'https://alldebrid.com/f/MATRIX_4K',
                  filename: 'The.Matrix.1999.2160p.HDR10+.BluRay.TrueHD.mkv',
                  size: 22 * GB
                }
              ]
            }
          ]
        }
      });
      return;
    }
    if (pathname === '/ad/link/unlock' && req.method === 'GET') {
      if (parsed.searchParams.get('agent') !== 'EasyPlay' || auth !== `Bearer ${AD_KEY}`) {
        sendJson(200, { status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'Invalid key' } });
        return;
      }
      const link = parsed.searchParams.get('link') ?? '';
      if (link.includes('BAD_FTP')) {
        sendJson(200, { status: 'success', data: { link: 'ftp://evil.example/video.mkv', filename: 'video.mkv' } });
        return;
      }
      sendJson(200, {
        status: 'success',
        data: {
          link: 'https://cdn.alldebrid.com/dl/matrix/The.Matrix.1999.2160p.HDR10+.BluRay.TrueHD.mkv',
          filename: 'The.Matrix.1999.2160p.HDR10+.BluRay.TrueHD.mkv',
          filesize: 22 * GB
        }
      });
      return;
    }

    /* ---- Premiumize mock ---- */
    if (pathname === '/pm/account/info' && req.method === 'GET') {
      if (parsed.searchParams.get('apikey') !== PM_KEY) {
        sendJson(200, { status: 'error', message: 'Invalid apikey' });
        return;
      }
      sendJson(200, {
        status: 'success',
        customer_id: 'pm_vault_user',
        premium_until: 1820000000
      });
      return;
    }
    if (pathname === '/pm/item/listall' && req.method === 'GET') {
      if (parsed.searchParams.get('apikey') !== PM_KEY) {
        sendJson(200, { status: 'error', message: 'Invalid apikey' });
        return;
      }
      hits.pmListAll += 1;
      sendJson(200, {
        status: 'success',
        files: [
          {
            id: 'pm-interstellar',
            name: 'Interstellar.2014.2160p.REMUX.HDR.Atmos.mkv',
            created_at: 1796600000,
            size: 54 * GB,
            mime_type: 'video/x-matroska',
            link: 'https://cdn.premiumize.me/files/pm-interstellar/Interstellar.2014.2160p.REMUX.HDR.Atmos.mkv'
          },
          {
            id: 'pm-sub',
            name: 'Interstellar.2014.en.srt',
            created_at: 1796600001,
            size: 85_000,
            mime_type: 'text/plain',
            link: 'https://cdn.premiumize.me/files/pm-sub/Interstellar.2014.en.srt'
          }
        ]
      });
      return;
    }
    if (pathname === '/pm/transfer/directdl' && req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      const key = body.get('apikey') || parsed.searchParams.get('apikey') || '';
      if (key !== PM_KEY) {
        sendJson(200, { status: 'error', message: 'Invalid apikey' });
        return;
      }
      const src = body.get('src') ?? '';
      if (src.includes('BAD_DATA')) {
        sendJson(200, { status: 'success', location: 'data:text/html,<h1>nope</h1>', filename: 'bad.mp4' });
        return;
      }
      sendJson(200, {
        status: 'success',
        location: 'https://cdn.premiumize.me/direct/Interstellar.2014.2160p.REMUX.webm',
        filename: 'Interstellar.2014.2160p.REMUX.webm',
        filesize: 14 * GB
      });
      return;
    }

    /* ---- Stremio addon + HLS stream mock for StreamRacer tests ---- */
    if (pathname === '/addon/manifest.json') {
      sendJson(200, { id: 'mock.profile.addon', name: 'ProfileAddon', resources: ['stream'], types: ['movie'] });
      return;
    }
    if (pathname === '/addon/stream/movie/tt1375666.json') {
      sendJson(200, {
        streams: [
          {
            name: 'Addon 4K DV',
            title: 'Inception.2010.2160p.REMUX.DV.Atmos.HEVC 60 GB',
            url: `${mockBase}/streams/4k-dv.m3u8`
          },
          {
            name: 'Addon 1080p HDR Cached',
            title: '⚡ [RD+] Inception.2010.1080p.WEB-DL.HDR.HEVC 8 GB',
            url: `${mockBase}/streams/1080-hdr.m3u8`
          },
          {
            name: 'Addon 720p',
            title: 'Inception.2010.720p.WEB-DL.AVC 3 GB',
            url: `${mockBase}/streams/720-sdr.m3u8`
          }
        ]
      });
      return;
    }
    if (pathname === '/addon/stream/movie/tt0133093.json') {
      sendJson(200, {
        streams: [
          {
            name: 'Addon 4K SDR',
            title: 'The.Matrix.1999.2160p.WEB-DL.HEVC',
            url: `${mockBase}/streams/4k-dv.m3u8`
          },
          {
            name: 'Addon 1080p SDR',
            title: 'The.Matrix.1999.1080p.WEB-DL.HEVC',
            url: `${mockBase}/streams/1080-hdr.m3u8`
          }
        ]
      });
      return;
    }
    if (pathname === '/streams/4k-dv.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=25000000,RESOLUTION=3840x2160\nseg4k.m3u8\n');
      return;
    }
    if (pathname === '/streams/1080-hdr.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nseg1080.m3u8\n');
      return;
    }
    if (pathname === '/streams/720-sdr.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nseg720.m3u8\n');
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const port = (mockSrv.address() as { port: number }).port;
  mockBase = `http://127.0.0.1:${port}`;
});

after(async () => {
  await dispatcher?.close().catch(() => undefined);
  await new Promise<void>((resolve) => mockSrv?.close(() => resolve()));
});

test('DebridService.status masks every API key and never leaks raw secrets', () => {
  const settings = makeSettings({
    debrid: {
      realdebrid: { enabled: true, apiKey: RD_KEY, label: 'Living Room' },
      torbox: { enabled: false, apiKey: TB_KEY },
      alldebrid: { enabled: true, apiKey: 'tiny' },
      premiumize: { enabled: true, apiKey: '' }
    }
  });
  const svc = makeService(() => settings);
  const status = svc.status();
  const serialized = JSON.stringify(status);

  assert.equal(serialized.includes(RD_KEY), false);
  assert.equal(serialized.includes(TB_KEY), false);
  assert.equal(serialized.includes('tiny'), false);
  assert.equal(serialized.includes('apiKey'), false);

  assert.deepEqual(status.realdebrid, {
    configured: true,
    enabled: true,
    maskedKey: '••••1234',
    label: 'Living Room'
  });
  assert.deepEqual(status.torbox, {
    configured: true,
    enabled: false,
    maskedKey: '••••5678'
  });
  assert.deepEqual(status.alldebrid, {
    configured: true,
    enabled: true,
    maskedKey: '••••'
  });
  assert.deepEqual(status.premiumize, {
    configured: false,
    enabled: false,
    maskedKey: ''
  });
});

test('DebridService.testAccount verifies all 4 providers and handles invalid auth cleanly', async () => {
  const svc = makeService(() => makeSettings());

  const rdOk = await svc.testAccount('realdebrid', RD_KEY);
  assert.equal(rdOk.ok, true);
  assert.equal(rdOk.provider, 'realdebrid');
  assert.equal(rdOk.username, 'rd_cinephile');
  assert.equal(rdOk.premium, true);
  assert.equal(rdOk.expiresAt, '2027-06-15T00:00:00.000Z');

  const tbOk = await svc.testAccount('torbox', TB_KEY);
  assert.equal(tbOk.ok, true);
  assert.equal(tbOk.provider, 'torbox');
  assert.equal(tbOk.username, 'tb_member@example.test');
  assert.equal(tbOk.premium, true);
  assert.equal(tbOk.expiresAt, '2027-08-01T00:00:00.000Z');

  const adOk = await svc.testAccount('alldebrid', AD_KEY);
  assert.equal(adOk.ok, true);
  assert.equal(adOk.provider, 'alldebrid');
  assert.equal(adOk.username, 'ad_streamer');
  assert.equal(adOk.premium, true);
  assert.ok(adOk.expiresAt?.startsWith('2027-'));

  const pmOk = await svc.testAccount('premiumize', PM_KEY);
  assert.equal(pmOk.ok, true);
  assert.equal(pmOk.provider, 'premiumize');
  assert.equal(pmOk.username, 'pm_vault_user');
  assert.equal(pmOk.premium, true);
  assert.ok(pmOk.expiresAt?.startsWith('2027-'));

  // Auth failures & blank keys return ok: false with error, never throw
  const providers: DebridProvider[] = ['realdebrid', 'torbox', 'alldebrid', 'premiumize'];
  for (const p of providers) {
    const bad = await svc.testAccount(p, 'wrong_key_0000');
    assert.equal(bad.ok, false, `expected auth failure for ${p}`);
    assert.equal(bad.provider, p);
    assert.ok(bad.error && bad.error.length > 0);
    assert.equal(bad.error.includes('wrong_key_0000'), false, 'error must not echo raw key');

    const empty = await svc.testAccount(p, '   ');
    assert.equal(empty.ok, false);
    assert.ok(empty.error);
  }
});

test('DebridService.listCloud fetches all 4 providers in parallel, enriches meta/streamType, sorts ready/newest, and caches 60s', async () => {
  resetHits();
  const svc = makeService(() => makeSettings());

  const first = await svc.listCloud();
  assert.equal(hits.rdDownloads, 1);
  assert.equal(hits.rdTorrents, 1);
  assert.equal(hits.tbMyList, 1);
  assert.equal(hits.adMagnetStatus, 1);
  assert.equal(hits.pmListAll, 1);

  // Non-video files (.nfo, .srt) excluded
  assert.equal(first.some((i) => i.name.endsWith('.srt') || i.name.endsWith('.nfo')), false);

  // All 4 providers represented
  const providersPresent = new Set(first.map((i) => i.provider));
  assert.deepEqual([...providersPresent].sort(), ['alldebrid', 'premiumize', 'realdebrid', 'torbox']);

  // Enriched with StreamMetaTags + localMediaStreamType
  const dune = first.find((i) => i.name.includes('Dune.Part.Two') && i.status === 'ready');
  assert.ok(dune, 'expected Dune download item');
  assert.equal(dune.streamType, 'mp4');
  assert.equal(dune.meta?.hdr, 'DV');
  assert.equal(dune.meta?.audio, 'Atmos');
  assert.equal(dune.meta?.codec, 'HEVC');
  assert.equal(dune.meta?.source, 'WEB-DL');
  assert.equal(dune.meta?.cached, true);
  assert.ok(dune.streamUrl?.startsWith('https://download.real-debrid.com/'));

  const matrix = first.find((i) => i.name.includes('The.Matrix'));
  assert.ok(matrix);
  assert.equal(matrix.provider, 'alldebrid');
  assert.equal(matrix.meta?.hdr, 'HDR10+');
  assert.equal(matrix.meta?.audio, 'TrueHD');
  assert.equal(matrix.meta?.source, 'BluRay');
  assert.equal(matrix.meta?.cached, true);

  // Ready items appear before downloading/error items
  const firstNonReadyIdx = first.findIndex((i) => i.status !== 'ready');
  assert.ok(firstNonReadyIdx > 0, 'ready items must sort ahead of downloading/error items');
  for (let i = 0; i < firstNonReadyIdx; i++) {
    assert.equal(first[i].status, 'ready');
  }
  const errIdx = first.findIndex((i) => i.status === 'error');
  const dlIdx = first.findIndex((i) => i.status === 'downloading');
  assert.ok(dlIdx < errIdx, 'downloading items sort ahead of error items');

  // Second call within 60s hits cache with zero extra HTTP fetches
  const second = await svc.listCloud();
  assert.equal(second.length, first.length);
  assert.equal(hits.rdDownloads, 1);
  assert.equal(hits.tbMyList, 1);
  assert.equal(hits.adMagnetStatus, 1);
  assert.equal(hits.pmListAll, 1);

  // Single-provider cached filter
  const onlyTb = await svc.listCloud('torbox');
  assert.equal(onlyTb.length, 1);
  assert.equal(onlyTb[0].provider, 'torbox');
  assert.equal(hits.tbMyList, 1);

  // forceRefresh bypasses cache
  await svc.listCloud('torbox', true);
  assert.equal(hits.tbMyList, 2);
  assert.equal(hits.rdDownloads, 1);

  // invalidateCache clears all providers
  svc.invalidateCache();
  await svc.listCloud();
  assert.equal(hits.rdDownloads, 2);
  assert.equal(hits.pmListAll, 2);
});

test('DebridService.unrestrictUrl resolves direct HTTP/HTTPS URLs for all 4 providers and rejects non-HTTP schemes', async () => {
  const svc = makeService(() => makeSettings());

  const rd = await svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/BB_S01E02');
  assert.equal(rd.url, 'https://download.real-debrid.com/d/UNLOCKED/Breaking.Bad.S01E02.1080p.BluRay.x265.mkv');
  assert.equal(rd.filename, 'Breaking.Bad.S01E02.1080p.BluRay.x265.mkv');
  assert.equal(rd.sizeBytes, 4 * GB);
  assert.equal(rd.streamType, 'mp4');

  const tb = await svc.unrestrictUrl('torbox', 'torbox:700:1');
  assert.equal(tb.url, 'https://cdn.torbox.app/dl/700/1/Severance.S02E05.1080p.mkv');
  assert.equal(tb.streamType, 'mp4');

  const ad = await svc.unrestrictUrl('alldebrid', 'https://alldebrid.com/f/MATRIX_4K');
  assert.equal(ad.url, 'https://cdn.alldebrid.com/dl/matrix/The.Matrix.1999.2160p.HDR10+.BluRay.TrueHD.mkv');
  assert.equal(ad.sizeBytes, 22 * GB);
  assert.equal(ad.streamType, 'mp4');

  const pm = await svc.unrestrictUrl('premiumize', 'https://example.test/interstellar.magnet');
  assert.equal(pm.url, 'https://cdn.premiumize.me/direct/Interstellar.2014.2160p.REMUX.webm');
  assert.equal(pm.streamType, 'webm');

  // Non-HTTP schemes MUST be rejected across all providers
  await assert.rejects(() => svc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/BAD_SCHEME'), /http/i);
  await assert.rejects(() => svc.unrestrictUrl('torbox', 'torbox:999:0'), /http/i);
  await assert.rejects(() => svc.unrestrictUrl('alldebrid', 'https://alldebrid.com/f/BAD_FTP'), /http/i);
  await assert.rejects(() => svc.unrestrictUrl('premiumize', 'https://example.test/BAD_DATA'), /http/i);

  // Disabled provider rejected
  const disabledSvc = makeService(() =>
    makeSettings({
      debrid: { realdebrid: { enabled: false, apiKey: RD_KEY } }
    })
  );
  await assert.rejects(() => disabledSvc.unrestrictUrl('realdebrid', 'https://real-debrid.com/d/BB_S01E02'));
});

test('DebridService.resolveForTitle matches movies and SxxExx episodes from personal cloud', async () => {
  const svc = makeService(() => makeSettings());

  const dune = await svc.resolveForTitle('Dune Part Two');
  assert.equal(dune.length, 1, 'downloading Dune item must be excluded; ready item returned');
  assert.equal(dune[0].provider, 'realdebrid');
  assert.ok(dune[0].name.includes('2160p'));

  const bbEp2 = await svc.resolveForTitle('Breaking Bad', 1, 2);
  assert.equal(bbEp2.length, 1);
  assert.equal(bbEp2[0].provider, 'realdebrid');
  assert.ok(bbEp2[0].name.includes('S01E02'));

  const bbWrongEp = await svc.resolveForTitle('Breaking Bad', 1, 3);
  assert.equal(bbWrongEp.length, 0);

  const sevEp5 = await svc.resolveForTitle('Severance', 2, 5);
  assert.equal(sevEp5.length, 1);
  assert.equal(sevEp5[0].provider, 'torbox');
  assert.equal(sevEp5[0].link, 'torbox:700:1');

  const interstellar = await svc.resolveForTitle('Interstellar');
  assert.equal(interstellar.length, 1);
  assert.equal(interstellar[0].provider, 'premiumize');
});

test('StreamRacer Tier-0 debridStreams win instantaneously with zero browser startup and trigger setPrewarmStream on winner + top backup', async () => {
  let browserOpened = false;
  const fakeSite = {
    available: () => true,
    open: async () => {
      browserOpened = true;
      throw new Error('Browser must NOT be launched when Tier-0 debridStreams win');
    },
    get: () => undefined,
    close: async () => true
  } as unknown as import('../src/engine/manager').SiteManager;

  const racer = new StreamRacer(
    fakeSite,
    dispatcher,
    fakeBlocklist,
    createLogger('silent'),
    () => undefined,
    () => ({}),
    () => true
  );

  const warmed: string[] = [];
  racer.setPrewarmStream(async (url) => {
    warmed.push(url);
    return true;
  });

  const t0 = Date.now();
  const res = await racer.race({
    sites: [{ url: `${mockBase}/slow-browser-site`, host: 'slow-browser.test' }],
    debridStreams: [
      {
        url: 'https://download.real-debrid.com/d/1/Dune.1080p.WEB-DL.mkv',
        label: '[RD+] Dune.1080p.WEB-DL.mkv',
        provider: 'realdebrid',
        sizeBytes: 6 * GB
      },
      {
        url: 'https://download.real-debrid.com/d/2/Dune.2160p.HDR.REMUX.mkv',
        label: '[RD+] Dune.2160p.HDR.REMUX.mkv',
        provider: 'realdebrid',
        sizeBytes: 42 * GB
      },
      {
        url: 'https://cdn.torbox.app/dl/3/Dune.720p.WEB-DL.mkv',
        label: '[TB+] Dune.720p.WEB-DL.mkv',
        provider: 'torbox',
        sizeBytes: 2 * GB
      }
    ],
    cacheKey: 'debrid-tier0-win'
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(browserOpened, false, 'Chromium must never launch when Debrid cloud wins');
  assert.ok(elapsed < 500, `expected instant Tier-0 Debrid win (<500ms), took ${elapsed}ms`);
  assert.equal(res.winner?.url, 'https://download.real-debrid.com/d/2/Dune.2160p.HDR.REMUX.mkv');
  assert.equal(res.winner?.qualityHeight, 2160);
  assert.equal(res.winner?.meta?.cached, true);
  assert.equal(res.backups.length, 2);

  // 0-RTT prewarm triggered for winning stream AND top backup (not 3rd stream)
  assert.deepEqual(warmed, [
    'https://download.real-debrid.com/d/2/Dune.2160p.HDR.REMUX.mkv',
    'https://download.real-debrid.com/d/1/Dune.1080p.WEB-DL.mkv'
  ]);
});

test('scoreRaceCandidate and StreamRacer honor autoPlayProfile (maxResolution, avoidDolbyVision, preferCached, maxSizeGb)', async () => {
  // 1. Unit scoring with autoPlayProfile
  const dv4kLarge = {
    url: 'https://cdn.example/movie-4k-dv.mkv',
    label: 'Movie.2160p.REMUX.DV.HEVC 60 GB',
    qualityHeight: 2160,
    bandwidth: 25_000_000,
    ttfbMs: 50,
    elapsedMs: 100,
    meta: { hdr: 'DV' as const, source: 'REMUX' as const, sizeBytes: 60 * GB, cached: false }
  };
  const fhdHdrCached = {
    url: 'https://download.real-debrid.com/d/abc/movie-1080-hdr.mkv',
    label: '[RD+] Movie.1080p.WEB-DL.HDR.HEVC 8 GB',
    qualityHeight: 1080,
    bandwidth: 6_000_000,
    ttfbMs: 50,
    elapsedMs: 100,
    meta: { hdr: 'HDR' as const, source: 'WEB-DL' as const, sizeBytes: 8 * GB, cached: true }
  };

  const nonDvProfile: AutoPlayProfile = {
    enabled: true,
    maxResolution: 1080,
    avoidDolbyVision: true,
    preferCached: true,
    maxSizeGb: 10
  };
  assert.ok(
    scoreRaceCandidate(fhdHdrCached, { autoPlayProfile: nonDvProfile }) >
      scoreRaceCandidate(dv4kLarge, { autoPlayProfile: nonDvProfile }),
    'autoPlayProfile must rank 1080p cached HDR 8GB ahead of 4K DV 60GB'
  );

  // 2. Full StreamRacer race with Stremio addon + autoPlayProfile
  const fakeSite = {
    available: () => false,
    open: async () => { throw new Error('no browser'); },
    get: () => undefined,
    close: async () => true
  } as unknown as import('../src/engine/manager').SiteManager;

  const racer = new StreamRacer(
    fakeSite,
    dispatcher,
    fakeBlocklist,
    createLogger('silent'),
    () => undefined,
    () => ({}),
    () => true
  );

  // Fire-and-forget prewarm failure must NOT break race result
  const warmedUrls: string[] = [];
  racer.setPrewarmStream(async (url) => {
    warmedUrls.push(url);
    throw new Error('simulated prewarm error');
  });

  const addonProfileRes = await racer.race({
    sites: [],
    imdb: 'tt1375666',
    mediaType: 'movie',
    streamAddons: [`${mockBase}/addon/manifest.json`],
    autoPlayProfile: {
      enabled: true,
      maxResolution: 1080,
      avoidDolbyVision: true,
      preferCached: true,
      maxSizeGb: 12
    },
    forceFresh: true,
    allowLoopback: true
  });

  assert.equal(addonProfileRes.ok, true);
  assert.equal(addonProfileRes.winner?.url, `${mockBase}/streams/1080-hdr.m3u8`);
  assert.equal(addonProfileRes.winner?.qualityHeight, 1080);
  assert.ok(warmedUrls.includes(`${mockBase}/streams/1080-hdr.m3u8`), 'winner prewarmed via setPrewarmStream');
  assert.equal(warmedUrls.length, 2, 'winner + top backup prewarmed');

  // 3. Debrid streams respect maxSizeGb + avoidDolbyVision in StreamRacer
  const debridProfileRes = await racer.race({
    sites: [],
    debridStreams: [
      {
        url: 'https://download.real-debrid.com/d/a/Movie.2160p.REMUX.DV.mkv',
        label: '[RD+] Movie.2160p.REMUX.DV.mkv',
        provider: 'realdebrid',
        sizeBytes: 58 * GB
      },
      {
        url: 'https://download.real-debrid.com/d/b/Movie.1080p.WEB-DL.HDR.mkv',
        label: '[RD+] Movie.1080p.WEB-DL.HDR.mkv',
        provider: 'realdebrid',
        sizeBytes: 7 * GB
      }
    ],
    autoPlayProfile: {
      enabled: true,
      maxResolution: 2160,
      avoidDolbyVision: true,
      maxSizeGb: 15
    },
    forceFresh: true
  });

  assert.equal(debridProfileRes.ok, true);
  assert.equal(debridProfileRes.winner?.url, 'https://download.real-debrid.com/d/b/Movie.1080p.WEB-DL.HDR.mkv');

  // 4. Addon single-variant 4K SDR vs 1080p SDR strictly honors autoPlayProfile.maxResolution = 1080
  const maxResOnlyRes = await racer.race({
    sites: [],
    imdb: 'tt0133093',
    mediaType: 'movie',
    streamAddons: [`${mockBase}/addon/manifest.json`],
    autoPlayProfile: {
      enabled: true,
      maxResolution: 1080
    },
    forceFresh: true,
    allowLoopback: true
  });
  assert.equal(maxResOnlyRes.ok, true);
  assert.equal(maxResOnlyRes.winner?.url, `${mockBase}/streams/1080-hdr.m3u8`);
  assert.equal(maxResOnlyRes.winner?.qualityHeight, 1080);
});
