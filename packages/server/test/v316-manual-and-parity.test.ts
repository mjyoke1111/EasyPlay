import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import { normalizeNavTabs, normalizeStartTab } from '@easyplay/core';
import { Blocklist } from '../src/hagezi.js';
import { StreamRacer } from '../src/engine/racer.js';
import { createLogger } from '../src/util.js';

async function startFixture(): Promise<{ srv: http.Server; origin: string }> {
  const srv = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u.startsWith('/chosen-720')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><script>var s="http://${req.headers.host}/stream-720.m3u8";</script></html>`);
      return;
    }
    if (u.startsWith('/stream-720.m3u8')) {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nseg-720.m3u8\n');
      return;
    }
    if (u.startsWith('/fast-1080')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><script>var s="http://${req.headers.host}/stream-1080.m3u8";</script></html>`);
      return;
    }
    if (u.startsWith('/stream-1080.m3u8')) {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nseg-1080.m3u8\n');
      return;
    }
    if (u.startsWith('/seg-')) {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nhttps://cdn.example/a.ts\n#EXT-X-ENDLIST\n');
      return;
    }
    if (u.startsWith('/dead-chosen')) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html>Not found</html>');
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address() as { port: number };
  return { srv, origin: `http://127.0.0.1:${addr.port}` };
}

test('StreamRacer manualFirst launches chosen provider immediately, respects host-matched cache, and falls back on 404', async () => {
  const { srv, origin } = await startFixture();
  const agent = new Agent();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-v316-racer-'));
  const fakeSite = {
    available: () => false,
    why: () => 'no browser',
    list: () => [],
    get: () => undefined,
    close: async () => true
  };
  const logger = createLogger('silent');
  const racer = new StreamRacer(
    fakeSite as never,
    agent,
    new Blocklist(dir, agent, logger),
    logger,
    () => undefined,
    () => ({}),
    () => true
  );

  try {
    // 1. Chosen 720p wins immediately even with a 1080p peer right behind it.
    const manualRes = await racer.race({
      sites: [
        { url: `${origin}/chosen-720`, host: 'chosen.test' },
        { url: `${origin}/fast-1080`, host: 'fallback.test', maxHeight: 1080 }
      ],
      manualFirst: true,
      cacheKey: 'v316:manual:1',
      allowLoopback: true
    });
    assert.equal(manualRes.ok, true, manualRes.error);
    assert.equal(manualRes.winner?.host, 'chosen.test');
    assert.equal(manualRes.winner?.qualityHeight, 720);

    // 2. Manual cache lookup for a DIFFERENT host must NOT return chosen.test.
    const otherManual = await racer.race({
      sites: [
        { url: `${origin}/fast-1080`, host: 'fallback.test', maxHeight: 1080 },
        { url: `${origin}/chosen-720`, host: 'chosen.test' }
      ],
      manualFirst: true,
      cacheKey: 'v316:manual:1',
      allowLoopback: true
    });
    assert.equal(otherManual.ok, true, otherManual.error);
    assert.equal(otherManual.winner?.host, 'fallback.test');
    assert.equal(otherManual.winner?.qualityHeight, 1080);

    // 3. Dead chosen provider immediately falls back to the next provider.
    const fallbackRes = await racer.race({
      sites: [
        { url: `${origin}/dead-chosen`, host: 'dead.test' },
        { url: `${origin}/fast-1080`, host: 'backup.test', maxHeight: 1080 }
      ],
      manualFirst: true,
      cacheKey: 'v316:manual:dead',
      allowLoopback: true
    });
    assert.equal(fallbackRes.ok, true, fallbackRes.error);
    assert.equal(fallbackRes.winner?.host, 'backup.test');
    assert.equal(fallbackRes.winner?.qualityHeight, 1080);
  } finally {
    await agent.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('navTabs and startTab normalization contract matches server settings guard', () => {
  const tabs = normalizeNavTabs([
    { id: 'anime', label: 'Anime', hash: '/anime', enabled: true },
    { id: 'home', label: 'Home', hash: '/home', enabled: false }
  ]);
  assert.equal(tabs[0].id, 'anime');
  assert.equal(normalizeStartTab('home', tabs), '/anime');
});
