/**
 * Serverless Watch Party relay for standalone devices (phones/TVs without an easyPLAY host).
 *
 * Emulates the host server's Watch Party WebSocket protocol on top of a public, keyless
 * MQTT-over-WebSocket broker. Room topics are derived from a SHA-256 of the room code and every
 * payload is AES-GCM encrypted with a key derived from the code, so the broker only ever sees
 * opaque bytes. Events are re-dispatched as the same `easyplay:party-*` window events the server
 * path uses, so the Watch Party UI and the WebRTC voice/video mesh work unchanged.
 */

import type { StreamType } from '@easyplay/core';
import { normalizePartyCode, sanitizePartyHeaders } from './player/party-utils';

export type PartyAmbiance = 'cinema' | 'living' | 'drivein' | 'neon';

export interface PartyMediaMeta {
  imdb?: string;
  tmdb?: string;
  season?: number;
  episode?: number;
  poster?: string;
  backdrop?: string;
  name?: string;
  anime?: boolean;
}

export interface PartyQueueItem {
  id: string;
  title: string;
  url: string;
  type: StreamType;
  addedBy: string;
  addedAt: number;
}

export interface PartyPollOption {
  id: string;
  text: string;
  votes: string[];
}

export interface PartyPoll {
  id: string;
  question: string;
  options: PartyPollOption[];
  createdBy: string;
  createdAt: number;
  closed?: boolean;
}

export const BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESENCE_TTL_MS = 45_000;
const HEARTBEAT_MS = 15_000;
const MAX_QUEUE_ITEMS = 30;
const ALLOWED_AMBIANCES: readonly PartyAmbiance[] = ['cinema', 'living', 'drivein', 'neon'];
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '🎉', '😢', '👏'];
const LOCAL_STREAM_PREFIX = '/api/local/stream/';

export interface RelayRoomMeta {
  code: string;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  allowGuestControl: boolean;
  locked?: boolean;
  roomName?: string;
  ambiance?: PartyAmbiance;
  queue?: PartyQueueItem[];
  poll?: PartyPoll | null;
  media?: PartyMediaMeta;
  hostPub?: string;
  sig?: string;
  createdAt: number;
}

interface RelayState { playing: boolean; time: number; rate: number; updatedAt: number }
interface RelayChat { name: string; text: string; at: number }

type Envelope =
  | { k: 'hello' | 'here' | 'bye'; peerId: string; name: string; audio?: boolean; video?: boolean; screen?: boolean; host?: boolean; hostPub?: string; sig?: string }
  | { k: 'state'; state: RelayState; host: boolean; hostPub?: string; sig?: string }
  | { k: 'chat'; from?: string; name: string; text: string; at: number }
  | { k: 'media'; peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean }
  | { k: 'react'; from?: string; name: string; emoji: string; at: number }
  | { k: 'kick'; peerId: string; hostPub?: string; sig?: string }
  | { k: 'queue'; from: string; queue: PartyQueueItem[]; host?: boolean; hostPub?: string; sig?: string }
  | { k: 'media-change'; from: string; title: string; url: string; type: string; queue: PartyQueueItem[]; state: RelayState; host?: boolean; hostPub?: string; sig?: string }
  | { k: 'poll'; from: string; poll: PartyPoll | null }
  | { k: 'poll-vote'; from: string; pollId: string; optionId: string }
  | { k: 'typing'; peerId: string; name: string; typing: boolean }
  | { k: 'activity'; from: string; kind: 'coin' | 'dice' | 'pick'; by: string; result: string; summaryText: string; at: number }
  | { k: 'meta-req'; from: string }
  | { k: 'meta-res'; from: string; meta: RelayRoomMeta; state?: RelayState }
  | { k: 'ended'; by: string; hostPub?: string; sig?: string }
  | { k: 'signal'; from: string; to: string; data: unknown };

function sanitizeRoomName(raw: unknown): string {
  return String(raw ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 60);
}

function sanitizeAmbiance(raw: unknown): PartyAmbiance | null {
  const val = String(raw ?? '').trim().toLowerCase();
  return (ALLOWED_AMBIANCES as readonly string[]).includes(val) ? (val as PartyAmbiance) : null;
}

function sanitizeQueueType(raw: unknown): StreamType {
  const val = String(raw ?? '').trim().toLowerCase();
  return val === 'hls' || val === 'dash' || val === 'mp4' || val === 'ts' ? val : 'hls';
}

function sanitizeMediaMeta(raw: unknown): PartyMediaMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: PartyMediaMeta = {};
  let has = false;
  const str = (v: unknown, max: number): string => String(v ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, max);
  const httpUrl = (v: unknown): string => {
    const s = str(v, 512);
    return /^https?:\/\/[^/\s]/i.test(s) ? s : '';
  };
  const imdb = str(src.imdb, 32);
  if (imdb) { out.imdb = imdb; has = true; }
  const tmdb = str(src.tmdb, 32);
  if (tmdb) { out.tmdb = tmdb; has = true; }
  const name = str(src.name, 160);
  if (name) { out.name = name; has = true; }
  const poster = httpUrl(src.poster);
  if (poster) { out.poster = poster; has = true; }
  const backdrop = httpUrl(src.backdrop);
  if (backdrop) { out.backdrop = backdrop; has = true; }
  const season = Number(src.season);
  if (isFinite(season) && season > 0 && season < 1000) { out.season = Math.floor(season); has = true; }
  const episode = Number(src.episode);
  if (isFinite(episode) && episode > 0 && episode < 10000) { out.episode = Math.floor(episode); has = true; }
  if (src.anime === true) { out.anime = true; has = true; }
  return has ? out : undefined;
}

export function isValidPartyUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  if (/^(?:javascript|file|data|blob|vbscript):/i.test(raw)) return false;
  return /^https?:\/\/[^/\s]/i.test(raw) || (raw.startsWith(LOCAL_STREAM_PREFIX) && raw.length > LOCAL_STREAM_PREFIX.length);
}

export function mergePollVote(poll: PartyPoll | null | undefined, voterId: string, optionId: string): PartyPoll | null {
  if (!poll || poll.closed || !voterId || !optionId) return poll ? clonePoll(poll) : null;
  if (!poll.options.some((o) => o.id === optionId)) return clonePoll(poll);
  return {
    ...poll,
    options: poll.options.map((o) => {
      const seen = new Set<string>();
      const votes: string[] = [];
      for (const id of o.votes) {
        if (id && id !== voterId && !seen.has(id)) {
          seen.add(id);
          votes.push(id);
        }
      }
      if (o.id === optionId && !seen.has(voterId)) votes.push(voterId);
      return { ...o, votes };
    })
  };
}

function setTimerSafe(fn: () => void, ms: number): number {
  return typeof window !== 'undefined' && typeof window.setTimeout === 'function'
    ? window.setTimeout(fn, ms)
    : (setTimeout(fn, ms) as unknown as number);
}
function clearTimerSafe(id: number): void {
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(id);
  else clearTimeout(id);
}
function setIntervalSafe(fn: () => void, ms: number): number {
  return typeof window !== 'undefined' && typeof window.setInterval === 'function'
    ? window.setInterval(fn, ms)
    : (setInterval(fn, ms) as unknown as number);
}
function clearIntervalSafe(id: number): void {
  if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') window.clearInterval(id);
  else clearInterval(id);
}

function clonePoll(poll: PartyPoll | null | undefined): PartyPoll | null {
  if (!poll) return null;
  return {
    ...poll,
    options: poll.options.map((o) => ({ ...o, votes: [...o.votes] }))
  };
}

function sanitizeQueue(raw: unknown): PartyQueueItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((q) => q && isValidPartyUrl(String((q as { url?: unknown }).url ?? ''))) as PartyQueueItem[];
}

// ---------------- minimal MQTT 3.1.1 over WebSocket (QoS 0) ----------------
const enc = new TextEncoder();
const dec = new TextDecoder();

function mqttStr(s: string): Uint8Array {
  const b = enc.encode(s);
  const out = new Uint8Array(b.length + 2);
  out[0] = b.length >> 8; out[1] = b.length & 255; out.set(b, 2);
  return out;
}
// TS 7's lib.dom types require ArrayBuffer-backed views at the WebSocket and
// WebCrypto boundaries. These byte arrays are built from buffers whose backing
// store is only known at runtime, so hand the DOM a view it accepts.
type BytesView = Uint8Array<ArrayBufferLike>;
const domBytes = (b: BytesView): BufferSource => b as unknown as BufferSource;

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function remainingLength(n: number): Uint8Array {
  const o: number[] = [];
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; o.push(d); } while (n > 0);
  return new Uint8Array(o);
}
function packet(header: number, body: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([header]), remainingLength(body.length), body]);
}

export class MiniMqtt {
  private ws: WebSocket | null = null;
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private readonly subs = new Set<string>();
  private brokerIdx: number;
  private pingTimer = 0;
  private retryTimer = 0;
  private retryAttempt = 0;
  private closed = false;
  private connected = false;
  private readonly queue: Uint8Array[] = [];
  private pid = 1;
  onMessage: (topic: string, payload: Uint8Array, retain: boolean) => void = () => undefined;
  onConnect: () => void = () => undefined;

  constructor(brokerIdx = 0) {
    this.brokerIdx = ((brokerIdx % BROKERS.length) + BROKERS.length) % BROKERS.length;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getBrokerIndex(): number {
    return this.brokerIdx;
  }

  setBrokerIndex(idx: number): void {
    this.brokerIdx = ((idx % BROKERS.length) + BROKERS.length) % BROKERS.length;
  }

  connect(): void {
    if (this.closed) return;
    let ws: WebSocket;
    try { ws = new WebSocket(BROKERS[this.brokerIdx], ['mqtt']); } catch { this.retry(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const clientId = `ep${Math.random().toString(36).slice(2, 12)}`;
    ws.onopen = () => {
      this.retryAttempt = 0;
      ws.send(domBytes(packet(0x10, concatBytes([mqttStr('MQTT'), new Uint8Array([4, 2, 0, 60]), mqttStr(clientId)]))));
    };
    ws.onmessage = (e) => {
      const data = e.data instanceof ArrayBuffer
        ? new Uint8Array(e.data)
        : new Uint8Array(e.data as ArrayBufferLike);
      this.feed(data);
    };
    ws.onclose = () => {
      this.connected = false;
      clearIntervalSafe(this.pingTimer);
      // Stay pinned to the room's deterministic broker so peers never split across unbridged clusters.
      if (!this.closed) this.retry();
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }

  private retry(): void {
    clearTimerSafe(this.retryTimer);
    const delay = Math.min(10_000, 1500 + this.retryAttempt * 1000);
    this.retryAttempt += 1;
    this.retryTimer = setTimerSafe(() => this.connect(), delay);
  }

  private feed(chunk: Uint8Array): void {
    this.buf = this.buf.length ? concatBytes([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      let mult = 1, len = 0, i = 1, byte = 0;
      do {
        if (i >= this.buf.length) return;
        byte = this.buf[i++];
        len += (byte & 127) * mult;
        mult *= 128;
      } while (byte & 128);
      if (this.buf.length < i + len) return;
      const type = this.buf[0] >> 4;
      const qos = (this.buf[0] >> 1) & 3;
      const retain = (this.buf[0] & 1) === 1;
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      if (type === 2) {
        this.connected = true;
        for (const t of this.subs) this.sendSub(t);
        for (const q of this.queue.splice(0)) this.ws?.send(domBytes(q));
        clearIntervalSafe(this.pingTimer);
        this.pingTimer = setIntervalSafe(() => { try { this.ws?.send(new Uint8Array([0xc0, 0])); } catch { /* ignore */ } }, 30_000);
        this.onConnect();
      } else if (type === 3) {
        const tl = (body[0] << 8) | body[1];
        const topic = dec.decode(body.subarray(2, 2 + tl));
        const off = 2 + tl + (qos > 0 ? 2 : 0);
        this.onMessage(topic, body.slice(off), retain);
      }
    }
  }

  private sendSub(topic: string): void {
    this.pid = (this.pid % 65000) + 1;
    try { this.ws?.send(domBytes(packet(0x82, concatBytes([new Uint8Array([this.pid >> 8, this.pid & 255]), mqttStr(topic), new Uint8Array([0])])))); } catch { /* ignore */ }
  }

  subscribe(topic: string): void {
    this.subs.add(topic);
    if (this.connected) this.sendSub(topic);
  }

  publish(topic: string, payload: Uint8Array, retain = false): void {
    const p = packet(0x30 | (retain ? 1 : 0), concatBytes([mqttStr(topic), payload]));
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(domBytes(p)); } catch { this.queue.push(p); }
    } else if (this.queue.length < 64) this.queue.push(p);
  }

  stopPing(): void {
    clearIntervalSafe(this.pingTimer);
    clearTimerSafe(this.retryTimer);
    this.pingTimer = 0;
    this.retryTimer = 0;
  }

  close(): void {
    this.closed = true;
    this.stopPing();
    try { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array([0xe0, 0])); } catch { /* ignore */ }
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

// ---------------- crypto helpers (ES2017 pure-JS fallbacks for Smart TV / HTTP LAN) ----------------
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

export function sha256Js(data: Uint8Array): Uint8Array {
  const len = data.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const hiBits = Math.floor(len / 0x20000000) >>> 0;
  const loBits = (len << 3) >>> 0;
  buf[paddedLen - 8] = (hiBits >>> 24) & 255; buf[paddedLen - 7] = (hiBits >>> 16) & 255;
  buf[paddedLen - 6] = (hiBits >>> 8) & 255; buf[paddedLen - 5] = hiBits & 255;
  buf[paddedLen - 4] = (loBits >>> 24) & 255; buf[paddedLen - 3] = (loBits >>> 16) & 255;
  buf[paddedLen - 2] = (loBits >>> 8) & 255; buf[paddedLen - 1] = loBits & 255;
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (hs[i] >>> 24) & 255; out[i * 4 + 1] = (hs[i] >>> 16) & 255;
    out[i * 4 + 2] = (hs[i] >>> 8) & 255; out[i * 4 + 3] = hs[i] & 255;
  }
  return out;
}

function bytesHex(u: Uint8Array): string {
  let out = '';
  for (let i = 0; i < u.length; i++) out += u[i].toString(16).padStart(2, '0');
  return out;
}
function hexBytes(h: string): Uint8Array | null {
  if (!h || (h.length & 1) !== 0 || !/^[0-9a-f]+$/i.test(h)) return null;
  const out = new Uint8Array(h.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function subtle(): SubtleCrypto | null {
  try { return (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null; } catch { return null; }
}
function randBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(out);
      return out;
    }
  } catch { /* fallback */ }
  for (let i = 0; i < n; i++) out[i] = (Math.random() * 256) | 0;
  return out;
}
export async function sha256Hex(s: string): Promise<string> {
  const sc = subtle();
  if (sc) return bytesHex(new Uint8Array(await sc.digest('SHA-256', enc.encode(s))));
  return bytesHex(sha256Js(enc.encode(s)));
}
export async function selectBrokerIndex(code: string): Promise<number> {
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const hashHex = await sha256Hex(`easyplay-party-topic:${norm}`);
  return parseInt(hashHex.slice(0, 8), 16) % BROKERS.length;
}

// Pure-JS AES-256-GCM (NIST FIPS-197 + SP 800-38D, identical wire format to WebCrypto AES-GCM)
const AES_SBOX = (() => {
  const s = new Uint8Array(256);
  const gfInv = (a: number): number => {
    if (!a) return 0;
    let p = 1, b = a;
    for (let e = 254; e > 0; e >>= 1) {
      if (e & 1) {
        let r = 0, x = p, y = b;
        for (let k = 0; k < 8; k++) { if (y & 1) r ^= x; const hi = x & 0x80; x = (x << 1) & 255; if (hi) x ^= 0x1b; y >>= 1; }
        p = r;
      }
      let r2 = 0, x2 = b, y2 = b;
      for (let k = 0; k < 8; k++) { if (y2 & 1) r2 ^= x2; const hi = x2 & 0x80; x2 = (x2 << 1) & 255; if (hi) x2 ^= 0x1b; y2 >>= 1; }
      b = r2;
    }
    return p;
  };
  for (let i = 0; i < 256; i++) {
    const v = gfInv(i);
    const rot = (x: number, n: number): number => ((x << n) | (x >>> (8 - n))) & 255;
    s[i] = v ^ rot(v, 1) ^ rot(v, 2) ^ rot(v, 3) ^ rot(v, 4) ^ 0x63;
  }
  return s;
})();
const AES_RCON = [0, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

function aes256Expand(key: Uint8Array): Uint8Array {
  const rk = new Uint8Array(240);
  rk.set(key.subarray(0, 32));
  for (let i = 8; i < 60; i++) {
    const o = i * 4, p = (i - 1) * 4, q = (i - 8) * 4;
    let t0 = rk[p], t1 = rk[p + 1], t2 = rk[p + 2], t3 = rk[p + 3];
    if (i % 8 === 0) {
      const k0 = AES_SBOX[t1] ^ AES_RCON[i / 8], k1 = AES_SBOX[t2], k2 = AES_SBOX[t3], k3 = AES_SBOX[t0];
      t0 = k0; t1 = k1; t2 = k2; t3 = k3;
    } else if (i % 8 === 4) {
      t0 = AES_SBOX[t0]; t1 = AES_SBOX[t1]; t2 = AES_SBOX[t2]; t3 = AES_SBOX[t3];
    }
    rk[o] = rk[q] ^ t0; rk[o + 1] = rk[q + 1] ^ t1; rk[o + 2] = rk[q + 2] ^ t2; rk[o + 3] = rk[q + 3] ^ t3;
  }
  return rk;
}

function aes256Block(rk: Uint8Array, inp: Uint8Array): Uint8Array {
  const s = new Uint8Array(inp);
  for (let i = 0; i < 16; i++) s[i] ^= rk[i];
  const xtime = (x: number): number => ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 255;
  for (let r = 1; r <= 14; r++) {
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (r < 14) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const xr = a0 ^ a1 ^ a2 ^ a3;
        s[c] ^= xr ^ xtime(a0 ^ a1); s[c + 1] ^= xr ^ xtime(a1 ^ a2);
        s[c + 2] ^= xr ^ xtime(a2 ^ a3); s[c + 3] ^= xr ^ xtime(a3 ^ a0);
      }
    }
    const ro = r * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[ro + i];
  }
  return s;
}

function gf128Mul(x: Uint8Array, y: Uint8Array): Uint8Array {
  const z = new Uint8Array(16);
  const v = new Uint8Array(y);
  for (let i = 0; i < 128; i++) {
    if ((x[i >> 3] >> (7 - (i & 7))) & 1) {
      for (let j = 0; j < 16; j++) z[j] ^= v[j];
    }
    const lsb = v[15] & 1;
    let carry = 0;
    for (let j = 0; j < 16; j++) {
      const nxt = v[j] & 1;
      v[j] = (v[j] >>> 1) | carry;
      carry = nxt ? 0x80 : 0;
    }
    if (lsb) v[0] ^= 0xe1;
  }
  return z;
}

function ghash(H: Uint8Array, ct: Uint8Array): Uint8Array {
  let y: Uint8Array<ArrayBufferLike> = new Uint8Array(16);
  const blk = new Uint8Array(16);
  for (let off = 0; off < ct.length; off += 16) {
    blk.fill(0);
    const slice = ct.subarray(off, Math.min(ct.length, off + 16));
    blk.set(slice);
    for (let j = 0; j < 16; j++) y[j] ^= blk[j];
    y = gf128Mul(y, H);
  }
  blk.fill(0);
  const hiBits = Math.floor((ct.length * 8) / 0x100000000) >>> 0;
  const loBits = (ct.length * 8) >>> 0;
  blk[8] = (hiBits >>> 24) & 255; blk[9] = (hiBits >>> 16) & 255; blk[10] = (hiBits >>> 8) & 255; blk[11] = hiBits & 255;
  blk[12] = (loBits >>> 24) & 255; blk[13] = (loBits >>> 16) & 255; blk[14] = (loBits >>> 8) & 255; blk[15] = loBits & 255;
  for (let j = 0; j < 16; j++) y[j] ^= blk[j];
  return gf128Mul(y, H);
}

function gctr(rk: Uint8Array, icb: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  const cb = new Uint8Array(icb);
  for (let off = 0; off < input.length; off += 16) {
    const ks = aes256Block(rk, cb);
    const n = Math.min(16, input.length - off);
    for (let j = 0; j < n; j++) out[off + j] = input[off + j] ^ ks[j];
    for (let c = 15; c >= 12; c--) { cb[c] = (cb[c] + 1) & 255; if (cb[c] !== 0) break; }
  }
  return out;
}

export function aes256GcmEncryptJs(key32: Uint8Array, iv12: Uint8Array, plain: Uint8Array): Uint8Array {
  const rk = aes256Expand(key32);
  const H = aes256Block(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12.subarray(0, 12));
  j0[15] = 1;
  const icb = new Uint8Array(j0);
  icb[15] = 2;
  const ct = gctr(rk, icb, plain);
  const tagMask = aes256Block(rk, j0);
  const auth = ghash(H, ct);
  const out = new Uint8Array(ct.length + 16);
  out.set(ct);
  for (let i = 0; i < 16; i++) out[ct.length + i] = auth[i] ^ tagMask[i];
  return out;
}

export function aes256GcmDecryptJs(key32: Uint8Array, iv12: Uint8Array, ctAndTag: Uint8Array): Uint8Array | null {
  if (ctAndTag.length < 16) return null;
  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);
  const rk = aes256Expand(key32);
  const H = aes256Block(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12.subarray(0, 12));
  j0[15] = 1;
  const tagMask = aes256Block(rk, j0);
  const auth = ghash(H, ct);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= tag[i] ^ (auth[i] ^ tagMask[i]);
  if (diff !== 0) return null;
  const icb = new Uint8Array(j0);
  icb[15] = 2;
  return gctr(rk, icb, ct);
}

// Pure-JS SHA-512 + RFC 8032 Ed25519 (Float64Array limbs, zero 64-bit literals for ES2017 TVs)
const SHA512_K = [
  0x428a2f98, 0xd728ae22, 0x71374491, 0x23ef65cd, 0xb5c0fbcf, 0xec4d3b2f, 0xe9b5dba5, 0x8189dbbc,
  0x3956c25b, 0xf348b538, 0x59f111f1, 0xb605d019, 0x923f82a4, 0xaf194f9b, 0xab1c5ed5, 0xda6d8118,
  0xd807aa98, 0xa3030242, 0x12835b01, 0x45706fbe, 0x243185be, 0x4ee4b28c, 0x550c7dc3, 0xd5ffb4e2,
  0x72be5d74, 0xf27b896f, 0x80deb1fe, 0x3b1696b1, 0x9bdc06a7, 0x25c71235, 0xc19bf174, 0xcf692694,
  0xe49b69c1, 0x9ef14ad2, 0xefbe4786, 0x384f25e3, 0x0fc19dc6, 0x8b8cd5b5, 0x240ca1cc, 0x77ac9c65,
  0x2de92c6f, 0x592b0275, 0x4a7484aa, 0x6ea6e483, 0x5cb0a9dc, 0xbd41fbd4, 0x76f988da, 0x831153b5,
  0x983e5152, 0xee66dfab, 0xa831c66d, 0x2db43210, 0xb00327c8, 0x98fb213f, 0xbf597fc7, 0xbeef0ee4,
  0xc6e00bf3, 0x3da88fc2, 0xd5a79147, 0x930aa725, 0x06ca6351, 0xe003826f, 0x14292967, 0x0a0e6e70,
  0x27b70a85, 0x46d22ffc, 0x2e1b2138, 0x5c26c926, 0x4d2c6dfc, 0x5ac42aed, 0x53380d13, 0x9d95b3df,
  0x650a7354, 0x8baf63de, 0x766a0abb, 0x3c77b2a8, 0x81c2c92e, 0x47edaee6, 0x92722c85, 0x1482353b,
  0xa2bfe8a1, 0x4cf10364, 0xa81a664b, 0xbc423001, 0xc24b8b70, 0xd0f89791, 0xc76c51a3, 0x0654be30,
  0xd192e819, 0xd6ef5218, 0xd6990624, 0x5565a910, 0xf40e3585, 0x5771202a, 0x106aa070, 0x32bbd1b8,
  0x19a4c116, 0xb8d2d0c8, 0x1e376c08, 0x5141ab53, 0x2748774c, 0xdf8eeb99, 0x34b0bcb5, 0xe19b48a8,
  0x391c0cb3, 0xc5c95a63, 0x4ed8aa4a, 0xe3418acb, 0x5b9cca4f, 0x7763e373, 0x682e6ff3, 0xd6b2b8a3,
  0x748f82ee, 0x5defb2fc, 0x78a5636f, 0x43172f60, 0x84c87814, 0xa1f0ab72, 0x8cc70208, 0x1a6439ec,
  0x90befffa, 0x23631e28, 0xa4506ceb, 0xde82bde9, 0xbef9a3f7, 0xb2c67915, 0xc67178f2, 0xe372532b,
  0xca273ece, 0xea26619c, 0xd186b8c7, 0x21c0c207, 0xeada7dd6, 0xcde0eb1e, 0xf57d4f7f, 0xee6ed178,
  0x06f067aa, 0x72176fba, 0x0a637dc5, 0xa2c898a6, 0x113f9804, 0xbef90dae, 0x1b710b35, 0x131c471b,
  0x28db77f5, 0x23047d84, 0x32caab7b, 0x40c72493, 0x3c9ebe0a, 0x15c9bebc, 0x431d67c4, 0x9c100d4c,
  0x4cc5d4be, 0xcb3e42b6, 0x597f299c, 0xfc657e2a, 0x5fcb6fab, 0x3ad6faec, 0x6c44198c, 0x4a475817
];

function sha512Js(data: Uint8Array): Uint8Array {
  const len = data.length;
  const paddedLen = Math.ceil((len + 17) / 128) * 128;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const hiBits = Math.floor(len / 0x20000000) >>> 0;
  const loBits = (len << 3) >>> 0;
  buf[paddedLen - 8] = (hiBits >>> 24) & 255; buf[paddedLen - 7] = (hiBits >>> 16) & 255;
  buf[paddedLen - 6] = (hiBits >>> 8) & 255; buf[paddedLen - 5] = hiBits & 255;
  buf[paddedLen - 4] = (loBits >>> 24) & 255; buf[paddedLen - 3] = (loBits >>> 16) & 255;
  buf[paddedLen - 2] = (loBits >>> 8) & 255; buf[paddedLen - 1] = loBits & 255;
  const H = new Uint32Array([
    0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 0xa54ff53a, 0x5f1d36f1,
    0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f, 0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179
  ]);
  const wh = new Uint32Array(80);
  const wl = new Uint32Array(80);
  const r = new Uint32Array(16);
  const rh = (ah: number, al: number, n: number): number => n < 32 ? ((ah >>> n) | (al << (32 - n))) >>> 0 : (n === 32 ? al : ((al >>> (n - 32)) | (ah << (64 - n))) >>> 0);
  const rl = (ah: number, al: number, n: number): number => n < 32 ? ((al >>> n) | (ah << (32 - n))) >>> 0 : (n === 32 ? ah : ((ah >>> (n - 32)) | (al << (64 - n))) >>> 0);
  for (let off = 0; off < paddedLen; off += 128) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 8;
      wh[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
      wl[i] = ((buf[j + 4] << 24) | (buf[j + 5] << 16) | (buf[j + 6] << 8) | buf[j + 7]) >>> 0;
    }
    for (let i = 16; i < 80; i++) {
      const ah = wh[i - 15], al = wl[i - 15], bh = wh[i - 2], bl = wl[i - 2];
      const s0h = (rh(ah, al, 1) ^ rh(ah, al, 8) ^ (ah >>> 7)) >>> 0;
      const s0l = (rl(ah, al, 1) ^ rl(ah, al, 8) ^ ((al >>> 7) | (ah << 25))) >>> 0;
      const s1h = (rh(bh, bl, 19) ^ rh(bh, bl, 61) ^ (bh >>> 6)) >>> 0;
      const s1l = (rl(bh, bl, 19) ^ rl(bh, bl, 61) ^ ((bl >>> 6) | (bh << 26))) >>> 0;
      const loSum = (wl[i - 16] >>> 0) + (s0l >>> 0) + (wl[i - 7] >>> 0) + (s1l >>> 0);
      wl[i] = loSum >>> 0;
      wh[i] = ((wh[i - 16] >>> 0) + (s0h >>> 0) + (wh[i - 7] >>> 0) + (s1h >>> 0) + Math.floor(loSum / 0x100000000)) >>> 0;
    }
    r.set(H);
    for (let i = 0; i < 80; i++) {
      const ah = r[0], al = r[1], bh = r[2], bl = r[3], ch = r[4], cl = r[5], dh = r[6], dl = r[7];
      const eh = r[8], el = r[9], fh = r[10], fl = r[11], gh = r[12], gl = r[13], hh = r[14], hl = r[15];
      const S1h = (rh(eh, el, 14) ^ rh(eh, el, 18) ^ rh(eh, el, 41)) >>> 0;
      const S1l = (rl(eh, el, 14) ^ rl(eh, el, 18) ^ rl(eh, el, 41)) >>> 0;
      const chh = ((eh & fh) ^ (~eh & gh)) >>> 0, chl = ((el & fl) ^ (~el & gl)) >>> 0;
      const kh = SHA512_K[i * 2], kl = SHA512_K[i * 2 + 1];
      const t1lo = (hl >>> 0) + S1l + chl + (kl >>> 0) + (wl[i] >>> 0);
      const t1l = t1lo >>> 0;
      const t1h = ((hh >>> 0) + S1h + chh + (kh >>> 0) + (wh[i] >>> 0) + Math.floor(t1lo / 0x100000000)) >>> 0;
      const S0h = (rh(ah, al, 28) ^ rh(ah, al, 34) ^ rh(ah, al, 39)) >>> 0;
      const S0l = (rl(ah, al, 28) ^ rl(ah, al, 34) ^ rl(ah, al, 39)) >>> 0;
      const majh = ((ah & bh) ^ (ah & ch) ^ (bh & ch)) >>> 0, majl = ((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0;
      const t2lo = S0l + majl;
      const t2l = t2lo >>> 0;
      const t2h = (S0h + majh + Math.floor(t2lo / 0x100000000)) >>> 0;
      r[14] = gh; r[15] = gl; r[12] = fh; r[13] = fl; r[10] = eh; r[11] = el;
      const elo = (dl >>> 0) + t1l;
      r[9] = elo >>> 0; r[8] = ((dh >>> 0) + t1h + Math.floor(elo / 0x100000000)) >>> 0;
      r[6] = ch; r[7] = cl; r[4] = bh; r[5] = bl; r[2] = ah; r[3] = al;
      const alo = t1l + t2l;
      r[1] = alo >>> 0; r[0] = (t1h + t2h + Math.floor(alo / 0x100000000)) >>> 0;
    }
    for (let i = 0; i < 16; i += 2) {
      const lo = (H[i + 1] >>> 0) + (r[i + 1] >>> 0);
      H[i + 1] = lo >>> 0;
      H[i] = ((H[i] >>> 0) + (r[i] >>> 0) + Math.floor(lo / 0x100000000)) >>> 0;
    }
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    out[i * 4] = (H[i] >>> 24) & 255; out[i * 4 + 1] = (H[i] >>> 16) & 255;
    out[i * 4 + 2] = (H[i] >>> 8) & 255; out[i * 4 + 3] = H[i] & 255;
  }
  return out;
}

const gf = (init?: number[]): Float64Array => {
  const r = new Float64Array(16);
  if (init) for (let i = 0; i < init.length; i++) r[i] = init[i];
  return r;
};
const GF0 = gf();
const GF1 = gf([1]);
const ED_D = gf([0x78a3, 0x1359, 0x4dca, 0x75eb, 0xd8ab, 0x4141, 0x0a4d, 0x0070, 0xe898, 0x7779, 0x4079, 0x8cc7, 0xfe73, 0x2b6f, 0x6cee, 0x5203]);
const ED_D2 = gf([0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2, 0x198e, 0xfce7, 0x56df, 0xd9dc, 0x2406]);
const ED_X = gf([0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231, 0xc0a4, 0x53fe, 0xcd6e, 0x36d3, 0x2169]);
const ED_Y = gf([0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666]);
const ED_I = gf([0xa0b0, 0x4a0e, 0x1b27, 0xc4ee, 0xe478, 0xad2f, 0x1806, 0x2f43, 0xd7a7, 0x3dfb, 0x0099, 0x2b4d, 0xdf0b, 0x4fc1, 0x2480, 0x2b83]);
const ED_L = [0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10];

function gfAdd(o: Float64Array, a: Float64Array, b: Float64Array): void { for (let i = 0; i < 16; i++) o[i] = a[i] + b[i]; }
function gfSub(o: Float64Array, a: Float64Array, b: Float64Array): void { for (let i = 0; i < 16; i++) o[i] = a[i] - b[i]; }
function gfSet(r: Float64Array, a: Float64Array): void { for (let i = 0; i < 16; i++) r[i] = a[i]; }
function gfCar(o: Float64Array): void {
  for (let i = 0; i < 16; i++) {
    o[i] += 65536;
    const c = Math.floor(o[i] / 65536);
    o[i < 15 ? i + 1 : 0] += c - 1 + (i === 15 ? 37 * (c - 1) : 0);
    o[i] -= c * 65536;
  }
}
function gfSel(p: Float64Array, q: Float64Array, b: number): void {
  const c = ~(b - 1);
  for (let i = 0; i < 16; i++) { const t = c & (p[i] ^ q[i]); p[i] ^= t; q[i] ^= t; }
}
function gfMul(o: Float64Array, a: Float64Array, b: Float64Array): void {
  const t = new Float64Array(31);
  for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) t[i + j] += a[i] * b[j];
  for (let i = 0; i < 15; i++) t[i] += 38 * t[i + 16];
  for (let i = 0; i < 16; i++) o[i] = t[i];
  gfCar(o); gfCar(o);
}
function gfSq(o: Float64Array, a: Float64Array): void { gfMul(o, a, a); }
function gfInv(o: Float64Array, i: Float64Array): void {
  const c = gf();
  gfSet(c, i);
  for (let a = 253; a >= 0; a--) {
    gfSq(c, c);
    if (a !== 2 && a !== 4) gfMul(c, c, i);
  }
  gfSet(o, c);
}
function gfPow2523(o: Float64Array, i: Float64Array): void {
  const c = gf();
  gfSet(c, i);
  for (let a = 250; a >= 0; a--) {
    gfSq(c, c);
    if (a !== 1) gfMul(c, c, i);
  }
  gfSet(o, c);
}
function gfPack(o: Uint8Array, n: Float64Array): void {
  const t = gf(), m = gf();
  gfSet(t, n); gfCar(t); gfCar(t); gfCar(t);
  for (let j = 0; j < 2; j++) {
    m[0] = t[0] - 0xffed;
    for (let i = 1; i < 15; i++) { m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1); m[i - 1] &= 0xffff; }
    m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
    const b = (m[15] >> 16) & 1;
    m[14] &= 0xffff;
    gfSel(t, m, 1 - b);
  }
  for (let i = 0; i < 16; i++) { o[2 * i] = t[i] & 0xff; o[2 * i + 1] = t[i] >> 8; }
}
function gfUnpack(o: Float64Array, n: Uint8Array): void {
  for (let i = 0; i < 16; i++) o[i] = n[2 * i] + (n[2 * i + 1] << 8);
  o[15] &= 0x7fff;
}
function gfNeq(a: Float64Array, b: Float64Array): number {
  const c = new Uint8Array(32), d = new Uint8Array(32);
  gfPack(c, a); gfPack(d, b);
  let x = 0;
  for (let i = 0; i < 32; i++) x |= c[i] ^ d[i];
  return (1 & ((x - 1) >>> 8)) ^ 1;
}
function gfPar(a: Float64Array): number {
  const d = new Uint8Array(32);
  gfPack(d, a);
  return d[0] & 1;
}
function edAdd(p: [Float64Array, Float64Array, Float64Array, Float64Array], q: [Float64Array, Float64Array, Float64Array, Float64Array]): void {
  const a = gf(), b = gf(), c = gf(), d = gf(), e = gf(), f = gf(), g = gf(), h = gf(), t = gf();
  gfSub(a, p[1], p[0]); gfSub(t, q[1], q[0]); gfMul(a, a, t);
  gfAdd(b, p[0], p[1]); gfAdd(t, q[0], q[1]); gfMul(b, b, t);
  gfMul(c, p[3], q[3]); gfMul(c, c, ED_D2);
  gfMul(d, p[2], q[2]); gfAdd(d, d, d);
  gfSub(e, b, a); gfSub(f, d, c); gfAdd(g, d, c); gfAdd(h, b, a);
  gfMul(p[0], e, f); gfMul(p[1], h, g); gfMul(p[2], g, f); gfMul(p[3], e, h);
}
function edCswap(p: [Float64Array, Float64Array, Float64Array, Float64Array], q: [Float64Array, Float64Array, Float64Array, Float64Array], b: number): void {
  for (let i = 0; i < 4; i++) gfSel(p[i], q[i], b);
}
function edPack(r: Uint8Array, p: [Float64Array, Float64Array, Float64Array, Float64Array]): void {
  const tx = gf(), ty = gf(), zi = gf();
  gfInv(zi, p[2]); gfMul(tx, p[0], zi); gfMul(ty, p[1], zi);
  gfPack(r, ty);
  r[31] ^= gfPar(tx) << 7;
}
function edScalarMult(p: [Float64Array, Float64Array, Float64Array, Float64Array], q: [Float64Array, Float64Array, Float64Array, Float64Array], s: Uint8Array): void {
  gfSet(p[0], GF0); gfSet(p[1], GF1); gfSet(p[2], GF1); gfSet(p[3], GF0);
  for (let i = 255; i >= 0; i--) {
    const b = (s[i >> 3] >> (i & 7)) & 1;
    edCswap(p, q, b); edAdd(q, p); edAdd(p, p); edCswap(p, q, b);
  }
}
function edScalarBase(p: [Float64Array, Float64Array, Float64Array, Float64Array], s: Uint8Array): void {
  const q: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
  gfSet(q[0], ED_X); gfSet(q[1], ED_Y); gfSet(q[2], GF1); gfMul(q[3], ED_X, ED_Y);
  edScalarMult(p, q, s);
}
function edUnpackNeg(r: [Float64Array, Float64Array, Float64Array, Float64Array], p: Uint8Array): number {
  const t = gf(), chk = gf(), num = gf(), den = gf(), den2 = gf(), den4 = gf(), den6 = gf();
  gfSet(r[2], GF1);
  gfUnpack(r[1], p);
  gfSq(num, r[1]);
  gfMul(den, num, ED_D);
  gfSub(num, num, r[2]);
  gfAdd(den, r[2], den);
  gfSq(den2, den); gfSq(den4, den2); gfMul(den6, den4, den2);
  gfMul(t, den6, num); gfMul(t, t, den);
  gfPow2523(t, t);
  gfMul(t, t, num); gfMul(t, t, den); gfMul(t, t, den); gfMul(r[0], t, den);
  gfSq(chk, r[0]); gfMul(chk, chk, den);
  if (gfNeq(chk, num)) gfMul(r[0], r[0], ED_I);
  gfSq(chk, r[0]); gfMul(chk, chk, den);
  if (gfNeq(chk, num)) return -1;
  if (gfPar(r[0]) === (p[31] >> 7)) gfSub(r[0], GF0, r[0]);
  gfMul(r[3], r[0], r[1]);
  return 0;
}
function edModL(r: Uint8Array, x: Float64Array): void {
  let carry = 0;
  for (let i = 63; i >= 32; i--) {
    carry = 0;
    let k = i - 12;
    for (let j = i - 32; j < k; j++) {
      x[j] += carry - 16 * x[i] * ED_L[j - (i - 32)];
      carry = Math.floor((x[j] + 128) / 256);
      x[j] -= carry * 256;
    }
    x[k] += carry;
    x[i] = 0;
  }
  carry = 0;
  for (let j = 0; j < 32; j++) {
    x[j] += carry - (x[31] >> 4) * ED_L[j];
    carry = x[j] >> 8;
    x[j] &= 255;
  }
  for (let j = 0; j < 32; j++) x[j] -= carry * ED_L[j];
  for (let i = 0; i < 32; i++) { x[i + 1] += x[i] >> 8; r[i] = x[i] & 255; }
}
function edReduce(r: Uint8Array): void {
  const x = new Float64Array(64);
  for (let i = 0; i < 64; i++) x[i] = r[i];
  for (let i = 0; i < 64; i++) r[i] = 0;
  edModL(r, x);
}
export function ed25519KeypairFromSeed(seed32: Uint8Array): { pub: Uint8Array; priv: Uint8Array } {
  const d = sha512Js(seed32.subarray(0, 32));
  d[0] &= 248; d[31] &= 127; d[31] |= 64;
  const p: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
  edScalarBase(p, d);
  const pub = new Uint8Array(32);
  edPack(pub, p);
  const priv = new Uint8Array(64);
  priv.set(seed32.subarray(0, 32));
  priv.set(pub, 32);
  return { pub, priv };
}
export function ed25519Sign(msg: Uint8Array, seed32: Uint8Array, pub32?: Uint8Array): Uint8Array {
  const d = sha512Js(seed32.subarray(0, 32));
  d[0] &= 248; d[31] &= 127; d[31] |= 64;
  let pk = pub32;
  if (!pk) {
    const bp: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
    edScalarBase(bp, d);
    pk = new Uint8Array(32);
    edPack(pk, bp);
  }
  const rHash = sha512Js(concatBytes([d.subarray(32, 64), msg]));
  edReduce(rHash);
  const p: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
  edScalarBase(p, rHash);
  const R = new Uint8Array(32);
  edPack(R, p);
  const hHash = sha512Js(concatBytes([R, pk.subarray(0, 32), msg]));
  edReduce(hHash);
  const x = new Float64Array(64);
  for (let i = 0; i < 32; i++) x[i] = rHash[i];
  for (let i = 0; i < 32; i++) for (let j = 0; j < 32; j++) x[i + j] += hHash[i] * d[j];
  const S = new Uint8Array(32);
  edModL(S, x);
  return concatBytes([R, S]);
}
function isCanonicalScalar(s: Uint8Array): boolean {
  if (s.length !== 32) return false;
  for (let i = 31; i >= 0; i--) {
    if (s[i] < ED_L[i]) return true;
    if (s[i] > ED_L[i]) return false;
  }
  return false;
}
export function ed25519Verify(msg: Uint8Array, sig64: Uint8Array, pub32: Uint8Array): boolean {
  if (sig64.length !== 64 || pub32.length !== 32) return false;
  const R = sig64.subarray(0, 32);
  const S = sig64.subarray(32, 64);
  if (!isCanonicalScalar(S)) return false;
  const p: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
  if (edUnpackNeg(p, pub32) !== 0) return false;
  const h = sha512Js(concatBytes([R, pub32, msg]));
  edReduce(h);
  const q: [Float64Array, Float64Array, Float64Array, Float64Array] = [gf(), gf(), gf(), gf()];
  edScalarMult(q, p, h);
  edScalarBase(p, S);
  edAdd(q, p);
  const t = new Uint8Array(32);
  edPack(t, q);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= t[i] ^ R[i];
  return diff === 0;
}

function canonicalValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonicalValue);
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => k !== 'sig' && rec[k] !== undefined).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = canonicalValue(rec[k]);
  return out;
}
function hostSignBytes(sub: string, obj: unknown): Uint8Array {
  return enc.encode(`ep-host:${sub}:${JSON.stringify(canonicalValue(obj))}`);
}
function deriveHostIdentity(code: string, hostToken: string): { seed: Uint8Array; pub: Uint8Array; pubHex: string } {
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const seed = sha256Js(enc.encode(`easyplay-party-host:${norm}:${hostToken}`));
  const { pub } = ed25519KeypairFromSeed(seed);
  return { seed, pub, pubHex: bytesHex(pub) };
}
function relayHostStore(code: string, token?: string): string {
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const k = `easyplay.partyHost.${norm}`;
  try {
    if (!norm || typeof sessionStorage === 'undefined') return '';
    if (token === undefined) return sessionStorage.getItem(k) || '';
    if (token) sessionStorage.setItem(k, token);
    else sessionStorage.removeItem(k);
  } catch { /* private mode */ }
  return '';
}

export class RoomCrypto {
  private webKey: CryptoKey | null = null;
  private rawKey: Uint8Array | null = null;
  private readonly forceJs: boolean;
  constructor(opts?: { forceJs?: boolean }) {
    this.forceJs = Boolean(opts?.forceJs);
  }
  async init(code: string): Promise<void> {
    const keyInput = enc.encode(`easyplay-party-key:${code}`);
    const sc = this.forceJs ? null : subtle();
    if (sc) {
      const rawBuf = await sc.digest('SHA-256', keyInput);
      this.rawKey = new Uint8Array(rawBuf);
      this.webKey = await sc.importKey('raw', rawBuf, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      return;
    }
    this.rawKey = sha256Js(keyInput);
    this.webKey = null;
  }
  async seal(obj: unknown): Promise<Uint8Array> {
    const plain = enc.encode(JSON.stringify(obj));
    if (!this.rawKey) return new Uint8Array(0);
    const iv = randBytes(12);
    const sc = this.forceJs ? null : subtle();
    if (this.webKey && sc) {
      const ct = new Uint8Array(await sc.encrypt({ name: 'AES-GCM', iv: domBytes(iv) }, this.webKey, domBytes(plain)));
      return concatBytes([new Uint8Array([1]), iv, ct]);
    }
    const ct = aes256GcmEncryptJs(this.rawKey, iv, plain);
    return concatBytes([new Uint8Array([1]), iv, ct]);
  }
  async open<T>(bytes: Uint8Array): Promise<T | null> {
    try {
      if (!bytes.length || bytes[0] !== 1 || bytes.length < 29 || !this.rawKey) return null;
      const iv = bytes.subarray(1, 13);
      const ct = bytes.subarray(13);
      const sc = this.forceJs ? null : subtle();
      if (this.webKey && sc) {
        const pt = await sc.decrypt({ name: 'AES-GCM', iv: domBytes(iv) }, this.webKey, domBytes(ct));
        return JSON.parse(dec.decode(new Uint8Array(pt))) as T;
      }
      const pt = aes256GcmDecryptJs(this.rawKey, iv, ct);
      if (!pt) return null;
      return JSON.parse(dec.decode(pt)) as T;
    } catch { return null; }
  }
}

function emit(type: string, detail: unknown): void {
  try { window.dispatchEvent(new CustomEvent(type, { detail })); } catch { /* no window */ }
}
function randomCode(): string {
  const bytes = randBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s;
}
function randomHex(n: number): string {
  return bytesHex(randBytes(n));
}

// ---------------- room session ----------------
export class RelayRoom {
  readonly code: string;
  peerId = randomHex(8);
  name = 'Guest';
  hostToken = '';
  meta: RelayRoomMeta | null = null;
  poll: PartyPoll | null = null;
  state: RelayState = { playing: false, time: 0, rate: 1, updatedAt: Date.now() };
  private readonly mqtt = new MiniMqtt();
  private readonly cryptoBox = new RoomCrypto();
  private base = '';
  private brokerIdx = 0;
  private ready: Promise<void>;
  private readonly presence = new Map<string, { name: string; at: number; audio: boolean; video: boolean; screen?: boolean; host?: boolean }>();
  private chatHistory: RelayChat[] = [];
  private heartbeat = 0;
  private joined = false;
  private kicked = false;
  private destroyed = false;
  private hasState = false;
  private audio = false;
  private video = false;
  private screen = false;
  private selfHost = false;
  private hostSeed: Uint8Array | null = null;
  private hostPubBytes: Uint8Array | null = null;
  private hostPubHex = '';
  private pinnedHostPub = '';
  private pendingHostToken = '';
  private pendingHostPubHex = '';
  private pollVotesForId = '';
  private readonly pollVotesByPeer = new Map<string, string>();
  private closeTimer = 0;
  private lastTypingAt = 0;
  private lastActivityAt = 0;
  private lastReactionAt = 0;
  private metaWaiters: Array<(m: RelayRoomMeta | null) => void> = [];
  private connectWaiters: Array<(ok: boolean) => void> = [];
  private stateWaiters: Array<() => void> = [];
  private metaReqTimers: number[] = [];

  constructor(code: string) {
    this.code = code;
    this.ready = this.init();
  }

  getBrokerIndex(): number {
    return this.brokerIdx;
  }

  isJoined(): boolean {
    return this.joined;
  }

  isHost(): boolean {
    return this.selfHost && Boolean(this.hostSeed && this.hostPubBytes);
  }

  markSelfHost(tok?: string): void {
    const token = tok || this.hostToken;
    if (!token) return;
    const id = deriveHostIdentity(this.code, token);
    if (this.pinnedHostPub && this.pinnedHostPub !== id.pubHex) return;
    this.hostToken = token;
    this.hostSeed = id.seed;
    this.hostPubBytes = id.pub;
    this.hostPubHex = id.pubHex;
    this.pinnedHostPub = id.pubHex;
    this.selfHost = true;
    this.pendingHostToken = '';
    this.pendingHostPubHex = '';
    relayHostStore(this.code, token);
  }

  setPendingHostToken(tok: string): boolean {
    if (!tok) return false;
    const id = deriveHostIdentity(this.code, tok);
    if (this.pinnedHostPub) {
      if (this.pinnedHostPub === id.pubHex) {
        this.markSelfHost(tok);
        return true;
      }
      return false;
    }
    this.pendingHostToken = tok;
    this.pendingHostPubHex = id.pubHex;
    return true;
  }

  verifyHostTokenSync(tok: unknown): boolean {
    const s = typeof tok === 'string' ? tok : '';
    if (!s) return false;
    if (this.hostToken && s === this.hostToken) return true;
    const id = deriveHostIdentity(this.code, s);
    if (this.pinnedHostPub && id.pubHex === this.pinnedHostPub) {
      this.markSelfHost(s);
      return true;
    }
    return false;
  }

  private signAsHost<T extends Record<string, unknown>>(sub: string, obj: T): T {
    if (!this.hostSeed || !this.hostPubBytes || !this.hostPubHex) return obj;
    const withPub: Record<string, unknown> = { ...obj, hostPub: this.hostPubHex };
    delete withPub.sig;
    const sig = bytesHex(ed25519Sign(hostSignBytes(sub, withPub), this.hostSeed, this.hostPubBytes));
    return { ...withPub, sig } as unknown as T;
  }

  private verifyHostFrame(sub: string, obj: Record<string, unknown>, allowFirstMetaPin = false): boolean {
    const sigHex = typeof obj.sig === 'string' ? obj.sig : '';
    const claimedPub = typeof obj.hostPub === 'string' ? obj.hostPub : '';
    const pubHex = this.pinnedHostPub || (allowFirstMetaPin ? claimedPub : '');
    if (!sigHex || !pubHex) return false;
    if (this.pinnedHostPub && claimedPub && claimedPub !== this.pinnedHostPub) return false;
    const sigBytes = hexBytes(sigHex);
    const pubBytes = hexBytes(pubHex);
    if (!sigBytes || !pubBytes) return false;
    const clean: Record<string, unknown> = { ...obj };
    delete clean.sig;
    return ed25519Verify(hostSignBytes(sub, clean), sigBytes, pubBytes);
  }

  private async init(): Promise<void> {
    const topicHex = await sha256Hex(`easyplay-party-topic:${this.code}`);
    this.brokerIdx = parseInt(topicHex.slice(0, 8), 16) % BROKERS.length;
    this.mqtt.setBrokerIndex(this.brokerIdx);
    await this.cryptoBox.init(this.code);
    if (this.destroyed) return;
    this.base = `easyplay/p/${topicHex.slice(0, 24)}`;
    this.mqtt.onMessage = (topic, payload, retain) => { void this.onMessage(topic, payload, retain); };
    this.mqtt.onConnect = () => {
      if (this.destroyed) return;
      for (const w of this.connectWaiters.splice(0)) w(true);
      if (this.isHost() && this.meta) {
        void this.pub('meta', this.meta, true);
        void this.pub('state', this.signAsHost('state', { k: 'state', state: this.state, host: true }), true);
        if (this.chatHistory.length) void this.pub('hist', { messages: this.chatHistory }, true);
        if (this.poll) void this.pub('poll', { poll: this.poll }, true);
        if (this.joined) {
          void this.pub('all', this.signAsHost('all', { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: true }));
        }
      } else if (!this.meta && this.metaWaiters.length > 0) {
        void this.pub('all', { k: 'meta-req', from: this.peerId });
      }
    };
    this.mqtt.subscribe(`${this.base}/meta`);
    this.mqtt.subscribe(`${this.base}/state`);
    this.mqtt.subscribe(`${this.base}/hist`);
    this.mqtt.subscribe(`${this.base}/poll`);
    this.mqtt.subscribe(`${this.base}/all`);
    this.mqtt.subscribe(`${this.base}/to/${this.peerId}`);
    this.mqtt.connect();
  }

  private clearMetaReqTimers(): void {
    for (const id of this.metaReqTimers.splice(0)) clearTimerSafe(id);
  }

  private resolveStateWaiters(): void {
    for (const w of this.stateWaiters.splice(0)) w();
  }

  private applyVerifiedMeta(m: RelayRoomMeta): void {
    if (m.hostPub && !this.pinnedHostPub) this.pinnedHostPub = m.hostPub;
    if (this.pendingHostToken && this.pendingHostPubHex && this.pendingHostPubHex === this.pinnedHostPub && !this.selfHost) {
      this.markSelfHost(this.pendingHostToken);
      if (this.joined) {
        const peers = this.roster().map((p) => ({ ...p, peerId: p.peerId }));
        emit('easyplay:party-welcome', { code: this.code, peerId: this.peerId, peers, host: true });
      }
    }
    this.meta = m;
    if (m.poll !== undefined && this.poll === null) this.setPollState(m.poll);
    this.clearMetaReqTimers();
    for (const w of this.metaWaiters.splice(0)) w(m);
    emit('easyplay:party-settings', this.settingsPayload(m));
  }

  waitConnected(timeoutMs: number): Promise<boolean> {
    if (this.mqtt.isConnected()) return Promise.resolve(true);
    if (this.destroyed || this.kicked) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean): void => {
        clearTimerSafe(tmr);
        this.connectWaiters = this.connectWaiters.filter((w) => w !== done);
        resolve(ok);
      };
      const tmr = setTimerSafe(() => done(this.mqtt.isConnected()), timeoutMs);
      this.connectWaiters.push(done);
    });
  }

  waitInitialState(timeoutMs: number): Promise<void> {
    if (this.hasState || this.destroyed || this.kicked) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimerSafe(tmr);
        this.stateWaiters = this.stateWaiters.filter((w) => w !== done);
        resolve();
      };
      const tmr = setTimerSafe(done, timeoutMs);
      this.stateWaiters.push(done);
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.joined = false;
    this.clearMetaReqTimers();
    clearIntervalSafe(this.heartbeat);
    this.heartbeat = 0;
    clearTimerSafe(this.closeTimer);
    this.closeTimer = 0;
    for (const w of this.connectWaiters.splice(0)) w(false);
    for (const w of this.metaWaiters.splice(0)) w(null);
    this.resolveStateWaiters();
    this.mqtt.close();
  }

  private members(): number {
    const now = Date.now();
    let n = this.joined ? 1 : 0;
    for (const [id, p] of this.presence) { if (now - p.at > PRESENCE_TTL_MS) this.presence.delete(id); else n += 1; }
    return Math.max(1, n);
  }

  private async pub(sub: string, env: unknown, retain = false): Promise<void> {
    if (this.kicked) return;
    await this.ready;
    if (this.kicked) return;
    this.mqtt.publish(`${this.base}/${sub}`, await this.cryptoBox.seal(env), retain);
  }

  async publishMeta(meta: RelayRoomMeta): Promise<void> {
    const signed = this.signAsHost('meta', { ...meta } as unknown as Record<string, unknown>) as unknown as RelayRoomMeta;
    this.meta = signed;
    if (signed.poll !== undefined) this.setPollState(signed.poll);
    await this.pub('meta', signed, true);
  }

  waitMeta(timeoutMs: number): Promise<RelayRoomMeta | null> {
    if (this.meta) return Promise.resolve(this.meta);
    return new Promise((resolve) => {
      const done = (m: RelayRoomMeta | null): void => {
        clearTimerSafe(tmr);
        this.metaWaiters = this.metaWaiters.filter((w) => w !== done);
        if (!this.metaWaiters.length) this.clearMetaReqTimers();
        resolve(m);
      };
      const tmr = setTimerSafe(() => done(null), timeoutMs);
      this.metaWaiters.push(done);
      const sendReq = (): void => {
        if (!this.destroyed && !this.meta && this.mqtt.isConnected()) {
          void this.pub('all', { k: 'meta-req', from: this.peerId });
        }
      };
      void this.ready.then(() => {
        if (this.destroyed || this.meta) return;
        sendReq();
      });
      this.metaReqTimers.push(setTimerSafe(sendReq, 1200));
      this.metaReqTimers.push(setTimerSafe(sendReq, 3000));
    });
  }

  private roster(): Array<{ peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean }> {
    const now = Date.now();
    const out: Array<{ peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean }> = [];
    for (const [peerId, p] of this.presence) {
      if (now - p.at > PRESENCE_TTL_MS) this.presence.delete(peerId);
      else out.push({ peerId, name: p.name, audio: p.audio, video: p.video, ...(p.screen ? { screen: true } : {}), ...(p.host ? { host: true } : {}) });
    }
    return out;
  }

  private membersPayload(): Record<string, unknown> {
    return { code: this.code, members: this.members(), roster: this.roster() };
  }

  private queueSnapshot(): PartyQueueItem[] {
    return Array.isArray(this.meta?.queue) ? this.meta.queue.map((q) => ({ ...q })) : [];
  }

  private pollSnapshot(): PartyPoll | null {
    return clonePoll(this.poll ?? this.meta?.poll ?? null);
  }

  private syncPayload(now = Date.now()): Record<string, unknown> {
    return {
      code: this.code,
      state: { ...this.state },
      serverTimeMs: now,
      members: this.members(),
      allowGuestControl: Boolean(this.meta?.allowGuestControl),
      locked: Boolean(this.meta?.locked),
      roomName: this.meta?.roomName ?? '',
      ambiance: sanitizeAmbiance(this.meta?.ambiance) ?? 'cinema',
      queue: this.queueSnapshot(),
      poll: this.pollSnapshot(),
      roster: this.roster()
    };
  }

  private settingsPayload(meta: RelayRoomMeta): Record<string, unknown> {
    return {
      code: this.code,
      locked: Boolean(meta.locked),
      allowGuestControl: Boolean(meta.allowGuestControl),
      roomName: meta.roomName ?? '',
      ambiance: sanitizeAmbiance(meta.ambiance) ?? 'cinema'
    };
  }

  private setPollState(next: PartyPoll | null): void {
    this.poll = clonePoll(next);
    const id = this.poll?.id || '';
    if (id !== this.pollVotesForId) {
      this.pollVotesForId = id;
      this.pollVotesByPeer.clear();
    }
  }

  async join(name: string): Promise<void> {
    if (this.kicked) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'removed by host' });
      return;
    }
    this.name = String(name ?? '').trim().slice(0, 40) || 'Guest';
    const first = !this.joined;
    this.joined = true;
    const now = Date.now();
    if (this.meta?.locked && !this.selfHost) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'party room is locked by the host' });
      this.joined = false;
      return;
    }
    emit('easyplay:party-sync', this.syncPayload(now));
    if (this.chatHistory.length) emit('easyplay:party-history', { code: this.code, messages: this.chatHistory });
    if (first) {
      if (!this.meta && !this.selfHost) {
        void this.pub('all', { k: 'meta-req', from: this.peerId });
      }
      const helloEnv = this.selfHost
        ? this.signAsHost('all', { k: 'hello', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: true })
        : { k: 'hello', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: false };
      await this.pub('all', helloEnv);
      clearIntervalSafe(this.heartbeat);
      this.heartbeat = setIntervalSafe(() => {
        const hereEnv = this.selfHost
          ? this.signAsHost('all', { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: true })
          : { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: false };
        void this.pub('all', hereEnv);
        emit('easyplay:party-members', this.membersPayload());
      }, HEARTBEAT_MS);
    }
    // Collect replies from members already present, then hand the UI its peer list
    setTimerSafe(() => {
      const peers = this.roster().map((p) => ({ ...p, peerId: p.peerId }));
      emit('easyplay:party-welcome', { code: this.code, peerId: this.peerId, peers, host: this.selfHost });
      emit('easyplay:party-members', this.membersPayload());
    }, first ? 1800 : 50);
  }

  async setState(s: { playing: boolean; time: number; rate?: number }, host: boolean): Promise<RelayState> {
    const now = Date.now();
    this.state = { playing: Boolean(s.playing), time: Math.max(0, Number(s.time) || 0), rate: Math.max(0.25, Math.min(4, Number(s.rate ?? 1) || 1)), updatedAt: now };
    const payload = host && this.isHost()
      ? this.signAsHost('state', { k: 'state', state: this.state, host: true })
      : { k: 'state', state: this.state, host: false };
    await this.pub('state', payload, host);
    return this.state;
  }

  async chat(text: string): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const clean = text.trim().slice(0, 500);
    if (!clean) return;
    const at = Date.now();
    emit('easyplay:party-chat', { code: this.code, name: this.name, text: clean, at });
    this.rememberChat({ name: this.name, text: clean, at });
    await this.pub('all', { k: 'chat', from: this.peerId, name: this.name, text: clean, at });
    await this.pub('hist', { messages: this.chatHistory }, true);
  }

  private rememberChat(entry: RelayChat): void {
    if (this.chatHistory.some((m) => m.at === entry.at && m.text === entry.text && m.name === entry.name)) return;
    this.chatHistory.push(entry);
    if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);
  }

  async react(emoji: string): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const clean = String(emoji || '').trim();
    if (!ALLOWED_REACTIONS.includes(clean)) return;
    const at = Date.now();
    if (at - this.lastReactionAt < 350) return;
    this.lastReactionAt = at;
    emit('easyplay:party-reaction', { code: this.code, name: this.name, emoji: clean, at });
    await this.pub('all', { k: 'react', from: this.peerId, name: this.name, emoji: clean, at });
  }

  async media(audio: boolean, video: boolean, screen = false): Promise<void> {
    this.audio = audio; this.video = video; this.screen = screen;
    await this.pub('all', { k: 'media', peerId: this.peerId, name: this.name, audio, video, screen });
  }

  async setLocked(locked: boolean): Promise<void> {
    if (!this.meta || !this.isHost()) return;
    await this.publishMeta({ ...this.meta, locked });
    emit('easyplay:party-settings', this.settingsPayload(this.meta));
  }

  async customize(hostToken: unknown, opts: { roomName?: unknown; ambiance?: unknown }): Promise<void> {
    if (!this.verifyHostTokenSync(hostToken) && !this.isHost()) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'Only the Watch Party host can customize the room' });
      return;
    }
    let nextAmbiance: PartyAmbiance | undefined;
    if (opts.ambiance !== undefined) {
      const parsed = sanitizeAmbiance(opts.ambiance);
      if (!parsed) {
        emit('easyplay:party-error', { code: this.code, status: 400, error: 'invalid ambiance' });
        return;
      }
      nextAmbiance = parsed;
    }
    if (!this.meta) return;
    const nextMeta: RelayRoomMeta = {
      ...this.meta,
      ...(opts.roomName !== undefined ? { roomName: sanitizeRoomName(opts.roomName) } : {}),
      ...(nextAmbiance !== undefined ? { ambiance: nextAmbiance } : {})
    };
    await this.publishMeta(nextMeta);
    emit('easyplay:party-settings', this.settingsPayload(this.meta));
  }

  private canControlQueue(hostToken: unknown): boolean {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return false;
    }
    const isHost = this.verifyHostTokenSync(hostToken) || this.isHost();
    if (!this.meta?.allowGuestControl && !isHost) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'Only the Watch Party host can control the queue' });
      return false;
    }
    return true;
  }

  async queueAdd(opts: { hostToken?: unknown; title?: unknown; url?: unknown; type?: unknown }): Promise<void> {
    if (!this.canControlQueue(opts.hostToken)) return;
    const cleanUrl = String(opts.url ?? '').trim();
    if (!isValidPartyUrl(cleanUrl)) {
      emit('easyplay:party-error', { code: this.code, status: 400, error: 'valid stream url required' });
      return;
    }
    const curQueue = this.queueSnapshot();
    if (curQueue.length >= MAX_QUEUE_ITEMS) {
      emit('easyplay:party-error', { code: this.code, status: 400, error: 'queue is full' });
      return;
    }
    const item: PartyQueueItem = {
      id: randomHex(4),
      title: String(opts.title ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 120) || 'Stream',
      url: cleanUrl,
      type: sanitizeQueueType(opts.type),
      addedBy: this.name,
      addedAt: Date.now()
    };
    curQueue.push(item);
    if (this.meta) this.meta = { ...this.meta, queue: curQueue };
    const isHost = this.verifyHostTokenSync(opts.hostToken) || this.isHost();
    emit('easyplay:party-queue', { code: this.code, queue: curQueue });
    const qPayload = isHost
      ? this.signAsHost('all', { k: 'queue', from: this.peerId, queue: curQueue, host: true })
      : { k: 'queue', from: this.peerId, queue: curQueue, host: false };
    await this.pub('all', qPayload);
    if (this.meta && isHost) await this.publishMeta(this.meta);
  }

  async queueRemove(opts: { hostToken?: unknown; itemId?: unknown }): Promise<void> {
    if (!this.canControlQueue(opts.hostToken)) return;
    const id = String(opts.itemId ?? '').trim();
    const curQueue = this.queueSnapshot();
    const idx = curQueue.findIndex((q) => q.id === id);
    if (idx < 0) return;
    curQueue.splice(idx, 1);
    if (this.meta) this.meta = { ...this.meta, queue: curQueue };
    const isHost = this.verifyHostTokenSync(opts.hostToken) || this.isHost();
    emit('easyplay:party-queue', { code: this.code, queue: curQueue });
    const qPayload = isHost
      ? this.signAsHost('all', { k: 'queue', from: this.peerId, queue: curQueue, host: true })
      : { k: 'queue', from: this.peerId, queue: curQueue, host: false };
    await this.pub('all', qPayload);
    if (this.meta && isHost) await this.publishMeta(this.meta);
  }

  async queuePlay(opts: { hostToken?: unknown; itemId?: unknown }): Promise<void> {
    if (!this.canControlQueue(opts.hostToken)) return;
    const id = String(opts.itemId ?? '').trim();
    const curQueue = this.queueSnapshot();
    const idx = curQueue.findIndex((q) => q.id === id);
    if (idx < 0) {
      emit('easyplay:party-error', { code: this.code, status: 404, error: 'queue item not found' });
      return;
    }
    const [item] = curQueue.splice(idx, 1);
    if (!isValidPartyUrl(item.url)) {
      emit('easyplay:party-error', { code: this.code, status: 400, error: 'valid stream url required' });
      return;
    }
    const now = Date.now();
    this.state = { playing: true, time: 0, rate: 1, updatedAt: now };
    if (this.meta) {
      const nextMeta: RelayRoomMeta = {
        ...this.meta,
        title: item.title,
        url: item.url,
        type: item.type,
        queue: curQueue
      };
      delete nextMeta.headers;
      this.meta = nextMeta;
    }
    emit('easyplay:party-media-change', { code: this.code, title: item.title, url: item.url, type: item.type });
    emit('easyplay:party-queue', { code: this.code, queue: curQueue });
    emit('easyplay:party-sync', this.syncPayload(now));
    const isHost = this.verifyHostTokenSync(opts.hostToken) || this.isHost();
    const mediaPayload = isHost
      ? this.signAsHost('all', {
          k: 'media-change',
          from: this.peerId,
          title: item.title,
          url: item.url,
          type: item.type,
          queue: curQueue,
          state: this.state,
          host: true
        })
      : {
          k: 'media-change',
          from: this.peerId,
          title: item.title,
          url: item.url,
          type: item.type,
          queue: curQueue,
          state: this.state,
          host: false
        };
    await this.pub('all', mediaPayload);
    await this.setState(this.state, isHost);
    if (this.meta && isHost) await this.publishMeta(this.meta);
  }

  async pollCreate(opts: { question?: unknown; options?: unknown }): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const question = String(opts.question ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 120);
    if (!question || !Array.isArray(opts.options)) return;
    const seen = new Set<string>();
    const cleanOptions: string[] = [];
    for (const raw of opts.options) {
      const text = String(raw ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 60);
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleanOptions.push(text);
      if (cleanOptions.length >= 5) break;
    }
    if (cleanOptions.length < 2) return;
    const poll: PartyPoll = {
      id: randomHex(4),
      question,
      options: cleanOptions.map((text, idx) => ({ id: `opt-${idx + 1}`, text, votes: [] })),
      createdBy: this.name,
      createdAt: Date.now(),
      closed: false
    };
    this.setPollState(poll);
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(poll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(poll) });
    await this.pub('all', { k: 'poll', from: this.peerId, poll });
    if (this.isHost()) await this.pub('poll', { poll }, true);
  }

  async pollVote(opts: { pollId?: unknown; optionId?: unknown }): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const cur = this.poll;
    if (!cur || cur.closed || cur.id !== String(opts.pollId ?? '')) return;
    const optionId = String(opts.optionId ?? '');
    if (!cur.options.some((o) => o.id === optionId)) return;
    const nextPoll = mergePollVote(cur, this.peerId, optionId);
    if (!nextPoll) return;
    this.pollVotesForId = cur.id;
    this.pollVotesByPeer.set(this.peerId, optionId);
    this.poll = nextPoll;
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(nextPoll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(nextPoll) });
    await this.pub('all', { k: 'poll-vote', from: this.peerId, pollId: cur.id, optionId });
    if (this.isHost()) await this.pub('poll', { poll: nextPoll }, true);
  }

  async pollClose(opts: { hostToken?: unknown; pollId?: unknown; clear?: unknown }): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const cur = this.poll;
    if (!cur) return;
    const reqPollId = opts.pollId !== undefined ? String(opts.pollId) : '';
    if (reqPollId && reqPollId !== cur.id) return;
    const isHost = this.verifyHostTokenSync(opts.hostToken) || this.isHost();
    const isCreator = cur.createdBy === this.name;
    if (!isHost && !isCreator) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'Only the host or poll creator can close this poll' });
      return;
    }
    const nextPoll: PartyPoll | null = (cur.closed || opts.clear === true) ? null : { ...cur, closed: true };
    this.setPollState(nextPoll);
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(nextPoll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(nextPoll) });
    await this.pub('all', { k: 'poll', from: this.peerId, poll: nextPoll });
    if (isHost) await this.pub('poll', { poll: nextPoll }, true);
  }

  async typing(isTyping: unknown): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const now = Date.now();
    if (now - this.lastTypingAt < 500) return;
    this.lastTypingAt = now;
    await this.pub('all', { k: 'typing', peerId: this.peerId, name: this.name, typing: Boolean(isTyping) });
  }

  async activity(kind: unknown): Promise<void> {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return;
    }
    const cleanKind = String(kind ?? '').trim().toLowerCase();
    if (cleanKind !== 'coin' && cleanKind !== 'dice' && cleanKind !== 'pick') return;
    const now = Date.now();
    if (now - this.lastActivityAt < 600) return;
    this.lastActivityAt = now;

    let result: string;
    let summaryText: string;
    const queue = this.queueSnapshot();
    if (cleanKind === 'coin') {
      result = (crypto.getRandomValues(new Uint8Array(1))[0] & 1) === 0 ? 'Heads' : 'Tails';
      summaryText = `🪙 Flipped ${result}`;
    } else if (cleanKind === 'dice') {
      let b = 255;
      while (b >= 252) b = crypto.getRandomValues(new Uint8Array(1))[0];
      result = String((b % 6) + 1);
      summaryText = `🎲 Rolled ${result}`;
    } else if (queue.length > 0) {
      const idx = crypto.getRandomValues(new Uint32Array(1))[0] % queue.length;
      result = queue[idx].title;
      summaryText = `🎲 Picked: ${result}`;
    } else {
      result = 'Queue is empty';
      summaryText = '🎲 Queue is empty';
    }

    emit('easyplay:party-activity', { code: this.code, kind: cleanKind, by: this.name, result, at: now });
    this.rememberChat({ name: this.name, text: summaryText, at: now });
    emit('easyplay:party-chat', { code: this.code, name: this.name, text: summaryText, at: now });
    await this.pub('all', { k: 'activity', from: this.peerId, kind: cleanKind, by: this.name, result, summaryText, at: now });
    await this.pub('hist', { messages: this.chatHistory }, true);
  }

  async kick(peerId: string): Promise<void> {
    if (!this.isHost()) return;
    if (!/^[a-f0-9]{16}$/.test(peerId) || peerId === this.peerId) return;
    if (this.presence.get(peerId)?.host) return;
    const payload = this.signAsHost(`to/${peerId}`, { k: 'kick', peerId });
    await this.pub(`to/${peerId}`, payload);
  }

  async signal(to: string, data: unknown): Promise<void> {
    if (!/^[a-f0-9]{16}$/.test(to)) return;
    await this.pub(`to/${to}`, { k: 'signal', from: this.peerId, to, data });
  }

  async end(hostToken?: unknown): Promise<void> {
    if (!this.verifyHostTokenSync(hostToken) && !this.isHost()) return;
    const endedEnv = this.signAsHost('all', { k: 'ended', by: this.name });
    await this.pub('all', endedEnv).catch(() => undefined);
    this.mqtt.publish(`${this.base}/meta`, new Uint8Array(0), true);
    this.mqtt.publish(`${this.base}/state`, new Uint8Array(0), true);
    this.mqtt.publish(`${this.base}/poll`, new Uint8Array(0), true);
    this.mqtt.publish(`${this.base}/hist`, new Uint8Array(0), true);
    relayHostStore(this.code, '');
    this.joined = false;
    this.clearMetaReqTimers();
    clearIntervalSafe(this.heartbeat);
    this.heartbeat = 0;
    this.mqtt.stopPing();
    clearTimerSafe(this.closeTimer);
    this.closeTimer = setTimerSafe(() => this.mqtt.close(), 400);
    (this.closeTimer as unknown as { unref?: () => void })?.unref?.();
  }

  async leave(): Promise<void> {
    if (this.joined) await this.pub('all', { k: 'bye', peerId: this.peerId, name: this.name }).catch(() => undefined);
    if (this.isHost()) {
      // Host closes the room: clear retained room info so the code stops resolving on the broker
      this.mqtt.publish(`${this.base}/meta`, new Uint8Array(0), true);
      this.mqtt.publish(`${this.base}/state`, new Uint8Array(0), true);
      this.mqtt.publish(`${this.base}/poll`, new Uint8Array(0), true);
      this.mqtt.publish(`${this.base}/hist`, new Uint8Array(0), true);
      relayHostStore(this.code, '');
    }
    this.joined = false;
    this.clearMetaReqTimers();
    clearIntervalSafe(this.heartbeat);
    this.heartbeat = 0;
    this.mqtt.stopPing();
    clearTimerSafe(this.closeTimer);
    this.closeTimer = setTimerSafe(() => this.mqtt.close(), 400);
    (this.closeTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private async onMessage(topic: string, payload: Uint8Array, retain = false): Promise<void> {
    if (this.kicked || this.destroyed) return;
    const sub = topic.slice(this.base.length + 1);
    if (sub === 'meta') {
      const m = await this.cryptoBox.open<RelayRoomMeta>(payload);
      if (!m || m.code !== this.code) return;
      if (!isValidPartyUrl(String(m.url ?? ''))) return;
      if (!this.verifyHostFrame('meta', m as unknown as Record<string, unknown>, true)) return;
      this.applyVerifiedMeta(m);
      return;
    }
    if (sub === 'hist') {
      const h = await this.cryptoBox.open<{ messages?: RelayChat[] }>(payload);
      if (h && Array.isArray(h.messages)) {
        for (const m of h.messages) this.rememberChat(m);
        emit('easyplay:party-history', { code: this.code, messages: this.chatHistory });
      }
      return;
    }
    if (sub === 'poll') {
      const p = await this.cryptoBox.open<{ poll?: PartyPoll | null }>(payload);
      if (p && 'poll' in p) {
        let merged = clonePoll(p.poll ?? null);
        if (merged && !merged.closed && merged.id === this.pollVotesForId) {
          for (const [voterId, optionId] of this.pollVotesByPeer) {
            merged = mergePollVote(merged, voterId, optionId);
          }
        }
        this.setPollState(merged);
        if (this.meta) this.meta = { ...this.meta, poll: clonePoll(this.poll) };
        emit('easyplay:party-poll', { code: this.code, poll: clonePoll(this.poll) });
      }
      return;
    }
    const env = await this.cryptoBox.open<Envelope>(payload);
    if (!env) return;
    const now = Date.now();
    if (env.k === 'state') {
      if (!env.state || typeof env.state !== 'object') return;
      if (env.host === true || !this.meta?.allowGuestControl) {
        if (!this.verifyHostFrame('state', env as unknown as Record<string, unknown>)) return;
      }
      this.state = env.state;
      this.hasState = true;
      this.resolveStateWaiters();
      const serverTimeMs = retain
        ? Math.min(now, Math.max(now - 60_000, Number(env.state.updatedAt) || now))
        : now;
      emit('easyplay:party-sync', { code: this.code, state: env.state, serverTimeMs, members: this.members() });
    } else if (env.k === 'meta-req') {
      if (!env.from || env.from === this.peerId || !/^[a-f0-9]{16}$/.test(env.from) || !this.meta) return;
      if (this.isHost()) {
        void this.pub('meta', this.meta, true);
        void this.pub('state', this.signAsHost('state', { k: 'state', state: this.state, host: true }), true);
      }
      void this.pub(`to/${env.from}`, { k: 'meta-res', from: this.peerId, meta: this.meta, state: this.state });
    } else if (env.k === 'meta-res') {
      if (env.from === this.peerId || !env.meta || typeof env.meta !== 'object') return;
      if (env.meta.code !== this.code || !isValidPartyUrl(String(env.meta.url ?? ''))) return;
      if (!this.verifyHostFrame('meta', env.meta as unknown as Record<string, unknown>, true)) return;
      if (!this.hasState && env.state && typeof env.state === 'object' && typeof env.state.time === 'number') {
        this.state = env.state;
        this.hasState = true;
        this.resolveStateWaiters();
      }
      this.applyVerifiedMeta(env.meta);
    } else if (env.k === 'ended') {
      if (this.selfHost) return;
      if (!this.verifyHostFrame('all', env as unknown as Record<string, unknown>)) return;
      emit('easyplay:party-ended', { code: this.code, by: String(env.by || 'Host') });
      this.destroy();
      if (rooms.get(this.code) === this) rooms.delete(this.code);
    } else if (env.k === 'hello' || env.k === 'here') {
      if (env.peerId === this.peerId) return;
      const verifiedHost = env.host === true && this.verifyHostFrame('all', env as unknown as Record<string, unknown>);
      const known = this.presence.has(env.peerId);
      this.presence.set(env.peerId, {
        name: env.name,
        at: now,
        audio: Boolean(env.audio),
        video: Boolean(env.video),
        ...(env.screen ? { screen: true } : {}),
        ...(verifiedHost ? { host: true } : {})
      });
      if (env.k === 'hello' && this.joined) {
        emit('easyplay:party-peer-join', { code: this.code, peer: { peerId: env.peerId, name: env.name, audio: false, video: false } });
        const hereEnv = this.selfHost
          ? this.signAsHost('all', { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: true })
          : { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: false };
        void this.pub('all', hereEnv);
        if (this.isHost()) void this.setState(this.state, true);
        if (this.isHost()) {
          await this.pub('hist', { messages: this.chatHistory }, true);
          if (this.poll) await this.pub('poll', { poll: this.poll }, true);
        }
      }
      if (!known) emit('easyplay:party-members', this.membersPayload());
    } else if (env.k === 'bye') {
      if (this.presence.delete(env.peerId)) {
        emit('easyplay:party-peer-leave', { code: this.code, peerId: env.peerId });
        emit('easyplay:party-members', this.membersPayload());
      }
    } else if (env.k === 'chat') {
      if (env.from ? env.from === this.peerId : (env.name === this.name && Math.abs(env.at - now) < 2000)) return;
      this.rememberChat({ name: env.name, text: env.text, at: env.at });
      emit('easyplay:party-chat', { code: this.code, name: env.name, text: env.text, at: env.at });
    } else if (env.k === 'react') {
      if (env.from ? env.from === this.peerId : (env.name === this.name && Math.abs(env.at - now) < 2000)) return;
      emit('easyplay:party-reaction', { code: this.code, name: env.name, emoji: env.emoji, at: env.at });
    } else if (env.k === 'queue') {
      if (env.from === this.peerId) return;
      if (env.host === true || !this.meta?.allowGuestControl) {
        if (!this.verifyHostFrame('all', env as unknown as Record<string, unknown>)) return;
      }
      const safeQueue = sanitizeQueue(env.queue);
      if (this.meta) this.meta = { ...this.meta, queue: safeQueue };
      emit('easyplay:party-queue', { code: this.code, queue: safeQueue });
    } else if (env.k === 'media-change') {
      if (env.from === this.peerId) return;
      if (!isValidPartyUrl(String(env.url ?? ''))) return;
      if (env.host === true || !this.meta?.allowGuestControl) {
        if (!this.verifyHostFrame('all', env as unknown as Record<string, unknown>)) return;
      }
      const safeQueue = sanitizeQueue(env.queue);
      if (this.meta) {
        const nextMeta: RelayRoomMeta = { ...this.meta, title: env.title, url: env.url, type: env.type, queue: safeQueue };
        delete nextMeta.headers;
        this.meta = nextMeta;
      }
      this.state = env.state;
      emit('easyplay:party-media-change', { code: this.code, title: env.title, url: env.url, type: env.type });
      emit('easyplay:party-queue', { code: this.code, queue: safeQueue });
      emit('easyplay:party-sync', this.syncPayload(env.state.updatedAt || now));
    } else if (env.k === 'poll') {
      if (env.from === this.peerId) return;
      this.setPollState(env.poll ?? null);
      if (this.meta) this.meta = { ...this.meta, poll: clonePoll(this.poll) };
      emit('easyplay:party-poll', { code: this.code, poll: clonePoll(this.poll) });
    } else if (env.k === 'poll-vote') {
      if (!env.from || env.from === this.peerId) return;
      const cur = this.poll;
      if (!cur || cur.closed || cur.id !== env.pollId) return;
      const merged = mergePollVote(cur, env.from, env.optionId);
      if (!merged) return;
      this.pollVotesForId = cur.id;
      this.pollVotesByPeer.set(env.from, env.optionId);
      this.poll = merged;
      if (this.meta) this.meta = { ...this.meta, poll: clonePoll(merged) };
      emit('easyplay:party-poll', { code: this.code, poll: clonePoll(merged) });
      if (this.isHost()) await this.pub('poll', { poll: merged }, true);
    } else if (env.k === 'typing') {
      if (env.peerId === this.peerId) return;
      emit('easyplay:party-typing', { code: this.code, peerId: env.peerId, name: env.name, typing: Boolean(env.typing) });
    } else if (env.k === 'activity') {
      if (env.from === this.peerId) return;
      emit('easyplay:party-activity', { code: this.code, kind: env.kind, by: env.by, result: env.result, at: env.at });
      this.rememberChat({ name: env.by, text: env.summaryText, at: env.at });
      emit('easyplay:party-chat', { code: this.code, name: env.by, text: env.summaryText, at: env.at });
    } else if (env.k === 'kick') {
      if (this.selfHost) return;
      if (!this.verifyHostFrame(sub, env as unknown as Record<string, unknown>)) return;
      if (env.peerId === this.peerId) {
        emit('easyplay:party-kicked', { code: this.code, reason: 'removed by host' });
        this.joined = false;
        this.kicked = true;
        clearIntervalSafe(this.heartbeat);
        this.heartbeat = 0;
        clearTimerSafe(this.closeTimer);
        this.mqtt.close();
        if (rooms.get(this.code) === this) rooms.delete(this.code);
      }
    } else if (env.k === 'media') {
      if (env.peerId === this.peerId) return;
      const p = this.presence.get(env.peerId);
      this.presence.set(env.peerId, { name: env.name, at: now, audio: env.audio, video: env.video, ...(env.screen ? { screen: true } : {}), ...(p?.host ? { host: true } : {}) });
      if (!p) emit('easyplay:party-members', this.membersPayload());
      emit('easyplay:party-peer-media', { code: this.code, peerId: env.peerId, name: env.name, audio: env.audio, video: env.video, screen: env.screen === true });
    } else if (env.k === 'signal') {
      if (env.to !== this.peerId) return;
      emit('easyplay:party-signal', { code: this.code, from: env.from, data: env.data });
    }
  }
}

// ---------------- public API (mirrors /api/party/* and WS party:* frames) ----------------
const rooms = new Map<string, RelayRoom>();
function roomFor(code: string): RelayRoom {
  const c = normalizePartyCode(code);
  let r = rooms.get(c);
  if (!r) { r = new RelayRoom(c); rooms.set(c, r); }
  return r;
}

export function hasRelayRoom(code: string): boolean {
  return rooms.has(normalizePartyCode(code));
}

export async function relayWaitConnected(code: string, timeoutMs = 2500): Promise<boolean> {
  const room = rooms.get(normalizePartyCode(code));
  if (!room) return false;
  return room.waitConnected(timeoutMs);
}

export function relayDestroy(code: string): void {
  const c = normalizePartyCode(code);
  const room = rooms.get(c);
  if (!room) return;
  rooms.delete(c);
  room.destroy();
}

export async function relayCreate(input: {
  title?: string;
  url: string;
  type?: string;
  headers?: Record<string, string>;
  allowGuestControl?: boolean;
  roomName?: string;
  ambiance?: PartyAmbiance | string;
  media?: PartyMediaMeta;
}): Promise<{
  code: string;
  hostToken: string;
  allowGuestControl: boolean;
  roomName: string;
  ambiance: PartyAmbiance;
  queue: PartyQueueItem[];
  poll: PartyPoll | null;
  media?: PartyMediaMeta;
  createdAt: number;
  state: RelayState;
  members: number;
  relay: true;
}> {
  const code = randomCode();
  const cleanUrl = String(input.url ?? '').trim();
  if (!isValidPartyUrl(cleanUrl)) throw new Error('valid stream url required');
  const room = roomFor(code);
  const tok = randomHex(16);
  room.markSelfHost(tok);
  const roomName = sanitizeRoomName(input.roomName);
  const ambiance = sanitizeAmbiance(input.ambiance) ?? 'cinema';
  const safeHeaders = sanitizePartyHeaders(input.headers);
  const media = sanitizeMediaMeta(input.media);
  const meta: RelayRoomMeta = {
    code,
    title: String(input.title ?? '').trim().slice(0, 160) || 'Watch Party',
    url: cleanUrl,
    type: String(input.type ?? 'hls').slice(0, 24) || 'hls',
    ...(safeHeaders ? { headers: safeHeaders } : {}),
    allowGuestControl: input.allowGuestControl === true,
    locked: false,
    roomName,
    ambiance,
    queue: [],
    poll: null,
    ...(media ? { media } : {}),
    createdAt: Date.now()
  };
  await room.publishMeta(meta);
  return {
    code,
    hostToken: room.hostToken,
    allowGuestControl: meta.allowGuestControl,
    roomName,
    ambiance,
    queue: [],
    poll: null,
    ...(media ? { media } : {}),
    createdAt: meta.createdAt,
    state: room.state,
    members: 0,
    relay: true
  };
}

export async function relayGet(code: string): Promise<RelayRoomMeta & { state: RelayState; members: number; serverTimeMs: number }> {
  const norm = normalizePartyCode(code);
  const room = roomFor(norm);
  const meta = await room.waitMeta(8000);
  if (!meta) {
    if (!room.isJoined()) {
      if (rooms.get(norm) === room) rooms.delete(norm);
      room.destroy();
    }
    throw new Error('Watch Party room not found (check the code and your internet connection)');
  }
  await room.waitInitialState(350);
  const now = Date.now();
  return {
    ...meta,
    roomName: meta.roomName ?? '',
    ambiance: sanitizeAmbiance(meta.ambiance) ?? 'cinema',
    queue: Array.isArray(meta.queue) ? meta.queue.map((q) => ({ ...q })) : [],
    poll: clonePoll(room.poll ?? meta.poll ?? null),
    state: room.state,
    members: 1,
    serverTimeMs: Math.min(now, Math.max(now - 60_000, Number(room.state.updatedAt) || now))
  };
}

export async function relaySetState(code: string, body: { hostToken?: string; playing: boolean; time: number; rate?: number }): Promise<{ ok: true; state: RelayState; serverTimeMs: number }> {
  const room = roomFor(code);
  const isHost = room.verifyHostTokenSync(body.hostToken) || room.isHost();
  if (!isHost && !room.meta?.allowGuestControl) throw new Error('Only the Watch Party host can control playback');
  const state = await room.setState(body, isHost);
  return { ok: true, state, serverTimeMs: state.updatedAt };
}

/** Handle a `party:*` frame that would normally go to the host server WebSocket. */
export function relayHandle(msg: Record<string, unknown>): boolean {
  const kind = String(msg.type ?? msg.op ?? '');
  if (!kind.startsWith('party:')) return false;
  const nested = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, unknown>) : null;
  const pick = <T = unknown>(k: string): T => (msg[k] !== undefined ? msg[k] : nested?.[k]) as T;
  const code = String(pick('code') ?? '').toUpperCase();
  if (!code) return true;
  const room = roomFor(code);
  if (kind === 'party:join') {
    const tok = pick<string | undefined>('hostToken') || relayHostStore(code);
    if (tok) room.setPendingHostToken(tok);
    void room.join(String(pick('name') ?? 'Guest'));
  } else if (kind === 'party:state') {
    void relaySetState(code, {
      hostToken: pick<string | undefined>('hostToken') || relayHostStore(code),
      playing: Boolean(pick('playing')),
      time: Number(pick('time') ?? 0),
      rate: pick<number | undefined>('rate')
    }).catch((err: Error) => emit('easyplay:party-error', { code, status: 403, error: err.message }));
  } else if (kind === 'party:chat') void room.chat(String(pick('text') ?? ''));
  else if (kind === 'party:reaction') void room.react(String(pick('emoji') ?? ''));
  else if (kind === 'party:media') void room.media(pick('audio') === true, pick('video') === true, pick('screen') === true);
  else if (kind === 'party:lock') {
    if (room.verifyHostTokenSync(pick('hostToken') || relayHostStore(code))) void room.setLocked(pick('locked') === true);
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can lock the room' });
  } else if (kind === 'party:customize') {
    void room.customize(pick('hostToken') || relayHostStore(code), { roomName: pick('roomName'), ambiance: pick('ambiance') });
  } else if (kind === 'party:queue-add') {
    const streamType = pick('streamType') ?? nested?.type ?? (msg.op ? msg.type : undefined);
    void room.queueAdd({ hostToken: pick('hostToken') || relayHostStore(code), title: pick('title'), url: pick('url'), type: streamType });
  } else if (kind === 'party:queue-remove') {
    void room.queueRemove({ hostToken: pick('hostToken') || relayHostStore(code), itemId: pick('itemId') });
  } else if (kind === 'party:queue-play') {
    void room.queuePlay({ hostToken: pick('hostToken') || relayHostStore(code), itemId: pick('itemId') });
  } else if (kind === 'party:poll-create') {
    void room.pollCreate({ question: pick('question'), options: pick('options') });
  } else if (kind === 'party:poll-vote') {
    void room.pollVote({ pollId: pick('pollId'), optionId: pick('optionId') });
  } else if (kind === 'party:poll-close') {
    void room.pollClose({ hostToken: pick('hostToken') || relayHostStore(code), pollId: pick('pollId'), clear: pick('clear') });
  } else if (kind === 'party:typing') {
    void room.typing(pick('typing'));
  } else if (kind === 'party:activity') {
    void room.activity(pick('kind'));
  } else if (kind === 'party:kick') {
    if (room.verifyHostTokenSync(pick('hostToken') || relayHostStore(code))) void room.kick(String(pick('peerId') ?? ''));
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can remove guests' });
  } else if (kind === 'party:signal') void room.signal(String(pick('to') ?? ''), pick('signal'));
  else if (kind === 'party:end') { void room.end(pick('hostToken') || relayHostStore(code)); rooms.delete(code); }
  else if (kind === 'party:leave') { void room.leave(); rooms.delete(code); }
  return true;
}
