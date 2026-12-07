import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEasyPlayServer, type EasyPlayHandle } from '../src/main.js';
import { deriveStreamHeaders, isJunkQualityLabel } from '../src/engine/site.js';

/**
 * The site engine, end to end over the real API: a fixture "streaming site" is
 * browsed by the server-side browser, the engine scripts run in the page, and the
 * manifest it requests is captured and handed to the player.
 *
 * Skipped when no Chromium-family browser is installed.
 */

let handle: EasyPlayHandle;
let fixture: http.Server;
let fixturePort = 0;
let tmpData = '';
let hasBrowser = false;

const SITE_PAGE = `<!doctype html><html><head><title>Fixture Movies</title></head><body>
<h1>Fixture Movies</h1>
<div id="servers">
  <button class="srv active">Server 1</button>
  <button class="srv">Server 2</button>
</div>
<video id="v" width="640" height="360"></video>
<script>
  // a site that starts its player on load: the manifest request is what the
  // engine has to catch, exactly like a real site
  setTimeout(function () {
    fetch('/hls/master.m3u8?token=fixture').catch(function () {});
    // an ad host the engine is expected to block at request level
    fetch('https://doubleclick.net/pagead/x.js').catch(function () {});
    document.title = 'Fixture Movies - Player';
  }, 120);
</script>
</body></html>`;

const SUB_SITE_PAGE = `<!doctype html><html><head><title>Fixture Sub Site</title></head><body>
<h1>Fixture Sub Site</h1>
<details>
  <summary>BigBang</summary>
  <button>BigBang</button>
  <button>Vexon</button>
</details>
<div id="fake-ad" style="position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:99999;background:#111;color:#fff">
  I'm not a robot — Install this browser to continue
  <button>Continue</button>
</div>
<video id="v" width="640" height="360">
  <track kind="subtitles" label="Arabic" srclang="ar" src="/subs/ar.srt" />
</video>
<script>
  setTimeout(function () {
    fetch('/hls/master.m3u8?token=subfixture').catch(function () {});
  }, 120);
</script>
</body></html>`;

const DISGUISED_SITE_PAGE = `<!doctype html><html><head><title>Loaded Site Pickup</title></head><body>
<button id="start" style="position:fixed;left:0;top:0;width:320px;height:120px" onclick="fetch('/disguised/playlist.txt').catch(function(){})">Play Video</button>
<script>document.title = 'Loaded Site Pickup';</script>
</body></html>`;

before(async () => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-engine-'));
  fixture = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/hls/master.m3u8')) {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720\n720/index.m3u8\n');
      return;
    }
    if (url.startsWith('/disguised/playlist.txt')) {
      res.setHeader('content-type', 'text/plain');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n720.m3u8\n');
      return;
    }
    if (url.startsWith('/subs/ar.srt')) {
      res.setHeader('content-type', 'application/x-subrip');
      res.end('1\n00:00:01,000 --> 00:00:02,500\nمرحبا\n');
      return;
    }
    if (url.startsWith('/sub-site.html')) {
      res.setHeader('content-type', 'text/html');
      res.end(SUB_SITE_PAGE);
      return;
    }
    if (url.startsWith('/disguised-site.html')) {
      res.setHeader('content-type', 'text/html');
      res.end(DISGUISED_SITE_PAGE);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(SITE_PAGE);
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  fixturePort = (fixture.address() as { port: number }).port;
  handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmpData });
  const status = (await (await fetch(`${base()}/api/site/status`)).json()) as { available: boolean };
  hasBrowser = status.available;
});

after(async () => {
  await handle.close();
  fixture.close();
  fs.rmSync(tmpData, { recursive: true, force: true });
});

const base = (): string => `http://127.0.0.1:${handle.port}`;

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

test('site engine reports whether a browser is installed', async () => {
  const { status, json } = await api('GET', '/api/site/status');
  assert.equal(status, 200);
  const s = json as { available: boolean; why: string; open: number };
  assert.equal(typeof s.available, 'boolean');
  assert.equal(s.open, 0);
  if (!s.available) console.log(`engine test skipped: ${s.why}`);
});

test('opens a site, runs the engine, captures its stream and serves frames', async (t) => {
  if (!hasBrowser) return t.skip('no Chromium-family browser installed');

  const opened = await api('POST', '/api/site', {
    url: `http://127.0.0.1:${fixturePort}/movie.html`,
    title: 'Fixture Movie',
    autoPlay: true
  });
  assert.equal(opened.status, 201);
  const site = opened.json as { id: string; url: string; step: string };
  assert.ok(site.id.startsWith('site-'));

  // the manifest is requested ~120 ms after load; polling mirrors what a TV does
  let snapshot = site as unknown as {
    id: string;
    step: string;
    streams: Array<{ url: string; type: string; headers?: Record<string, string> }>;
    servers: Array<{ label: string; kind: string }>;
    blocked: number;
  };
  for (let i = 0; i < 40 && !snapshot.streams.length; i++) {
    await new Promise((r) => setTimeout(r, 250));
    snapshot = (await api('GET', `/api/site/${site.id}`)).json as typeof snapshot;
  }

  assert.ok(snapshot.streams.length > 0, 'engine captured the manifest');
  assert.match(snapshot.streams[0].url, /master\.m3u8/);
  assert.equal(snapshot.streams[0].type, 'hls');
  assert.equal(snapshot.step, 'ready');

  const frame = await fetch(`${base()}/api/site/${site.id}/frame`);
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await frame.arrayBuffer());
  assert.ok(bytes.length > 1000, 'a JPEG frame came back');
  assert.equal(bytes[0], 0xff, 'JPEG magic');

  // input reaches the page: the page's own title is set by its script, so ask for it
  const typed = await api('POST', `/api/site/${site.id}/input`, { kind: 'key', key: 'ArrowDown' });
  assert.equal(typed.status, 200);

  await api('DELETE', `/api/site/${site.id}`);
  const gone = await api('GET', `/api/site/${site.id}`);
  assert.equal(gone.status, 404);
});

test('per-site rule turns ad blocking off for one site', async (t) => {
  if (!hasBrowser) return t.skip('no Chromium-family browser installed');

  const open = async (expectBlocked: boolean): Promise<{ id: string; blocked: number; streams: unknown[] }> => {
    const res = await api('POST', '/api/site', {
      url: `http://127.0.0.1:${fixturePort}/movie.html`,
      title: 'Blocking',
      autoPlay: true
    });
    const created = res.json as { id: string };
    let snap = { id: created.id, blocked: 0, streams: [] as unknown[] };
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      snap = (await api('GET', `/api/site/${created.id}`)).json as typeof snap;
      if (snap.streams.length && (!expectBlocked || snap.blocked >= 1)) break;
    }
    if (!expectBlocked && snap.streams.length) {
      await new Promise((r) => setTimeout(r, 250));
      snap = (await api('GET', `/api/site/${created.id}`)).json as typeof snap;
    }
    return snap;
  };

  // blocked by default
  const first = await open(true);
  assert.ok(first.blocked >= 1, `expected the ad request to be blocked, saw ${first.blocked}`);
  await api('DELETE', `/api/site/${first.id}`);

  // exempted: the same request is allowed through
  await api('POST', '/api/site-rules', { host: '127.0.0.1', adblock: false });
  const second = await open(false);
  assert.equal(second.blocked, 0);
  await api('DELETE', `/api/site/${second.id}`);

  // the rule is removed again
  const rules = (await api('POST', '/api/site-rules', { host: '127.0.0.1' })).json as Record<string, unknown>;
  assert.equal(rules['127.0.0.1'], undefined);
});

test('frame.js 2.27.3 finds <track> subtitles and <details> server dropdown', async (t) => {
  if (!hasBrowser) return t.skip('no Chromium-family browser installed');

  const opened = await api('POST', '/api/site', {
    url: `http://127.0.0.1:${fixturePort}/sub-site.html`,
    title: 'Sub Fixture',
    autoPlay: true
  });
  assert.equal(opened.status, 201);
  const created = opened.json as { id: string };

  let snap: {
    streams: unknown[];
    servers: Array<{ label: string; kind: string }>;
    subtitles?: Array<{ url: string; label: string; lang?: string }>;
  } = { streams: [], servers: [], subtitles: [] };

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    snap = (await api('GET', `/api/site/${created.id}`)).json as typeof snap;
    if (snap.streams.length && (snap.subtitles?.length ?? 0) > 0 && snap.servers.length >= 2) break;
  }

  assert.ok(snap.streams.length > 0, 'stream captured');
  assert.ok((snap.subtitles?.length ?? 0) > 0, 'site <track> subtitle captured');
  assert.equal(snap.subtitles![0].lang, 'ar');
  assert.ok(snap.servers.some((s) => s.label === 'BigBang') && snap.servers.some((s) => s.label === 'Vexon'), 'details dropdown servers found');

  await api('DELETE', `/api/site/${created.id}`);
});

test('manual site browse captures disguised text/plain playlist and /api/site/:id/probe responds', async (t) => {
  if (!hasBrowser) return t.skip('no Chromium-family browser installed');

  const opened = await api('POST', '/api/site', {
    url: `http://127.0.0.1:${fixturePort}/disguised-site.html`,
    title: 'Manual Browse',
    autoPlay: false
  });
  assert.equal(opened.status, 201);
  const created = opened.json as { id: string; step: string };
  assert.equal(created.step, 'idle');

  let snap: { step: string; streams: Array<{ url: string; type: string }> } = { step: 'idle', streams: [] };
  for (let i = 0; i < 40; i++) {
    if (i === 0 || (i % 4 === 0 && !snap.streams.length)) {
      await api('POST', `/api/site/${created.id}/input`, { kind: 'pointer', x: 150, y: 60, action: 'click' });
      const probed = await api('POST', `/api/site/${created.id}/probe`, {});
      assert.equal(probed.status, 200);
    }
    await new Promise((r) => setTimeout(r, 250));
    snap = (await api('GET', `/api/site/${created.id}`)).json as typeof snap;
    if (snap.streams.length > 0 && snap.step === 'ready') break;
  }

  assert.ok(snap.streams.length > 0, 'disguised manifest captured after click on loaded site');
  assert.match(snap.streams[0].url, /disguised\/playlist\.txt/);
  assert.equal(snap.step, 'ready');

  await api('DELETE', `/api/site/${created.id}`);
});

test('deriveStreamHeaders preserves embed referer origin and filters junk quality labels', () => {
  const embedHeaders = deriveStreamHeaders('https://7movies.ws/movie/hexed', {
    referer: 'https://embed.vidrift.net/embed2/play'
  });
  assert.equal(embedHeaders.referer, 'https://embed.vidrift.net/embed2/play');
  assert.equal(embedHeaders.origin, 'https://embed.vidrift.net');

  const topHeaders = deriveStreamHeaders('https://7movies.ws/movie/hexed', {});
  assert.equal(topHeaders.referer, 'https://7movies.ws');
  assert.equal(topHeaders.origin, 'https://7movies.ws');

  assert.equal(isJunkQualityLabel('5s'), true);
  assert.equal(isJunkQualityLabel('10s'), true);
  assert.equal(isJunkQualityLabel('1.5x'), true);
  assert.equal(isJunkQualityLabel('Normal'), true);
  assert.equal(isJunkQualityLabel('1080p'), false);
  assert.equal(isJunkQualityLabel('Auto'), false);
});
