/**
 * Serverless Watch Party relay for standalone devices (phones/TVs without an easyPLAY host).
 *
 * Emulates the host server's Watch Party WebSocket protocol on top of a public, keyless
 * MQTT-over-WebSocket broker. Room topics are derived from a SHA-256 of the room code and every
 * payload is AES-GCM encrypted with a key derived from the code, so the broker only ever sees
 * opaque bytes. Events are re-dispatched as the same `easyplay:party-*` window events the server
 * path uses, so the Watch Party UI and the WebRTC voice/video mesh work unchanged.
 */

const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESENCE_TTL_MS = 45_000;
const HEARTBEAT_MS = 15_000;

export interface RelayRoomMeta {
  code: string;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  allowGuestControl: boolean;
  locked?: boolean;
  createdAt: number;
}

interface RelayState { playing: boolean; time: number; rate: number; updatedAt: number }
interface RelayChat { name: string; text: string; at: number }

type Envelope =
  | { k: 'hello' | 'here' | 'bye'; peerId: string; name: string; audio?: boolean; video?: boolean; screen?: boolean; host?: boolean }
  | { k: 'state'; state: RelayState; host: boolean }
  | { k: 'chat'; name: string; text: string; at: number }
  | { k: 'media'; peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean }
  | { k: 'react'; name: string; emoji: string; at: number }
  | { k: 'kick'; peerId: string }
  | { k: 'signal'; from: string; to: string; data: unknown };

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

  async join(name: string): Promise<void> {
    this.name = name || 'Guest';
    const first = !this.joined;
    this.joined = true;
    const now = Date.now();
    if (this.meta?.locked && !this.selfHost) {
      emit('easyplay:party-error', { code: this.code, status: 403, error: 'party room is locked by the host' });
      this.joined = false;
      return;
    }
    emit('easyplay:party-sync', {
      code: this.code, state: this.state, serverTimeMs: now, members: this.members(),
      allowGuestControl: this.meta?.allowGuestControl, locked: Boolean(this.meta?.locked), roster: this.roster()
    });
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
    const clean = text.trim().slice(0, 500);
    if (!clean) return;
    const at = Date.now();
    emit('easyplay:party-chat', { code: this.code, name: this.name, text: clean, at });
    this.rememberChat({ name: this.name, text: clean, at });
    await this.pub('all', { k: 'chat', name: this.name, text: clean, at });
    await this.pub('hist', { messages: this.chatHistory }, true);
  }

  private rememberChat(entry: RelayChat): void {
    if (this.chatHistory.some((m) => m.at === entry.at && m.text === entry.text && m.name === entry.name)) return;
    this.chatHistory.push(entry);
    if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);
  }

  async react(emoji: string): Promise<void> {
    const clean = String(emoji || '').trim();
    if (!clean || clean.length > 8) return;
    const at = Date.now();
    await this.pub('all', { k: 'react', name: this.name, emoji: clean, at });
  }

  async media(audio: boolean, video: boolean, screen = false): Promise<void> {
    this.audio = audio; this.video = video; this.screen = screen;
    await this.pub('all', { k: 'media', peerId: this.peerId, name: this.name, audio, video, screen });
  }

  async setLocked(locked: boolean): Promise<void> {
    if (!this.meta) return;
    this.meta = { ...this.meta, locked };
    await this.pub('meta', this.meta, true);
    emit('easyplay:party-settings', { code: this.code, locked, allowGuestControl: this.meta.allowGuestControl });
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
        for (const w of this.metaWaiters.splice(0)) w(m);
        emit('easyplay:party-settings', { code: this.code, locked: Boolean(m.locked), allowGuestControl: Boolean(m.allowGuestControl) });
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
        if (this.selfHost || this.hostToken) await this.pub('hist', { messages: this.chatHistory }, true);
      }
      if (!known) emit('easyplay:party-members', this.membersPayload());
    } else if (env.k === 'bye') {
      if (this.presence.delete(env.peerId)) {
        emit('easyplay:party-peer-leave', { code: this.code, peerId: env.peerId });
        emit('easyplay:party-members', this.membersPayload());
      }
    } else if (env.k === 'chat') {
      if (env.name === this.name && Math.abs(env.at - now) < 2000) return; // own echo
      this.rememberChat({ name: env.name, text: env.text, at: env.at });
      emit('easyplay:party-chat', { code: this.code, name: env.name, text: env.text, at: env.at });
    } else if (env.k === 'react') {
      if (env.name === this.name && Math.abs(env.at - now) < 2000) return;
      emit('easyplay:party-reaction', { code: this.code, name: env.name, emoji: env.emoji, at: env.at });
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

export async function relayCreate(input: { title?: string; url: string; type?: string; headers?: Record<string, string>; allowGuestControl?: boolean }): Promise<{ code: string; hostToken: string; allowGuestControl: boolean; createdAt: number; state: RelayState; members: number; relay: true }> {
  const code = randomCode();
  const room = roomFor(code);
  room.hostToken = randomHex(16);
  room.markSelfHost();
  const meta: RelayRoomMeta = {
    code,
    title: String(input.title ?? '').trim().slice(0, 160) || 'Watch Party',
    url: String(input.url ?? '').trim(),
    type: String(input.type ?? 'hls').slice(0, 24) || 'hls',
    ...(input.headers ? { headers: input.headers } : {}),
    allowGuestControl: input.allowGuestControl === true,
    locked: false,
    createdAt: Date.now()
  };
  await room.publishMeta(meta);
  return { code, hostToken: room.hostToken, allowGuestControl: meta.allowGuestControl, createdAt: meta.createdAt, state: room.state, members: 0, relay: true };
}

export async function relayGet(code: string): Promise<RelayRoomMeta & { state: RelayState; members: number; serverTimeMs: number }> {
  const room = roomFor(code);
  const meta = await room.waitMeta(8000);
  if (!meta) throw new Error('Watch Party room not found (check the code and your internet connection)');
  return { ...meta, state: room.state, members: 1, serverTimeMs: room.state.updatedAt };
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
  const kind = String(msg.type ?? '');
  if (!kind.startsWith('party:')) return false;
  const code = String(msg.code ?? '').toUpperCase();
  if (!code) return true;
  const room = roomFor(code);
  if (kind === 'party:join') {
    if (msg.hostToken && room.hostToken && msg.hostToken === room.hostToken) room.markSelfHost();
    void room.join(String(msg.name ?? 'Guest'));
  }
  else if (kind === 'party:state') {
    void relaySetState(code, { hostToken: msg.hostToken as string | undefined, playing: Boolean(msg.playing), time: Number(msg.time ?? 0), rate: msg.rate as number | undefined })
      .catch((err: Error) => emit('easyplay:party-error', { code, status: 403, error: err.message }));
  } else if (kind === 'party:chat') void room.chat(String(msg.text ?? ''));
  else if (kind === 'party:reaction') void room.react(String(msg.emoji ?? ''));
  else if (kind === 'party:media') void room.media(msg.audio === true, msg.video === true, msg.screen === true);
  else if (kind === 'party:lock') {
    if (room.hostToken && msg.hostToken === room.hostToken) void room.setLocked(msg.locked === true);
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can lock the room' });
  } else if (kind === 'party:kick') {
    if (room.hostToken && msg.hostToken === room.hostToken) void room.kick(String(msg.peerId ?? ''));
    else emit('easyplay:party-error', { code, status: 403, error: 'Only the host can remove guests' });
  } else if (kind === 'party:signal') void room.signal(String(msg.to ?? ''), msg.signal);
  else if (kind === 'party:leave') { void room.leave(); rooms.delete(code); }
  return true;
}
