import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from 'undici';
import { createLogger } from '../src/util';
import { createEasyPlayServer } from '../src/main';
import { JsonStore } from '../src/storage';
import type { SiteSource, AppSettings } from '@easyplay/core';
import { parseEventsJson, EventsService } from '../src/events';

test('parseEventsJson filters expired/>12h events and boosts country & regional favorites', () => {
  const now = 1_700_000_000;
  const doc = {
    favorites: { IN: ['ipl', 'cricket'] },
    events: [
      {
        title: 'Expired Match',
        sport: 'Soccer',
        start: now - 7200,
        end: now - 10,
        popularity: 99,
        links: [{ name: 'SiteA', url: 'https://example.com/a' }]
      },
      {
        title: 'Tomorrow Match',
        sport: 'Soccer',
        start: now + 13 * 3600,
        end: now + 15 * 3600,
        popularity: 99,
        links: [{ name: 'SiteA', url: 'https://example.com/b' }]
      },
      {
        title: 'Later Kickoff',
        league: 'La Liga',
        sport: 'Football',
        start: now + 1800,
        end: now + 5400,
        popularity: 500,
        logos: ['https://img.example/a.png', 'https://img.example/b.png'],
        links: [{ name: 'Stream1', url: 'https://example.com/1' }]
      },
      {
        title: 'High Popularity Tennis',
        league: 'ATP',
        sport: 'Tennis',
        start: now - 300,
        end: now + 3000,
        popularity: 100,
        countries: ['US'],
        links: [{ name: 'Stream2', url: 'https://example.com/2' }]
      },
      {
        title: 'India vs Australia IPL Live',
        league: 'IPL',
        sport: 'Cricket',
        start: now - 100,
        end: now + 3600,
        popularity: 5,
        countries: ['IN'],
        logos: ['https://img.example/in.png', 'https://img.example/au.png'],
        links: [{ name: 'SportsSite', url: 'https://example.com/ipl' }]
      }
    ]
  };

  const list = parseEventsJson(JSON.stringify(doc), 'IN', now);
  assert.equal(list.length, 3);
  assert.equal(list[0].title, 'India vs Australia IPL Live');
  assert.equal(list[0].live, true);
  assert.equal(list[1].title, 'High Popularity Tennis');
  assert.equal(list[1].live, true);
  assert.equal(list[2].title, 'Later Kickoff');
  assert.equal(list[2].live, false);
});

test('EventsService.list preserves regional favorite score ordering across refreshes', async () => {
  const now = Math.floor(Date.now() / 1000);
  const srv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        favorites: { GB: ['premier league'] },
        events: [
          {
            title: 'NBA Live',
            sport: 'Basketball',
            popularity: 1000,
            countries: ['US'],
            start: now - 120,
            end: now + 3600,
            links: [{ name: 'A', url: 'https://example.com/nba' }]
          },
          {
            title: 'Premier League Match',
            sport: 'Football',
            popularity: 10,
            countries: ['GB'],
            start: now - 120,
            end: now + 3600,
            links: [{ name: 'B', url: 'https://example.com/pl' }]
          }
        ]
      })
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-events-'));
  try {
    const sources = new JsonStore<SiteSource[]>(tmpDir, 'sources', [
      {
        id: 'ev-1',
        name: 'Events',
        url: `http://127.0.0.1:${port}/events.json`,
        category: 'sports',
        type: 'events',
        enabled: true,
        addedAt: new Date().toISOString()
      }
    ]);
    const settings = new JsonStore<AppSettings>(tmpDir, 'settings', {
      port: 0,
      adblock: true,
      warpCli: false,
      introAutoskip: false,
      introWindowStart: 20,
      introWindowEnd: 95
    });
    const svc = new EventsService(sources, settings, new Agent(), createLogger('events-test'));
    const out = await svc.list('GB', true, { allowLoopback: true });
    assert.equal(out.events[0]?.title, 'Premier League Match');
    assert.ok(out.updatedAt);
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Easy Play index auto-offers Sports events once and /api/sports/channels puts watched then country first', async () => {
  const now = Math.floor(Date.now() / 1000);
  const feedSrv = http.createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/index.json') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'Test Index',
          sources: [
            { id: 'ev', name: 'Sports events', type: 'events', url: `http://127.0.0.1:${feedPort}/events.json` }
          ]
        })
      );
      return;
    }
    if (u === '/events.json') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          events: [
            {
              title: 'Live Cup Final',
              league: 'World Cup',
              sport: 'Soccer',
              start: now - 60,
              end: now + 3600,
              popularity: 10,
              logos: ['https://img.example/t1.png'],
              links: [{ name: 'MainFeed', url: 'https://example.com/cup.m3u8' }]
            }
          ]
        })
      );
      return;
    }
    if (u === '/sports.m3u') {
      res.setHeader('content-type', 'text/plain');
      res.end(
        [
          '#EXTM3U',
          '#EXTINF:-1 group-title="Movies" tvg-country="US",Cinema One',
          'http://127.0.0.1:' + feedPort + '/m.m3u8',
          '#EXTINF:-1 group-title="Sports" tvg-country="GB",Sky Sports',
          'http://127.0.0.1:' + feedPort + '/gb.m3u8',
          '#EXTINF:-1 group-title="Sports" tvg-country="IN",Star Sports IN',
          'http://127.0.0.1:' + feedPort + '/in.m3u8',
          '#EXTINF:-1 group-title="Sports" tvg-country="US",ESPN US',
          'http://127.0.0.1:' + feedPort + '/us.m3u8'
        ].join('\n')
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => feedSrv.listen(0, '127.0.0.1', r));
  const feedPort = (feedSrv.address() as { port: number }).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-srv-ev-'));
  const handle = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmpDir });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    // Adding index auto-adds Sports events once
    const addIdx = await fetch(`${base}/api/indexes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${feedPort}/index.json` })
    });
    assert.equal(addIdx.status, 201);
    const idx = (await addIdx.json()) as { id: string };

    const sources1 = (await (await fetch(`${base}/api/sources`)).json()) as Array<{ id: string; type?: string }>;
    const evSrc = sources1.find((s) => s.type === 'events');
    assert.ok(evSrc);

    const evRes = await fetch(`${base}/api/sports/events?refresh=1`);
    const evJson = (await evRes.json()) as { events: Array<{ title: string }> };
    assert.equal(evJson.events[0]?.title, 'Live Cup Final');

    // User removes Sports events -> index refresh does NOT re-add it
    await fetch(`${base}/api/sources/${evSrc.id}`, { method: 'DELETE' });
    await fetch(`${base}/api/indexes/${idx.id}/refresh`, { method: 'POST' });
    const sources2 = (await (await fetch(`${base}/api/sources`)).json()) as Array<{ type?: string }>;
    assert.equal(sources2.some((s) => s.type === 'events'), false);

    // Sports IPTV channels: watched first, then viewer's country (IN), movies excluded
    const plRes = await fetch(`${base}/api/iptv/playlists`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test IPTV', kind: 'm3u', url: `http://127.0.0.1:${feedPort}/sports.m3u` })
    });
    const pl = (await plRes.json()) as { id: string };
    await fetch(`${base}/api/iptv/playlists/${pl.id}/refresh`, { method: 'POST' });
    const chAll = (await (await fetch(`${base}/api/iptv/channels?playlistId=${pl.id}`)).json()) as {
      channels: Array<{ id: string; name: string }>;
    };
    const espn = chAll.channels.find((c) => c.name === 'ESPN US')!;
    assert.ok(espn);
    await fetch(`${base}/api/iptv/history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channelId: espn.id, playlistId: pl.id, name: espn.name, group: 'Sports' })
    });

    const spCh = (await (await fetch(`${base}/api/sports/channels?country=IN`)).json()) as {
      channels: Array<{ name: string }>;
    };
    assert.deepEqual(
      spCh.channels.map((c) => c.name),
      ['ESPN US', 'Star Sports IN', 'Sky Sports']
    );
  } finally {
    await handle.close();
    feedSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
