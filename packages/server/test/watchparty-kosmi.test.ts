import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import type { WebSocket } from 'ws';
import { WatchPartyManager } from '../src/watchparty.js';
import { ChannelHealth } from '../src/health.js';
import { IptvService } from '../src/iptv.js';
import { JsonStore } from '../src/storage.js';
import { createLogger } from '../src/util.js';

function mockWs() {
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>)
  } as unknown as WebSocket;
  return { ws, sent };
}

test('Watch Party Kosmi extensions: history, roster, reactions, lock, kick, screen share', () => {
  const wp = new WatchPartyManager();
  const created = wp.create({ url: 'https://cdn.example/movie.m3u8', type: 'hls', hostName: 'Host' });
  const code = created.code;
  const host = mockWs();
  const guest = mockWs();

  wp.handleWsMessage(host.ws, { op: 'party:join', data: { code, name: 'Host', hostToken: created.hostToken } });
  const welcomeHost = host.sent.find((m) => m.type === 'party:welcome') as { data: { host: boolean } };
  assert.equal(welcomeHost?.data?.host, true, 'hostToken join marks host');

  wp.handleWsMessage(guest.ws, { op: 'party:join', data: { code, name: 'Guest' } });
  const guestWelcome = guest.sent.find((m) => m.type === 'party:welcome') as { data: { peers: Array<{ host?: boolean }> } };
  assert.equal(guestWelcome.data.peers[0]?.host, true, 'roster/welcome shows host flag');

  // Chat history is replayed to late joiners
  wp.handleWsMessage(host.ws, { op: 'party:chat', data: { code, text: 'first line' } });
  wp.handleWsMessage(guest.ws, { op: 'party:chat', data: { code, text: 'second line' } });
  const late = mockWs();
  wp.handleWsMessage(late.ws, { op: 'party:join', data: { code, name: 'Late' } });
  const hist = late.sent.find((m) => m.type === 'party:history') as { data: { messages: Array<{ name: string; text: string }> } };
  assert.deepEqual(hist?.data?.messages.map((m) => m.text), ['first line', 'second line']);

  // Roster broadcast includes screen + host flags
  wp.handleWsMessage(guest.ws, { op: 'party:media', data: { code, audio: true, video: false, screen: true } });
  const mediaEv = host.sent.find((m) => m.type === 'party:peer-media' && (m.data as { screen?: boolean }).screen === true);
  assert.ok(mediaEv, 'screen flag relayed');
  const membersEv = [...host.sent].reverse().find((m) => m.type === 'party:members') as { data: { members: number; roster: Array<{ name: string; screen?: boolean }> } };
  assert.equal(membersEv.data.members, 3);
  assert.ok(membersEv.data.roster.some((p) => p.name === 'Guest' && p.screen));

  // Reactions are validated and broadcast
  wp.handleWsMessage(guest.ws, { op: 'party:reaction', data: { code, emoji: '🔥' } });
  const r = host.sent.find((m) => m.type === 'party:reaction') as { data: { emoji: string; name: string } };
  assert.equal(r?.data?.emoji, '🔥');
  assert.equal(r?.data?.name, 'Guest');
  wp.handleWsMessage(guest.ws, { op: 'party:reaction', data: { code, emoji: 'not-allowed' } });
  assert.equal(host.sent.filter((m) => m.type === 'party:reaction').length, 1, 'unknown emoji rejected');

  // Non-member reaction rejected
  const outsider = mockWs();
  wp.handleWsMessage(outsider.ws, { op: 'party:reaction', data: { code, emoji: '👍' } });
  assert.ok(outsider.sent.some((m) => m.type === 'party:error'));

  // Lock requires host token; locked room rejects new guests but not host
  wp.handleWsMessage(guest.ws, { op: 'party:lock', data: { code, hostToken: 'wrong', locked: true } });
  assert.ok(guest.sent.some((m) => m.type === 'party:error'), 'guest cannot lock');
  wp.handleWsMessage(host.ws, { op: 'party:lock', data: { code, hostToken: created.hostToken, locked: true } });
  assert.equal(wp.get(code)?.locked, true);
  const blocked = mockWs();
  wp.handleWsMessage(blocked.ws, { op: 'party:join', data: { code, name: 'Blocked' } });
  assert.ok(blocked.sent.some((m) => m.type === 'party:error'), 'locked room blocks joins');
  wp.handleWsMessage(host.ws, { op: 'party:lock', data: { code, hostToken: created.hostToken, locked: false } });
  assert.equal(wp.get(code)?.locked, false);

  // Kick removes guest and notifies them
  const guestPeer = (guest.sent.find((m) => m.type === 'party:welcome') as { data: { peerId: string } }).data.peerId;
  wp.handleWsMessage(guest.ws, { op: 'party:kick', data: { code, hostToken: created.hostToken, peerId: guestPeer } });
  assert.ok(guest.sent.some((m) => m.type === 'party:error'), 'guest cannot kick');
  wp.handleWsMessage(host.ws, { op: 'party:kick', data: { code, hostToken: created.hostToken, peerId: guestPeer } });
  assert.ok(guest.sent.some((m) => m.type === 'party:kicked'), 'kicked peer notified');
  assert.equal(wp.get(code)?.members, 2);

  // Reaction cooldown drops rapid burst from same socket
  const burstBefore = host.sent.filter((m) => m.type === 'party:reaction').length;
  wp.handleWsMessage(late.ws, { op: 'party:reaction', data: { code, emoji: '👍' } });
  wp.handleWsMessage(late.ws, { op: 'party:reaction', data: { code, emoji: '❤️' } });
  assert.equal(host.sent.filter((m) => m.type === 'party:reaction').length, burstBefore + 1, 'rapid reaction burst rate-limited');

  // WS party:state from non-member rejected even when allowGuestControl is enabled
  const collab = wp.create({ url: 'https://cdn.example/movie.m3u8', allowGuestControl: true });
  const rogue = mockWs();
  wp.handleWsMessage(rogue.ws, { op: 'party:state', data: { code: collab.code, playing: true, time: 42 } });
  assert.ok(rogue.sent.some((m) => m.type === 'party:error'), 'non-member WS state rejected');
  assert.equal(wp.get(collab.code)?.state.time, 0, 'non-member WS state must not mutate room');

  wp.close();
});

test('ChannelHealth.buildMask caches O(1) until mutation and IptvService.refresh guards against deleted playlist resurrection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-health-iptv-'));
  const agent = new Agent();
  let srv: http.Server | null = null;
  try {
    const store = new JsonStore<Record<string, { ok: boolean; at: number; never?: boolean }>>(dir, 'health', {});
    const health = new ChannelHealth(store, agent, createLogger('test'));
    const channels = [
      { id: 'pl1:a', playlistId: 'pl1', name: 'Ch A', url: 'https://a.example/live.m3u8' },
      { id: 'pl1:b', playlistId: 'pl1', name: 'Ch B', url: 'https://b.example/live.m3u8' }
    ];
    const m1 = health.buildMask(channels);
    const m2 = health.buildMask(channels);
    assert.strictEqual(m1, m2, 'repeated buildMask on unchanged channels must hit O(1) cache');
    assert.equal(m1.workingCount, 0);

    health.markWorking('pl1:a');
    const m3 = health.buildMask(channels);
    assert.notStrictEqual(m3, m2, 'markWorking must invalidate cached mask');
    assert.equal(m3.workingCount, 1);
    assert.equal(m3.mask[0], 1);

    // Delayed M3U server to test clearPlaylist during in-flight refresh
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    srv = http.createServer(async (_req, res) => {
      await gate;
      res.writeHead(200, { 'content-type': 'audio/x-mpegurl' });
      res.end('#EXTM3U\n#EXTINF:-1,Slow Channel\nhttp://127.0.0.1/live.ts\n');
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const iptv = new IptvService(agent, createLogger('test'), { channels: {}, epg: {} });
    let persisted = 0;
    const refreshP = iptv.refresh(
      { id: 'pl-del', name: 'Deleted', kind: 'm3u', url: `http://127.0.0.1:${port}/list.m3u`, enabled: true },
      () => { persisted += 1; },
      { allowLoopback: true }
    );
    iptv.clearPlaylist('pl-del');
    release();
    const count = await refreshP;
    assert.equal(count, 0, 'deleted playlist refresh must abort cleanly');
    assert.equal(iptv.channelsFor('pl-del').length, 0, 'deleted playlist must not resurrect channels');
    assert.equal(persisted, 0, 'deleted playlist must not persist resurrected state');
  } finally {
    if (srv) await new Promise<void>((r) => srv!.close(() => r()));
    await agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
