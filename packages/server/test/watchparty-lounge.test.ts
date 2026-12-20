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

test('Watch Party Lounge: history, roster, reactions, lock, kick, screen share, and zero legacy branding', () => {
  const wp = new WatchPartyManager();
  const created = wp.create({ url: 'https://cdn.example/movie.m3u8', type: 'hls', hostName: 'Host' });
  const code = created.code;
  const host = mockWs();
  const guest = mockWs();

  assert.equal(created.roomName, '');
  assert.equal(created.ambiance, 'cinema');
  assert.deepEqual(created.queue, []);
  assert.equal(created.poll, null);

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

  // Verify zero legacy competitor strings in watchparty.ts
  const legacyBrandRe = new RegExp(['kos', 'mi'].join(''), 'i');
  const watchpartySrcPath = fs.existsSync(path.resolve(process.cwd(), 'src/watchparty.ts'))
    ? path.resolve(process.cwd(), 'src/watchparty.ts')
    : path.resolve(process.cwd(), 'packages/server/src/watchparty.ts');
  const watchpartySrc = fs.readFileSync(watchpartySrcPath, 'utf8');
  assert.equal(legacyBrandRe.test(watchpartySrc), false, 'watchparty.ts must contain zero legacy brand references');

  wp.close();
});

test('Watch Party Lounge: customize ambiance/roomName, queue add/remove/play, polls, typing & activities', async () => {
  const wp = new WatchPartyManager();
  const pollRoom = wp.create({
    title: 'Initial Feature',
    url: 'https://cdn.example/start.m3u8',
    type: 'hls',
    roomName: '  Friday Night Lounge  ',
    ambiance: 'living'
  });
  const code = pollRoom.code;
  const created = pollRoom;
  assert.equal(created.roomName, 'Friday Night Lounge');
  assert.equal(created.ambiance, 'living');

  const host = mockWs();
  const guest = mockWs();
  wp.handleWsMessage(host.ws, { type: 'party:join', code, name: 'HostAlice', hostToken: created.hostToken });
  wp.handleWsMessage(guest.ws, { type: 'party:join', code, name: 'GuestBob' });

  // Join party:sync includes Lounge metadata
  const guestSync = guest.sent.find((m) => m.type === 'party:sync') as { data: Record<string, unknown> };
  assert.equal(guestSync.data.roomName, 'Friday Night Lounge');
  assert.equal(guestSync.data.ambiance, 'living');
  assert.deepEqual(guestSync.data.queue, []);
  assert.equal(guestSync.data.poll, null);

  // 1. Room customization: 403 without hostToken, invalid ambiance rejected, valid updates broadcast party:settings
  wp.handleWsMessage(guest.ws, { type: 'party:customize', code, roomName: 'Hacked', ambiance: 'neon' });
  const unauthCustomize = guest.sent.find((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 403);
  assert.ok(unauthCustomize, 'party:customize without hostToken must return 403');
  assert.equal(wp.get(code)?.roomName, 'Friday Night Lounge');

  wp.handleWsMessage(host.ws, { type: 'party:customize', code, hostToken: created.hostToken, roomName: 'ShouldNotApply', ambiance: 'disco' });
  const badAmbianceErr = host.sent.find((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 400);
  assert.ok(badAmbianceErr, 'invalid ambiance must be rejected');
  assert.equal(wp.get(code)?.ambiance, 'living');
  assert.equal(wp.get(code)?.roomName, 'Friday Night Lounge');

  const longName = 'A'.repeat(90);
  wp.handleWsMessage(host.ws, { type: 'party:customize', code, hostToken: created.hostToken, roomName: `  ${longName}  `, ambiance: 'neon' });
  assert.equal(wp.get(code)?.roomName, 'A'.repeat(60));
  assert.equal(wp.get(code)?.ambiance, 'neon');
  const settingsEv = [...guest.sent].reverse().find((m) => m.type === 'party:settings') as { data: Record<string, unknown> };
  assert.equal(settingsEv.data.roomName, 'A'.repeat(60));
  assert.equal(settingsEv.data.ambiance, 'neon');

  // 2. Shared Video Queue & In-Room Media Switching
  // Guest cannot modify queue when allowGuestControl is false
  wp.handleWsMessage(guest.ws, { type: 'party:queue-add', code, title: 'GuestPick', url: 'https://cdn.example/g.m3u8' });
  assert.ok(guest.sent.some((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 403), 'guest queue-add blocked without allowGuestControl');

  // Non-member cannot add to queue even with bogus message
  const outsider = mockWs();
  wp.handleWsMessage(outsider.ws, { type: 'party:queue-add', code, title: 'Rogue', url: 'https://cdn.example/r.m3u8' });
  assert.ok(outsider.sent.some((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 403));

  // Unsafe URLs rejected
  for (const badUrl of [
    '',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'https://cdn.example/bad\nline.m3u8',
    'https://cdn.example/bad\x00.m3u8'
  ]) {
    const errBefore = host.sent.filter((m) => m.type === 'party:error').length;
    wp.handleWsMessage(host.ws, { type: 'party:queue-add', code, hostToken: created.hostToken, title: 'Bad', url: badUrl });
    assert.equal(host.sent.filter((m) => m.type === 'party:error').length, errBefore + 1, `bad URL "${badUrl}" must emit party:error`);
  }
  assert.equal(wp.get(code)?.queue.length, 0);

  // Valid queue additions (https:// and /api/, streamType preserved without colliding with msg.type)
  wp.handleWsMessage(host.ws, {
    type: 'party:queue-add',
    code,
    hostToken: created.hostToken,
    title: '  Next Up MP4  ',
    url: 'https://cdn.example/next.mp4',
    streamType: 'mp4'
  });
  wp.handleWsMessage(host.ws, {
    type: 'party:queue-add',
    code,
    hostToken: created.hostToken,
    title: '',
    url: '/api/local/stream/deadbeef01',
    streamType: 'ts'
  });
  const qList = wp.get(code)!.queue;
  assert.equal(qList.length, 2);
  assert.match(qList[0].id, /^[a-f0-9]{8}$/);
  assert.equal(qList[0].title, 'Next Up MP4');
  assert.equal(qList[0].type, 'mp4');
  assert.equal(qList[0].addedBy, 'HostAlice');
  assert.equal(qList[1].title, 'Stream');
  assert.equal(qList[1].type, 'ts');

  const qBroadcast = [...guest.sent].reverse().find((m) => m.type === 'party:queue') as { data: { queue: Array<{ id: string }> } };
  assert.equal(qBroadcast.data.queue.length, 2);

  // Remove second item
  wp.handleWsMessage(host.ws, { type: 'party:queue-remove', code, hostToken: created.hostToken, itemId: qList[1].id });
  assert.equal(wp.get(code)?.queue.length, 1);

  // Play first item -> switches room url/title/type, resets state, clears queue item, broadcasts media-change + queue + sync
  guest.sent.length = 0;
  wp.handleWsMessage(host.ws, { type: 'party:queue-play', code, hostToken: created.hostToken, itemId: qList[0].id });
  const roomAfterPlay = wp.get(code)!;
  assert.equal(roomAfterPlay.url, 'https://cdn.example/next.mp4');
  assert.equal(roomAfterPlay.title, 'Next Up MP4');
  assert.equal(roomAfterPlay.type, 'mp4');
  assert.equal(roomAfterPlay.state.playing, true);
  assert.equal(roomAfterPlay.state.time, 0);
  assert.equal(roomAfterPlay.queue.length, 0);

  const mediaChangeEv = guest.sent.find((m) => m.type === 'party:media-change') as { data: Record<string, unknown> };
  assert.ok(mediaChangeEv, 'party:media-change must be broadcast');
  assert.equal(mediaChangeEv.data.url, 'https://cdn.example/next.mp4');
  assert.equal(mediaChangeEv.data.title, 'Next Up MP4');
  assert.equal(mediaChangeEv.data.type, 'mp4');
  assert.ok(guest.sent.some((m) => m.type === 'party:queue' && (m.data as { queue: unknown[] }).queue.length === 0));
  const playSyncEv = guest.sent.find((m) => m.type === 'party:sync') as { data: Record<string, unknown> };
  assert.ok(playSyncEv, 'party:sync must be broadcast on queue-play');
  assert.equal(playSyncEv.data.ambiance, 'neon');
  assert.deepEqual(playSyncEv.data.queue, []);

  // 3. Live Group Polls: allowGuestControl=false blocks guest poll-create; host creates poll; vote/switch/close work
  wp.handleWsMessage(guest.ws, {
    type: 'party:poll-create',
    code,
    question: 'Blocked Guest Poll?',
    options: ['A', 'B']
  });
  assert.equal(wp.get(code)?.poll, null, 'guest poll-create rejected when allowGuestControl is false');

  wp.handleWsMessage(host.ws, { type: 'party:poll-create', code, hostToken: created.hostToken, question: 'Invalid Poll', options: ['OnlyOne'] });
  assert.equal(wp.get(code)?.poll, null, 'poll with <2 options ignored');
  wp.handleWsMessage(host.ws, { type: 'party:poll-create', code, hostToken: created.hostToken, question: 'Dupes', options: ['Same', 'same', '  '] });
  assert.equal(wp.get(code)?.poll, null, 'poll with duplicate options <2 unique ignored');

  const third = mockWs();
  wp.handleWsMessage(third.ws, { type: 'party:join', code, name: 'ThirdUser' });

  const collabPoll = wp.create({ url: 'https://cdn.example/p.m3u8', allowGuestControl: true });
  const cHost = mockWs();
  const cGuest = mockWs();
  const cThird = mockWs();
  wp.handleWsMessage(cHost.ws, { type: 'party:join', code: collabPoll.code, name: 'HostAlice', hostToken: collabPoll.hostToken });
  wp.handleWsMessage(cGuest.ws, { type: 'party:join', code: collabPoll.code, name: 'GuestBob' });
  wp.handleWsMessage(cThird.ws, { type: 'party:join', code: collabPoll.code, name: 'ThirdUser' });

  wp.handleWsMessage(cGuest.ws, {
    type: 'party:poll-create',
    code: collabPoll.code,
    question: 'What next?',
    options: ['Dune 2', 'Blade Runner', 'Dune 2', 'Interstellar']
  });
  const poll = wp.get(collabPoll.code)!.poll!;
  assert.ok(poll);
  assert.equal(poll.question, 'What next?');
  assert.equal(poll.createdBy, 'GuestBob');
  assert.deepEqual(poll.options.map((o) => o.text), ['Dune 2', 'Blade Runner', 'Interstellar']);

  // Vote and switch vote
  wp.handleWsMessage(cGuest.ws, { type: 'party:poll-vote', code: collabPoll.code, pollId: poll.id, optionId: poll.options[0].id });
  assert.equal(wp.get(collabPoll.code)!.poll!.options[0].votes.length, 1);
  wp.handleWsMessage(cGuest.ws, { type: 'party:poll-vote', code: collabPoll.code, pollId: poll.id, optionId: poll.options[1].id });
  assert.equal(wp.get(collabPoll.code)!.poll!.options[0].votes.length, 0, 'switching vote removes previous vote');
  assert.equal(wp.get(collabPoll.code)!.poll!.options[1].votes.length, 1);

  // Another guest cannot close someone else's poll
  wp.handleWsMessage(cThird.ws, { type: 'party:poll-close', code: collabPoll.code, pollId: poll.id });
  assert.ok(cThird.sent.some((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 403));
  assert.equal(wp.get(collabPoll.code)!.poll!.closed, false);

  // Poll creator closes poll -> closed=true, further votes ignored, second close sets poll=null
  wp.handleWsMessage(cGuest.ws, { type: 'party:poll-close', code: collabPoll.code, pollId: poll.id });
  assert.equal(wp.get(collabPoll.code)!.poll!.closed, true);
  wp.handleWsMessage(cThird.ws, { type: 'party:poll-vote', code: collabPoll.code, pollId: poll.id, optionId: poll.options[2].id });
  assert.equal(wp.get(collabPoll.code)!.poll!.options[2].votes.length, 0, 'closed poll ignores votes');

  wp.handleWsMessage(cHost.ws, { type: 'party:poll-close', code: collabPoll.code, hostToken: collabPoll.hostToken, pollId: poll.id });
  assert.equal(wp.get(collabPoll.code)!.poll, null, 'closing an already-closed poll clears it to null');

  // 4. Typing indicator: broadcasts to others (not self) and rate-limits >= 500ms
  host.sent.length = 0;
  guest.sent.length = 0;
  wp.handleWsMessage(guest.ws, { type: 'party:typing', code, typing: true });
  wp.handleWsMessage(guest.ws, { type: 'party:typing', code, typing: false }); // dropped by 500ms cooldown
  const typingForHost = host.sent.filter((m) => m.type === 'party:typing') as Array<{ data: { name: string; typing: boolean } }>;
  assert.equal(typingForHost.length, 1, 'rapid typing frames must be rate-limited');
  assert.equal(typingForHost[0].data.name, 'GuestBob');
  assert.equal(typingForHost[0].data.typing, true);
  assert.equal(guest.sent.filter((m) => m.type === 'party:typing').length, 0, 'typing must not echo to sender');

  // 5. Activities (coin / dice / pick) + rate limit + chatHistory integration
  // Re-add an item to queue for 'pick'
  wp.handleWsMessage(host.ws, { type: 'party:queue-add', code, hostToken: created.hostToken, title: 'Picked Movie', url: 'https://cdn.example/p.m3u8' });
  host.sent.length = 0;
  guest.sent.length = 0;
  wp.handleWsMessage(guest.ws, { type: 'party:activity', code, kind: 'coin' });
  wp.handleWsMessage(guest.ws, { type: 'party:activity', code, kind: 'dice' }); // dropped by 600ms cooldown
  const actEvs = host.sent.filter((m) => m.type === 'party:activity') as Array<{ data: { kind: string; by: string; result: string } }>;
  assert.equal(actEvs.length, 1, 'rapid activity burst must be rate-limited');
  assert.equal(actEvs[0].data.kind, 'coin');
  assert.equal(actEvs[0].data.by, 'GuestBob');
  assert.ok(actEvs[0].data.result === 'Heads' || actEvs[0].data.result === 'Tails');

  const actChat = host.sent.find((m) => m.type === 'party:chat') as { data: { name: string; text: string } };
  assert.ok(actChat && actChat.data.text.includes('Flipped'), 'activity posts formatted summary into chat');

  // Test 'pick' with different socket (no cooldown conflict)
  wp.handleWsMessage(host.ws, { type: 'party:activity', code, kind: 'pick' });
  const pickEv = host.sent.find((m) => m.type === 'party:activity' && (m.data as { kind?: string }).kind === 'pick') as { data: { result: string } };
  assert.equal(pickEv.data.result, 'Picked Movie');

  // Invalid activity kind ignored
  wp.handleWsMessage(third.ws, { type: 'party:activity', code, kind: 'spin-wheel' });
  assert.equal(host.sent.filter((m) => m.type === 'party:activity').length, 2);

  // Late joiner receives activity summary in party:history
  const late2 = mockWs();
  wp.handleWsMessage(late2.ws, { type: 'party:join', code, name: 'LateHist' });
  const hist2 = late2.sent.find((m) => m.type === 'party:history') as { data: { messages: Array<{ text: string }> } };
  assert.ok(hist2.data.messages.some((m) => m.text.includes('Picked: Picked Movie')));

  // Wait > 600ms and test dice activity
  await new Promise((r) => setTimeout(r, 620));
  wp.handleWsMessage(third.ws, { type: 'party:activity', code, kind: 'dice' });
  const diceEv = host.sent.find((m) => m.type === 'party:activity' && (m.data as { kind?: string }).kind === 'dice') as { data: { result: string } };
  assert.ok(Number(diceEv.data.result) >= 1 && Number(diceEv.data.result) <= 6);

  // 6. allowGuestControl: true permits guest queue operations & enforces 30-item cap
  const collab = wp.create({ url: 'https://cdn.example/c.m3u8', allowGuestControl: true });
  const cg = mockWs();
  wp.handleWsMessage(cg.ws, { type: 'party:join', code: collab.code, name: 'CollabGuest' });
  for (let i = 0; i < 30; i++) {
    wp.handleWsMessage(cg.ws, { type: 'party:queue-add', code: collab.code, title: `Clip ${i}`, url: `https://cdn.example/c${i}.m3u8` });
  }
  assert.equal(wp.get(collab.code)?.queue.length, 30);
  wp.handleWsMessage(cg.ws, { type: 'party:queue-add', code: collab.code, title: 'Overflow', url: 'https://cdn.example/over.m3u8' });
  assert.equal(wp.get(collab.code)?.queue.length, 30, 'queue must be capped at 30 items');
  assert.ok(cg.sent.some((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 400), 'overflow queue-add must emit 400 party:error');

  // 7. media metadata sanitizes & round-trips, and party:end is host-only & tears down the room
  const endedRoom = wp.create({
    title: 'End Test Movie',
    url: 'https://cdn.example/end.m3u8',
    media: {
      imdb: 'tt9999999',
      tmdb: '12345',
      season: 2,
      episode: 5,
      poster: 'https://img.example/poster.jpg',
      backdrop: 'javascript:alert(1)',
      name: 'End Test Movie',
      anime: true
    }
  });
  const endMeta = wp.get(endedRoom.code)?.media;
  assert.equal(endMeta?.imdb, 'tt9999999');
  assert.equal(endMeta?.season, 2);
  assert.equal(endMeta?.episode, 5);
  assert.equal(endMeta?.poster, 'https://img.example/poster.jpg');
  assert.equal(endMeta?.backdrop, undefined, 'unsafe backdrop scheme must be stripped');
  assert.equal(endMeta?.anime, true);

  const endHost = mockWs();
  const endGuest = mockWs();
  wp.handleWsMessage(endHost.ws, { type: 'party:join', code: endedRoom.code, name: 'Host', hostToken: endedRoom.hostToken });
  wp.handleWsMessage(endGuest.ws, { type: 'party:join', code: endedRoom.code, name: 'Guest' });

  // Guest cannot end room
  wp.handleWsMessage(endGuest.ws, { type: 'party:end', code: endedRoom.code });
  assert.ok(endGuest.sent.some((m) => m.type === 'party:error' && (m.data as { status?: number }).status === 403));
  assert.ok(wp.get(endedRoom.code) !== null);

  // Host ends room -> guest gets party:ended and room is removed
  wp.handleWsMessage(endHost.ws, { type: 'party:end', code: endedRoom.code, hostToken: endedRoom.hostToken });
  assert.ok(endGuest.sent.some((m) => m.type === 'party:ended' && (m.data as { code?: string; by?: string }).code === endedRoom.code));
  assert.equal(wp.get(endedRoom.code), null);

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
