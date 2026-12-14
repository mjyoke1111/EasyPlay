import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import { DownloadManager } from '../src/downloads.js';

let handle: EasyPlayHandle;
let fixtureServer: http.Server;
let fixturePort = 0;
let tmpData: string;

const M3U_FIXTURE = `#EXTM3U
#EXTINF:-1 tvg-id="n1" group-title="News",Test Channel
#EXTVLCOPT:http-user-agent=FixtureUA/1.0
http://upstream.example/live/one.m3u8
#EXTINF:-1 group-title="Sports",Sport Channel
http://upstream.example/live/two.ts
`;

const PAGE_FIXTURE = `<!doctype html><html><body>
<script>var src = "https:\\/\\/cdn.example.com\\/video\\/master.m3u8?wmsAuthSign=abc123";</script>
<video><source src="https://cdn.example.com/movie.mp4"></video>
<img src="https://pagead2.googlesyndication.com/pagead/x.gif">
</body></html>`;

const AUDIO_WAV = makeWav([{ from: 42, to: 52 }, { from: 82, to: 96 }]);

const FIXTURE_SRT = `1
00:00:01,000 --> 00:00:03,000
Fixture subtitle line
`;

/** 8 kHz mono WAV with noise bursts where the "speech" is (for the sync endpoint). */
function makeWav(bursts: Array<{ from: number; to: number }>, totalSeconds = 120): Buffer {
  const rate = 8000;
  const samples = totalSeconds * rate;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    const talking = bursts.some((b) => t >= b.from && t <= b.to);
    const value = talking ? Math.sin(t * 2 * Math.PI * 220) * 0.35 + (Math.random() * 2 - 1) * 0.15 : 0;
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const FIXTURE_INDEX = JSON.stringify({
  name: 'Fixture index',
  sources: [
    { id: 'a', name: 'Fixture Sites', url: 'https://sites.example/sites.json', type: 'sites' },
    { id: 'b', name: 'Fixture Channels', url: 'https://sites.example/playlist.m3u', type: 'playlist' },
    { id: 'c', name: 'Adult', url: 'https://sites.example/adult.json', type: 'sites', adult: true }
  ]
});

const LANG_M3U = `#EXTM3U
#EXTINF:-1 group-title="News" tvg-language="English",Good Channel
http://127.0.0.1:FIXTURE_PORT/file.bin
#EXTINF:-1 group-title="News" tvg-language="Hindi",Bad Channel
http://127.0.0.1:1/dead
`;

before(async () => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-test-'));
  // fixture upstream: /list.m3u, /page.html, /file.bin, /index.json, /lang.m3u
  fixtureServer = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith('/sources.txt')) {
      res.setHeader('content-type', 'text/plain');
      res.end('Fixture Legacy Site|https://legacy.example\n@deeplinks|https://legacy.example/links.json\n');
    } else if (url.startsWith('/media/audio.wav')) {
      res.setHeader('content-type', 'audio/wav');
      res.end(AUDIO_WAV);
    } else if (url.startsWith('/media/not-audio.bin')) {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(Buffer.from('definitely not a media file'));
    } else if (url.startsWith('/addon/manifest.json')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'fixture.addon', resources: ['subtitles'], types: ['movie', 'series'] }));
    } else if (url.startsWith('/addon/subtitles/movie/')) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          subtitles: [{ id: 'sub-1', url: `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}/addon/sub/1.srt`, lang: 'si' }]
        })
      );
    } else if (url.startsWith('/addon/sub/')) {
      res.setHeader('content-type', 'application/x-subrip');
      res.end(FIXTURE_SRT);
    } else if (url.startsWith('/lang.m3u')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(LANG_M3U.replace('FIXTURE_PORT', String((fixtureServer.address() as { port: number }).port)));
    } else if (url.startsWith('/dl/master.m3u8')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n#EXT-X-ENDLIST\n');
    } else if (url.startsWith('/dl/live.m3u8')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:2,\nseg0.ts\n');
    } else if (url.startsWith('/dl/drm.m3u8')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n');
    } else if (url.startsWith('/dl/seg')) {
      res.setHeader('content-type', 'video/mp2t');
      res.end(Buffer.alloc(4096, 9));
    } else if (url.startsWith('/default-index.json')) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'Default index',
          sources: [
            { id: 'def1', name: 'Default Sites', url: 'https://sites.example/def-sites.json', type: 'sites', default: true },
            { id: 'def2', name: 'Default Links', url: 'https://sites.example/def-links.json', type: 'deeplinks', default: true },
            { id: 'opt1', name: 'Optional List', url: 'https://sites.example/opt.m3u', type: 'playlist', default: false },
            { id: 'ad1', name: 'Adult Default', url: 'https://sites.example/adult-def.m3u', type: 'playlist', adult: true, default: true }
          ]
        })
      );
    } else if (url.startsWith('/playlist-index.json')) {
      const p = (fixtureServer.address() as { port: number }).port;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'Playlist index',
          sources: [{ id: 'pl-1', name: 'Fixture M3U', url: `http://127.0.0.1:${p}/list.m3u`, type: 'playlist' }]
        })
      );
    } else if (url.startsWith('/index.json')) {
      res.setHeader('content-type', 'application/json');
      res.end(FIXTURE_INDEX);
    } else if (url.startsWith('/list.m3u')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end(M3U_FIXTURE);
    } else if (url.startsWith('/page.html')) {
      res.setHeader('content-type', 'text/html');
      res.end(PAGE_FIXTURE);
    } else if (url.startsWith('/file.bin')) {
      const buf = Buffer.alloc(1024, 7);
      const range = req.headers.range;
      const m = /bytes=(\d+)-(\d+)/.exec(range ?? '');
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), buf.length - 1);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${buf.length}`,
          'accept-ranges': 'bytes',
          'content-length': end - start + 1
        });
        res.end(buf.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length });
        res.end(buf);
      }
    } else if (url.startsWith('/media/big-movie.mp4')) {
      const total = 120_000_000;
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': `bytes 0-0/${total}`,
        'accept-ranges': 'bytes',
        'content-length': 1
      });
      res.end(Buffer.from([0]));
    } else if (url.startsWith('/media/episode.mp4')) {
      const total = 25_000_000;
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': `bytes 0-0/${total}`,
        'accept-ranges': 'bytes',
        'content-length': 1
      });
      res.end(Buffer.from([0]));
    } else if (url.startsWith('/media/tiny-ad.mp4')) {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-0/1024',
        'accept-ranges': 'bytes',
        'content-length': 1
      });
      res.end(Buffer.from([0]));
    } else {
      res.writeHead(404);
      res.end('nope');
    }
  });
  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  const addr = fixtureServer.address() as { port: number };
  fixturePort = addr.port;

  handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmpData });
});

after(async () => {
  await handle.close();
  fixtureServer.close();
  fs.rmSync(tmpData, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${handle.port}`;

async function api(method: string, url: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${base()}${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

test('health endpoint reports app info', async () => {
  const { status, json } = await api('GET', '/api/health');
  assert.equal(status, 200);
  const h = json as { ok: boolean; app: string; version: string };
  assert.equal(h.ok, true);
  assert.equal(h.app, 'easyPLAY');
});

test('settings get + patch', async () => {
  const { status, json } = await api('POST', '/api/settings', { introAutoskip: true });
  assert.equal(status, 200);
  const s = json as { introAutoskip: boolean };
  assert.equal(s.introAutoskip, true);
  const back = await api('GET', '/api/settings');
  assert.equal((back.json as { introAutoskip: boolean }).introAutoskip, true);
});

test('add m3u playlist, refresh and list channels', async () => {
  const { status, json } = await api('POST', '/api/iptv/playlists', {
    name: 'Fixture',
    kind: 'm3u',
    url: `http://127.0.0.1:${fixturePort}/list.m3u`
  });
  assert.equal(status, 201);
  const pl = json as { id: string; channelCount: number; error?: string };
  assert.ok(!pl.error, pl.error);
  assert.equal(pl.channelCount, 2);
  const list = await api('GET', `/api/iptv/channels?playlistId=${pl.id}`);
  const data = list.json as { channels: Array<{ name: string; userAgent?: string; group?: string }>; groups: string[] };
  assert.equal(data.channels.length, 2);
  assert.equal(data.channels[0].name, 'Test Channel');
  assert.equal(data.channels[0].userAgent, 'FixtureUA/1.0');
  assert.ok(data.groups.includes('News'));
});

test('extract finds streams on a fixture page and filters ads', async () => {
  const { status, json } = await api('POST', '/api/extract', {
    pageUrl: `http://127.0.0.1:${fixturePort}/page.html`
  });
  assert.equal(status, 200);
  const ex = json as { ok: boolean; streams: Array<{ url: string; type: string }>; blockedCount?: number };
  assert.equal(ex.ok, true);
  assert.equal(ex.streams.length, 2);
  assert.ok(ex.streams.some((s) => s.type === 'hls'));
  assert.ok(ex.streams.some((s) => s.type === 'mp4'));
  // The googlesyndication gif is not a media URL, so it never reaches the
  // stream filter — blockedCount counts blocked *stream-candidate* URLs.
  assert.equal(ex.blockedCount, 0);
});

test('stream proxy passes bytes and respects Range', async () => {
  const res = await fetch(
    `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`
  );
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.length, 1024);
  assert.equal(buf[0], 7);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  const res2 = await fetch(
    `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`,
    { headers: { range: 'bytes=0-9' } }
  );
  assert.equal(res2.status, 206);
  const ranged = Buffer.from(await res2.arrayBuffer());
  assert.equal(ranged.length, 10);
});

test('resume save + read + delete', async () => {
  const key = encodeURIComponent('site.com/v/1.m3u8');
  await api('PUT', `/api/resume/${key}`, {
    key: 'site.com/v/1.m3u8',
    url: 'https://site.com/v/1.m3u8',
    title: 'Test stream',
    position: 42,
    duration: 100
  });
  const got = await api('GET', '/api/resume');
  const map = got.json as Record<string, { position: number; title: string }>;
  assert.equal(map['site.com/v/1.m3u8'].position, 42);
  const hist = await api('GET', '/api/history');
  assert.equal((hist.json as Array<{ title: string }>)[0].title, 'Test stream');
  await api('DELETE', `/api/resume/${key}`);
  const after2 = await api('GET', '/api/resume');
  assert.deepEqual(after2.json, {});
});

test('favorites add + list + remove', async () => {
  const added = await api('POST', '/api/favorites', {
    url: 'https://x.tv/stream.m3u8',
    title: 'My stream',
    kind: 'stream'
  });
  assert.equal(added.status, 201);
  const list = await api('GET', '/api/favorites');
  const favs = list.json as Array<{ title: string }>;
  assert.equal(favs.length, 1);
  assert.equal(favs[0].title, 'My stream');
});

test('intro markers roundtrip', async () => {
  const { status } = await api('POST', '/api/intros', { key: 'show-s1', start: 15, end: 80 });
  assert.equal(status, 204);
  const got = await api('GET', '/api/intros');
  assert.deepEqual((got.json as Record<string, { start: number; end: number }>)['show-s1'], { start: 15, end: 80 });
});

test('source import accepts empty payload gracefully', async () => {
  const { status, json } = await api('POST', '/api/sources/import', {});
  assert.equal(status, 200);
  const r = json as { imported: number };
  assert.ok(r.imported >= 0);
});

test('ui fallback serves welcome page', async () => {
  const res = await fetch(`${base()}/`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('easyPLAY'));
});

test('iptv: languages, background check hides dead channels, restore brings them back', async () => {
  const added = await api('POST', '/api/iptv/playlists', {
    name: 'LangFixture',
    kind: 'm3u',
    url: `http://127.0.0.1:${fixturePort}/lang.m3u`
  });
  const pl = added.json as { id: string; channelCount: number; error?: string };
  assert.ok(!pl.error, pl.error);
  assert.equal(pl.channelCount, 2);

  const before = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as {
    channels: Array<{ id: string; name: string; language?: string }>;
    languages: string[];
    hidden: number;
  };
  assert.deepEqual(before.languages.sort(), ['English', 'Hindi']);
  assert.equal(before.hidden, 0);

  const started = await api('POST', '/api/iptv/check', { playlistId: pl.id });
  assert.equal((started.json as { started: boolean }).started, true);
  let status = started.json as { running: boolean; tested: number; total: number };
  for (let i = 0; i < 60 && status.running; i++) {
    await new Promise((r) => setTimeout(r, 250));
    status = (await api('GET', '/api/iptv/check')).json as typeof status;
  }
  assert.equal(status.running, false);
  assert.equal(status.total, 2);

  const after = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as {
    channels: Array<{ id: string; name: string }>;
    hidden: number;
  };
  assert.equal(after.hidden, 1, 'the dead channel is hidden');
  assert.ok(after.channels.some((c) => c.name === 'Good Channel'));
  assert.ok(!after.channels.some((c) => c.name === 'Bad Channel'));

  const offline = (await api('GET', '/api/iptv/offline')).json as { total: number; channels: Array<{ id: string; name: string }> };
  assert.equal(offline.total, 1);
  assert.equal(offline.channels[0].name, 'Bad Channel');

  await api('POST', '/api/iptv/restore', { id: offline.channels[0].id });
  const restored = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as { channels: unknown[]; hidden: number };
  assert.equal(restored.hidden, 0);
  assert.equal(restored.channels.length, 2);

  // pins: a saved filter as its own row
  const pinned = await api('POST', '/api/iptv/pins', { name: 'News · Hindi', playlistId: pl.id, group: 'News', language: 'Hindi' });
  assert.equal(pinned.status, 201);
  const pins = (await api('GET', '/api/iptv/pins')).json as Array<{ id: string; name: string }>;
  assert.equal(pins.length, 1);
  await api('DELETE', `/api/iptv/pins/${pins[0].id}`);
  assert.equal(((await api('GET', '/api/iptv/pins')).json as unknown[]).length, 0);
});

test('downloads: HLS becomes a file that can be played back, live and DRM are refused', async () => {
  const base = `http://127.0.0.1:${fixturePort}`;
  const started = await api('POST', '/api/downloads', {
    url: `${base}/dl/master.m3u8`,
    title: 'Fixture Download',
    type: 'hls',
    year: '2024'
  });
  assert.equal(started.status, 201);
  const job = started.json as { id: string };

  let list = (await api('GET', '/api/downloads')).json as Array<{ id: string; state: string; filePath?: string; progress: number }>;
  for (let i = 0; i < 80 && list[0].state !== 'done' && list[0].state !== 'error'; i++) {
    await new Promise((r) => setTimeout(r, 250));
    list = (await api('GET', '/api/downloads')).json as typeof list;
  }
  assert.equal(list[0].state, 'done', list[0].state);
  assert.ok(list[0].filePath, 'a file was written');
  assert.match(list[0].filePath!, /Fixture\.Download\.2024\..*EasyPlay\.(mp4|ts)$/);

  const file = await fetch(`${base}/api/downloads/${job.id}/file`.replace(base, `http://127.0.0.1:${handle.port}`));
  assert.equal(file.status, 200);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.ok(bytes.length >= 4096, `played back ${bytes.length} bytes`);

  const live = await api('POST', '/api/downloads', { url: `${base}/dl/live.m3u8`, title: 'Live', type: 'hls' });
  const liveJob = live.json as { id: string };
  let liveState = '';
  for (let i = 0; i < 40 && !liveState; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const rows = (await api('GET', '/api/downloads')).json as Array<{ id: string; state: string; error?: string }>;
    const row = rows.find((r) => r.id === liveJob.id);
    if (row && row.state === 'error') liveState = row.error ?? 'error';
  }
  assert.match(liveState, /live/i);

  const drm = await api('POST', '/api/downloads', { url: `${base}/dl/drm.m3u8`, title: 'DRM', type: 'hls' });
  const drmJob = drm.json as { id: string };
  let drmState = '';
  for (let i = 0; i < 40 && !drmState; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const rows = (await api('GET', '/api/downloads')).json as Array<{ id: string; state: string; error?: string }>;
    const row = rows.find((r) => r.id === drmJob.id);
    if (row && row.state === 'error') drmState = row.error ?? 'error';
  }
  assert.match(drmState, /protected|DRM/i);

  await api('DELETE', `/api/downloads/${job.id}`);
});

test('trackers: status lists Simkl, and Simkl asks for a client id before pairing', async () => {
  const status = await api('GET', '/api/tracking/status');
  assert.equal(status.status, 200);
  const s = status.json as { simkl: { connected: boolean; hasKey: boolean } };
  assert.equal(s.simkl.connected, false);
  assert.equal(s.simkl.hasKey, false);

  const start = await api('POST', '/api/tracking/simkl/start', {});
  assert.equal(start.status, 400);
  assert.match((start.json as { error: string }).error, /client id/i);

  const poll = await api('GET', '/api/tracking/simkl/poll');
  assert.equal((poll.json as { result: string }).result, 'nokey');

  // the key is accepted and shows up in the status without pairing
  const keyed = await api('POST', '/api/tracking/simkl/key', { clientId: 'fixture-client-id' });
  assert.equal((keyed.json as { hasKey: boolean }).hasKey, true);
  await api('POST', '/api/tracking/simkl/disconnect', {});
});

test('IPTV history records a channel and Your data clears it', async () => {
  const rec = await api('POST', '/api/iptv/history', {
    channelId: 'iptv-1:abc',
    playlistId: 'iptv-1',
    name: 'News One',
    group: 'News'
  });
  assert.equal(rec.status, 201);
  let history = (await api('GET', '/api/iptv/history')).json as Array<{ channelId: string; name: string }>;
  assert.equal(history.length, 1);
  assert.equal(history[0].name, 'News One');

  // the same channel twice must not duplicate
  await api('POST', '/api/iptv/history', { channelId: 'iptv-1:abc', playlistId: 'iptv-1', name: 'News One' });
  history = (await api('GET', '/api/iptv/history')).json as typeof history;
  assert.equal(history.length, 1);

  await api('PUT', '/api/resume/keep-me', { key: 'keep-me', url: 'https://x/y.m3u8', title: 'Kept', position: 5, duration: 100 });
  await api('POST', '/api/mylist', { id: 'tt5555555', name: 'Saved', type: 'movie' });

  const cleared = await api('DELETE', '/api/data/iptv-history');
  assert.deepEqual((cleared.json as { cleared: string[] }).cleared, ['iptv-history']);
  assert.equal(((await api('GET', '/api/iptv/history')).json as unknown[]).length, 0);

  const all = await api('DELETE', '/api/data/all');
  assert.ok((all.json as { cleared: string[] }).cleared.includes('mylist'));
  assert.equal(((await api('GET', '/api/mylist')).json as unknown[]).length, 0);
  assert.deepEqual((await api('GET', '/api/resume')).json, {});

  const bad = await api('DELETE', '/api/data/nonsense');
  assert.equal(bad.status, 400);
});

test('update check answers with the current version', async () => {
  const { status, json } = await api('GET', '/api/update');
  assert.equal(status, 200);
  const info = json as { current: string; available: boolean };
  assert.equal(typeof info.current, 'string');
  assert.equal(typeof info.available, 'boolean');
});

test('subtitle addon: searched by IMDb id and served as WebVTT', async () => {
  const base = `http://127.0.0.1:${fixturePort}`;
  await api('POST', '/api/settings', { subtitleAddon: `${base}/addon/manifest.json` });

  const found = await api('GET', `/api/subtitles/search?imdb=tt0111161&query=fixture`);
  assert.equal(found.status, 200);
  const list = found.json as Array<{ id: string; language: string; provider: string }>;
  const fromAddon = list.find((c) => c.provider === 'addon');
  assert.ok(fromAddon, 'the addon answered');
  assert.equal(fromAddon!.language, 'si');

  const file = await fetch(`http://127.0.0.1:${handle.port}/api/subtitles/${encodeURIComponent(fromAddon!.id)}`);
  assert.equal(file.status, 200);
  const text = await file.text();
  assert.match(text, /^WEBVTT/);
  assert.match(text, /Fixture subtitle line/);

  await api('POST', '/api/settings', { subtitleAddon: undefined });
});

test('subtitle sync: an early subtitle file is lined up with the speech', async (t) => {
  if (!DownloadManager.hasFfmpeg()) return t.skip('ffmpeg is not installed');
  const base = `http://127.0.0.1:${fixturePort}`;
  // the speech lives at 42 s and 82 s; the file claims 30 s and 70 s
  const res = await api('POST', '/api/subsync', {
    url: `${base}/media/audio.wav`,
    cues: [
      { start: 30, end: 40 },
      { start: 70, end: 84 }
    ]
  });
  assert.equal(res.status, 200);
  const out = res.json as { offset: number; score: number };
  assert.ok(Math.abs(out.offset - 12) <= 2, `expected ~+12, got ${out.offset}`);
  assert.ok(out.score > 0.1);

  const bad = await api('POST', '/api/subsync', { url: `${base}/media/not-audio.bin`, cues: [{ start: 1, end: 2 }] });
  assert.equal(bad.status, 422);
});

test('iptv: a single stream link is its own playlist with one channel', async () => {
  const base = `http://127.0.0.1:${fixturePort}`;
  const created = await api('POST', '/api/iptv/playlists', {
    name: 'Front camera',
    kind: 'stream',
    url: `${base}/hls/master.m3u8`
  });
  assert.equal(created.status, 201);
  const pl = created.json as { id: string; kind: string; channelCount: number };
  assert.equal(pl.kind, 'stream');
  assert.equal(pl.channelCount, 1);

  const list = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as {
    channels: Array<{ name: string; group: string; url: string }>;
  };
  assert.equal(list.channels.length, 1);
  assert.equal(list.channels[0].name, 'Front camera');
  assert.equal(list.channels[0].group, 'My streams');

  // refreshing it must not try to download the stream as a playlist
  const refreshed = await api('POST', `/api/iptv/playlists/${pl.id}/refresh`, {});
  assert.equal(refreshed.status, 200);
  assert.equal((refreshed.json as { channelCount: number }).channelCount, 1);

  await api('DELETE', `/api/iptv/playlists/${pl.id}`);

  // and "refresh all" walks the M3U playlists without touching the stream kind
  const all = await api('POST', '/api/iptv/refresh-all', {});
  assert.equal(all.status, 200);
  assert.equal(typeof (all.json as { refreshed: number }).refreshed, 'number');
});

test('sources: a legacy sources.txt list is imported too', async () => {
  const base = `http://127.0.0.1:${fixturePort}`;
  const before = ((await api('GET', '/api/sources')).json as unknown[]).length;
  const imported = await api('POST', '/api/sources/import', { url: `${base}/sources.txt` });
  assert.equal(imported.status, 200);
  const sources = (await api('GET', '/api/sources')).json as Array<{ name: string; url: string }>;
  assert.ok(sources.length >= before);
  assert.ok(sources.some((s) => s.name.includes('Fixture Legacy Site')), sources.map((s) => s.name).join(', '));
});

test('websocket: two screens register and a remote command reaches the other one', async () => {
  const { WebSocket } = await import('ws');
  const open = (id: string): Promise<import('ws').WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
      ws.on('open', () => {
        ws.send(JSON.stringify({ op: 'register', data: { id, name: id, kind: 'test' } }));
        resolve(ws);
      });
      ws.on('error', reject);
    });
  const phone = await open('smoke-phone');
  const tv = await open('smoke-tv');
  await new Promise((r) => setTimeout(r, 250));

  const list = (await api('GET', '/api/clients')).json as Array<{ id: string }>;
  assert.ok(list.some((c) => c.id === 'smoke-phone'), 'the phone registered');
  assert.ok(list.some((c) => c.id === 'smoke-tv'), 'the TV registered');

  const arrived = new Promise<{ data: { action: string; value: number } }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('remote command never arrived')), 4000);
    tv.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; data: { action: string; value: number } };
      if (msg.type !== 'remote:cmd') return;
      clearTimeout(timer);
      resolve(msg);
    });
  });
  phone.send(JSON.stringify({ op: 'remote', data: { to: 'smoke-tv', action: 'seek', value: 10 } }));
  const msg = await arrived;
  assert.equal(msg.data.action, 'seek');
  assert.equal(msg.data.value, 10);

  // a cast is an offer: the target receives it and can refuse
  const offered = new Promise<{ data: { from: { name: string }; stream: { title: string } } }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cast never offered')), 4000);
    tv.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { type: string; data: { from: { name: string }; stream: { title: string } } };
      if (m.type !== 'cast:offer') return;
      clearTimeout(timer);
      resolve(m);
    });
  });
  const cast = await api('POST', '/api/cast-to', {
    targetId: 'smoke-tv',
    from: { id: 'smoke-phone', name: 'The phone' },
    stream: { url: 'https://example.com/x.m3u8', title: 'Offered stream', type: 'hls' }
  });
  assert.equal(cast.status, 202);
  const offer = await offered;
  assert.equal(offer.data.from.name, 'The phone');
  assert.equal(offer.data.stream.title, 'Offered stream');

  phone.close();
  tv.close();
});

test('downloads: files land in the folder set in Settings', async () => {
  const base = `http://127.0.0.1:${fixturePort}`;
  await api('POST', '/api/settings', { downloadsFolder: 'Movies' });
  const started = await api('POST', '/api/downloads', {
    url: `${base}/dl/master.m3u8`,
    title: 'Folder Test',
    type: 'hls'
  });
  const job = started.json as { id: string };
  let rows = (await api('GET', '/api/downloads')).json as Array<{ id: string; state: string; filePath?: string }>;
  for (let i = 0; i < 80; i++) {
    const row = rows.find((r) => r.id === job.id);
    if (row && (row.state === 'done' || row.state === 'error')) break;
    await new Promise((r) => setTimeout(r, 250));
    rows = (await api('GET', '/api/downloads')).json as typeof rows;
  }
  const row = rows.find((r) => r.id === job.id) as { state: string; filePath?: string };
  assert.equal(row.state, 'done', row.state);
  assert.match(row.filePath ?? '', /downloads[\\/]Movies[\\/]/, row.filePath);

  // a name with ../ in it cannot escape the folder
  await api('POST', '/api/settings', { downloadsFolder: '../../evil' });
  const escaped = await api('POST', '/api/downloads', { url: `${base}/dl/master.m3u8`, title: 'Escape Test', type: 'hls' });
  const escJob = escaped.json as { id: string };
  rows = (await api('GET', '/api/downloads')).json as typeof rows;
  for (let i = 0; i < 80; i++) {
    const r2 = rows.find((x) => x.id === escJob.id);
    if (r2 && (r2.state === 'done' || r2.state === 'error')) break;
    await new Promise((r) => setTimeout(r, 250));
    rows = (await api('GET', '/api/downloads')).json as typeof rows;
  }
  const escRow = rows.find((x) => x.id === escJob.id) as { filePath?: string };
  assert.ok(escRow.filePath, 'the second download finished');
  assert.ok(!escRow.filePath!.includes('..'), escRow.filePath);

  await api('POST', '/api/settings', { downloadsFolder: undefined });
  await api('DELETE', `/api/downloads/${job.id}`);
  await api('DELETE', `/api/downloads/${escJob.id}`);
});

test('trackers: the AniList sign-in page takes the token from the fragment', async () => {
  const page = await fetch(`http://127.0.0.1:${handle.port}/auth/anilist`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  // the page must read the token from the fragment and post it — never log it
  assert.match(html, /location\.hash/);
  assert.match(html, /access_token/);
  assert.match(html, /\/api\/tracking\/anilist\/token/);

  // the endpoint it posts to stores the token and flips the status
  const saved = await api('POST', '/api/tracking/anilist/token', { token: 'fixture-anilist-token' });
  assert.ok(saved.status === 200 || saved.status === 204, `HTTP ${saved.status}`);
  const status = (await api('GET', '/api/tracking/status')).json as { anilist: boolean };
  assert.equal(status.anilist, true);
});

test('trackers: MyAnimeList signs in with a PKCE redirect and refuses without a client id', async () => {
  const base = `http://127.0.0.1:${handle.port}`;
  // no client id yet: a page saying what to do, not a redirect into nowhere
  const bare = await fetch(`${base}/auth/mal`, { redirect: 'manual' });
  assert.equal(bare.status, 400);
  assert.match(await bare.text(), /client id/i);

  await api('POST', '/api/settings', { malClientId: 'fixture-mal-client' });
  const redirect = await fetch(`${base}/auth/mal`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  const location = redirect.headers.get('location') ?? '';
  assert.match(location, /myanimelist\.net\/v1\/oauth2\/authorize/);
  assert.match(location, /code_challenge=/);
  assert.match(location, /code_challenge_method=plain/);
  assert.match(location, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fauth%2Fmal%2Fcallback/);
  assert.match(location, /state=/);

  // the callback without a code explains itself instead of throwing
  const callback = await fetch(`${base}/auth/mal/callback`);
  assert.equal(callback.status, 400);
  assert.match(await callback.text(), /did not send a code/i);
  await api('POST', '/api/settings', { malClientId: undefined });
});

test('proxy rejects non-http urls', async () => {
  const { status } = await api('GET', '/api/proxy?url=ftp://bad');
  assert.equal(status, 400);
});

test('source index: add, list sources, add and remove one', async () => {
  const added = await api('POST', '/api/indexes', { url: `http://127.0.0.1:${fixturePort}/index.json` });
  assert.equal(added.status, 201);
  const index = added.json as { id: string; name: string; sources: Array<{ id: string; type: string }> };
  assert.equal(index.name, 'Fixture index');
  // 18+ sources stay hidden until the setting is on
  assert.equal(index.sources.length, 2);
  assert.equal(index.sources.find((s) => s.id === 'b')?.type, 'playlist');

  const list = await api('GET', '/api/indexes');
  assert.equal((list.json as unknown[]).length, 1);

  const on = await api('POST', `/api/indexes/${index.id}/add`, { sourceId: 'a' });
  assert.equal(on.status, 201);
  const sources = (await api('GET', '/api/sources')).json as Array<{ name: string; type?: string; url: string }>;
  assert.ok(sources.some((s) => s.name === 'Fixture Sites' && s.type === 'sites'));

  const off = await api('POST', `/api/indexes/${index.id}/remove`, { sourceId: 'a' });
  assert.equal(off.status, 200);
  const after = (await api('GET', '/api/sources')).json as Array<{ name: string }>;
  assert.ok(!after.some((s) => s.name === 'Fixture Sites'));

  await api('DELETE', `/api/indexes/${index.id}`);
  assert.equal((await api('GET', '/api/indexes')).json instanceof Array, true);
});

test('My list toggles and Continue watching keeps a title position', async () => {
  const first = await api('POST', '/api/mylist', { id: 'tt1234567', name: 'Fixture Movie', type: 'movie', year: '2024' });
  assert.equal(first.status, 200);
  assert.equal((first.json as { added: boolean }).added, true);
  let list = (await api('GET', '/api/mylist')).json as Array<{ id: string }>;
  assert.equal(list.length, 1);

  const second = await api('POST', '/api/mylist', { id: 'tt1234567', name: 'Fixture Movie', type: 'movie' });
  assert.equal((second.json as { added: boolean }).added, false);
  list = (await api('GET', '/api/mylist')).json as Array<{ id: string }>;
  assert.equal(list.length, 0);

  await api('PUT', '/api/continue/tt7654321', {
    id: 'tt7654321',
    type: 'series',
    name: 'Fixture Show',
    season: 2,
    episode: 3,
    position: 120,
    duration: 2400
  });
  const cont = (await api('GET', '/api/continue')).json as Array<{ key: string; season: number; episode: number }>;
  assert.equal(cont[0].episode, 3);
  assert.equal(cont[0].season, 2);

  // Finished series stay in Continue watching (done=true, pos=0) to advance to the next episode; finished movies drop off
  await api('PUT', '/api/continue/tt7654321', {
    id: 'tt7654321',
    type: 'series',
    name: 'Fixture Show',
    season: 2,
    episode: 3,
    position: 2390,
    duration: 2400
  });
  const doneSeries = (await api('GET', '/api/continue')).json as Array<{ id: string; done?: boolean; position: number }>;
  assert.equal(doneSeries.length, 1);
  assert.equal(doneSeries[0].done, true);
  assert.equal(doneSeries[0].position, 0);

  await api('PUT', '/api/continue/tt7654322', {
    id: 'tt7654322',
    type: 'movie',
    name: 'Fixture Done Movie',
    position: 7150,
    duration: 7200
  });
  const afterMovie = (await api('GET', '/api/continue')).json as Array<{ id: string }>;
  assert.ok(!afterMovie.some((c) => c.id === 'tt7654322'), 'finished movie drops off Continue watching');
  await api('DELETE', '/api/continue');
});

test('Continue watching keeps one card per title (2.27.3)', async () => {
  await api('DELETE', '/api/continue');

  // the same show on one site, then another: the card moves, it does not double
  await api('PUT', '/api/continue/tt9000001', {
    id: 'tt9000001',
    type: 'series',
    name: 'Fixture Verity S1:E2',
    season: 1,
    episode: 2,
    position: 600,
    duration: 2400
  });
  type Card = { key: string; name: string; season?: number; episode?: number; position: number; duration: number };
  let row = (await api('GET', '/api/continue')).json as Card[];
  assert.equal(row.length, 1);
  // the page's episode wording never becomes the card name
  assert.equal(row[0].name, 'Fixture Verity');

  // another site, same title, a different id: still one card, and the place is kept
  await api('PUT', '/api/continue/tt9000002', {
    id: 'tt9000002',
    type: 'series',
    name: 'Watch Fixture Verity (2026) Online Free',
    season: 1,
    episode: 2,
    position: 0,
    duration: 0
  });
  row = (await api('GET', '/api/continue')).json as Card[];
  assert.equal(row.length, 1, 'one card per title, not one per site');
  assert.equal(row[0].key, 'tt9000002', 'the card moved to the site being watched');
  assert.equal(row[0].position, 600, 'and keeps the place');
  assert.equal(row[0].duration, 2400);
  assert.equal(row[0].name, 'Watch Fixture Verity (2026) Online Free'.replace('Watch ', '').replace(' (2026) Online Free', ''));

  // a page writing the episode in its title does not add a card per episode
  await api('PUT', '/api/continue/tt9000002', {
    id: 'tt9000002',
    type: 'series',
    name: 'Fixture Verity S1:E3',
    season: 1,
    episode: 3,
    position: 0,
    duration: 2400
  });
  row = (await api('GET', '/api/continue')).json as Card[];
  assert.equal(row.length, 1, 'one card per title, not one per episode');
  assert.equal(row[0].episode, 3);
  assert.equal(row[0].position, 0, 'a new episode starts from the beginning');
});

test('Continue watching skips live streams and Webpage not available (2.27.3 / 2.27.0)', async () => {
  await api('DELETE', '/api/continue');
  const liveRes = await api('PUT', '/api/continue/live1', {
    id: 'live1',
    type: 'series',
    name: 'Live Sports Match',
    live: true,
    position: 100,
    duration: 0
  });
  assert.equal(liveRes.status, 204);

  const errRes = await api('PUT', '/api/continue/err1', {
    id: 'err1',
    type: 'movie',
    name: 'Webpage not available',
    position: 15,
    duration: 200
  });
  assert.equal(errRes.status, 204);

  const goodRes = await api('PUT', '/api/continue/tt8888888', {
    id: 'tt8888888',
    type: 'movie',
    name: 'Real Movie',
    position: 120,
    duration: 5400
  });
  assert.equal(goodRes.status, 200);

  const list = (await api('GET', '/api/continue')).json as Array<{ id: string; name: string }>;
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Real Movie');
  await api('DELETE', '/api/continue');
});

test('Sniffer: plain MP4 over 100 MB is captured, tiny MP4 promo is ignored (2.27.3)', async () => {
  const { wholeMovie, Sniffer } = await import('../src/sniffer.js');
  const { createLogger } = await import('../src/util.js');
  const base = `http://127.0.0.1:${fixturePort}`;
  assert.equal(await wholeMovie(`${base}/media/big-movie.mp4`, {}, 8000, { allowLoopback: true }), true);
  assert.equal(await wholeMovie(`${base}/media/tiny-ad.mp4`, {}, 8000, { allowLoopback: true }), false);

  const sniffer = new Sniffer(createLogger('test-sniffer'));
  await new Promise<void>((resolve) => {
    let settled = false;
    sniffer.request(`${base}/media/big-movie.mp4`, {}, () => {
      settled = true;
      resolve();
    }, { allowLoopback: true });
    setTimeout(() => { if (!settled) resolve(); }, 1500);
  });
  assert.equal(sniffer.best()?.url, `${base}/media/big-movie.mp4`);
});

test('Sniffer + /api/subtitles/proxy handle site subtitles with language inference (2.27.0)', async () => {
  const { Sniffer } = await import('../src/sniffer.js');
  const { createLogger } = await import('../src/util.js');
  const sniffer = new Sniffer(createLogger('test-subs'));
  const subUrl = `http://127.0.0.1:${fixturePort}/addon/sub/1.srt`;
  sniffer.subtitle(subUrl);
  assert.equal(sniffer.subtitles().length, 1);
  // frame.js provides the human label later; it upgrades the fallback filename label
  sniffer.subtitle(subUrl, 'English');
  sniffer.subtitle(subUrl, 'English');
  const subs = sniffer.subtitles();
  assert.equal(subs.length, 1, 'dedupes identical subtitle URLs');
  assert.equal(subs[0].label, 'English');
  assert.equal(subs[0].lang, 'en');

  const res = await fetch(`${base()}/api/subtitles/proxy?url=${encodeURIComponent(subUrl)}`);
  assert.equal(res.status, 200);
  const vtt = await res.text();
  assert.ok(vtt.startsWith('WEBVTT'), 'converted SRT to WebVTT');
  assert.ok(vtt.includes('00:00:01.000 --> 00:00:03.000'));
});

test('index validation rejects non-index links with 400 and dead links back off 12 h', async () => {
  const deadSrv = http.createServer((req, res) => {
    if (req.url === '/bad-json') {
      res.setHeader('content-type', 'text/plain');
      res.end('not json');
      return;
    }
    if (req.url === '/empty.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'Empty', sources: [] }));
      return;
    }
    res.writeHead(404).end('missing');
  });
  await new Promise<void>((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = (deadSrv.address() as { port: number }).port;

  try {
    const beforeCount = ((await api('GET', '/api/indexes')).json as unknown[]).length;
    const r404 = await api('POST', '/api/indexes', { url: `http://127.0.0.1:${deadPort}/missing.json` });
    assert.equal(r404.status, 400);
    const rBad = await api('POST', '/api/indexes', { url: `http://127.0.0.1:${deadPort}/bad-json` });
    assert.equal(rBad.status, 400);
    const rEmpty = await api('POST', '/api/indexes', { url: `http://127.0.0.1:${deadPort}/empty.json` });
    assert.equal(rEmpty.status, 400);
    assert.equal(((await api('GET', '/api/indexes')).json as unknown[]).length, beforeCount);

    // Dead index refresh backoff via IndexService directly: second refreshStale() within 12 h does not re-hit network
    const { IndexService } = await import('../src/indexes.js');
    const { JsonStore } = await import('../src/storage.js');
    const { createLogger } = await import('../src/util.js');
    const { Agent } = await import('undici');
    let hits = 0;
    const onceSrv = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(503).end('down');
    });
    await new Promise<void>((r) => onceSrv.listen(0, '127.0.0.1', r));
    const oPort = (onceSrv.address() as { port: number }).port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-idx-backoff-'));
    try {
      const store = new JsonStore<Array<import('@easyplay/core').SourceIndex>>(dir, 'indexes', [
        {
          id: 'dead-1',
          name: 'Dead',
          url: `http://127.0.0.1:${oPort}/index.json`,
          addedAt: new Date().toISOString(),
          sources: []
        }
      ]);
      const svc = new IndexService(store, new Agent(), createLogger('idx-backoff'));
      await svc.refreshStale({ allowLoopback: true });
      assert.equal(hits, 1);
      assert.ok(store.get()[0].lastTriedAt);
      await svc.refreshStale({ allowLoopback: true });
      assert.equal(hits, 1, 'dead index waits 12 h before trying again');
    } finally {
      onceSrv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    deadSrv.close();
  }
});

test('IPTV merged categories apply on channels and history, ranking prefers stable+won sites, and WARP logs diagnostics', async () => {
  // Merged IPTV groups across /api/iptv/channels and /api/iptv/history
  const rec = await api('POST', '/api/iptv/history', {
    channelId: 'iptv-merge-1',
    playlistId: 'iptv-1',
    name: 'Toon Hub',
    group: 'Animation; Family'
  });
  assert.equal(rec.status, 201);
  assert.equal((rec.json as { group?: string }).group, 'Kids');

  const mergeSrv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/plain');
    res.end(
      '#EXTM3U\n#EXTINF:-1 group-title="Animation; Family",Kids One\nhttp://127.0.0.1/k.m3u8\n#EXTINF:-1 group-title="General",Gen One\nhttp://127.0.0.1/g.m3u8\n'
    );
  });
  await new Promise<void>((r) => mergeSrv.listen(0, '127.0.0.1', r));
  const mergePort = (mergeSrv.address() as { port: number }).port;
  try {
    const pl = (
      await api('POST', '/api/iptv/playlists', {
        name: 'Merge Test',
        kind: 'm3u',
        url: `http://127.0.0.1:${mergePort}/m.m3u`
      })
    ).json as { id: string };
    await api('POST', `/api/iptv/playlists/${pl.id}/refresh`, {});
    const ch = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as {
      groups: string[];
      channels: Array<{ group?: string }>;
    };
    assert.deepEqual(ch.groups, ['Entertainment', 'Kids']);
    assert.equal(ch.channels[0].group, 'Kids');
    await api('DELETE', `/api/iptv/playlists/${pl.id}`);
  } finally {
    mergeSrv.close();
  }

  // rankDeeplinks + /api/site-rules/outcome
  const { rankDeeplinks } = await import('../src/catalog.js');
  const out = await api('POST', '/api/site-rules/outcome', { host: 'flaky.example', ok: false });
  assert.equal(out.status, 200);
  const outWin = await api('POST', '/api/site-rules/outcome', { host: 'winner.example', ok: true });
  assert.equal(outWin.status, 200);
  const rules = outWin.json as Record<string, { wins?: number; fails?: number; challenged?: boolean }>;
  const ranked = rankDeeplinks(
    [
      { host: 'flaky.example', url: 'https://flaky.example/1', stable: true, support: 3 },
      { host: 'winner.example', url: 'https://winner.example/1', stable: true, support: 3, has4k: true }
    ],
    rules
  );
  assert.equal(ranked[0].host, 'winner.example');

  // WarpService diagnostic header in logTail()
  const { WarpService } = await import('../src/warp.js');
  const { createLogger } = await import('../src/util.js');
  const wDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-warp-diag-'));
  try {
    const warp = new WarpService(wDir, createLogger('warp-diag'), '1.0.0');
    const tail = warp.logTail();
    assert.match(tail, /easyPLAY v1\.0\.0/);
    assert.match(tail, /binary=\d+B exec=/);
    // Endpoint probe races TCP connects and never rejects: an unreachable loopback port yields Infinity.
    const t0 = Date.now();
    const ms = await (warp as unknown as { probeEndpoint(ep: string, timeoutMs?: number): Promise<number> }).probeEndpoint('127.0.0.1:1', 400);
    assert.equal(ms, Number.POSITIVE_INFINITY, 'closed port probe must resolve Infinity, not reject');
    assert.ok(Date.now() - t0 < 3000, 'probe must respect its timeout');
    const live = http.createServer((_req, res) => res.end());
    await new Promise<void>((r) => live.listen(0, '127.0.0.1', r));
    try {
      const port = (live.address() as { port: number }).port;
      const okMs = await (warp as unknown as { probeEndpoint(ep: string, timeoutMs?: number): Promise<number> }).probeEndpoint(`127.0.0.1:${port}`, 800);
      assert.ok(Number.isFinite(okMs) && okMs >= 0, 'open port probe must resolve a finite latency');
    } finally {
      await new Promise<void>((r) => live.close(() => r()));
    }
  } finally {
    fs.rmSync(wDir, { recursive: true, force: true });
  }
});

test('LAN Access PIN: localhost is exempt, /api/auth/verify validates, and non-loopback requests require PIN', async () => {
  const { createPinMiddleware, isLoopbackAddress } = await import('../src/api.js');
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.42'), false);

  try {
    await api('POST', '/api/settings', { accessPin: '4829' });
    const h = (await api('GET', '/api/health')).json as { pinRequired?: boolean; authenticated?: boolean };
    assert.equal(h.pinRequired, true);
    assert.equal(h.authenticated, true);

    assert.equal(((await api('POST', '/api/auth/verify', { pin: '0000' })).json as { ok: boolean }).ok, false);
    assert.equal(((await api('POST', '/api/auth/verify', { pin: '4829' })).json as { ok: boolean }).ok, true);

    // Loopback remains exempt even without sending x-easyplay-pin
    assert.equal((await api('GET', '/api/sources')).status, 200);

    // Simulated non-loopback LAN client
    const mw = createPinMiddleware(() => '4829');
    const run = (p: string, hdr?: string, queryPin?: string): { status: number; nextCalled: boolean } => {
      let status = 200;
      let nextCalled = false;
      const req = {
        path: p,
        socket: { remoteAddress: '192.168.1.50' },
        query: queryPin ? { pin: queryPin } : {},
        header: (k: string) => (k.toLowerCase() === 'x-easyplay-pin' ? hdr : undefined)
      } as unknown as import('express').Request;
      const res = {
        status(code: number) {
          status = code;
          return this;
        },
        json() {
          return this;
        }
      } as unknown as import('express').Response;
      mw(req, res, () => {
        nextCalled = true;
      });
      return { status, nextCalled };
    };

    assert.deepEqual(run('/api/sources'), { status: 401, nextCalled: false });
    assert.deepEqual(run('/api/sources', '9999'), { status: 401, nextCalled: false });
    assert.deepEqual(run('/api/sources', '4829'), { status: 200, nextCalled: true });
    assert.deepEqual(run('/api/proxy', undefined, '4829'), { status: 200, nextCalled: true });
    assert.deepEqual(run('/api/health'), { status: 200, nextCalled: true });
    assert.deepEqual(run('/api/auth/verify'), { status: 200, nextCalled: true });
  } finally {
    await api('POST', '/api/settings', { accessPin: '' });
  }
});

test('POST /api/indexes with enableDefaults activates default non-adult sources automatically', async () => {
  const beforeSources = (await api('GET', '/api/sources')).json as Array<{ id: string; url: string }>;
  const added = await api('POST', '/api/indexes', {
    url: `http://127.0.0.1:${fixturePort}/default-index.json`,
    enableDefaults: true
  });
  assert.equal(added.status, 201);
  const idx = added.json as { id: string; enabledCount?: number };
  assert.equal(idx.enabledCount, 2);

  try {
    const afterSources = (await api('GET', '/api/sources')).json as Array<{ id: string; url: string }>;
    assert.ok(afterSources.some((s) => s.url === 'https://sites.example/def-sites.json'));
    assert.ok(afterSources.some((s) => s.url === 'https://sites.example/def-links.json'));
    assert.ok(!afterSources.some((s) => s.url === 'https://sites.example/opt.m3u'));
    assert.ok(!afterSources.some((s) => s.url === 'https://sites.example/adult-def.m3u'));
  } finally {
    const curSources = (await api('GET', '/api/sources')).json as Array<{ id: string; url: string }>;
    for (const s of curSources) {
      if (!beforeSources.some((b) => b.id === s.id)) {
        await api('DELETE', `/api/sources/${s.id}`);
      }
    }
    await api('DELETE', `/api/indexes/${idx.id}`);
  }
});

test('compressionMiddleware compresses large JSON with br/gzip and skips small or proxy routes', async () => {
  const express = (await import('express')).default;
  const zlib = await import('node:zlib');
  const { compressionMiddleware } = await import('../src/compress.js');
  const app = express();
  app.use(compressionMiddleware());
  const bigPayload = { items: Array.from({ length: 80 }, (_, i) => ({ id: `tt${i}`, name: `Title ${i} with repeated text` })) };
  app.get('/big.json', (_req, res) => res.json(bigPayload));
  app.get('/tiny.json', (_req, res) => res.json({ ok: true }));
  app.get('/api/proxy', (_req, res) => res.json(bigPayload));

  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const p = (srv.address() as { port: number }).port;

  const getRaw = (pathStr: string, acceptEncoding?: string) =>
    new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${p}${pathStr}`, { headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        })
        .on('error', reject);
    });

  try {
    const brRes = await getRaw('/big.json', 'gzip, br');
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(brRes.body).toString('utf8')), bigPayload);

    const gzRes = await getRaw('/big.json', 'gzip');
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8')), bigPayload);

    const tinyRes = await getRaw('/tiny.json', 'gzip, br');
    assert.equal(tinyRes.headers['content-encoding'], undefined);

    const proxyRes = await getRaw('/api/proxy', 'gzip, br');
    assert.equal(proxyRes.headers['content-encoding'], undefined);
  } finally {
    srv.close();
  }
});

test('index playlist source syncs into IPTV playlists on add and remove', async () => {
  const plUrl = `http://127.0.0.1:${fixturePort}/list.m3u`;
  const added = await api('POST', '/api/indexes', { url: `http://127.0.0.1:${fixturePort}/playlist-index.json` });
  assert.equal(added.status, 201);
  const idx = added.json as { id: string };

  try {
    const on = await api('POST', `/api/indexes/${idx.id}/add`, { sourceId: 'pl-1' });
    assert.equal(on.status, 201);

    let playlists = (await api('GET', '/api/iptv/playlists')).json as Array<{ id: string; url?: string; channelCount?: number }>;
    let synced = playlists.find((p) => p.url === plUrl);
    assert.ok(synced, 'adding playlist index source creates an IPTV playlist');

    for (let i = 0; i < 20 && !synced?.channelCount; i++) {
      await new Promise((r) => setTimeout(r, 50));
      playlists = (await api('GET', '/api/iptv/playlists')).json as typeof playlists;
      synced = playlists.find((p) => p.url === plUrl);
    }
    assert.equal(synced?.channelCount, 2);

    const off = await api('POST', `/api/indexes/${idx.id}/remove`, { sourceId: 'pl-1' });
    assert.equal(off.status, 200);
    const afterPlaylists = (await api('GET', '/api/iptv/playlists')).json as typeof playlists;
    assert.ok(!afterPlaylists.some((p) => p.url === plUrl), 'removing playlist index source removes IPTV playlist');
  } finally {
    await api('DELETE', `/api/indexes/${idx.id}`);
  }
});

test('health.ffmpeg, site prefs/order, subtitle mix, working IPTV, clear web data, tracker disconnect', async () => {
  const health = (await api('GET', '/api/health')).json as { ffmpeg?: unknown };
  assert.equal(typeof health.ffmpeg, 'boolean');

  // /api/sites/played + /api/sites/order + rankDeeplinks
  const p1 = await api('POST', '/api/sites/played', {
    siteUrl: 'https://alpha-test.example/watch/1',
    title: 'Sample Film A'
  });
  assert.equal(p1.status, 200);
  const p2 = await api('POST', '/api/sites/played', {
    siteUrl: 'https://alpha-test.example/watch/2',
    title: 'Sample Film B'
  });
  assert.equal(p2.status, 200);

  const ord = await api('PUT', '/api/sites/order', {
    kind: 'movie',
    order: ['beta-test', 'alpha-test']
  });
  assert.equal(ord.status, 200);

  const prefs = (await api('GET', '/api/sites/prefs')).json as {
    plays: Record<string, number>;
    order: Record<string, string[]>;
  };
  assert.ok((prefs.plays['alpha-test'] ?? 0) >= 2);
  assert.deepEqual(prefs.order.movie, ['beta-test', 'alpha-test']);

  const { rankDeeplinks } = await import('../src/catalog.js');
  const rankedByPrefs = rankDeeplinks(
    [
      { host: 'gamma-test.example', url: 'https://gamma-test.example/1', stable: true, support: 3 },
      { host: 'alpha-test.example', url: 'https://alpha-test.example/1', stable: true, support: 3 },
      { host: 'beta-test.example', url: 'https://beta-test.example/1', stable: true, support: 3 }
    ],
    {},
    {
      sitePlays: { 'alpha-test': ['t1', 't2'] },
      siteOrder: prefs.order.movie,
      favorites: ['gamma-test']
    }
  );
  assert.equal(rankedByPrefs[0].host, 'beta-test.example');
  await api('PUT', '/api/sites/order', { kind: 'movie', order: [] });

  // mixSubtitleResults: custom addon first, round-robin providers, AI last, dedupe normalized releases
  const { mixSubtitleResults } = await import('../src/subtitles.js');
  const mixed = mixSubtitleResults(
    [{ id: 'addon:1', language: 'en', title: 'Addon First Release', url: 'https://x/a', provider: 'addon' }],
    [
      [
        { id: 'os:ai', language: 'en', title: 'OS Machine Sub', url: 'https://x/ai', provider: 'opensubtitles', ai: true },
        { id: 'os:1', language: 'en', title: 'Bluray.1080p-GRP.srt', url: 'https://x/o1', provider: 'opensubtitles' }
      ],
      [
        { id: 'subdl:1', language: 'en', title: 'Bluray.1080p-GRP.vtt', url: 'https://x/s1', provider: 'subdl' },
        { id: 'subdl:2', language: 'en', title: 'WEB-DL Release.srt', url: 'https://x/s2', provider: 'subdl' }
      ]
    ]
  );
  assert.equal(mixed[0].id, 'addon:1');
  assert.equal(mixed.filter((m) => m.title.includes('Bluray.1080p-GRP')).length, 1, 'duplicate releases collapse');
  assert.equal(mixed[mixed.length - 1].ai, true, 'AI subtitles sort last');

  // Working IPTV channel filter
  const workSrv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/plain');
    res.end('#EXTM3U\n#EXTINF:-1,Work One\nhttp://127.0.0.1/work1.m3u8\n#EXTINF:-1,Other Two\nhttp://127.0.0.1/other2.m3u8\n');
  });
  await new Promise<void>((r) => workSrv.listen(0, '127.0.0.1', r));
  const workPort = (workSrv.address() as { port: number }).port;
  try {
    const pl = (
      await api('POST', '/api/iptv/playlists', {
        name: 'Working Test',
        kind: 'm3u',
        url: `http://127.0.0.1:${workPort}/w.m3u`
      })
    ).json as { id: string };
    await api('POST', `/api/iptv/playlists/${pl.id}/refresh`, {});
    const allCh = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}`)).json as {
      channels: Array<{ id: string; name: string }>;
    };
    assert.ok(allCh.channels.length >= 2);
    const marked = await api('POST', '/api/iptv/working', { id: allCh.channels[0].id });
    assert.equal(marked.status, 200);
    const workOnly = (await api('GET', `/api/iptv/channels?playlistId=${pl.id}&show=working`)).json as {
      workingCount?: number;
      channels: Array<{ id: string }>;
    };
    assert.ok((workOnly.workingCount ?? 0) >= 1);
    assert.ok(workOnly.channels.some((c) => c.id === allCh.channels[0].id));
    await api('DELETE', `/api/iptv/playlists/${pl.id}`);
  } finally {
    workSrv.close();
  }

  // Clear website data & tracker disconnects
  const webClear = await api('DELETE', '/api/data/web');
  assert.equal(webClear.status, 200);
  assert.ok(((webClear.json as { cleared?: string[] }).cleared ?? []).includes('web'));

  for (const tracker of ['trakt', 'anilist', 'mal', 'punchplay']) {
    const disc = await api('POST', `/api/tracking/${tracker}/disconnect`, {});
    assert.equal(disc.status, 200);
  }
});

test('proxy forwards cookie ck on same-host m3u8 rewrites, strips cross-host ck, sets segment caching, and WARP/settings hot-swap', async () => {
  const seenCookies: string[] = [];
  const ckSrv = http.createServer((req, res) => {
    seenCookies.push(String(req.headers.cookie ?? ''));
    if ((req.url ?? '').startsWith('/live.m3u8')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nhttps://other-host.example/seg1.ts\n');
      return;
    }
    res.setHeader('content-type', 'video/mp2t');
    res.end(Buffer.alloc(256, 5));
  });
  await new Promise<void>((r) => ckSrv.listen(0, '127.0.0.1', r));
  const p = (ckSrv.address() as { port: number }).port;
  try {
    const m3u8Res = await fetch(
      `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${p}/live.m3u8`)}&ck=${encodeURIComponent('sid=abc')}`
    );
    assert.equal(m3u8Res.status, 200);
    assert.equal(m3u8Res.headers.get('cache-control'), 'no-store');
    const body = await m3u8Res.text();
    const lines = body.split('\n').filter((l) => l.includes('/api/proxy'));
    assert.equal(lines.length, 2);
    const sameParams = new URLSearchParams(lines[0].split('?')[1]);
    const crossParams = new URLSearchParams(lines[1].split('?')[1]);
    assert.equal(sameParams.get('ck'), 'sid=abc');
    assert.equal(crossParams.get('ck'), null);

    const tsRes = await fetch(
      `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${p}/seg0.ts`)}&ck=${encodeURIComponent('sid=abc')}`
    );
    assert.equal(tsRes.status, 200);
    assert.equal(tsRes.headers.get('cache-control'), 'private, max-age=300');
    assert.deepEqual(seenCookies, ['sid=abc', 'sid=abc']);

    const ws = (await api('GET', '/api/warp/status')).json as { socksUrl: string; httpUrl?: string };
    assert.equal(ws.socksUrl, 'socks5://127.0.0.1:40000');
    assert.equal(ws.httpUrl, 'http://127.0.0.1:40001');

    const saved = await api('POST', '/api/settings', { proxyUrl: '' });
    assert.equal(saved.status, 200);
    assert.equal((saved.json as { restartRequired?: boolean }).restartRequired, false);
  } finally {
    ckSrv.close();
  }
});

test('TV Shows catalog rows use TV-native categories without Biography or duplicate Action+Adventure', async () => {
  const tvRows = (await api('GET', '/api/catalog/series/rows')).json as Array<{ key: string; label: string; extra: string }>;
  const labels = tvRows.map((r) => r.label);
  for (const expected of ['Popular', 'New', 'Drama', 'Action & Adventure', 'Sci-Fi & Fantasy', 'Reality', 'Kids']) {
    assert.ok(labels.includes(expected), `missing TV category ${expected}`);
  }
  assert.ok(!labels.includes('Biography'), 'TV Shows should not include Biography');
  assert.ok(!(labels.includes('Action') && labels.includes('Adventure')), 'TV Shows should use combined Action & Adventure');

  const inTvRows = (await api('GET', '/api/catalog/series/rows?country=IN')).json as Array<{ key: string; label: string }>;
  assert.ok(inTvRows.some((r) => r.label === 'Hindi'), 'country language chips appear on TV Shows too');
});

test('Sniffer captures 25 MB TV episode MP4, confirmedVideo(), and rearm() allows next stream', async () => {
  const { wholeMovie, Sniffer } = await import('../src/sniffer.js');
  const { createLogger } = await import('../src/util.js');
  const baseUrl = `http://127.0.0.1:${fixturePort}`;
  assert.equal(await wholeMovie(`${baseUrl}/media/episode.mp4`, {}, 8000, { allowLoopback: true }), true);

  const sniffer = new Sniffer(createLogger('test-sniffer-v2'));
  assert.equal(sniffer.confirmedVideo('https://cdn.example.com/promo/ad.mp4'), false);
  assert.equal(sniffer.confirmedVideo('blob:https://site.example/1234'), false);
  assert.equal(sniffer.confirmedVideo('https://cdn.example.com/watch/ep1?token=abc'), true);
  assert.equal(sniffer.best()?.url, 'https://cdn.example.com/watch/ep1?token=abc');

  sniffer.handedOff(sniffer.best()!);
  sniffer.rearm();
  sniffer.manifest('https://cdn.example.com/watch/ep2/master.m3u8', false);
  assert.equal(sniffer.best()?.url, 'https://cdn.example.com/watch/ep2/master.m3u8');
});

test('cross-platform audit: CORS methods, redirected m3u8 base URL, forwarded PIN guard, and 206 compression bypass', async () => {
  // 1. Cross-origin TV/Capacitor preflight must allow PUT and DELETE
  const opt = await fetch(`${base()}/api/favorites/test`, { method: 'OPTIONS' });
  assert.equal(opt.status, 204);
  const methods = (opt.headers.get('access-control-allow-methods') ?? '').toUpperCase();
  assert.ok(methods.includes('PUT') && methods.includes('DELETE'), `missing PUT/DELETE in ${methods}`);
  assert.ok(Number(opt.headers.get('access-control-max-age') ?? 0) > 0);

  // 2. Redirected m3u8 resolves relative segments against the final redirected URL
  const redirSrv = http.createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/start') {
      res.writeHead(302, { location: '/nested/edge/playlist.m3u8' });
      res.end();
      return;
    }
    if (u === '/nested/edge/playlist.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg-final.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => redirSrv.listen(0, '127.0.0.1', r));
  const rp = (redirSrv.address() as { port: number }).port;
  try {
    const res = await fetch(`${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${rp}/start`)}`);
    assert.equal(res.status, 200);
    const body = await res.text();
    const proxiedLine = body.split('\n').find((l) => l.includes('/api/proxy')) ?? '';
    const resolvedTarget = new URLSearchParams(proxiedLine.split('?')[1] ?? '').get('url') ?? '';
    assert.equal(resolvedTarget, `http://127.0.0.1:${rp}/nested/edge/seg-final.ts`);
  } finally {
    redirSrv.close();
  }

  // 3. Reverse-proxied/tunneled loopback requests must NOT bypass LAN Access PIN
  const { createPinMiddleware } = await import('../src/api.js');
  const mw = createPinMiddleware(() => '4829');
  let blockedStatus = 0;
  let passedNext = false;
  mw(
    {
      path: '/api/settings',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.42' },
      query: {},
      header: (k: string) => (k.toLowerCase() === 'x-forwarded-for' ? '203.0.113.42' : undefined)
    } as never,
    {
      status: (c: number) => {
        blockedStatus = c;
        return { json: () => undefined };
      }
    } as never,
    () => {
      passedNext = true;
    }
  );
  assert.equal(blockedStatus, 401);
  assert.equal(passedNext, false);

  // 4. Compression skips 206 Partial Content and honors br;q=0
  const { compressionMiddleware } = await import('../src/compress.js');
  const express = (await import('express')).default;
  const app2 = express();
  app2.use(compressionMiddleware());
  app2.get('/partial', (_req, res) => {
    res.status(206).setHeader('content-type', 'text/plain').send('x'.repeat(4096));
  });
  app2.get('/qzero', (_req, res) => {
    res.setHeader('content-type', 'text/plain').send('y'.repeat(4096));
  });
  const srv2 = app2.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv2.once('listening', r));
  const p2 = (srv2.address() as { port: number }).port;
  try {
    const rawReq = (p: string, ae: string): Promise<http.IncomingMessage> =>
      new Promise((resolve, reject) => {
        const rq = http.get({ host: '127.0.0.1', port: p2, path: p, headers: { 'accept-encoding': ae } }, (rs) => {
          rs.resume();
          rs.on('end', () => resolve(rs));
        });
        rq.on('error', reject);
      });
    const partRes = await rawReq('/partial', 'br, gzip');
    assert.equal(partRes.statusCode, 206);
    assert.equal(partRes.headers['content-encoding'], undefined);
    const qzRes = await rawReq('/qzero', 'br;q=0, gzip');
    assert.equal(qzRes.headers['content-encoding'], 'gzip');
  } finally {
    srv2.close();
  }
});

test('Smart TV (Tizen/webOS file://) Origin: null + Private Network Access CORS across /api/*, /api/proxy, and /stremio/*', async () => {
  const routes = [
    '/api/health',
    `/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`,
    '/stremio/manifest.json'
  ];

  // 1. OPTIONS preflight with Origin: null + Access-Control-Request-Private-Network: true
  for (const route of routes) {
    const preflight = await fetch(`${base()}${route}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'Authorization, Range, X-Requested-With, X-Custom-TV',
        'access-control-request-private-network': 'true'
      }
    });
    assert.equal(preflight.status, 204, `OPTIONS ${route} must return 204`);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*', `OPTIONS ${route} ACAO`);
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true', `OPTIONS ${route} PNA`);

    const allowMethods = (preflight.headers.get('access-control-allow-methods') ?? '').toUpperCase();
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      assert.ok(allowMethods.includes(m), `OPTIONS ${route} missing method ${m} in ${allowMethods}`);
    }

    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    for (const h of ['content-type', 'authorization', 'range', 'x-requested-with', 'x-easyplay-pin', 'x-custom-tv']) {
      assert.ok(allowHeaders.includes(h), `OPTIONS ${route} missing allow-header ${h} in ${allowHeaders}`);
    }

    const exposeHeaders = (preflight.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'content-type']) {
      assert.ok(exposeHeaders.includes(h), `OPTIONS ${route} missing expose-header ${h} in ${exposeHeaders}`);
    }
  }

  // 2. GET with Origin: null and Origin: file:// across /api/health, /api/proxy, and /stremio/manifest.json
  for (const origin of ['null', 'file://']) {
    const healthRes = await fetch(`${base()}/api/health`, { headers: { origin } });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');
    const healthJson = (await healthRes.json()) as { ok: boolean; port: number };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.port, handle.port, '/api/health reports actual bound listening port');

    // H1 SSRF defense: opaque/file:// origins MUST NOT gain loopback proxy privileges to 127.0.0.1
    const proxyBlockedRes = await fetch(
      `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`,
      { headers: { origin, range: 'bytes=0-15' } }
    );
    assert.equal(proxyBlockedRes.status, 403);
    assert.equal(proxyBlockedRes.headers.get('access-control-allow-origin'), '*');

    const manifestRes = await fetch(`${base()}/stremio/manifest.json`, { headers: { origin } });
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get('access-control-allow-origin'), '*');
    const manExpose = (manifestRes.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    assert.ok(manExpose.includes('content-type'), `/stremio/manifest.json expose headers: ${manExpose}`);
    const manJson = (await manifestRes.json()) as { id: string };
    assert.equal(manJson.id, 'org.easyplay.addon');
  }

  // Direct loopback Range + HEAD /api/proxy still returns 206/200 with CORS/expose headers
  const directProxyRes = await fetch(
    `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`,
    { headers: { range: 'bytes=0-15' } }
  );
  assert.equal(directProxyRes.status, 206);
  assert.equal(directProxyRes.headers.get('access-control-allow-origin'), '*');
  const proxyExpose = (directProxyRes.headers.get('access-control-expose-headers') ?? '').toLowerCase();
  for (const h of ['content-length', 'content-range', 'accept-ranges', 'content-type']) {
    assert.ok(proxyExpose.includes(h), `GET /api/proxy missing expose-header ${h} in ${proxyExpose}`);
  }
  assert.equal((await directProxyRes.arrayBuffer()).byteLength, 16);

  // 3. HEAD /api/proxy returns headers cleanly with empty body and CORS/expose headers
  const headRes = await fetch(
    `${base()}/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${fixturePort}/file.bin`)}`,
    { method: 'HEAD' }
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(headRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(headRes.headers.get('content-length'), '1024');
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // 4. Malformed Stremio stream ID percent-encoding degrades cleanly to empty streams (no 500)
  const badStremio = await fetch(`${base()}/stremio/stream/movie/%ZZbad.json`, { headers: { origin: 'null' } });
  assert.equal(badStremio.status, 200);
  assert.equal(badStremio.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await badStremio.json(), { streams: [] });
});

test('LAN IPv4 detection filters Docker/virtual/loopback/link-local and prefers physical LAN, and DNS defaults ipv4first', async () => {
  const dns = await import('node:dns');
  const { selectLanAddresses } = await import('../src/util.js');
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');

  const mk = (address: string, internal = false) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  });
  const ips = selectLanAddresses({
    lo: [mk('127.0.0.1', true)],
    docker0: [mk('172.17.0.1')],
    'br-a1b2c3d4': [mk('172.18.0.1')],
    veth99aa: [mk('10.244.0.5')],
    'vEthernet (WSL)': [mk('172.24.16.1')],
    utun3: [mk('100.64.12.34')],
    eth1: [mk('169.254.10.20')],
    eth2: [mk('172.17.0.9')],
    en1: [mk('172.20.1.5')],
    eth0: [mk('10.0.0.15')],
    wlan0: [mk('192.168.1.42')]
  });
  assert.deepEqual(ips, ['192.168.1.42', '10.0.0.15', '172.20.1.5']);

  const withOverride = selectLanAddresses({ docker0: [mk('172.17.0.1')], wlan0: [mk('192.168.1.42')] }, '192.168.1.99');
  assert.deepEqual(withOverride, ['192.168.1.99', '192.168.1.42']);
});

test('PIN middleware never blocks OPTIONS preflight and honors EASYPLAY_PIN env fallback', async () => {
  const { createPinMiddleware } = await import('../src/api.js');
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '7391';
    const health = (await api('GET', '/api/health')).json as { pinRequired?: boolean };
    assert.equal(health.pinRequired, true);
    const okVerify = (await api('POST', '/api/auth/verify', { pin: '7391' })).json as { ok: boolean };
    assert.equal(okVerify.ok, true);

    const mw = createPinMiddleware(() => '7391');
    let nextCalled = false;
    let status = 200;
    mw(
      {
        method: 'OPTIONS',
        path: '/api/settings',
        socket: { remoteAddress: '192.168.1.88' },
        query: {},
        header: () => undefined
      } as never,
      {
        status: (c: number) => {
          status = c;
          return { json: () => undefined };
        }
      } as never,
      () => {
        nextCalled = true;
      }
    );
    assert.equal(status, 200);
    assert.equal(nextCalled, true);
  } finally {
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }
});

test('GET /api/discover stays open with PIN enabled and returns full Smart TV CORS/PNA + capabilities', async () => {
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '8426';
    const res = await fetch(`${base()}/api/discover`, {
      headers: {
        origin: 'null',
        'x-forwarded-for': '192.168.1.77',
        'access-control-request-private-network': 'true'
      }
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-private-network'), 'true');

    const body = (await res.json()) as {
      app: string;
      version: string;
      platform: string;
      hostname: string;
      port: number;
      urls: string[];
      stremioUrl: string | null;
      pinRequired: boolean;
      capabilities: {
        siteEngine: boolean;
        stremio: boolean;
        sync: boolean;
        cast: boolean;
        downloads: boolean;
      };
    };
    assert.equal(body.app, 'easyPLAY');
    assert.ok(typeof body.version === 'string' && body.version.length > 0);
    assert.equal(body.platform, process.platform);
    assert.equal(body.hostname, os.hostname());
    assert.equal(body.port, handle.port);
    assert.ok(Array.isArray(body.urls));
    assert.equal(body.stremioUrl, body.urls[0] ? `${body.urls[0]}/stremio/manifest.json` : null);
    assert.equal(body.pinRequired, true);
    assert.equal(typeof body.capabilities.siteEngine, 'boolean');
    assert.deepEqual(
      {
        stremio: body.capabilities.stremio,
        sync: body.capabilities.sync,
        cast: body.capabilities.cast,
        downloads: body.capabilities.downloads
      },
      { stremio: true, sync: true, cast: true, downloads: true }
    );
  } finally {
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }
});

test('TV Quick-Pair flow: start -> GET /pair (XSS-safe) -> PIN-gated complete -> one-shot PIN status + expiry/cap', async () => {
  const { PAIR_ALPHABET, PairStore } = await import('../src/pair.js');
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '5913';

    // 1. Unpaired TV starts pairing even when server PIN is enabled and request is non-loopback
    const startRes = await fetch(`${base()}/api/pair/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'null',
        'x-forwarded-for': '192.168.1.88'
      },
      body: JSON.stringify({ deviceName: 'Living Room Samsung TV', platform: 'tizen' })
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.headers.get('access-control-allow-origin'), '*');
    const started = (await startRes.json()) as {
      code: string;
      expiresAt: number;
      pairUrl: string;
      qrSvg: string;
    };
    assert.equal(started.code.length, 6);
    for (const ch of started.code) {
      assert.ok(PAIR_ALPHABET.includes(ch), `unexpected pair code char: ${ch}`);
      assert.ok(!'0O1I'.includes(ch), `ambiguous pair code char: ${ch}`);
    }
    assert.ok(started.expiresAt > Date.now());
    assert.ok(started.pairUrl.endsWith(`/pair?code=${started.code}`));
    assert.ok(started.qrSvg.startsWith('<svg') && started.qrSvg.includes('</svg>'));

    // 2. Status while pending (PIN-exempt for unpaired TV polling)
    const pendingRes = await fetch(`${base()}/api/pair/status/${started.code}`, {
      headers: { origin: 'null', 'x-forwarded-for': '192.168.1.88' }
    });
    assert.equal(pendingRes.status, 200);
    const pending = (await pendingRes.json()) as { status: string; deviceName?: string };
    assert.equal(pending.status, 'pending');
    assert.equal(pending.deviceName, 'Living Room Samsung TV');

    // 3. GET /pair HTML page renders cleanly with zero external CDN deps and XSS escaping
    const htmlRes = await fetch(`${base()}/pair?code=${encodeURIComponent(started.code)}`, {
      headers: { 'x-forwarded-for': '192.168.1.60' }
    });
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(started.code));
    assert.ok(html.includes('Connect TV'));
    assert.ok(!/<script[^>]+src=/i.test(html), '/pair must not load external CDN scripts');
    assert.ok(!/<link[^>]+href=["']https?:/i.test(html), '/pair must not load external CDN stylesheets');

    const xssRes = await fetch(`${base()}/pair?code=${encodeURIComponent('"><script>alert(1)</script>')}`);
    assert.equal(xssRes.status, 200);
    const xssHtml = await xssRes.text();
    assert.ok(!xssHtml.includes('<script>alert(1)</script>'), '/pair must escape XSS payloads');

    // 4. Complete rejects missing or wrong PIN with 401
    const noPinRes = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.60' },
      body: JSON.stringify({ serverUrl: 'http://192.168.1.50:8085' })
    });
    assert.equal(noPinRes.status, 401);

    const wrongPinRes = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.60' },
      body: JSON.stringify({ serverUrl: 'http://192.168.1.50:8085', pin: '0000' })
    });
    assert.equal(wrongPinRes.status, 401);

    // 5. Complete succeeds with matching PIN
    const okCompleteRes = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.60' },
      body: JSON.stringify({ serverUrl: 'http://192.168.1.50:8085/', pin: '5913' })
    });
    assert.equal(okCompleteRes.status, 200);
    const completed = (await okCompleteRes.json()) as { ok: boolean; status: string };
    assert.equal(completed.ok, true);
    assert.equal(completed.status, 'paired');

    // 6. First status read delivers serverUrl + pin, second read auto-clears sensitive pin
    const firstRead = (await (await fetch(`${base()}/api/pair/status/${started.code}`)).json()) as {
      status: string;
      serverUrl?: string;
      pin?: string;
      deviceName?: string;
    };
    assert.equal(firstRead.status, 'paired');
    assert.equal(firstRead.serverUrl, 'http://192.168.1.50:8085');
    assert.equal(firstRead.pin, '5913');
    assert.equal(firstRead.deviceName, 'Living Room Samsung TV');

    const secondRead = (await (await fetch(`${base()}/api/pair/status/${started.code}`)).json()) as {
      status: string;
      serverUrl?: string;
      pin?: string;
    };
    assert.equal(secondRead.status, 'paired');
    assert.equal(secondRead.serverUrl, 'http://192.168.1.50:8085');
    assert.equal(secondRead.pin, undefined, 'sensitive PIN must be auto-cleared after one read');

    // 7. Unknown / invalid codes report expired
    const badStatus = (await (await fetch(`${base()}/api/pair/status/ZZZZZZ`)).json()) as { status: string };
    assert.equal(badStatus.status, 'expired');
    const badComplete = await fetch(`${base()}/api/pair/complete/ZZZZZZ`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '5913' })
    });
    assert.equal(badComplete.status, 404);

    // 8. PairStore enforces 5-min TTL, 30s post-pair grace expiry, and bounded max 100 sessions
    let fakeNow = 1_000_000;
    const store = new PairStore({ ttlMs: 300_000, graceMs: 30_000, maxSessions: 100, now: () => fakeNow });
    const s1 = store.start({ deviceName: 'TV 1' });
    fakeNow += 300_001;
    assert.equal(store.readStatus(s1.code).status, 'expired');

    const s2 = store.start({ deviceName: 'TV 2' });
    store.complete(s2.code, { serverUrl: 'http://192.168.1.50:8085', pin: '5913' });
    fakeNow += 30_001;
    assert.equal(store.readStatus(s2.code).status, 'expired');

    let firstCapCode = '';
    for (let i = 0; i < 120; i++) {
      const s = store.start({ deviceName: `TV-${i}` });
      if (i === 0) firstCapCode = s.code;
    }
    assert.equal(store.size(), 100);
    assert.equal(store.readStatus(firstCapCode).status, 'expired');
  } finally {
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }
});

test('Cross-device state sync: GET /api/sync/snapshot and POST /api/sync/merge (LWW + union dedupe + WS broadcast)', async () => {
  const { WebSocket } = await import('ws');

  // Seed initial server state directly via stores so timestamps are deterministic
  const tOld = '2026-01-01T10:00:00.000Z';
  const tMid = '2026-01-02T10:00:00.000Z';
  const tNew = '2026-01-03T10:00:00.000Z';

  handle.ctx.resume.set({
    'sync:keep-server': {
      key: 'sync:keep-server',
      url: 'https://cdn.example/keep.m3u8',
      title: 'Server Newer',
      position: 500,
      duration: 1000,
      updatedAt: tNew
    },
    'sync:take-client': {
      key: 'sync:take-client',
      url: 'https://cdn.example/client.m3u8',
      title: 'Server Older',
      position: 120,
      duration: 1000,
      updatedAt: tOld
    },
    'sync:tie-higher': {
      key: 'sync:tie-higher',
      url: 'https://cdn.example/tie.m3u8',
      title: 'Same Time',
      position: 200,
      duration: 1000,
      updatedAt: tMid
    },
    'sync:tie-lower': {
      key: 'sync:tie-lower',
      url: 'https://cdn.example/tie2.m3u8',
      title: 'Same Time Keep',
      position: 600,
      duration: 1000,
      updatedAt: tMid
    }
  });
  handle.ctx.favorites.set([
    { key: 'fav:server-only', url: 'https://cdn.example/s1', title: 'Server Only', kind: 'stream', addedAt: tOld },
    { key: 'fav:update-me', url: 'https://cdn.example/u1', title: 'Old Fav Title', kind: 'stream', addedAt: tOld }
  ]);
  handle.ctx.mylist!.set([
    { key: 'tt0000001', id: 'tt0000001', type: 'movie', name: 'Server Movie', addedAt: tNew },
    { key: 'tt0000002', id: 'tt0000002', type: 'series', name: 'Old Series', addedAt: tOld }
  ]);
  handle.ctx.playlists.set([
    {
      id: 'pl-existing',
      name: 'My Custom IPTV Name',
      kind: 'm3u',
      url: 'https://iptv.example.com/list.m3u',
      enabled: true,
      updatedAt: tOld
    }
  ]);
  handle.ctx.sources.set([
    {
      id: 'src-existing',
      name: 'My Custom Site Name',
      url: 'https://movies.example.com/catalog/',
      category: 'movies',
      enabled: false,
      addedAt: tOld
    }
  ]);

  // 1. Export snapshot
  const snapRes = await api('GET', '/api/sync/snapshot');
  assert.equal(snapRes.status, 200);
  const snap = snapRes.json as {
    exportedAt: number;
    version: number;
    resume: Record<string, { position: number; updatedAt: string }>;
    favorites: Array<{ key: string; title: string }>;
    myList: Array<{ key: string; name: string }>;
    playlists: Array<{ id: string; name: string; url?: string }>;
    sites: Array<{ id: string; name: string; url: string; enabled: boolean }>;
  };
  assert.equal(snap.version, 1);
  assert.equal(typeof snap.exportedAt, 'number');
  assert.equal(Object.keys(snap.resume).length, 4);
  assert.equal(snap.favorites.length, 2);
  assert.equal(snap.myList.length, 2);
  assert.equal(snap.playlists.length, 1);
  assert.equal(snap.sites.length, 1);

  // Listen for WS sync event
  const wsEvents: Array<{ type: string; data: unknown }> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    try {
      wsEvents.push(JSON.parse(String(raw)) as { type: string; data: unknown });
    } catch {
      /* ignore */
    }
  });

  try {
    // 2. Merge client snapshot
    const incoming = {
      exportedAt: Date.now(),
      version: 1,
      resume: {
        'sync:keep-server': {
          key: 'sync:keep-server',
          url: 'https://cdn.example/keep.m3u8',
          title: 'Client Stale',
          position: 900,
          duration: 1000,
          updatedAt: tOld
        },
        'sync:take-client': {
          key: 'sync:take-client',
          url: 'https://cdn.example/client.m3u8',
          title: 'Client Newer',
          position: 450,
          duration: 1000,
          updatedAt: tNew
        },
        'sync:tie-higher': {
          key: 'sync:tie-higher',
          url: 'https://cdn.example/tie.m3u8',
          title: 'Same Time Further',
          position: 750,
          duration: 1000,
          updatedAt: tMid
        },
        'sync:tie-lower': {
          key: 'sync:tie-lower',
          url: 'https://cdn.example/tie2.m3u8',
          title: 'Same Time Behind',
          position: 100,
          duration: 1000,
          updatedAt: tMid
        },
        'sync:new-client': {
          key: 'sync:new-client',
          url: 'https://cdn.example/new.m3u8',
          title: 'Brand New',
          position: 80,
          duration: 500,
          updatedAt: tMid
        }
      },
      favorites: [
        { key: 'fav:update-me', url: 'https://cdn.example/u1', title: 'Newer Fav Title', kind: 'stream', addedAt: tNew },
        { key: 'fav:client-new', url: 'https://cdn.example/c1', title: 'Client Fav', kind: 'channel', addedAt: tMid }
      ],
      myList: [
        { key: 'tt0000001', id: 'tt0000001', type: 'movie', name: 'Older Duplicate', addedAt: tOld },
        { key: 'tt0000002', id: 'tt0000002', type: 'series', name: 'Updated Series', addedAt: tNew },
        { key: 'tt0000003', id: 'tt0000003', type: 'movie', name: 'Client Added', addedAt: tMid }
      ],
      playlists: [
        // Same URL differing only in case/trailing slash -> must NOT overwrite existing user customization
        { id: 'pl-dup', name: 'Overwritten Name', kind: 'm3u', url: 'HTTPS://IPTV.EXAMPLE.COM/list.m3u/', enabled: false },
        { id: 'pl-new', name: 'New Sports M3U', kind: 'm3u', url: 'https://iptv.example.com/sports.m3u', enabled: true }
      ],
      sites: [
        // Same URL differing only in case/default port/trailing slash -> must NOT overwrite existing customization
        { id: 'src-dup', name: 'Overwritten Site', url: 'https://MOVIES.EXAMPLE.COM:443/catalog', category: 'other', enabled: true },
        { id: 'src-new', name: 'Client Site', url: 'https://anime.example.com/feed', category: 'anime', enabled: true }
      ]
    };

    const mergeRes = await api('POST', '/api/sync/merge', incoming);
    assert.equal(mergeRes.status, 200);
    const out = mergeRes.json as {
      ok: boolean;
      merged: { resume: number; favorites: number; myList: number; playlists: number; sites: number };
      snapshot: typeof snap;
    };
    assert.equal(out.ok, true);
    assert.deepEqual(out.merged, { resume: 3, favorites: 2, myList: 2, playlists: 1, sites: 1 });

    // Verify resume LWW + tie-break + union
    assert.equal(out.snapshot.resume['sync:keep-server'].position, 500);
    assert.equal(out.snapshot.resume['sync:take-client'].position, 450);
    assert.equal(out.snapshot.resume['sync:tie-higher'].position, 750);
    assert.equal(out.snapshot.resume['sync:tie-lower'].position, 600);
    assert.equal(out.snapshot.resume['sync:new-client'].position, 80);

    // Verify favorites & myList dedupe + non-destructive union
    assert.equal(out.snapshot.favorites.length, 3);
    assert.equal(out.snapshot.favorites.find((f) => f.key === 'fav:update-me')?.title, 'Newer Fav Title');
    assert.ok(out.snapshot.favorites.some((f) => f.key === 'fav:server-only'));
    assert.equal(out.snapshot.myList.length, 3);
    assert.equal(out.snapshot.myList.find((m) => m.key === 'tt0000001')?.name, 'Server Movie');
    assert.equal(out.snapshot.myList.find((m) => m.key === 'tt0000002')?.name, 'Updated Series');

    // Verify playlists & sites dedupe by normalized URL without overwriting existing user customizations
    assert.equal(out.snapshot.playlists.length, 2);
    assert.equal(out.snapshot.playlists.find((p) => p.id === 'pl-existing')?.name, 'My Custom IPTV Name');
    assert.ok(out.snapshot.playlists.some((p) => p.url === 'https://iptv.example.com/sports.m3u'));
    assert.equal(out.snapshot.sites.length, 2);
    const existingSite = out.snapshot.sites.find((s) => s.id === 'src-existing');
    assert.equal(existingSite?.name, 'My Custom Site Name');
    assert.equal(existingSite?.enabled, false);
    assert.ok(out.snapshot.sites.some((s) => s.url === 'https://anime.example.com/feed'));

    // 3. Re-posting same snapshot is idempotent (0 changes)
    const secondMerge = (await api('POST', '/api/sync/merge', incoming)).json as {
      ok: boolean;
      merged: { resume: number; favorites: number; myList: number; playlists: number; sites: number };
    };
    assert.equal(secondMerge.ok, true);
    assert.deepEqual(secondMerge.merged, { resume: 0, favorites: 0, myList: 0, playlists: 0, sites: 0 });

    // 4. Connected WebSocket received sync broadcast
    for (let i = 0; i < 60 && !wsEvents.some((e) => e.type === 'sync'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(wsEvents.some((e) => e.type === 'sync'), 'expected WS broadcast with type="sync"');
  } finally {
    ws.close();
  }
});

test('mDNS wire packet encoding (buildMdnsResponse) for _easyplay._tcp.local PTR/SRV/TXT/A + query matching + loopback disable', async () => {
  const {
    DNS_TYPE,
    META_SERVICE_TYPE,
    SERVICE_TYPE,
    buildMdnsQuery,
    buildMdnsResponse,
    parseDnsPacket,
    shouldRespondToQuery,
    startMdnsAdvertiser
  } = await import('../src/mdns.js');

  const pkt = buildMdnsResponse({
    ip: '192.168.1.42',
    port: 8085,
    instanceName: 'Easy Play (LivingRoom)',
    hostname: 'easyplay.local',
    version: '2.5.0',
    pinRequired: true
  });
  const parsed = parseDnsPacket(pkt);
  assert.equal(parsed.isResponse, true);
  assert.equal(parsed.flags, 0x8400);
  assert.equal(parsed.questions.length, 0);
  assert.equal(parsed.answers.length, 5);

  const metaPtr = parsed.answers.find((r) => r.name === META_SERVICE_TYPE && r.type === DNS_TYPE.PTR);
  assert.ok(metaPtr);
  assert.equal(metaPtr.target, SERVICE_TYPE);
  assert.equal(metaPtr.cacheFlush, false);

  const svcPtr = parsed.answers.find((r) => r.name === SERVICE_TYPE && r.type === DNS_TYPE.PTR);
  assert.ok(svcPtr);
  assert.equal(svcPtr.target, 'Easy Play (LivingRoom)._easyplay._tcp.local');
  assert.equal(svcPtr.cacheFlush, false);

  const srv = parsed.answers.find((r) => r.type === DNS_TYPE.SRV);
  assert.ok(srv);
  assert.equal(srv.name, 'Easy Play (LivingRoom)._easyplay._tcp.local');
  assert.equal(srv.priority, 0);
  assert.equal(srv.weight, 0);
  assert.equal(srv.port, 8085);
  assert.equal(srv.target, 'easyplay.local');
  assert.equal(srv.cacheFlush, true);

  const txt = parsed.answers.find((r) => r.type === DNS_TYPE.TXT);
  assert.ok(txt && txt.txt);
  assert.ok(txt.txt.includes('app=easyPLAY'));
  assert.ok(txt.txt.includes('version=2.5.0'));
  assert.ok(txt.txt.includes('discover=/api/discover'));
  assert.ok(txt.txt.includes('stremio=/stremio/manifest.json'));
  assert.ok(txt.txt.includes('pin=1'));
  assert.equal(txt.cacheFlush, true);

  const aRec = parsed.answers.find((r) => r.type === DNS_TYPE.A);
  assert.ok(aRec);
  assert.equal(aRec.name, 'easyplay.local');
  assert.equal(aRec.address, '192.168.1.42');
  assert.equal(aRec.cacheFlush, true);

  // Goodbye packet uses TTL 0
  const goodbye = parseDnsPacket(buildMdnsResponse({ ip: '192.168.1.42', port: 8085, ttl: 0 }));
  assert.ok(goodbye.answers.every((r) => r.ttl === 0));

  // Query matching
  const target = { instanceFullName: 'Easy Play (LivingRoom)._easyplay._tcp.local', hostname: 'easyplay.local' };
  const qSvc = parseDnsPacket(buildMdnsQuery(SERVICE_TYPE, DNS_TYPE.PTR, true));
  assert.deepEqual(shouldRespondToQuery(qSvc, target), { match: true, unicast: true });

  const qHost = parseDnsPacket(buildMdnsQuery('EASYPLAY.LOCAL', DNS_TYPE.A, false));
  assert.deepEqual(shouldRespondToQuery(qHost, target), { match: true, unicast: false });

  const qOther = parseDnsPacket(buildMdnsQuery('_airplay._tcp.local', DNS_TYPE.PTR));
  assert.deepEqual(shouldRespondToQuery(qOther, target), { match: false, unicast: false });

  // Responses are never answered
  assert.deepEqual(shouldRespondToQuery(parsed, target), { match: false, unicast: false });

  // Automatically disabled on loopback and EASYPLAY_NO_MDNS=1 (never binds UDP 5353)
  const loopbackMdns = startMdnsAdvertiser({ host: '127.0.0.1', port: 8085 });
  assert.equal(loopbackMdns.active, false);
  await loopbackMdns.close();

  const envDisabledMdns = startMdnsAdvertiser({
    host: '0.0.0.0',
    port: 8085,
    env: { EASYPLAY_NO_MDNS: '1' }
  });
  assert.equal(envDisabledMdns.active, false);
  await envDisabledMdns.close();
});

test('Ponytail regressions: /API/* PIN normalization, loopback cross-origin/proxy guard, DELETE favorites & playlists', async () => {
  const { getAccessPin, isDirectLoopbackRequest } = await import('../src/api.js');
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '6142';

    // Uppercase /API/* cannot bypass PIN middleware
    const upperBlocked = await fetch(`${base()}/API/settings`, {
      headers: { 'x-forwarded-for': '192.168.1.90' }
    });
    assert.equal(upperBlocked.status, 401);

    // Loopback cross-site web origin or X-Real-IP/Forwarded cannot bypass PIN
    const crossOriginBlocked = await fetch(`${base()}/api/settings`, {
      headers: { origin: 'https://evil.example' }
    });
    assert.equal(crossOriginBlocked.status, 401);

    const xRealIpBlocked = await fetch(`${base()}/api/settings`, {
      headers: { 'x-real-ip': '198.51.100.7' }
    });
    assert.equal(xRealIpBlocked.status, 401);

    assert.equal(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'sec-fetch-site': 'cross-site' }
      }),
      false
    );
    // H1: Opaque Origin: null / file:// MUST NOT be granted direct loopback privileges (sandboxed iframe bypass defense)
    assert.equal(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { origin: 'null' }
      }),
      false
    );
    assert.equal(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { origin: 'file://' }
      }),
      false
    );

    // Whitespace-only saved accessPin falls back to EASYPLAY_PIN
    handle.ctx.settings.update((s) => {
      s.accessPin = '   ';
    });
    assert.equal(getAccessPin(handle.ctx.settings), '6142');
    handle.ctx.settings.update((s) => {
      delete s.accessPin;
    });
  } finally {
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }

  // DELETE /api/favorites/:key actually removes the favorite
  const favKey = 'reg-fav-delete-test';
  const addFav = await api('POST', '/api/favorites', {
    key: favKey,
    url: 'https://example.com/del.m3u8',
    title: 'Delete Me Fav',
    kind: 'stream'
  });
  assert.equal(addFav.status, 201);
  assert.ok(((await api('GET', '/api/favorites')).json as Array<{ key: string }>).some((f) => f.key === favKey));
  const delFav = await api('DELETE', `/api/favorites/${encodeURIComponent(favKey)}`);
  assert.equal(delFav.status, 204);
  assert.ok(!((await api('GET', '/api/favorites')).json as Array<{ key: string }>).some((f) => f.key === favKey));

  // DELETE /api/iptv/playlists/:id actually removes the playlist
  const addPl = await api('POST', '/api/iptv/playlists', {
    name: 'Delete Me Playlist',
    kind: 'stream',
    url: `http://127.0.0.1:${fixturePort}/hls/delete-me.m3u8`
  });
  assert.equal(addPl.status, 201);
  const plId = (addPl.json as { id: string }).id;
  assert.ok(((await api('GET', '/api/iptv/playlists')).json as Array<{ id: string }>).some((p) => p.id === plId));
  const delPl = await api('DELETE', `/api/iptv/playlists/${encodeURIComponent(plId)}`);
  assert.equal(delPl.status, 204);
  assert.ok(!((await api('GET', '/api/iptv/playlists')).json as Array<{ id: string }>).some((p) => p.id === plId));
});

test('Ponytail regressions: /pair?peek=1 preserves one-shot PIN, Stremio XSS escaping, sports regex, sync safety & zlib limits', async () => {
  const prevPin = process.env.EASYPLAY_PIN;
  try {
    process.env.EASYPLAY_PIN = '5913';

    // 1. /pair uses ?peek=1 so reloading /pair never burns the one-shot PIN before the TV polls
    const pairHtml = await (await fetch(`${base()}/pair?code=ABC234`)).text();
    assert.ok(pairHtml.includes('?peek=1'));

    const started = (
      await (
        await fetch(`${base()}/api/pair/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceName: 'Peek Test TV' })
        })
      ).json()
    ) as { code: string };

    // Reject non-http(s) serverUrl
    const badUrl = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'javascript:alert(1)', pin: '5913' })
    });
    assert.equal(badUrl.status, 400);

    const okComplete = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'http://192.168.1.50:8085', pin: '5913' })
    });
    assert.equal(okComplete.status, 200);

    // Second complete on already-paired session returns 409
    const dupComplete = await fetch(`${base()}/api/pair/complete/${started.code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'http://192.168.1.99:8085', pin: '5913' })
    });
    assert.equal(dupComplete.status, 409);

    // Peek does NOT expose or consume PIN
    const peeked = (await (await fetch(`${base()}/api/pair/status/${started.code}?peek=1`)).json()) as {
      status: string;
      pin?: string;
    };
    assert.equal(peeked.status, 'paired');
    assert.equal(peeked.pin, undefined);

    // Real TV poll still receives one-shot PIN
    const claimed = (await (await fetch(`${base()}/api/pair/status/${started.code}`)).json()) as {
      status: string;
      pin?: string;
    };
    assert.equal(claimed.status, 'paired');
    assert.equal(claimed.pin, '5913');
  } finally {
    if (prevPin === undefined) delete process.env.EASYPLAY_PIN;
    else process.env.EASYPLAY_PIN = prevPin;
  }

  // 2. Stremio /configure escapes XSS in :config and origin
  const xssCfg = encodeURIComponent('</script><svg onload=alert(1)>');
  const cfgRes = await fetch(`${base()}/stremio/${xssCfg}/configure`, {
    headers: { 'x-forwarded-host': 'evil.example"><script>alert(1)</script>' }
  });
  assert.equal(cfgRes.status, 200);
  const cfgHtml = await cfgRes.text();
  assert.ok(!cfgHtml.includes('</script><svg'), 'Stremio safeCfg must escape < and >');
  assert.ok(!cfgHtml.includes('"><script>alert(1)</script>'), 'Stremio safeOrigin must HTML-escape quotes and angle brackets');

  // 3. readSportsChannels survives regex metacharacters without 500
  const sp1 = await api('GET', '/api/sports/channels?country=%5B');
  assert.equal(sp1.status, 200);
  const sp2 = await api('GET', '/api/sports/channels?country=(a%2B)%2B$');
  assert.equal(sp2.status, 200);

  // 4. sync.ts rejects prototype keys and handles out-of-range timestamps without throwing 500
  const syncRes = await api('POST', '/api/sync/merge', {
    resume: [
      { key: '__proto__', url: 'https://evil.example/p.m3u8', title: 'Proto', position: 10, duration: 100, updatedAt: 1e20 },
      { key: 'constructor', url: 'https://evil.example/c.m3u8', title: 'Ctor', position: 10, duration: 100 },
      { key: 'sync:safe-date', url: 'https://cdn.example/safe.m3u8', title: 'Safe', position: 15, duration: 100, updatedAt: 1e20 }
    ]
  });
  assert.equal(syncRes.status, 200);
  const snapResume = (syncRes.json as { snapshot: { resume: Record<string, { updatedAt: string }> } }).snapshot.resume;
  assert.equal(Object.prototype.hasOwnProperty.call(snapResume, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snapResume, 'constructor'), false);
  assert.ok(Date.parse(snapResume['sync:safe-date'].updatedAt) <= Date.now() + 25 * 3600 * 1000);

  // 5. JsonStore clones initial value and preserves corrupt file as .corrupt-*
  const { JsonStore } = await import('../src/storage.js');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-store-reg-'));
  try {
    const sharedDefault = { nested: { flag: false } };
    const s1 = new JsonStore(storeDir, 'clone-test', sharedDefault);
    s1.update((d) => {
      d.nested.flag = true;
    });
    assert.equal(sharedDefault.nested.flag, false, 'JsonStore must clone initial defaults');

    fs.writeFileSync(path.join(storeDir, 'corrupt-test.json'), '{not valid json');
    const s2 = new JsonStore(storeDir, 'corrupt-test', { ok: true });
    assert.deepEqual(s2.get(), { ok: true });
    const files = fs.readdirSync(storeDir);
    assert.ok(files.some((f) => f.startsWith('corrupt-test.json.corrupt-')), `expected .corrupt backup in ${files.join(', ')}`);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }

  // 6. unpng rejects oversized IHDR dimensions before inflateSync, and zip rejects >4MB deflated bombs
  const { unpackPngTs, UNPNG_MAX_BYTES } = await import('../src/unpng.js');
  const { firstSubtitleEntry, ZIP_MAX_ENTRY_BYTES } = await import('../src/zip.js');
  const zlib = await import('node:zlib');

  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mkChunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(100_000, 0);
  ihdr.writeUInt32BE(100_000, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA -> 100k * (400k + 1) >> UNPNG_MAX_BYTES
  const hugePng = Buffer.concat([pngSig, mkChunk('IHDR', ihdr), mkChunk('IDAT', zlib.deflateSync(Buffer.alloc(16))), mkChunk('IEND', Buffer.alloc(0))]);
  assert.ok(UNPNG_MAX_BYTES > 0);
  assert.equal(unpackPngTs(hugePng), null);

  // Build a zip with a >4MB bomb .srt and a tiny valid .vtt -> firstSubtitleEntry picks .vtt without blowing up,
  // and a bomb-only zip returns null safely.
  const mkRawZip = (files: Array<{ name: string; raw: Buffer; uncompLen?: number }>): Buffer => {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const f of files) {
      const name = Buffer.from(f.name, 'utf8');
      const comp = zlib.deflateRawSync(f.raw);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(comp.length, 18);
      local.writeUInt32LE(f.uncompLen ?? f.raw.length, 22);
      local.writeUInt16LE(name.length, 26);
      locals.push(local, name, comp);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(comp.length, 20);
      central.writeUInt32LE(f.uncompLen ?? f.raw.length, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(offset, 42);
      centrals.push(central, name);
      offset += local.length + name.length + comp.length;
    }
    const cBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cBuf, eocd]);
  };
  const bombBuf = Buffer.alloc(ZIP_MAX_ENTRY_BYTES + 65_536, 0x41);
  // Lie about uncompLen (claim 10 bytes) so maxOutputLength in inflateRawSync is exercised!
  const bombOnlyZip = mkRawZip([{ name: 'bomb.srt', raw: bombBuf, uncompLen: 10 }]);
  assert.equal(firstSubtitleEntry(bombOnlyZip), null);

  const mixedZip = mkRawZip([
    { name: 'bomb.srt', raw: bombBuf, uncompLen: 10 },
    { name: 'good.vtt', raw: Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSafe\n') }
  ]);
  const picked = firstSubtitleEntry(mixedZip);
  assert.ok(picked);
  assert.equal(picked.name, 'good.vtt');
  assert.match(picked.data.toString('utf8'), /Safe/);
});

test('v2.5.2 universal import-bundle handles stremio://, Stremio stream/AIOMetadata manifests, M3U, and multi-addon bundles', async () => {
  const { normalizeStreamAddonUrl } = await import('../src/streamaddon.js');
  assert.equal(normalizeStreamAddonUrl('stremio://addon.example.com/cfg/manifest.json'), 'https://addon.example.com/cfg');
  assert.equal(normalizeStreamAddonUrl('https://addon.example.com/manifest.json/'), 'https://addon.example.com/manifest.json'.replace(/\/manifest\.json$/, ''));

  const mock = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/stream-addon/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'org.test.nuvio', name: 'Nuvio HTTP Test', version: '1.0.0', resources: ['stream'], types: ['movie', 'series'] }));
      return;
    }
    if (u === '/aio/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'org.test.aio', name: 'AIOMetadata Test', version: '1.0.0', resources: ['catalog', 'meta'], types: ['movie', 'series'], catalogs: [{ type: 'movie', id: 'custom.picks', name: 'Top Picks' }] }));
      return;
    }
    if (u === '/list.m3u') {
      res.setHeader('content-type', 'audio/x-mpegurl');
      res.end('#EXTM3U\n#EXTINF:-1 group-title="News",Bundle News\nhttp://stream.example/news.m3u8\n');
      return;
    }
    if (u === '/bundle.json') {
      const base = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        streamAddons: [`${base}/stream-addon/manifest.json`],
        aioUrl: `${base}/aio/manifest.json`,
        subtitleAddon: `${base}/subs/manifest.json`,
        playlists: [{ name: 'Bundle IPTV', url: `${base}/list.m3u` }]
      }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const mport = (mock.address() as { port: number }).port;
  const mbase = `http://127.0.0.1:${mport}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-bundle-'));
  const srv = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmp });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Direct Stremio/Nuvio stream manifest import
    const r1 = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mbase}/stream-addon/manifest.json` })
    });
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as { ok: boolean; summary: string; added: { streamAddons: number } };
    assert.equal(j1.ok, true);
    assert.equal(j1.added.streamAddons, 1);
    assert.match(j1.summary, /Nuvio HTTP Test/);

    // 2. Multi-addon JSON bundle import (dedupes stream addon, adds AIOMetadata, subtitleAddon & IPTV playlist)
    const r2 = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mbase}/bundle.json` })
    });
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as { ok: boolean; added: { streamAddons: number; aio: boolean; subtitleAddon: boolean; playlists: number } };
    assert.equal(j2.ok, true);
    assert.equal(j2.added.streamAddons, 0); // already added in step 1
    assert.equal(j2.added.aio, true);
    assert.equal(j2.added.subtitleAddon, true);
    assert.equal(j2.added.playlists, 1);

    const st = srv.ctx.settings.get();
    assert.deepEqual(st.streamAddons, [`${mbase}/stream-addon`]);
    assert.equal(st.aioUrl, `${mbase}/aio`);
    assert.equal(st.subtitleAddon, `${mbase}/subs/manifest.json`);
    assert.equal(srv.ctx.playlists.get().length, 1);

    // 3. Reject invalid scheme
    const r3 = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'javascript:alert(1)' })
    });
    assert.equal(r3.status, 400);
  } finally {
    await srv.close();
    await new Promise<void>((r) => mock.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
