/* eslint-disable */
/**
 * Zero-dependency native Discord Local IPC Rich Presence client for Easy Play Desktop.
 *
 * Speaks Discord's local IPC pipe directly over `node:net`:
 *   - Windows: \\.\pipe\discord-ipc-0..9
 *   - Linux / macOS: $XDG_RUNTIME_DIR / $TMPDIR / $TMP / $TEMP / /tmp (plus Linux Snap/Flatpak paths)
 *
 * Completely non-fatal when Discord is not running, lazy-connects only on first
 * non-null presence update, unrefs its socket so it never blocks shutdown, and
 * auto-clears presence on stop/quit.
 */
'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

const DEFAULT_CLIENT_ID = '1348920145678901234';
const MAX_PACKET_BYTES = 1024 * 1024; // 1 MiB safety cap

function encodePacket(op, data) {
  const payload = Buffer.from(JSON.stringify(data ?? {}), 'utf8');
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(op >>> 0, 0);
  header.writeUInt32LE(payload.length >>> 0, 4);
  return Buffer.concat([header, payload]);
}

function decodePackets(buf, maxPacketBytes = MAX_PACKET_BYTES) {
  const packets = [];
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { packets, remainder: Buffer.alloc(0), protocolError: false };
  }
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const op = buf.readUInt32LE(offset);
    const len = buf.readUInt32LE(offset + 4);
    if (len > maxPacketBytes) {
      return { packets, remainder: Buffer.alloc(0), protocolError: true };
    }
    if (offset + 8 + len > buf.length) break;
    const raw = buf.subarray(offset + 8, offset + 8 + len).toString('utf8');
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    packets.push({ op, data });
    offset += 8 + len;
  }
  const remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
  return { packets, remainder, protocolError: false };
}

function getCandidateIpcPaths(platform = process.platform, env = process.env) {
  const paths = [];
  if (platform === 'win32') {
    for (let i = 0; i < 10; i++) paths.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    return paths;
  }
  const seenDirs = new Set();
  const dirs = [];
  const pushDir = (d) => {
    if (typeof d !== 'string') return;
    const clean = d.trim();
    if (!clean || seenDirs.has(clean)) return;
    seenDirs.add(clean);
    dirs.push(clean);
  };

  pushDir(env?.XDG_RUNTIME_DIR);
  if (platform === 'linux' && env?.XDG_RUNTIME_DIR) {
    const xdg = env.XDG_RUNTIME_DIR.trim();
    if (xdg) {
      pushDir(path.join(xdg, 'app', 'com.discordapp.Discord'));
      pushDir(path.join(xdg, 'snap.discord'));
      pushDir(path.join(xdg, '.flatpak', 'com.discordapp.Discord', 'xdg-run'));
    }
  }
  pushDir(env?.TMPDIR);
  pushDir(env?.TMP);
  pushDir(env?.TEMP);
  try { pushDir(os.tmpdir()); } catch {}
  pushDir('/tmp');

  const seenPaths = new Set();
  for (const dir of dirs) {
    for (let i = 0; i < 10; i++) {
      const candidate = path.join(dir, `discord-ipc-${i}`);
      if (!seenPaths.has(candidate)) {
        seenPaths.add(candidate);
        paths.push(candidate);
      }
    }
  }
  return paths;
}

function sanitizeText(val, maxLen = 128) {
  if (val == null) return '';
  const cleaned = String(val).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const clipped = cleaned.slice(0, maxLen);
  // Discord RPC requires details/state strings to be at least 2 characters when provided.
  return clipped.length === 1 ? `${clipped}\u200B` : clipped;
}

function normalizeTimestampSec(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return undefined;
  return val > 1e11 ? Math.floor(val / 1000) : Math.floor(val);
}

function makeNonce() {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {}
  return `ep-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildActivityPayload(payload, pid = process.pid, nonce = makeNonce()) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  if (!payload || typeof payload !== 'object') {
    return { cmd: 'SET_ACTIVITY', args: { pid: safePid, activity: null }, nonce };
  }
  const details = sanitizeText(payload.title, 128);
  if (!details) {
    return { cmd: 'SET_ACTIVITY', args: { pid: safePid, activity: null }, nonce };
  }
  const playing = payload.playing !== false;
  const state = sanitizeText(payload.subtitle, 128) || (playing ? 'Watching on Easy Play' : 'Paused');
  const activity = {
    type: 3, // Watching
    details,
    state,
    assets: {
      large_image: 'easyplay',
      large_text: 'Easy Play',
      small_image: playing ? 'play' : 'pause',
      small_text: playing ? 'Playing' : 'Paused'
    },
    instance: false
  };
  if (playing) {
    const start = normalizeTimestampSec(payload.startMs);
    const end = normalizeTimestampSec(payload.endMs);
    if (start !== undefined || end !== undefined) {
      const timestamps = {};
      if (start !== undefined) timestamps.start = start;
      if (end !== undefined && (start === undefined || end >= start)) timestamps.end = end;
      if (Object.keys(timestamps).length > 0) activity.timestamps = timestamps;
    }
  }
  return { cmd: 'SET_ACTIVITY', args: { pid: safePid, activity }, nonce };
}

function createDiscordRpc(options = {}) {
  const clientId = String(options.clientId || process.env.EASYPLAY_DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID).trim() || DEFAULT_CLIENT_ID;
  const connectTimeoutMs = Math.max(100, Number(options.connectTimeoutMs) || 800);
  const handshakeTimeoutMs = Math.max(200, Number(options.handshakeTimeoutMs) || 2000);
  const ackTimeoutMs = Math.max(200, Number(options.ackTimeoutMs) || 1500);
  const retryCooldownMs = Math.max(0, options.retryCooldownMs !== undefined ? Number(options.retryCooldownMs) : 15_000);
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const customPaths = Array.isArray(options.socketPaths) ? options.socketPaths : null;

  let socket = null;
  let ready = false;
  let destroyed = false;
  let connectingPromise = null;
  let rxBuf = Buffer.alloc(0);
  let lastFailedAt = 0;
  let lastPayloadKey = '';
  let lastSentAt = 0;
  const pendingAcks = new Map();

  function resolveAllPending(result) {
    for (const [, entry] of pendingAcks) {
      clearTimeout(entry.timer);
      entry.resolve(result);
    }
    pendingAcks.clear();
  }

  function cleanupSocket(sock) {
    if (sock && sock !== socket) {
      try { sock.destroy(); } catch {}
      return;
    }
    const target = socket;
    socket = null;
    ready = false;
    rxBuf = Buffer.alloc(0);
    resolveAllPending(false);
    if (target) {
      try { target.removeAllListeners(); } catch {}
      try { target.on('error', () => {}); } catch {}
      try { if (!target.destroyed) target.destroy(); } catch {}
    }
  }

  function safeWrite(sock, buf) {
    if (!sock || sock.destroyed || !sock.writable) return false;
    try {
      sock.write(buf);
      return true;
    } catch {
      return false;
    }
  }

  function tryConnectPath(ipcPath) {
    return new Promise((resolve) => {
      if (destroyed) return resolve(null);
      const isWinPipe = ipcPath.startsWith('\\\\.\\pipe\\');
      if (!isWinPipe) {
        try {
          if (!fs.existsSync(ipcPath)) return resolve(null);
        } catch {
          return resolve(null);
        }
      }
      let settled = false;
      let sock = null;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result && sock) {
          try { sock.destroy(); } catch {}
        }
        resolve(result);
      };
      const timer = setTimeout(() => done(null), connectTimeoutMs);
      timer.unref?.();
      try {
        sock = net.createConnection(ipcPath);
        sock.unref?.();
        sock.once('error', () => done(null));
        sock.once('close', () => done(null));
        sock.once('connect', () => {
          // Keep a no-op error listener attached immediately so Node never throws unhandled 'error'.
          sock.on('error', () => {});
          done(sock);
        });
      } catch {
        done(null);
      }
    });
  }

  function attachAndHandshake(sock) {
    return new Promise((resolve) => {
      if (destroyed || !sock || sock.destroyed) {
        try { sock?.destroy(); } catch {}
        return resolve(false);
      }
      let hsSettled = false;
      let localBuf = Buffer.alloc(0);

      const finishHandshake = (ok) => {
        if (hsSettled) return;
        hsSettled = true;
        clearTimeout(hsTimer);
        if (!ok) {
          cleanupSocket(sock);
        }
        resolve(ok);
      };

      const hsTimer = setTimeout(() => finishHandshake(false), handshakeTimeoutMs);
      hsTimer.unref?.();

      socket = sock;
      ready = false;
      rxBuf = Buffer.alloc(0);

      const handlePacket = (pkt) => {
        if (pkt.op === OP_PING) {
          safeWrite(sock, encodePacket(OP_PONG, pkt.data || {}));
          return;
        }
        if (pkt.op === OP_CLOSE) {
          if (!hsSettled) finishHandshake(false);
          else cleanupSocket(sock);
          return;
        }
        if (pkt.op !== OP_FRAME) return;
        const msg = pkt.data;
        if (!msg || typeof msg !== 'object') return;

        if (!hsSettled) {
          if (msg.evt === 'READY' || (msg.cmd === 'DISPATCH' && msg.evt === 'READY')) {
            ready = true;
            finishHandshake(true);
            return;
          }
          if (msg.evt === 'ERROR') {
            finishHandshake(false);
            return;
          }
          return;
        }

        if (typeof msg.nonce === 'string' && pendingAcks.has(msg.nonce)) {
          const entry = pendingAcks.get(msg.nonce);
          pendingAcks.delete(msg.nonce);
          clearTimeout(entry.timer);
          entry.resolve(msg.evt !== 'ERROR');
        }
      };

      sock.on('data', (chunk) => {
        const merged = hsSettled
          ? (rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk)
          : (localBuf.length ? Buffer.concat([localBuf, chunk]) : chunk);
        const decoded = decodePackets(merged);
        if (decoded.protocolError) {
          if (!hsSettled) finishHandshake(false);
          else cleanupSocket(sock);
          return;
        }
        if (hsSettled) {
          rxBuf = decoded.remainder;
        } else {
          localBuf = decoded.remainder;
        }
        for (const pkt of decoded.packets) {
          handlePacket(pkt);
          if (hsSettled && localBuf.length) {
            rxBuf = rxBuf.length ? Buffer.concat([rxBuf, localBuf]) : localBuf;
            localBuf = Buffer.alloc(0);
          }
        }
      });

      const onDisconnect = () => {
        if (!hsSettled) finishHandshake(false);
        else cleanupSocket(sock);
      };
      sock.on('close', onDisconnect);
      sock.on('end', onDisconnect);
      sock.on('error', onDisconnect);

      const wrote = safeWrite(sock, encodePacket(OP_HANDSHAKE, { v: 1, client_id: clientId }));
      if (!wrote) finishHandshake(false);
    });
  }

  async function ensureConnected() {
    if (destroyed) return false;
    if (socket && ready && !socket.destroyed) return true;
    if (connectingPromise) return connectingPromise;
    if (lastFailedAt && retryCooldownMs > 0 && Date.now() - lastFailedAt < retryCooldownMs) {
      return false;
    }

    connectingPromise = (async () => {
      try {
        const candidates = customPaths || getCandidateIpcPaths(platform, env);
        for (const ipcPath of candidates) {
          if (destroyed) return false;
          const sock = await tryConnectPath(ipcPath);
          if (!sock) continue;
          const ok = await attachAndHandshake(sock);
          if (ok) {
            lastFailedAt = 0;
            return true;
          }
        }
        lastFailedAt = Date.now();
        return false;
      } catch {
        lastFailedAt = Date.now();
        return false;
      } finally {
        connectingPromise = null;
      }
    })();

    return connectingPromise;
  }

  function sendFrame(frame) {
    return new Promise((resolve) => {
      if (!socket || !ready || socket.destroyed) return resolve(false);
      const nonce = frame.nonce;
      const timer = setTimeout(() => {
        pendingAcks.delete(nonce);
        // Write succeeded and socket is still alive; treat timeout as non-fatal.
        resolve(Boolean(socket && ready && !socket.destroyed));
      }, ackTimeoutMs);
      timer.unref?.();
      pendingAcks.set(nonce, { resolve, timer });
      if (!safeWrite(socket, encodePacket(OP_FRAME, frame))) {
        pendingAcks.delete(nonce);
        clearTimeout(timer);
        cleanupSocket(socket);
        resolve(false);
      }
    });
  }

  async function setPresence(payload) {
    if (destroyed) return false;
    const frame = buildActivityPayload(payload, pid);
    const isClear = frame.args.activity === null;
    if (isClear) {
      lastPayloadKey = '';
      lastSentAt = 0;
      if (!socket || !ready || socket.destroyed) return false;
      return sendFrame(frame);
    }

    const key = JSON.stringify(frame.args.activity);
    const now = Date.now();
    if (ready && socket && !socket.destroyed && key === lastPayloadKey && now - lastSentAt < 1000) {
      return true;
    }

    const connected = await ensureConnected();
    if (!connected) return false;

    const ok = await sendFrame(frame);
    if (ok) {
      lastPayloadKey = key;
      lastSentAt = Date.now();
    }
    return ok;
  }

  function clear() {
    return setPresence(null);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    const hadActivePresence = Boolean(lastPayloadKey);
    lastPayloadKey = '';
    lastSentAt = 0;
    const target = socket;
    const wasReady = ready;
    socket = null;
    ready = false;
    rxBuf = Buffer.alloc(0);
    resolveAllPending(false);
    if (target) {
      try { target.removeAllListeners(); } catch {}
      try { target.on('error', () => {}); } catch {}
      try { target.unref?.(); } catch {}
      if (hadActivePresence && wasReady && !target.destroyed && target.writable) {
        try {
          target.end(encodePacket(OP_FRAME, buildActivityPayload(null, pid)));
          return;
        } catch {}
      }
      try { target.end(); } catch {}
      try { target.destroy(); } catch {}
    }
  }

  return {
    setPresence,
    clear,
    destroy,
    isConnected: () => Boolean(socket && ready && !socket.destroyed)
  };
}

module.exports = {
  OP_HANDSHAKE,
  OP_FRAME,
  OP_CLOSE,
  OP_PING,
  OP_PONG,
  DEFAULT_CLIENT_ID,
  encodePacket,
  decodePackets,
  getCandidateIpcPaths,
  buildActivityPayload,
  createDiscordRpc
};
