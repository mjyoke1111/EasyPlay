import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS } from '@easyplay/core';
import { createEasyPlayServer } from '../src/main.js';
import { isSafeDirectDispatcher } from '../src/util.js';

process.env.EASYPLAY_NO_WARMUP = '1';
process.env.EASYPLAY_LOG_LEVEL = 'silent';

async function fixture(t: TestContext, saved = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'easyplay-routes-'));
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, ...saved }));
  const handle = await createEasyPlayServer({ dataDir, port: 0, host: '127.0.0.1', skipSiteWarmup: true });
  t.after(async () => {
    await handle.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${handle.port}/api/`;
  const get = async (path: string) => (await fetch(base + path)).json() as Promise<Record<string, unknown>>;
  const save = async (patch: object, expected = 200) => {
    const res = await fetch(base + 'settings', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch)
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, expected);
    return body;
  };
  const request = async () => {
    const { body } = await handle.ctx.dispatcher.request({ method: 'GET', origin: 'http://example.invalid', path: '/' });
    return body.text();
  };
  return { ctx: handle.ctx, get, save, request };
}

async function proxy(t: TestContext, name: string) {
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.end(name);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, calls: () => calls };
}

test('WARP defaults to automatic, with no configured regions', async (t) => {
  const { ctx, get } = await fixture(t);
  for (const path of ['settings', 'warp/status']) {
    const result = await get(path);
    assert.equal(result.warpRegion, 'auto');
    assert.deepEqual(result.warpRoutes, {});
  }
  assert.equal(ctx.warp.status().routeState, 'auto');
  assert.ok(isSafeDirectDispatcher(ctx.dispatcher));
});

test('unknown or unconfigured regions and malformed routes reject the whole patch before saving', async (t) => {
  const { ctx, save } = await fixture(t);
  const before = structuredClone(ctx.settings.get());
  const version = ctx.settings.version;
  for (const patch of [
    { warpRegion: 'asia' }, { warpRegion: 'unknown' }, { warpRegion: null }, { warpRoutes: [] },
    { warpRoutes: { unknown: 'http://proxy.test' } }, { warpRoutes: { asia: 5 } },
    { warpRoutes: { europe: 'http://proxy.test', asia: 'file:///tmp' } },
    { warpRoutes: { asia: 'http://169.254.169.254/' } }, { warpRoutes: { europe: 'http://u:bad%xx@proxy.test' } },
    { warpRoutes: { americas: 'socks5://proxy.test/path' } }
  ]) await save({ ...patch, adblock: false }, 400);
  assert.deepEqual(ctx.settings.get(), before);
  assert.equal(ctx.settings.version, version);
});

test('regional routes mask HTTP and SOCKS credentials and restore per-region masked values', async (t) => {
  const { ctx, save, get } = await fixture(t);
  const warpRoutes = { europe: 'http://test:a@secret@proxy.test:8080', asia: 'socks5://user:secret@proxy.test:1080' };
  const saved = await save({ warpRoutes, warpRegion: 'asia' });
  for (const result of [saved, await get('settings'), await get('warp/status')]) {
    assert.equal(result.warpRegion, 'asia');
    assert.deepEqual(result.warpRoutes, { europe: 'http://test:••••@proxy.test:8080', asia: 'socks5://user:••••@proxy.test:1080' });
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
  await save({ warpRoutes: saved.warpRoutes });
  assert.deepEqual(ctx.settings.get().warpRoutes, warpRoutes);
  assert.doesNotMatch(String((await get('warp/log')).log), /secret/);
});

test('selection, hot reload and explicit clearing swap the live dispatcher and preserve the general proxy', async (t) => {
  const { get, save, request, ctx } = await fixture(t);
  const general = await proxy(t, 'general');
  const first = await proxy(t, 'first');
  const second = await proxy(t, 'second');
  await save({ proxyUrl: general.url, warpRoutes: { europe: first.url } });
  assert.equal(await request(), 'general');
  await save({ warpRegion: 'europe' });
  assert.equal(await request(), 'first');
  const status = await get('warp/status');
  assert.equal(status.warpRegion, 'europe');
  assert.equal(status.routeState, 'working');
  await save({ warpRoutes: { europe: second.url } });
  assert.equal(await request(), 'second');
  await save({ warpRoutes: { europe: '' } }, 400);
  assert.equal(await request(), 'second');
  const cleared = await save({ warpRegion: 'auto', warpRoutes: { europe: ' ' } });
  assert.deepEqual(cleared.warpRoutes, {});
  assert.equal(await request(), 'general');
  await save({ proxyUrl: '' });
  assert.ok(isSafeDirectDispatcher(ctx.dispatcher));
});

test('regional SOCKS5 connects to the destination hostname and default HTTP port', async (t) => {
  const { save, request } = await fixture(t);
  let destination = '';
  const socks = createTcpServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (connect) => {
        destination = `${connect.subarray(5, -2)}:${connect.readUInt16BE(connect.length - 2)}`;
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nsocks'));
      });
    });
  }).listen(0, '127.0.0.1');
  await once(socks, 'listening');
  t.after(() => { socks.close(); });
  const { port } = socks.address() as { port: number };
  await save({ warpRegion: 'americas', warpRoutes: { americas: `socks5://127.0.0.1:${port}` } });
  assert.equal(await request(), 'socks');
  assert.equal(destination, 'example.invalid:80');
});

test('missing saved route blocks traffic on startup and reports unavailable without fallback', async (t) => {
  const general = await proxy(t, 'general');
  const { request, get } = await fixture(t, { warpRegion: 'americas', proxyUrl: general.url });
  await assert.rejects(request(), /unavailable/);
  assert.equal((await get('warp/status')).routeState, 'unavailable');
  assert.match(String((await get('warp/log')).log), /americas proxy route: unavailable/);
  assert.equal(general.calls(), 0);
});

test('saved regional route is applied on startup; proxy failure is logged without retrying the default', async (t) => {
  const general = await proxy(t, 'general');
  const bad = createServer((_req, res) => { res.writeHead(407); res.end(); }).listen(0, '127.0.0.1');
  bad.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  await once(bad, 'listening');
  t.after(() => { bad.close(); bad.closeAllConnections(); });
  const { port } = bad.address() as { port: number };
  const { ctx, request, get } = await fixture(t, {
    warpRegion: 'asia', warpRoutes: { asia: `http://127.0.0.1:${port}` }, proxyUrl: general.url
  });
  await assert.rejects(ctx.dispatcher.request({ method: 'GET', origin: 'https://example.invalid', path: '/' }), /403/);
  assert.equal((await get('warp/status')).routeState, 'failed');
  await assert.rejects(request(), /407/);
  assert.equal((await get('warp/status')).routeState, 'failed');
  assert.match(String((await get('warp/log')).log), /asia proxy route: failed/);
  assert.equal(general.calls(), 0);
});
