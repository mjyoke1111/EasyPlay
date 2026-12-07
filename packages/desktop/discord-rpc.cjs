/* eslint-disable */
/**
 * Zero-dependency native Discord Local IPC Rich Presence client for easyPLAY Desktop.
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
const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
const MAX_PACKET_BYTES = 256 * 1024; // 256 KiB safety cap against oversized frame DoS
const MAX_RX_BUFFER_BYTES = MAX_PACKET_BYTES + 64 * 1024; // 320 KiB hard cap on unread rx buffer

function isValidClientId(id) {
  const s = String(id || '').trim();
  return Boolean(s && s !== DEFAULT_CLIENT_ID && DISCORD_SNOWFLAKE_RE.test(s));
}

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
  const cap = Number.isFinite(Number(maxPacketBytes)) && Number(maxPacketBytes) > 0
    ? Math.min(Math.floor(Number(maxPacketBytes)), MAX_PACKET_BYTES)
    : MAX_PACKET_BYTES;
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const op = buf.readUInt32LE(offset);
    const len = buf.readUInt32LE(offset + 4);
    if (len > cap) {
      return { packets: [], remainder: Buffer.alloc(0), protocolError: true };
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
  const state = sanitizeText(payload.subtitle, 128) || (playing ? 'Watching on easyPLAY' : 'Paused');
  const activity = {
    type: 3, // Watching
    details,
    state,
    assets: {
      large_image: 'easyplay',
      large_text: 'easyPLAY',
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
  const env = options.env || process.env;
  const customPaths = Array.isArray(options.socketPaths) ? options.socketPaths : null;
  const explicitClientId = options.clientId !== undefined ? String(options.clientId || '').trim() : '';
  const envClientId = String(env?.EASYPLAY_DISCORD_CLIENT_ID || '').trim();
  const hasValidExplicitId = Boolean(explicitClientId) && DISCORD_SNOWFLAKE_RE.test(explicitClientId);
  const hasValidEnvId = isValidClientId(envClientId);
  // Skip connecting to real Discord IPC pipes unless a valid non-placeholder client ID is configured.
  // Tests injecting custom `socketPaths` without an explicit/env ID remain enabled for local mock IPC.
  const enabled = explicitClientId
    ? hasValidExplicitId
    : envClientId
      ? hasValidEnvId
      : Boolean(customPaths);
  const clientId = (explicitClientId || (hasValidEnvId ? envClientId : '')) || DEFAULT_CLIENT_ID;
  const connectTimeoutMs = Math.max(100, Number(options.connectTimeoutMs) || 800);
  const handshakeTimeoutMs = Math.max(200, Number(options.handshakeTimeoutMs) || 2000);
  const ackTimeoutMs = Math.max(200, Number(options.ackTimeoutMs) || 1500);
  const baseBackoffMs = Math.max(
    0,
    options.baseBackoffMs !== undefined
      ? Number(options.baseBackoffMs) || 0
      : options.retryCooldownMs !== undefined
        ? Number(options.retryCooldownMs) || 0
        : 2_000
  );
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    options.maxBackoffMs !== undefined ? Number(options.maxBackoffMs) || 0 : Math.max(baseBackoffMs, 60_000)
  );
  const maxPacketBytes = Number.isFinite(Number(options.maxPacketBytes)) && Number(options.maxPacketBytes) > 0
    ? Math.min(Math.floor(Number(options.maxPacketBytes)), MAX_PACKET_BYTES)
    : MAX_PACKET_BYTES;
  const maxRxBufferBytes = Math.min(MAX_RX_BUFFER_BYTES, Math.max(maxPacketBytes + 8, maxPacketBytes + 64 * 1024));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
  const platform = options.platform || process.platform;

  let socket = null;
  let ready = false;
  let destroyed = false;
  let connectingPromise = null;
  let rxBuf = Buffer.alloc(0);
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  let lastPayloadKey = '';
  let lastSentAt = 0;
  let activeHandshakeAbort = null;
  const activeConnectAborts = new Set();
  const pendingAcks = new Map();

  function recordFailure() {
    if (destroyed) return;
    consecutiveFailures += 1;
    if (baseBackoffMs <= 0) {
      nextRetryAt = 0;
      return;
    }
    const exp = Math.min(consecutiveFailures - 1, 16);
    const delay = Math.min(maxBackoffMs, baseBackoffMs * (2 ** exp));
    nextRetryAt = now() + delay;
  }

  function resetBackoff() {
    consecutiveFailures = 0;
    nextRetryAt = 0;
  }

  function resolveAllPending(result) {
    for (const [, entry] of pendingAcks) {
      clearTimeout(entry.timer);
      entry.resolve(result);
    }
    pendingAcks.clear();
  }

  function cleanupSocket(sock) {
    if (sock && sock !== socket) {
      try { sock.removeAllListeners(); } catch {}
      try { sock.on('error', () => {}); } catch {}
      try { if (!sock.destroyed) sock.destroy(); } catch {}
      return;
    }
    const target = socket;
    socket = null;
    ready = false;
    rxBuf = Buffer.alloc(0);
    lastPayloadKey = '';
    lastSentAt = 0;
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
        activeConnectAborts.delete(abort);
        if (!result && sock) {
          try { sock.removeAllListeners(); } catch {}
          try { sock.on('error', () => {}); } catch {}
          try { if (!sock.destroyed) sock.destroy(); } catch {}
        }
        resolve(result);
      };
      const abort = () => done(null);
      activeConnectAborts.add(abort);
      const timer = setTimeout(() => done(null), connectTimeoutMs);
      timer.unref?.();
      try {
        sock = net.createConnection(ipcPath);
        sock.unref?.();
        sock.once('error', () => done(null));
        sock.once('close', () => done(null));
        sock.once('connect', () => {
          if (destroyed) return done(null);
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
        if (activeHandshakeAbort === abortHs) activeHandshakeAbort = null;
        if (!ok) {
          localBuf = Buffer.alloc(0);
          cleanupSocket(sock);
        }
        resolve(ok);
      };
      const abortHs = () => finishHandshake(false);
      activeHandshakeAbort = abortHs;

      const hsTimer = setTimeout(() => finishHandshake(false), handshakeTimeoutMs);
      hsTimer.unref?.();

      socket = sock;
      ready = false;
      rxBuf = Buffer.alloc(0);

      const handlePacket = (pkt) => {
        if (destroyed || socket !== sock || sock.destroyed) return;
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

      const failProtocol = () => {
        localBuf = Buffer.alloc(0);
        if (!hsSettled) {
          finishHandshake(false);
        } else {
          cleanupSocket(sock);
          recordFailure();
        }
      };

      sock.on('data', (chunk) => {
        if (destroyed || socket !== sock || sock.destroyed) return;
        const prev = hsSettled ? rxBuf : localBuf;
        // Enforce hard rx buffer cap before concatenating to prevent memory exhaustion DoS.
        if (prev.length + chunk.length > maxRxBufferBytes) {
          failProtocol();
          return;
        }
        const merged = prev.length ? Buffer.concat([prev, chunk]) : chunk;
        const decoded = decodePackets(merged, maxPacketBytes);
        if (decoded.protocolError || decoded.remainder.length > maxPacketBytes + 8) {
          failProtocol();
          return;
        }
        if (hsSettled) {
          rxBuf = decoded.remainder;
        } else {
          localBuf = decoded.remainder;
        }
        for (const pkt of decoded.packets) {
          if (destroyed || socket !== sock || sock.destroyed) break;
          handlePacket(pkt);
          if (hsSettled && localBuf.length && !destroyed && socket === sock && !sock.destroyed) {
            if (rxBuf.length + localBuf.length > maxRxBufferBytes) {
              failProtocol();
              return;
            }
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
    if (destroyed || !enabled) return false;
    if (socket && ready && !socket.destroyed) return true;
    if (connectingPromise) return connectingPromise;
    if (nextRetryAt > 0 && now() < nextRetryAt) {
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
            resetBackoff();
            return true;
          }
        }
        recordFailure();
        return false;
      } catch {
        recordFailure();
        return false;
      } finally {
        connectingPromise = null;
      }
    })();

    return connectingPromise;
  }

  function sendFrame(frame) {
    return new Promise((resolve) => {
      if (destroyed || !socket || !ready || socket.destroyed) return resolve(false);
      const nonce = frame.nonce;
      const timer = setTimeout(() => {
        pendingAcks.delete(nonce);
        // Write succeeded and socket is still alive; treat timeout as non-fatal.
        resolve(Boolean(!destroyed && socket && ready && !socket.destroyed));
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
    if (destroyed || !enabled) return false;
    const frame = buildActivityPayload(payload, pid);
    const isClear = frame.args.activity === null;
    if (isClear) {
      lastPayloadKey = '';
      lastSentAt = 0;
      if (!socket || !ready || socket.destroyed) return false;
      return sendFrame(frame);
    }

    const key = JSON.stringify(frame.args.activity);
    const ts = now();
    if (ready && socket && !socket.destroyed && key === lastPayloadKey && ts - lastSentAt < 1000) {
      return true;
    }

    const connected = await ensureConnected();
    if (!connected || destroyed) return false;

    const ok = await sendFrame(frame);
    if (ok) {
      lastPayloadKey = key;
      lastSentAt = now();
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
    resetBackoff();
    const target = socket;
    const wasReady = ready;
    socket = null;
    ready = false;
    rxBuf = Buffer.alloc(0);
    for (const abortConnect of [...activeConnectAborts]) {
      try { abortConnect(); } catch {}
    }
    activeConnectAborts.clear();
    if (activeHandshakeAbort) {
      const abortHs = activeHandshakeAbort;
      activeHandshakeAbort = null;
      try { abortHs(); } catch {}
    }
    resolveAllPending(false);
    if (target) {
      try { target.removeAllListeners(); } catch {}
      try { target.on('error', () => {}); } catch {}
      try { target.unref?.(); } catch {}
      if (hadActivePresence && wasReady && !target.destroyed && target.writable) {
        try {
          target.end(encodePacket(OP_FRAME, buildActivityPayload(null, pid)));
          const forceDestroy = setTimeout(() => {
            try { if (!target.destroyed) target.destroy(); } catch {}
          }, 250);
          forceDestroy.unref?.();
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
    isEnabled: () => enabled,
    isConnected: () => Boolean(!destroyed && socket && ready && !socket.destroyed),
    getBackoffState: () => ({ consecutiveFailures, nextRetryAt, baseBackoffMs, maxBackoffMs })
  };
}

module.exports = {
  OP_HANDSHAKE,
  OP_FRAME,
  OP_CLOSE,
  OP_PING,
  OP_PONG,
  DEFAULT_CLIENT_ID,
  isValidClientId,
  MAX_PACKET_BYTES,
  MAX_RX_BUFFER_BYTES,
  encodePacket,
  decodePackets,
  getCandidateIpcPaths,
  buildActivityPayload,
  createDiscordRpc
};
