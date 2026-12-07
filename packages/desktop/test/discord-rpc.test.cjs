'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  OP_HANDSHAKE,
  OP_FRAME,
  OP_PING,
  OP_PONG,
  encodePacket,
  decodePackets,
  getCandidateIpcPaths,
  buildActivityPayload,
  createDiscordRpc
} = require('../discord-rpc.cjs');

test('encodePacket and decodePackets handle UTF-8, coalesced frames, and partial chunks', () => {
  const pkt1 = encodePacket(OP_HANDSHAKE, { v: 1, client_id: '1234567890' });
  assert.equal(pkt1.readUInt32LE(0), OP_HANDSHAKE);
  const bodyLen = pkt1.readUInt32LE(4);
  assert.equal(pkt1.length, 8 + bodyLen);

  const pkt2 = encodePacket(OP_FRAME, { cmd: 'SET_ACTIVITY', title: '千と千尋の神隠し 🎬' });
  const combined = Buffer.concat([pkt1, pkt2]);

  // Split right in the middle of packet 2 header/body to test reassembly.
  const splitAt = pkt1.length + 5;
  const partA = decodePackets(combined.subarray(0, splitAt));
  assert.equal(partA.protocolError, false);
  assert.equal(partA.packets.length, 1);
  assert.equal(partA.packets[0].op, OP_HANDSHAKE);
  assert.deepEqual(partA.packets[0].data, { v: 1, client_id: '1234567890' });
  assert.equal(partA.remainder.length, 5);

  const partB = decodePackets(Buffer.concat([partA.remainder, combined.subarray(splitAt)]));
  assert.equal(partB.protocolError, false);
  assert.equal(partB.packets.length, 1);
  assert.equal(partB.packets[0].op, OP_FRAME);
  assert.equal(partB.packets[0].data.title, '千と千尋の神隠し 🎬');
  assert.equal(partB.remainder.length, 0);
});

test('decodePackets rejects corrupt oversized packet length safely', () => {
  const bogus = Buffer.alloc(16);
  bogus.writeUInt32LE(OP_FRAME, 0);
  bogus.writeUInt32LE(50 * 1024 * 1024, 4); // 50 MiB > 1 MiB cap
  const res = decodePackets(bogus);
  assert.equal(res.protocolError, true);
  assert.equal(res.packets.length, 0);
});

test('getCandidateIpcPaths builds expected Windows pipes and POSIX sockets', () => {
  const winPaths = getCandidateIpcPaths('win32', {});
  assert.equal(winPaths.length, 10);
  assert.equal(winPaths[0], '\\\\.\\pipe\\discord-ipc-0');
  assert.equal(winPaths[9], '\\\\.\\pipe\\discord-ipc-9');

  const linuxPaths = getCandidateIpcPaths('linux', { XDG_RUNTIME_DIR: '/run/user/1000', TMPDIR: '/var/tmp' });
  assert.ok(linuxPaths.includes(path.join('/run/user/1000', 'discord-ipc-0')));
  assert.ok(linuxPaths.includes(path.join('/run/user/1000', 'app', 'com.discordapp.Discord', 'discord-ipc-0')));
  assert.ok(linuxPaths.includes(path.join('/run/user/1000', 'snap.discord', 'discord-ipc-0')));
  assert.ok(linuxPaths.includes(path.join('/tmp', 'discord-ipc-9')));

  const macPaths = getCandidateIpcPaths('darwin', { TMPDIR: '/var/folders/xx/T' });
  assert.ok(macPaths.includes(path.join('/var/folders/xx/T', 'discord-ipc-0')));
  assert.ok(macPaths.includes(path.join('/tmp', 'discord-ipc-0')));
});

test('buildActivityPayload formats playing, paused, short title, and clear payloads', () => {
  const now = 1700000000000;
  const playing = buildActivityPayload(
    { title: 'Interstellar', subtitle: '4K HDR · Atmos', playing: true, startMs: now, endMs: now + 600000 },
    4242,
    'n1'
  );
  assert.equal(playing.cmd, 'SET_ACTIVITY');
  assert.equal(playing.nonce, 'n1');
  assert.equal(playing.args.pid, 4242);
  assert.equal(playing.args.activity.type, 3);
  assert.equal(playing.args.activity.details, 'Interstellar');
  assert.equal(playing.args.activity.state, '4K HDR · Atmos');
  assert.deepEqual(playing.args.activity.timestamps, { start: 1700000000, end: 1700000600 });
  assert.equal(playing.args.activity.assets.small_image, 'play');

  const paused = buildActivityPayload({ title: 'X', playing: false, startMs: now, endMs: now + 60000 }, 4242, 'n2');
  assert.ok(paused.args.activity.details.length >= 2);
  assert.equal(paused.args.activity.state, 'Paused');
  assert.equal(paused.args.activity.timestamps, undefined);
  assert.equal(paused.args.activity.assets.small_image, 'pause');

  const cleared = buildActivityPayload(null, 4242, 'n3');
  assert.equal(cleared.args.activity, null);
});

test('createDiscordRpc fails gracefully when Discord is not running', async () => {
  const missingSock = path.join(os.tmpdir(), `ep-missing-discord-${process.pid}-${Date.now()}.sock`);
  const rpc = createDiscordRpc({
    socketPaths: [missingSock],
    connectTimeoutMs: 150,
    handshakeTimeoutMs: 250,
    retryCooldownMs: 5000
  });
  try {
    // Clearing when disconnected is a fast no-op returning false.
    assert.equal(await rpc.clear(), false);
    assert.equal(rpc.isConnected(), false);
    // Setting presence when no Discord socket exists returns false without throwing.
    assert.equal(await rpc.setPresence({ title: 'Offline Movie', playing: true }), false);
    assert.equal(rpc.isConnected(), false);
  } finally {
    rpc.destroy();
  }
});

test('createDiscordRpc completes full handshake, PING/PONG, SET_ACTIVITY, and clear over local IPC', async () => {
  const sockPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\ep-discord-test-${process.pid}-${Date.now()}`
    : path.join(os.tmpdir(), `ep-discord-test-${process.pid}-${Date.now()}.sock`);

  if (process.platform !== 'win32') {
    try { fs.unlinkSync(sockPath); } catch {}
  }

  const received = [];
  let pongReceived = false;

  const server = net.createServer((conn) => {
    conn.on('error', () => {});
    let buf = Buffer.alloc(0);
    conn.on('data', (chunk) => {
      const dec = decodePackets(buf.length ? Buffer.concat([buf, chunk]) : chunk);
      buf = dec.remainder;
      for (const pkt of dec.packets) {
        received.push(pkt);
        if (pkt.op === OP_HANDSHAKE) {
          // Send READY in two split fragments to test client packet reassembly, followed by PING.
          const readyBuf = encodePacket(OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } });
          const pingBuf = encodePacket(OP_PING, { ping: 1 });
          if (!conn.destroyed && conn.writable) conn.write(readyBuf.subarray(0, 6));
          setTimeout(() => {
            if (!conn.destroyed && conn.writable) conn.write(Buffer.concat([readyBuf.subarray(6), pingBuf]));
          }, 10);
        } else if (pkt.op === OP_PONG) {
          pongReceived = true;
        } else if (pkt.op === OP_FRAME && pkt.data?.cmd === 'SET_ACTIVITY') {
          if (!conn.destroyed && conn.writable) {
            conn.write(encodePacket(OP_FRAME, {
              cmd: 'SET_ACTIVITY',
              nonce: pkt.data.nonce,
              data: pkt.data.args?.activity ?? null
            }));
          }
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });

  const rpc = createDiscordRpc({
    clientId: '999888777666555444',
    socketPaths: [sockPath],
    connectTimeoutMs: 500,
    handshakeTimeoutMs: 1000,
    ackTimeoutMs: 1000,
    retryCooldownMs: 0
  });

  try {
    const okSet = await rpc.setPresence({
      title: 'Dune: Part Two',
      subtitle: 'Movie · 4K Dolby Vision',
      playing: true,
      startMs: Date.now()
    });
    assert.equal(okSet, true);
    assert.equal(rpc.isConnected(), true);

    const okClear = await rpc.clear();
    assert.equal(okClear, true);

    // Re-set presence and verify destroy() automatically flushes a clear packet on quit.
    const okSet2 = await rpc.setPresence({ title: 'Blade Runner 2049', playing: true });
    assert.equal(okSet2, true);
    rpc.destroy();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(pongReceived, true);

    const handshake = received.find((p) => p.op === OP_HANDSHAKE);
    assert.ok(handshake);
    assert.equal(handshake.data.v, 1);
    assert.equal(handshake.data.client_id, '999888777666555444');

    const activities = received.filter((p) => p.op === OP_FRAME && p.data?.cmd === 'SET_ACTIVITY');
    assert.equal(activities.length, 4);
    assert.equal(activities[0].data.args.activity.details, 'Dune: Part Two');
    assert.equal(activities[0].data.args.activity.state, 'Movie · 4K Dolby Vision');
    assert.equal(activities[1].data.args.activity, null);
    assert.equal(activities[2].data.args.activity.details, 'Blade Runner 2049');
    assert.equal(activities[3].data.args.activity, null);
  } finally {
    rpc.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(sockPath); } catch {}
    }
  }
});
