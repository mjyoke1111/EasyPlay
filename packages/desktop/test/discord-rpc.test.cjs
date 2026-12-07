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
  OP_CLOSE,
  OP_PING,
  OP_PONG,
  DEFAULT_CLIENT_ID,
  isValidClientId,
  MAX_PACKET_BYTES,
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
  assert.equal(MAX_PACKET_BYTES, 256 * 1024);

  const bogus = Buffer.alloc(16);
  bogus.writeUInt32LE(OP_FRAME, 0);
  bogus.writeUInt32LE(MAX_PACKET_BYTES + 1, 4); // 256 KiB + 1 > cap
  const res = decodePackets(bogus);
  assert.equal(res.protocolError, true);
  assert.equal(res.packets.length, 0);

  // Exact 256 KiB payload boundary must still be accepted.
  const exactPayload = JSON.stringify({ pad: 'a'.repeat(MAX_PACKET_BYTES - 10) });
  assert.equal(Buffer.byteLength(exactPayload, 'utf8'), MAX_PACKET_BYTES);
  const hdr = Buffer.allocUnsafe(8);
  hdr.writeUInt32LE(OP_FRAME, 0);
  hdr.writeUInt32LE(MAX_PACKET_BYTES, 4);
  const okRes = decodePackets(Buffer.concat([hdr, Buffer.from(exactPayload, 'utf8')]));
  assert.equal(okRes.protocolError, false);
  assert.equal(okRes.packets.length, 1);
  assert.equal(okRes.packets[0].data.pad.length, MAX_PACKET_BYTES - 10);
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
    for (let i = 0; i < 40 && received.filter((p) => p.op === OP_FRAME && p.data?.cmd === 'SET_ACTIVITY').length < 4; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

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

function makeTempIpcPath(label) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\ep-discord-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    : path.join(os.tmpdir(), `ep-discord-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sock`);
}

function cleanupIpcPath(p) {
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(p); } catch {}
  }
}

test('createDiscordRpc disconnects immediately when rogue peer sends oversized frame header', async () => {
  const sockPath = makeTempIpcPath('oversize');
  cleanupIpcPath(sockPath);

  let mode = 'handshake-oversize';
  const server = net.createServer((conn) => {
    conn.on('error', () => {});
    let buf = Buffer.alloc(0);
    conn.on('data', (chunk) => {
      const dec = decodePackets(buf.length ? Buffer.concat([buf, chunk]) : chunk);
      buf = dec.remainder;
      for (const pkt of dec.packets) {
        if (pkt.op === OP_HANDSHAKE) {
          if (mode === 'handshake-oversize') {
            const rogueHdr = Buffer.alloc(16);
            rogueHdr.writeUInt32LE(OP_FRAME, 0);
            rogueHdr.writeUInt32LE(512 * 1024, 4); // 512 KiB > 256 KiB cap
            conn.write(rogueHdr);
          } else {
            conn.write(encodePacket(OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }));
          }
        } else if (pkt.op === OP_FRAME && mode === 'post-handshake-oversize') {
          const rogueHdr = Buffer.alloc(16);
          rogueHdr.writeUInt32LE(OP_FRAME, 0);
          rogueHdr.writeUInt32LE(MAX_PACKET_BYTES + 4096, 4);
          conn.write(rogueHdr);
        } else if (pkt.op === OP_FRAME && mode === 'raw-flood') {
          // Valid header length within 256 KiB cap, but flood > 320 KiB total rx buffer.
          const flood = Buffer.alloc(400 * 1024, 0x41);
          flood.writeUInt32LE(OP_FRAME, 0);
          flood.writeUInt32LE(200 * 1024, 4);
          conn.write(flood);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });

  const rpc = createDiscordRpc({
    socketPaths: [sockPath],
    connectTimeoutMs: 400,
    handshakeTimeoutMs: 800,
    ackTimeoutMs: 800,
    retryCooldownMs: 0
  });

  try {
    // Oversized frame during handshake fails cleanly and disconnects.
    const res1 = await rpc.setPresence({ title: 'Rogue Handshake', playing: true });
    assert.equal(res1, false);
    assert.equal(rpc.isConnected(), false);

    // Oversized frame after READY tears down the socket and rejects pending ack cleanly.
    mode = 'post-handshake-oversize';
    const res2 = await rpc.setPresence({ title: 'Rogue Post-Ready', playing: true });
    assert.equal(res2, false);
    assert.equal(rpc.isConnected(), false);

    // Raw rx buffer flood (> MAX_RX_BUFFER_BYTES) after READY tears down immediately.
    mode = 'raw-flood';
    const res3 = await rpc.setPresence({ title: 'Rogue Raw Flood', playing: true });
    assert.equal(res3, false);
    assert.equal(rpc.isConnected(), false);
  } finally {
    rpc.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    cleanupIpcPath(sockPath);
  }
});

test('createDiscordRpc applies exponential backoff on repeated failures and resets on recovery', async () => {
  const sockPath = makeTempIpcPath('backoff');
  cleanupIpcPath(sockPath);

  let fakeNow = 10_000;
  const rpc = createDiscordRpc({
    socketPaths: [sockPath],
    connectTimeoutMs: 100,
    handshakeTimeoutMs: 200,
    ackTimeoutMs: 300,
    baseBackoffMs: 1000,
    maxBackoffMs: 4000,
    now: () => fakeNow
  });

  let server = null;
  try {
    // Failure #1 -> 1000ms backoff (nextRetryAt = 11_000)
    assert.equal(await rpc.setPresence({ title: 'Movie 1', playing: true }), false);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 1);
    assert.equal(rpc.getBackoffState().nextRetryAt, 11_000);

    // Within backoff window -> short-circuits without incrementing failure count
    fakeNow = 10_500;
    assert.equal(await rpc.setPresence({ title: 'Movie 1', playing: true }), false);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 1);

    // Failure #2 at t=11_000 -> 2000ms backoff (nextRetryAt = 13_000)
    fakeNow = 11_000;
    assert.equal(await rpc.setPresence({ title: 'Movie 2', playing: true }), false);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 2);
    assert.equal(rpc.getBackoffState().nextRetryAt, 13_000);

    // Failure #3 at t=13_000 -> 4000ms backoff (nextRetryAt = 17_000)
    fakeNow = 13_000;
    assert.equal(await rpc.setPresence({ title: 'Movie 3', playing: true }), false);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 3);
    assert.equal(rpc.getBackoffState().nextRetryAt, 17_000);

    // Failure #4 at t=17_000 -> capped at maxBackoffMs=4000 (nextRetryAt = 21_000)
    fakeNow = 17_000;
    assert.equal(await rpc.setPresence({ title: 'Movie 4', playing: true }), false);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 4);
    assert.equal(rpc.getBackoffState().nextRetryAt, 21_000);

    // Start Discord IPC server and advance past backoff -> connects and resets backoff
    server = net.createServer((conn) => {
      conn.on('error', () => {});
      let buf = Buffer.alloc(0);
      conn.on('data', (chunk) => {
        const dec = decodePackets(buf.length ? Buffer.concat([buf, chunk]) : chunk);
        buf = dec.remainder;
        for (const pkt of dec.packets) {
          if (pkt.op === OP_HANDSHAKE) {
            conn.write(encodePacket(OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }));
          } else if (pkt.op === OP_FRAME && pkt.data?.cmd === 'SET_ACTIVITY') {
            conn.write(encodePacket(OP_FRAME, { cmd: 'SET_ACTIVITY', nonce: pkt.data.nonce, data: {} }));
          }
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, resolve);
    });

    fakeNow = 21_000;
    assert.equal(await rpc.setPresence({ title: 'Recovered Movie', playing: true }), true);
    assert.equal(rpc.isConnected(), true);
    assert.equal(rpc.getBackoffState().consecutiveFailures, 0);
    assert.equal(rpc.getBackoffState().nextRetryAt, 0);
  } finally {
    rpc.destroy();
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    cleanupIpcPath(sockPath);
  }
});

test('createDiscordRpc reconnects cleanly after Discord restarts and aborts cleanly on destroy()', async () => {
  const sockPath = makeTempIpcPath('restart');
  cleanupIpcPath(sockPath);

  const activeConns = new Set();
  let handshakes = 0;
  let stallHandshake = false;

  const startServer = async () => {
    const srv = net.createServer((conn) => {
      activeConns.add(conn);
      conn.on('close', () => activeConns.delete(conn));
      conn.on('error', () => {});
      let buf = Buffer.alloc(0);
      conn.on('data', (chunk) => {
        const dec = decodePackets(buf.length ? Buffer.concat([buf, chunk]) : chunk);
        buf = dec.remainder;
        for (const pkt of dec.packets) {
          if (pkt.op === OP_HANDSHAKE) {
            handshakes += 1;
            if (!stallHandshake) {
              conn.write(encodePacket(OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }));
            }
          } else if (pkt.op === OP_FRAME && pkt.data?.cmd === 'SET_ACTIVITY') {
            conn.write(encodePacket(OP_FRAME, { cmd: 'SET_ACTIVITY', nonce: pkt.data.nonce, data: {} }));
          }
        }
      });
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(sockPath, resolve);
    });
    return srv;
  };

  let server = await startServer();
  const rpc = createDiscordRpc({
    socketPaths: [sockPath],
    connectTimeoutMs: 400,
    handshakeTimeoutMs: 2500,
    ackTimeoutMs: 800,
    retryCooldownMs: 0
  });

  try {
    assert.equal(await rpc.setPresence({ title: 'Session One', playing: true }), true);
    assert.equal(rpc.isConnected(), true);
    assert.equal(handshakes, 1);

    // Simulate Discord closing / restarting
    for (const c of activeConns) c.destroy();
    for (let i = 0; i < 40 && rpc.isConnected(); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(rpc.isConnected(), false);

    // Clearing while Discord is down returns false without reconnecting
    assert.equal(await rpc.clear(), false);
    assert.equal(handshakes, 1);

    // Setting same title after Discord restart must reconnect and send presence
    assert.equal(await rpc.setPresence({ title: 'Session One', playing: true }), true);
    assert.equal(rpc.isConnected(), true);
    assert.equal(handshakes, 2);

    // Force disconnect, stall next handshake, then call destroy() — must abort immediately without waiting 2500ms
    for (const c of activeConns) c.destroy();
    for (let i = 0; i < 40 && rpc.isConnected(); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    stallHandshake = true;

    const t0 = Date.now();
    const pending = rpc.setPresence({ title: 'Stalled', playing: true });
    await new Promise((r) => setTimeout(r, 40));
    rpc.destroy();
    const settled = await pending;
    const elapsed = Date.now() - t0;

    assert.equal(settled, false);
    assert.equal(rpc.isConnected(), false);
    assert.ok(elapsed < 1000, `destroy() should abort in-flight handshake immediately (took ${elapsed}ms)`);

    // Post-destroy calls are idempotent and non-throwing
    assert.equal(await rpc.setPresence({ title: 'After Destroy', playing: true }), false);
    assert.equal(await rpc.clear(), false);
    assert.doesNotThrow(() => rpc.destroy());
  } finally {
    rpc.destroy();
    for (const c of activeConns) c.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    cleanupIpcPath(sockPath);
  }
});

test('createDiscordRpc skips connecting in production unless a valid non-placeholder EASYPLAY_DISCORD_CLIENT_ID is configured', async () => {
  assert.equal(isValidClientId(''), false);
  assert.equal(isValidClientId(DEFAULT_CLIENT_ID), false);
  assert.equal(isValidClientId('not-a-snowflake'), false);
  assert.equal(isValidClientId('123456789012345678'), true);

  const unconfigured = createDiscordRpc({ env: {} });
  assert.equal(unconfigured.isEnabled(), false);
  assert.equal(await unconfigured.setPresence({ title: 'No Client ID', playing: true }), false);
  unconfigured.destroy();

  const placeholderEnv = createDiscordRpc({ env: { EASYPLAY_DISCORD_CLIENT_ID: DEFAULT_CLIENT_ID } });
  assert.equal(placeholderEnv.isEnabled(), false);
  assert.equal(await placeholderEnv.setPresence({ title: 'Placeholder ID', playing: true }), false);
  placeholderEnv.destroy();

  const validEnv = createDiscordRpc({ env: { EASYPLAY_DISCORD_CLIENT_ID: '123456789012345678' } });
  assert.equal(validEnv.isEnabled(), true);
  validEnv.destroy();
});
