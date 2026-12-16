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

export type PartyAmbiance = 'cinema' | 'living' | 'drivein' | 'neon';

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

const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESENCE_TTL_MS = 45_000;
const HEARTBEAT_MS = 15_000;
const MAX_QUEUE_ITEMS = 30;
const ALLOWED_AMBIANCES: readonly PartyAmbiance[] = ['cinema', 'living', 'drivein', 'neon'];
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '🎉', '😢', '👏'];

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
  createdAt: number;
}

interface RelayState { playing: boolean; time: number; rate: number; updatedAt: number }
interface RelayChat { name: string; text: string; at: number }

type Envelope =
  | { k: 'hello' | 'here' | 'bye'; peerId: string; name: string; audio?: boolean; video?: boolean; screen?: boolean; host?: boolean }
  | { k: 'state'; state: RelayState; host: boolean }
  | { k: 'chat'; from?: string; name: string; text: string; at: number }
  | { k: 'media'; peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean }
  | { k: 'react'; from?: string; name: string; emoji: string; at: number }
  | { k: 'kick'; peerId: string }
  | { k: 'queue'; from: string; queue: PartyQueueItem[] }
  | { k: 'media-change'; from: string; title: string; url: string; type: string; queue: PartyQueueItem[]; state: RelayState }
  | { k: 'poll'; from: string; poll: PartyPoll | null }
  | { k: 'typing'; peerId: string; name: string; typing: boolean }
  | { k: 'activity'; from: string; kind: 'coin' | 'dice' | 'pick'; by: string; result: string; summaryText: string; at: number }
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

function isValidPartyUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  if (/^(?:javascript|file|data):/i.test(raw)) return false;
  return /^https?:\/\/[^/\s]/i.test(raw) || (raw.startsWith('/api/') && raw.length > 5);
}

function clonePoll(poll: PartyPoll | null | undefined): PartyPoll | null {
  if (!poll) return null;
  return {
    ...poll,
    options: poll.options.map((o) => ({ ...o, votes: [...o.votes] }))
  };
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

class MiniMqtt {
  private ws: WebSocket | null = null;
  private buf = new Uint8Array(0);
  private readonly subs = new Set<string>();
  private brokerIdx = 0;
  private pingTimer = 0;
  private retryTimer = 0;
  private closed = false;
  private connected = false;
  private readonly queue: Uint8Array[] = [];
  private pid = 1;
  onMessage: (topic: string, payload: Uint8Array) => void = () => undefined;
  onConnect: () => void = () => undefined;

  connect(): void {
    if (this.closed) return;
    let ws: WebSocket;
    try { ws = new WebSocket(BROKERS[this.brokerIdx % BROKERS.length], ['mqtt']); } catch { this.retry(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const clientId = `ep${Math.random().toString(36).slice(2, 12)}`;
    ws.onopen = () => {
      ws.send(packet(0x10, concatBytes([mqttStr('MQTT'), new Uint8Array([4, 2, 0, 60]), mqttStr(clientId)])));
    };
    ws.onmessage = (e) => this.feed(new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = () => { this.connected = false; window.clearInterval(this.pingTimer); if (!this.closed) { this.brokerIdx += 1; this.retry(); } };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }

  private retry(): void {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.connect(), 1500);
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
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      if (type === 2) {
        this.connected = true;
        for (const t of this.subs) this.sendSub(t);
        for (const q of this.queue.splice(0)) this.ws?.send(q);
        window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => { try { this.ws?.send(new Uint8Array([0xc0, 0])); } catch { /* ignore */ } }, 30_000);
        this.onConnect();
      } else if (type === 3) {
        const tl = (body[0] << 8) | body[1];
        const topic = dec.decode(body.subarray(2, 2 + tl));
        const off = 2 + tl + (qos > 0 ? 2 : 0);
        this.onMessage(topic, body.slice(off));
      }
    }
  }

  private sendSub(topic: string): void {
    this.pid = (this.pid % 65000) + 1;
    try { this.ws?.send(packet(0x82, concatBytes([new Uint8Array([this.pid >> 8, this.pid & 255]), mqttStr(topic), new Uint8Array([0])]))); } catch { /* ignore */ }
  }

  subscribe(topic: string): void {
    this.subs.add(topic);
    if (this.connected) this.sendSub(topic);
  }

  publish(topic: string, payload: Uint8Array, retain = false): void {
    const p = packet(0x30 | (retain ? 1 : 0), concatBytes([mqttStr(topic), payload]));
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(p); } catch { this.queue.push(p); }
    } else if (this.queue.length < 64) this.queue.push(p);
  }

  close(): void {
    this.closed = true;
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.retryTimer);
    try { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array([0xe0, 0])); } catch { /* ignore */ }
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

// ---------------- crypto helpers ----------------
function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function subtle(): SubtleCrypto | null {
  try { return (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null; } catch { return null; }
}
async function sha256Hex(s: string): Promise<string> {
  const sc = subtle();
  if (sc) return hex(await sc.digest('SHA-256', enc.encode(s)));
  // Non-secure contexts (e.g. file:// TV shells): FNV-1a fallback for topic naming only
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) { h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619); h2 = Math.imul(h2 ^ s.charCodeAt(i), 2246822519); }
  return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(16, '0');
}

class RoomCrypto {
  private key: CryptoKey | null = null;
  async init(code: string): Promise<void> {
    const sc = subtle();
    if (!sc) return;
    const raw = await sc.digest('SHA-256', enc.encode(`easyplay-party-key:${code}`));
    this.key = await sc.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  async seal(obj: unknown): Promise<Uint8Array> {
    const plain = enc.encode(JSON.stringify(obj));
    const sc = subtle();
    if (!this.key || !sc) return concatBytes([new Uint8Array([0]), plain]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await sc.encrypt({ name: 'AES-GCM', iv }, this.key, plain));
    return concatBytes([new Uint8Array([1]), iv, ct]);
  }
  async open<T>(bytes: Uint8Array): Promise<T | null> {
    try {
      if (!bytes.length) return null;
      if (bytes[0] === 0) return JSON.parse(dec.decode(bytes.subarray(1))) as T;
      const sc = subtle();
      if (bytes[0] !== 1 || !this.key || !sc) return null;
      const pt = await sc.decrypt({ name: 'AES-GCM', iv: bytes.subarray(1, 13) }, this.key, bytes.subarray(13));
      return JSON.parse(dec.decode(new Uint8Array(pt))) as T;
    } catch { return null; }
  }
}

function emit(type: string, detail: unknown): void {
  try { window.dispatchEvent(new CustomEvent(type, { detail })); } catch { /* no window */ }
}
function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s;
}
function randomHex(n: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(n))).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------- room session ----------------
class RelayRoom {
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
  private ready: Promise<void>;
  private readonly presence = new Map<string, { name: string; at: number; audio: boolean; video: boolean; screen?: boolean; host?: boolean }>();
  private chatHistory: RelayChat[] = [];
  private heartbeat = 0;
  private joined = false;
  private audio = false;
  private video = false;
  private screen = false;
  private selfHost = false;
  private lastTypingAt = 0;
  private lastActivityAt = 0;
  private lastReactionAt = 0;
  private metaWaiters: Array<(m: RelayRoomMeta | null) => void> = [];

  constructor(code: string) {
    this.code = code;
    this.ready = this.init();
  }

  markSelfHost(): void {
    this.selfHost = true;
  }

  private async init(): Promise<void> {
    await this.cryptoBox.init(this.code);
    this.base = `easyplay/p/${(await sha256Hex(`easyplay-party-topic:${this.code}`)).slice(0, 24)}`;
    this.mqtt.onMessage = (topic, payload) => { void this.onMessage(topic, payload); };
    this.mqtt.subscribe(`${this.base}/meta`);
    this.mqtt.subscribe(`${this.base}/state`);
    this.mqtt.subscribe(`${this.base}/hist`);
    this.mqtt.subscribe(`${this.base}/poll`);
    this.mqtt.subscribe(`${this.base}/all`);
    this.mqtt.subscribe(`${this.base}/to/${this.peerId}`);
    this.mqtt.connect();
  }

  private members(): number {
    const now = Date.now();
    let n = this.joined ? 1 : 0;
    for (const [id, p] of this.presence) { if (now - p.at > PRESENCE_TTL_MS) this.presence.delete(id); else n += 1; }
    return Math.max(1, n);
  }

  private async pub(sub: string, env: unknown, retain = false): Promise<void> {
    await this.ready;
    this.mqtt.publish(`${this.base}/${sub}`, await this.cryptoBox.seal(env), retain);
  }

  async publishMeta(meta: RelayRoomMeta): Promise<void> {
    this.meta = meta;
    if (meta.poll !== undefined) this.poll = clonePoll(meta.poll);
    await this.pub('meta', meta, true);
  }

  waitMeta(timeoutMs: number): Promise<RelayRoomMeta | null> {
    if (this.meta) return Promise.resolve(this.meta);
    return new Promise((resolve) => {
      const tmr = window.setTimeout(() => { this.metaWaiters = this.metaWaiters.filter((w) => w !== done); resolve(null); }, timeoutMs);
      const done = (m: RelayRoomMeta | null): void => { window.clearTimeout(tmr); resolve(m); };
      this.metaWaiters.push(done);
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

  async join(name: string): Promise<void> {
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
      await this.pub('all', { k: 'hello', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: this.selfHost });
      window.clearInterval(this.heartbeat);
      this.heartbeat = window.setInterval(() => {
        void this.pub('all', { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: this.selfHost });
        emit('easyplay:party-members', this.membersPayload());
      }, HEARTBEAT_MS);
    }
    // Collect replies from members already present, then hand the UI its peer list
    window.setTimeout(() => {
      const peers = this.roster().map((p) => ({ ...p, peerId: p.peerId }));
      emit('easyplay:party-welcome', { code: this.code, peerId: this.peerId, peers, host: this.selfHost });
      emit('easyplay:party-members', this.membersPayload());
    }, first ? 1800 : 50);
  }

  async setState(s: { playing: boolean; time: number; rate?: number }, host: boolean): Promise<RelayState> {
    const now = Date.now();
    this.state = { playing: Boolean(s.playing), time: Math.max(0, Number(s.time) || 0), rate: Math.max(0.25, Math.min(4, Number(s.rate ?? 1) || 1)), updatedAt: now };
    await this.pub('state', { k: 'state', state: this.state, host }, host);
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
    if (!this.meta) return;
    this.meta = { ...this.meta, locked };
    await this.pub('meta', this.meta, true);
    emit('easyplay:party-settings', this.settingsPayload(this.meta));
  }

  async customize(hostToken: unknown, opts: { roomName?: unknown; ambiance?: unknown }): Promise<void> {
    if (!this.hostToken || hostToken !== this.hostToken) {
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
    this.meta = nextMeta;
    emit('easyplay:party-settings', this.settingsPayload(nextMeta));
    await this.pub('meta', nextMeta, true);
  }

  private canControlQueue(hostToken: unknown): boolean {
    if (!this.joined) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'not a member of this party room' });
      return false;
    }
    const isHost = Boolean(this.hostToken && hostToken === this.hostToken);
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
    emit('easyplay:party-queue', { code: this.code, queue: curQueue });
    await this.pub('all', { k: 'queue', from: this.peerId, queue: curQueue });
    if (this.meta) await this.pub('meta', this.meta, true);
  }

  async queueRemove(opts: { hostToken?: unknown; itemId?: unknown }): Promise<void> {
    if (!this.canControlQueue(opts.hostToken)) return;
    const id = String(opts.itemId ?? '').trim();
    const curQueue = this.queueSnapshot();
    const idx = curQueue.findIndex((q) => q.id === id);
    if (idx < 0) return;
    curQueue.splice(idx, 1);
    if (this.meta) this.meta = { ...this.meta, queue: curQueue };
    emit('easyplay:party-queue', { code: this.code, queue: curQueue });
    await this.pub('all', { k: 'queue', from: this.peerId, queue: curQueue });
    if (this.meta) await this.pub('meta', this.meta, true);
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
    await this.pub('all', {
      k: 'media-change',
      from: this.peerId,
      title: item.title,
      url: item.url,
      type: item.type,
      queue: curQueue,
      state: this.state
    });
    const isHost = Boolean(this.hostToken && opts.hostToken === this.hostToken);
    await this.pub('state', { k: 'state', state: this.state, host: isHost }, isHost);
    if (this.meta) await this.pub('meta', this.meta, true);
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
    this.poll = poll;
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(poll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(poll) });
    await this.pub('all', { k: 'poll', from: this.peerId, poll });
    await this.pub('poll', { poll }, true);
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
    const nextPoll: PartyPoll = {
      ...cur,
      options: cur.options.map((o) => {
        const filtered = o.votes.filter((id) => id !== this.peerId);
        return { ...o, votes: o.id === optionId ? [...filtered, this.peerId] : filtered };
      })
    };
    this.poll = nextPoll;
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(nextPoll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(nextPoll) });
    await this.pub('all', { k: 'poll', from: this.peerId, poll: nextPoll });
    await this.pub('poll', { poll: nextPoll }, true);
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
    const isHost = Boolean((this.hostToken && opts.hostToken === this.hostToken) || this.selfHost);
    const isCreator = cur.createdBy === this.name;
    if (!isHost && !isCreator) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'Only the host or poll creator can close this poll' });
      return;
    }
    const nextPoll: PartyPoll | null = (cur.closed || opts.clear === true) ? null : { ...cur, closed: true };
    this.poll = nextPoll;
    if (this.meta) this.meta = { ...this.meta, poll: clonePoll(nextPoll) };
    emit('easyplay:party-poll', { code: this.code, poll: clonePoll(nextPoll) });
    await this.pub('all', { k: 'poll', from: this.peerId, poll: nextPoll });
    await this.pub('poll', { poll: nextPoll }, true);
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
    if (!/^[a-f0-9]{16}$/.test(peerId)) return;
    await this.pub(`to/${peerId}`, { k: 'kick', peerId });
  }

  async signal(to: string, data: unknown): Promise<void> {
    if (!/^[a-f0-9]{16}$/.test(to)) return;
    await this.pub(`to/${to}`, { k: 'signal', from: this.peerId, to, data });
  }

  async leave(): Promise<void> {
    if (this.joined) await this.pub('all', { k: 'bye', peerId: this.peerId, name: this.name }).catch(() => undefined);
    if (this.hostToken) {
      // Host closes the room: clear retained room info so the code stops resolving on the broker
      this.mqtt.publish(`${this.base}/meta`, new Uint8Array(0), true);
      this.mqtt.publish(`${this.base}/state`, new Uint8Array(0), true);
      this.mqtt.publish(`${this.base}/poll`, new Uint8Array(0), true);
    }
    this.joined = false;
    window.clearInterval(this.heartbeat);
    window.setTimeout(() => this.mqtt.close(), 400);
  }

  private async onMessage(topic: string, payload: Uint8Array): Promise<void> {
    const sub = topic.slice(this.base.length + 1);
    if (sub === 'meta') {
      const m = await this.cryptoBox.open<RelayRoomMeta>(payload);
      if (m && m.code === this.code) {
        this.meta = m;
        if (m.poll !== undefined && this.poll === null) this.poll = clonePoll(m.poll);
        for (const w of this.metaWaiters.splice(0)) w(m);
        emit('easyplay:party-settings', this.settingsPayload(m));
      }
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
        this.poll = clonePoll(p.poll ?? null);
        if (this.meta) this.meta = { ...this.meta, poll: clonePoll(this.poll) };
        emit('easyplay:party-poll', { code: this.code, poll: clonePoll(this.poll) });
      }
      return;
    }
    const env = await this.cryptoBox.open<Envelope>(payload);
    if (!env) return;
    const now = Date.now();
    if (env.k === 'state') {
      this.state = env.state;
      emit('easyplay:party-sync', { code: this.code, state: env.state, serverTimeMs: env.state.updatedAt, members: this.members() });
    } else if (env.k === 'hello' || env.k === 'here') {
      if (env.peerId === this.peerId) return;
      const known = this.presence.has(env.peerId);
      this.presence.set(env.peerId, { name: env.name, at: now, audio: Boolean(env.audio), video: Boolean(env.video), ...(env.screen ? { screen: true } : {}), ...(env.host ? { host: true } : {}) });
      if (env.k === 'hello' && this.joined) {
        emit('easyplay:party-peer-join', { code: this.code, peer: { peerId: env.peerId, name: env.name, audio: false, video: false } });
        void this.pub('all', { k: 'here', peerId: this.peerId, name: this.name, audio: this.audio, video: this.video, screen: this.screen, host: this.selfHost });
        if (this.hostToken) void this.setState(this.state, true);
        if (this.selfHost || this.hostToken) {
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
      if (this.meta) this.meta = { ...this.meta, queue: env.queue };
      emit('easyplay:party-queue', { code: this.code, queue: env.queue });
    } else if (env.k === 'media-change') {
      if (env.from === this.peerId) return;
      if (this.meta) {
        const nextMeta: RelayRoomMeta = { ...this.meta, title: env.title, url: env.url, type: env.type, queue: env.queue };
        delete nextMeta.headers;
        this.meta = nextMeta;
      }
      this.state = env.state;
      emit('easyplay:party-media-change', { code: this.code, title: env.title, url: env.url, type: env.type });
      emit('easyplay:party-queue', { code: this.code, queue: env.queue });
      emit('easyplay:party-sync', this.syncPayload(env.state.updatedAt || now));
    } else if (env.k === 'poll') {
      if (env.from === this.peerId) return;
      this.poll = clonePoll(env.poll ?? null);
      if (this.meta) this.meta = { ...this.meta, poll: clonePoll(this.poll) };
      emit('easyplay:party-poll', { code: this.code, poll: clonePoll(this.poll) });
    } else if (env.k === 'typing') {
      if (env.peerId === this.peerId) return;
      emit('easyplay:party-typing', { code: this.code, peerId: env.peerId, name: env.name, typing: Boolean(env.typing) });
    } else if (env.k === 'activity') {
      if (env.from === this.peerId) return;
      emit('easyplay:party-activity', { code: this.code, kind: env.kind, by: env.by, result: env.result, at: env.at });
      this.rememberChat({ name: env.by, text: env.summaryText, at: env.at });
      emit('easyplay:party-chat', { code: this.code, name: env.by, text: env.summaryText, at: env.at });
    } else if (env.k === 'kick') {
      if (env.peerId === this.peerId) {
        emit('easyplay:party-kicked', { code: this.code, reason: 'removed by host' });
        this.joined = false;
        window.clearInterval(this.heartbeat);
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
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  let r = rooms.get(c);
  if (!r) { r = new RelayRoom(c); rooms.set(c, r); }
  return r;
}

export async function relayCreate(input: {
  title?: string;
  url: string;
  type?: string;
  headers?: Record<string, string>;
  allowGuestControl?: boolean;
  roomName?: string;
  ambiance?: PartyAmbiance | string;
}): Promise<{
  code: string;
  hostToken: string;
  allowGuestControl: boolean;
  roomName: string;
  ambiance: PartyAmbiance;
  queue: PartyQueueItem[];
  poll: PartyPoll | null;
  createdAt: number;
  state: RelayState;
  members: number;
  relay: true;
}> {
  const code = randomCode();
  const room = roomFor(code);
  room.hostToken = randomHex(16);
  room.markSelfHost();
  const roomName = sanitizeRoomName(input.roomName);
  const ambiance = sanitizeAmbiance(input.ambiance) ?? 'cinema';
  const meta: RelayRoomMeta = {
    code,
    title: String(input.title ?? '').trim().slice(0, 160) || 'Watch Party',
    url: String(input.url ?? '').trim(),
    type: String(input.type ?? 'hls').slice(0, 24) || 'hls',
    ...(input.headers ? { headers: input.headers } : {}),
    allowGuestControl: input.allowGuestControl === true,
    locked: false,
    roomName,
    ambiance,
    queue: [],
    poll: null,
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
    createdAt: meta.createdAt,
    state: room.state,
    members: 0,
    relay: true
  };
}

export async function relayGet(code: string): Promise<RelayRoomMeta & { state: RelayState; members: number; serverTimeMs: number }> {
  const room = roomFor(code);
  const meta = await room.waitMeta(8000);
  if (!meta) throw new Error('Watch Party room not found (check the code and your internet connection)');
  return {
    ...meta,
    roomName: meta.roomName ?? '',
    ambiance: sanitizeAmbiance(meta.ambiance) ?? 'cinema',
    queue: Array.isArray(meta.queue) ? meta.queue.map((q) => ({ ...q })) : [],
    poll: clonePoll(room.poll ?? meta.poll ?? null),
    state: room.state,
    members: 1,
    serverTimeMs: room.state.updatedAt
  };
}

export async function relaySetState(code: string, body: { hostToken?: string; playing: boolean; time: number; rate?: number }): Promise<{ ok: true; state: RelayState; serverTimeMs: number }> {
  const room = roomFor(code);
  const isHost = Boolean(room.hostToken && body.hostToken === room.hostToken);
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
    const tok = pick<string | undefined>('hostToken');
    if (tok && room.hostToken && tok === room.hostToken) room.markSelfHost();
    void room.join(String(pick('name') ?? 'Guest'));
  } else if (kind === 'party:state') {
    void relaySetState(code, {
      hostToken: pick<string | undefined>('hostToken'),
      playing: Boolean(pick('playing')),
      time: Number(pick('time') ?? 0),
      rate: pick<number | undefined>('rate')
    }).catch((err: Error) => emit('easyplay:party-error', { code, status: 403, error: err.message }));
  } else if (kind === 'party:chat') void room.chat(String(pick('text') ?? ''));
  else if (kind === 'party:reaction') void room.react(String(pick('emoji') ?? ''));
  else if (kind === 'party:media') void room.media(pick('audio') === true, pick('video') === true, pick('screen') === true);
  else if (kind === 'party:lock') {
    if (room.hostToken && pick('hostToken') === room.hostToken) void room.setLocked(pick('locked') === true);
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can lock the room' });
  } else if (kind === 'party:customize') {
    void room.customize(pick('hostToken'), { roomName: pick('roomName'), ambiance: pick('ambiance') });
  } else if (kind === 'party:queue-add') {
    const streamType = pick('streamType') ?? nested?.type ?? (msg.op ? msg.type : undefined);
    void room.queueAdd({ hostToken: pick('hostToken'), title: pick('title'), url: pick('url'), type: streamType });
  } else if (kind === 'party:queue-remove') {
    void room.queueRemove({ hostToken: pick('hostToken'), itemId: pick('itemId') });
  } else if (kind === 'party:queue-play') {
    void room.queuePlay({ hostToken: pick('hostToken'), itemId: pick('itemId') });
  } else if (kind === 'party:poll-create') {
    void room.pollCreate({ question: pick('question'), options: pick('options') });
  } else if (kind === 'party:poll-vote') {
    void room.pollVote({ pollId: pick('pollId'), optionId: pick('optionId') });
  } else if (kind === 'party:poll-close') {
    void room.pollClose({ hostToken: pick('hostToken'), pollId: pick('pollId'), clear: pick('clear') });
  } else if (kind === 'party:typing') {
    void room.typing(pick('typing'));
  } else if (kind === 'party:activity') {
    void room.activity(pick('kind'));
  } else if (kind === 'party:kick') {
    if (room.hostToken && pick('hostToken') === room.hostToken) void room.kick(String(pick('peerId') ?? ''));
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can remove guests' });
  } else if (kind === 'party:signal') void room.signal(String(pick('to') ?? ''), pick('signal'));
  else if (kind === 'party:leave') { void room.leave(); rooms.delete(code); }
  return true;
}
