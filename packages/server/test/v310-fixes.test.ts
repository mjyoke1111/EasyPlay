import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as zlib from 'node:zlib';
import { MockAgent } from 'undici';
import {
  convertSubtitleTextToVtt,
  downloadSubsourceVtt,
  downloadSubtitleVtt,
  searchSubdl,
  searchSubsource,
  searchSubtitles,
  searchWyzie,
  subtitleBufferToVttAsync
} from '../src/subtitles';
import { resolveInfoHashOnProvider } from '../src/debrid-providers';

function makeZip(files: Array<{ name: string; text: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const raw = Buffer.from(file.text, 'utf8');
    const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('OpenSubtitles v1 TV params + POST /download, SubDL multi-lang/Season 0, Subsource X-API-Key, Wyzie, and season-pack ZIP cache isolation', async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const seen: Array<{ origin: string | undefined; path: string; method: string; headers: Record<string, string>; body?: string }> = [];

  const packZip = makeZip([
    { name: 'Show.S01E01.srt', text: '1\n00:00:01,000 --> 00:00:03,000\nEpisode One Line\n' },
    { name: 'Show.S01E04.srt', text: '1\n00:00:01,000 --> 00:00:03,000\nEpisode Four Line\n' }
  ]);

  const osPool = agent.get('https://api.opensubtitles.com');
  osPool.intercept({ path: /^\/api\/v1\/subtitles\?/, method: 'GET' }).reply((opts) => {
    seen.push({ origin: opts.origin, path: opts.path, method: opts.method, headers: opts.headers as Record<string, string> });
    return {
      statusCode: 200,
      data: JSON.stringify({
        data: [{ id: '99', attributes: { release: 'Show.S01E04.2160p', language: 'en', files: [{ file_id: 555111 }] } }]
      })
    };
  });
  osPool.intercept({ path: '/api/v1/download', method: 'POST' }).reply((opts) => {
    seen.push({
      origin: opts.origin,
      path: opts.path,
      method: opts.method,
      headers: opts.headers as Record<string, string>,
      body: String(opts.body ?? '')
    });
    return {
      statusCode: 200,
      data: JSON.stringify({ link: 'https://api.opensubtitles.com/dl/sub.srt' })
    };
  });

  osPool.intercept({ path: '/dl/sub.srt', method: 'GET' }).reply(200, '1\n00:00:01,000 --> 00:00:02,000\nOS VTT OK\n');

  const subdlPool = agent.get('https://api.subdl.com');
  subdlPool.intercept({ path: /^\/api\/v1\/subtitles\?/, method: 'GET' }).reply((opts) => {
    seen.push({ origin: opts.origin, path: opts.path, method: opts.method, headers: opts.headers as Record<string, string> });
    return {
      statusCode: 200,
      data: JSON.stringify({
        status: true,
        subtitles: [
          { release_name: 'Show.S00E01.Special', language: 'English', url: '/subtitle/12345.zip', episode: 1 },
          { release_name: 'Show.S00E01.French', language: 'French', url: '/subtitle/99999.zip', episode: 1 }
        ]
      })
    };
  });

  const ssPool = agent.get('https://api.subsource.net');
  ssPool.intercept({ path: /^\/api\/v1\/movies\/search\?/, method: 'GET' }).reply((opts) => {
    seen.push({ origin: opts.origin, path: opts.path, method: opts.method, headers: opts.headers as Record<string, string> });
    return { statusCode: 200, data: JSON.stringify({ data: [{ movieId: 4242, season: 1 }] }) };
  });
  ssPool.intercept({ path: /^\/api\/v1\/subtitles\?/, method: 'GET' }).reply((opts) => {
    seen.push({ origin: opts.origin, path: opts.path, method: opts.method, headers: opts.headers as Record<string, string> });
    return {
      statusCode: 200,
      data: JSON.stringify({
        data: [{ subtitleId: 777, releaseInfo: ['Show.S01.SeasonPack'], files: 10 }]
      })
    };
  });
  ssPool.intercept({ path: '/api/v1/subtitles/777/download', method: 'GET' }).reply(200, packZip).times(2);

  const wyziePool = agent.get('https://sub.wyzie.io');
  wyziePool.intercept({ path: /^\/search\?/, method: 'GET' }).reply(200, JSON.stringify([
    { url: 'https://wyzie.example/s01e04.srt', language: 'en', display: 'English', isHearingImpaired: true }
  ]));

  try {
    const osList = await searchSubtitles('os_test_key_1234', {
      imdbId: 'tt0903747',
      season: 1,
      episode: 4,
      query: 'Breaking Bad · 4K HDR S01E04',
      languages: 'en,ger',
      dispatcher: agent as never
    });
    assert.equal(osList.length, 1);
    const osReq = seen.find((s) => s.origin === 'https://api.opensubtitles.com' && s.method === 'GET');
    assert.ok(osReq?.path.includes('parent_imdb_id=903747'));
    assert.ok(osReq?.path.includes('season_number=1'));
    assert.ok(osReq?.path.includes('episode_number=4'));
    assert.ok(!osReq?.path.includes('query='));

    const osVtt = await downloadSubtitleVtt('os_test_key_1234', '555111', agent as never);
    assert.match(osVtt, /OS VTT OK/);
    const osDlReq = seen.find((s) => s.path === '/api/v1/download');
    assert.equal(osDlReq?.method, 'POST');
    assert.equal(osDlReq?.body, '{"file_id":555111}');

    const sdList = await searchSubdl('subdl_test_key_1234', {
      imdbId: 'tt0903747',
      season: 0,
      episode: 1,
      languages: 'en,de',
      dispatcher: agent as never
    });
    assert.equal(sdList.length, 1, 'SubDL must match "English" and exclude French');
    const sdReq = seen.find((s) => s.origin === 'https://api.subdl.com');
    assert.ok(sdReq?.path.includes('season_number=0'));
    assert.ok(sdReq?.path.includes('languages=EN%2CDE'));

    const ssList = await searchSubsource('subsource_test_key_1234', {
      imdbId: 'tt0903747',
      season: 1,
      episode: 4,
      languages: 'en',
      dispatcher: agent as never
    });
    assert.equal(ssList.length, 1);
    const ssHeadersReq = seen.find((s) => s.origin === 'https://api.subsource.net' && s.path.includes('/movies/search'));
    const hdrVal = ssHeadersReq?.headers['x-api-key'] ?? ssHeadersReq?.headers['X-API-Key'];
    assert.equal(hdrVal, 'subsource_test_key_1234', 'Subsource must authenticate via X-API-Key header');

    // Same season-pack ZIP fetched for ep 1 and ep 4 must NOT collide in VTT cache
    const vttEp1 = await downloadSubsourceVtt('subsource_test_key_1234', '777', agent as never, { season: 1, episode: 1 });
    const vttEp4 = await downloadSubsourceVtt('subsource_test_key_1234', '777', agent as never, { season: 1, episode: 4 });
    assert.match(vttEp1, /Episode One Line/);
    assert.match(vttEp4, /Episode Four Line/);

    const wyzie = await searchWyzie({ imdbId: 'tt0903747', season: 1, episode: 4, languages: 'en', dispatcher: agent as never });
    assert.equal(wyzie.length, 1);
    assert.equal(wyzie[0].provider, 'wyzie');

    // Direct TTML / MicroDVD conversion via server subtitles.ts
    const ttmlVtt = convertSubtitleTextToVtt('<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00:01.000" end="00:00:03.000">Server TTML</p></div></body></tt>');
    assert.match(ttmlVtt, /Server TTML/);
    const directZipVtt = await subtitleBufferToVttAsync(packZip, { season: 1, episode: 4 });
    assert.match(directZipVtt, /Episode Four Line/);
  } finally {
    await agent.close();
  }
});

test('Debrid resolveInfoHashOnProvider never falls back to Episode 1 when requested episode is absent in multi-file pack', async () => {
  const hash = 'abcdef0123456789abcdef0123456789abcdef01';
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const u = req.url || '';
    if (u.startsWith('/rd/torrents/addMagnet')) {
      res.end(JSON.stringify({ id: 't_pack' }));
      return;
    }
    if (u.startsWith('/rd/torrents/info/t_pack')) {
      res.end(JSON.stringify({
        status: 'waiting_files_selection',
        files: [
          { id: 1, path: '/Season 1/Show.S01E01.2160p.mkv', bytes: 9_000_000_000, selected: 0 },
          { id: 2, path: '/Season 1/Show.S01E02.2160p.mkv', bytes: 8_000_000_000, selected: 0 }
        ],
        links: []
      }));
      return;
    }
    if (u.startsWith('/rd/torrents/delete/')) {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const miss = await resolveInfoHashOnProvider(
      {
        requestJson: async (url, init) => {
          const r = await fetch(url, init);
          return { status: r.status, data: await r.json().catch(() => null) };
        },
        unrestrictUrl: async () => ({ url: 'https://cdn.example/wrong.mkv', provider: 'realdebrid', streamType: 'mp4' })
      },
      'realdebrid',
      'rd-key',
      `http://127.0.0.1:${port}/rd`,
      hash,
      `magnet:?xt=urn:btih:${hash}`,
      { season: 1, episode: 4, allowLoopback: true },
      true
    );
    assert.equal(miss, null, 'Must reject multi-file season pack when requested S01E04 is missing instead of selecting S01E01');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
