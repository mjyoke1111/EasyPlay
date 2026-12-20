import { randomBytes, randomInt } from 'node:crypto';
import { WebSocket } from 'ws';
import type { PartyState, StreamType } from '@easyplay/core';
import { isBlockedUrlTarget, isSafeKey } from './ssrf';
import { generateShortCode, normalizeShortCode, timingSafeStringEqual } from './util';

const MAX_ROOMS = 100;
export const MAX_MEMBERS_PER_ROOM = 32;
export const MAX_PARTY_HEADERS = 8;
const MAX_PARTY_HEADER_VAL_BYTES = 1024;
const BLOCKED_PARTY_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'keep-alive',
  'cookie', 'authorization', 'proxy-authorization'
]);
const ROOM_TTL_MS = 4 * 3600 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
/** Max bytes of a relayed WebRTC signal (SDP offers with many codecs are ~6–20 KB). */
export const MAX_SIGNAL_BYTES = 48 * 1024;

interface PartyMember {
  name: string;
  peerId: string;
  audio: boolean;
  video: boolean;
  screen?: boolean;
  host?: boolean;
}

export interface PartyPeerInfo {
  peerId: string;
  name: string;
  audio: boolean;
  video: boolean;
  screen?: boolean;
  host?: boolean;
}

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
  createdByPeerId: string;
  createdAt: number;
  closed?: boolean;
}

export interface PartyChatEntry {
  name: string;
  text: string;
  at: number;
}

const MAX_CHAT_HISTORY = 50;
const MAX_QUEUE_ITEMS = 30;
const ALLOWED_AMBIANCES: readonly PartyAmbiance[] = ['cinema', 'living', 'drivein', 'neon'];
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '🎉', '😢', '👏'];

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

interface PartyRoom {
  code: string;
  hostToken: string;
  allowGuestControl?: boolean;
  locked?: boolean;
  roomName: string;
  ambiance: PartyAmbiance;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  media?: PartyMediaMeta;
  createdAt: number;
  lastActivityAt: number;
  state: PartyState & { updatedAt: number };
  members: Map<WebSocket, PartyMember>;
  chatHistory: PartyChatEntry[];
  queue: PartyQueueItem[];
  poll: PartyPoll | null;
}

export interface CreatePartyInput {
  title?: string;
  url: string;
  type?: string;
  headers?: Record<string, string>;
  hostName?: string;
  allowGuestControl?: boolean;
  roomName?: string;
  ambiance?: PartyAmbiance | string;
  media?: PartyMediaMeta;
}

export interface PartySummary {
  code: string;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  media?: PartyMediaMeta;
  allowGuestControl: boolean;
  locked: boolean;
  roomName: string;
  ambiance: PartyAmbiance;
  queue: PartyQueueItem[];
  poll: PartyPoll | null;
  state: PartyState & { updatedAt: number };
  members: number;
  roster: PartyPeerInfo[];
  serverTimeMs: number;
}

const tokenEquals = timingSafeStringEqual;
const normalizeCode = (raw: unknown): string => normalizeShortCode(raw);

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
  if (Number.isFinite(season) && season > 0 && season < 1000) { out.season = Math.floor(season); has = true; }
  const episode = Number(src.episode);
  if (Number.isFinite(episode) && episode > 0 && episode < 10000) { out.episode = Math.floor(episode); has = true; }
  if (src.anime === true) { out.anime = true; has = true; }
  return has ? out : undefined;
}

const LOCAL_MEDIA_STREAM_RE = /^\/api\/local\/stream\/[0-9a-f]+$/i;

/**
 * Validate Watch Party stream URLs:
 * - Allows strictly `/api/local/stream/<hexId>` local library playback
 * - Allows public `http(s)://` URLs via SSRF target filter
 * - Bans `/api/proxy`, other internal `/api/` routes, and loopback/private/metadata targets.
 */
export function isValidPartyUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const clean = raw.trim();
  if (!clean || clean.length > 2048 || /[\x00-\x1f\x7f]/.test(clean)) return false;
  if (LOCAL_MEDIA_STREAM_RE.test(clean)) return true;
  if (clean.startsWith('/')) return false;
  return !isBlockedUrlTarget(clean, { allowLoopback: false, allowPrivate: false, allowEnvOverride: false });
}

function clonePoll(poll: PartyPoll | null): PartyPoll | null {
  if (!poll) return null;
  return {
    ...poll,
    options: poll.options.map((o) => ({ ...o, votes: [...o.votes] }))
  };
}

function sanitizeHeaders(raw?: Record<string, string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_PARTY_HEADERS) break;
    const key = k.trim().toLowerCase();
    if (!isSafeKey(key, 64) || BLOCKED_PARTY_HEADERS.has(key) || typeof v !== 'string') continue;
    if (/[\r\n\0]/.test(key)) continue;
    const val = v.trim();
    if (!val || /[\r\n\0]/.test(val) || Buffer.byteLength(val, 'utf8') > MAX_PARTY_HEADER_VAL_BYTES) continue;
    out[key] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch { /* ignore broken socket */ }
}

/** Watch Party room coordinator with NTP-style serverTimeMs drift sync and idle TTL cleanup. */
export class WatchPartyManager {
  private readonly rooms = new Map<string, PartyRoom>();
  private readonly socketRoom = new Map<WebSocket, string>();
  private readonly lastReactionAt = new WeakMap<WebSocket, number>();
  private readonly lastTypingAt = new WeakMap<WebSocket, number>();
  private readonly lastActivityAtMap = new WeakMap<WebSocket, number>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.sweepTimer = setInterval(() => this.pruneExpired(), CLEANUP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  close(): void {
    clearInterval(this.sweepTimer);
    this.rooms.clear();
    this.socketRoom.clear();
  }

  roomCount(): number {
    this.pruneExpired();
    return this.rooms.size;
  }

  memberCount(): number {
    this.pruneExpired();
    let total = 0;
    for (const room of this.rooms.values()) total += room.members.size;
    return total;
  }

  private generateCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const code = generateShortCode(6);
      if (!this.rooms.has(code)) return code;
    }
    return randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  }

  private isExpired(room: PartyRoom, now: number): boolean {
    return room.members.size === 0 && now - room.lastActivityAt >= ROOM_TTL_MS;
  }

  pruneExpired(now = Date.now()): void {
    for (const [code, room] of this.rooms) {
      if (this.isExpired(room, now) || now - room.lastActivityAt >= ROOM_TTL_MS * 2) {
        for (const ws of room.members.keys()) this.socketRoom.delete(ws);
        room.members.clear();
        this.rooms.delete(code);
      }
    }
  }

  private getActiveRoom(rawCode: unknown): PartyRoom | null {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;
    if (this.isExpired(room, Date.now())) {
      this.rooms.delete(code);
      return null;
    }
    return room;
  }

  private peerInfo(m: PartyMember): PartyPeerInfo {
    return {
      peerId: m.peerId,
      name: m.name,
      audio: m.audio,
      video: m.video,
      ...(m.screen ? { screen: true } : {}),
      ...(m.host ? { host: true } : {})
    };
  }

  private rosterOf(room: PartyRoom): PartyPeerInfo[] {
    const out: PartyPeerInfo[] = [];
    for (const m of room.members.values()) out.push(this.peerInfo(m));
    return out;
  }

  private broadcastMembers(room: PartyRoom): void {
    this.broadcastRoom(room, {
      type: 'party:members',
      data: { code: room.code, members: room.members.size, roster: this.rosterOf(room) }
    });
  }

  private peersOf(room: PartyRoom, except?: WebSocket): PartyPeerInfo[] {
    const out: PartyPeerInfo[] = [];
    for (const [sock, m] of room.members) if (sock !== except) out.push(this.peerInfo(m));
    return out;
  }

  /** Relay one WebRTC offer/answer/ICE payload to a single peer in the same room. */
  signal(ws: WebSocket, rawCode: string, to: unknown, data: unknown): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const from = room.members.get(ws);
    if (!from) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const target = String(to ?? '');
    if (!/^[a-f0-9]{16}$/.test(target) || target === from.peerId) return false;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    let raw: string;
    try { raw = JSON.stringify(data); } catch { return false; }
    if (Buffer.byteLength(raw, 'utf8') > MAX_SIGNAL_BYTES) return false;
    for (const [sock, m] of room.members) {
      if (m.peerId !== target) continue;
      room.lastActivityAt = Date.now();
      if (sock.readyState === WebSocket.OPEN) {
        const envelopePrefix = JSON.stringify({ type: 'party:signal', data: { code: room.code, from: from.peerId } });
        try {
          sock.send(`${envelopePrefix.slice(0, -2)},"data":${raw}}}`);
        } catch { /* ignore broken socket */ }
      }
      return true;
    }
    return false;
  }

  /** Update a member's mic/camera/screen flags and fan them out so tiles show live status. */
  media(ws: WebSocket, rawCode: string, audio: unknown, video: unknown, screen?: unknown): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const m = room.members.get(ws);
    if (!m) return false;
    m.audio = audio === true;
    m.video = video === true;
    if (screen !== undefined) m.screen = screen === true;
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, { type: 'party:peer-media', data: { code: room.code, ...this.peerInfo(m) } });
    this.broadcastMembers(room);
    return true;
  }

  private broadcastRoom(room: PartyRoom, payload: unknown, except?: WebSocket): void {
    const raw = JSON.stringify(payload);
    for (const ws of [...room.members.keys()]) {
      if (ws === except) continue;
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(raw); } catch { /* ignore broken socket */ }
      } else {
        room.members.delete(ws);
        this.socketRoom.delete(ws);
      }
    }
  }

  create(input: CreatePartyInput): {
    code: string;
    hostToken: string;
    allowGuestControl: boolean;
    roomName: string;
    ambiance: PartyAmbiance;
    queue: PartyQueueItem[];
    poll: PartyPoll | null;
    createdAt: number;
    state: PartyState & { updatedAt: number };
    members: number;
  } {
    const now = Date.now();
    this.pruneExpired(now);
    if (this.rooms.size >= MAX_ROOMS) {
      // Evict oldest idle room (strictly preferring empty rooms first, then breaking ties by lastActivityAt)
      let victim: PartyRoom | null = null;
      for (const r of this.rooms.values()) {
        if (!victim) {
          victim = r;
          continue;
        }
        const rEmpty = r.members.size === 0;
        const vEmpty = victim.members.size === 0;
        if (rEmpty !== vEmpty) {
          if (rEmpty) victim = r;
        } else if (r.lastActivityAt < victim.lastActivityAt) {
          victim = r;
        }
      }
      if (victim) {
        for (const ws of victim.members.keys()) this.socketRoom.delete(ws);
        victim.members.clear();
        this.rooms.delete(victim.code);
      }
    }

    const code = this.generateCode();
    const hostToken = randomBytes(16).toString('hex');
    const allowGuestControl = input.allowGuestControl === true;
    const roomName = sanitizeRoomName(input.roomName);
    const ambiance = sanitizeAmbiance(input.ambiance) ?? 'cinema';
    const state: PartyState & { updatedAt: number } = {
      playing: false,
      time: 0,
      rate: 1,
      updatedAt: now
    };
    const cleanUrl = String(input.url ?? '').trim();
    if (!isValidPartyUrl(cleanUrl)) {
      throw new Error('valid stream url required');
    }
    const headers = sanitizeHeaders(input.headers);
    const media = sanitizeMediaMeta(input.media);
    const room: PartyRoom = {
      code,
      hostToken,
      allowGuestControl,
      locked: false,
      roomName,
      ambiance,
      title: String(input.title ?? '').trim().slice(0, 160) || 'Watch Party',
      url: cleanUrl,
      type: String(input.type ?? 'hls').trim().slice(0, 24) || 'hls',
      ...(headers ? { headers } : {}),
      ...(media ? { media } : {}),
      createdAt: now,
      lastActivityAt: now,
      state,
      members: new Map(),
      chatHistory: [],
      queue: [],
      poll: null
    };
    this.rooms.set(code, room);
    return { code, hostToken, allowGuestControl, roomName, ambiance, queue: [], poll: null, createdAt: now, state: { ...state }, members: 0 };
  }

  get(rawCode: string): PartySummary | null {
    const room = this.getActiveRoom(rawCode);
    if (!room) return null;
    return {
      code: room.code,
      title: room.title,
      url: room.url,
      type: room.type,
      ...(room.headers ? { headers: room.headers } : {}),
      ...(room.media ? { media: room.media } : {}),
      allowGuestControl: Boolean(room.allowGuestControl),
      locked: Boolean(room.locked),
      roomName: room.roomName,
      ambiance: room.ambiance,
      queue: room.queue.map((q) => ({ ...q })),
      poll: clonePoll(room.poll),
      state: { ...room.state },
      members: room.members.size,
      roster: this.rosterOf(room),
      serverTimeMs: Date.now()
    };
  }

  updateState(
    rawCode: string,
    opts: { hostToken?: string; playing: boolean; time: number; rate?: number }
  ): { ok: true; state: PartyState & { updatedAt: number }; serverTimeMs: number } | { ok: false; status: number; error: string } {
    const room = this.getActiveRoom(rawCode);
    if (!room) return { ok: false, status: 404, error: 'party room not found' };
    const providedToken = opts.hostToken === undefined || opts.hostToken === null ? '' : String(opts.hostToken);
    if (!room.allowGuestControl) {
      if (!providedToken.trim()) return { ok: false, status: 403, error: 'hostToken required' };
      if (!tokenEquals(room.hostToken, providedToken)) return { ok: false, status: 403, error: 'invalid hostToken' };
    } else if (providedToken && !tokenEquals(room.hostToken, providedToken)) {
      return { ok: false, status: 403, error: 'invalid hostToken' };
    }
    const now = Date.now();
    const time = Number(opts.time);
    const rate = Number(opts.rate ?? room.state.rate ?? 1);
    room.state = {
      playing: Boolean(opts.playing),
      time: Number.isFinite(time) && time >= 0 ? time : 0,
      rate: Number.isFinite(rate) ? Math.max(0.25, Math.min(4, rate)) : 1,
      updatedAt: now
    };
    room.lastActivityAt = now;
    this.broadcastRoom(room, {
      type: 'party:sync',
      data: { code: room.code, state: room.state, serverTimeMs: now, members: room.members.size }
    });
    return { ok: true, state: { ...room.state }, serverTimeMs: now };
  }

  join(ws: WebSocket, rawCode: string, name?: string, hostToken?: string): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const existing = room.members.get(ws);
    if (!existing && room.members.size >= MAX_MEMBERS_PER_ROOM) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 429, error: 'party room is full' } });
      return false;
    }
    if (!existing && room.locked && !(hostToken && tokenEquals(room.hostToken, hostToken))) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'party room is locked by the host' } });
      return false;
    }
    const prevCode = this.socketRoom.get(ws);
    if (prevCode && prevCode !== room.code) this.leave(ws, prevCode);
    const cleanName = String(name ?? '').trim().slice(0, 40) || 'Guest';
    const isHost = Boolean(existing?.host) || Boolean(hostToken && tokenEquals(room.hostToken, hostToken));
    const member: PartyMember = existing
      ? { ...existing, name: cleanName, ...(isHost ? { host: true } : {}) }
      : { name: cleanName, peerId: randomBytes(8).toString('hex'), audio: false, video: false, ...(isHost ? { host: true } : {}) };
    room.members.set(ws, member);
    this.socketRoom.set(ws, room.code);
    const now = Date.now();
    room.lastActivityAt = now;
    sendJson(ws, {
      type: 'party:sync',
      data: {
        code: room.code,
        state: room.state,
        serverTimeMs: now,
        members: room.members.size,
        allowGuestControl: Boolean(room.allowGuestControl),
        locked: Boolean(room.locked),
        roomName: room.roomName,
        ambiance: room.ambiance,
        queue: room.queue.map((q) => ({ ...q })),
        poll: clonePoll(room.poll),
        roster: this.rosterOf(room)
      }
    });
    // Watch Party Lounge voice/video: hand the joiner its peer id plus everyone already in the room
    sendJson(ws, {
      type: 'party:welcome',
      data: { code: room.code, peerId: member.peerId, peers: this.peersOf(room, ws), host: Boolean(member.host) }
    });
    if (room.chatHistory.length) {
      sendJson(ws, { type: 'party:history', data: { code: room.code, messages: room.chatHistory } });
    }
    if (!existing) {
      this.broadcastRoom(room, {
        type: 'party:peer-join',
        data: { code: room.code, peer: this.peerInfo(member) }
      }, ws);
    }
    this.broadcastMembers(room);
    return true;
  }

  chat(ws: WebSocket, rawCode: string, _name?: string, text?: string): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const cleanText = String(text ?? '').trim().slice(0, 500);
    if (!cleanText) return false;
    const now = Date.now();
    room.lastActivityAt = now;
    room.chatHistory.push({ name: member.name, text: cleanText, at: now });
    if (room.chatHistory.length > MAX_CHAT_HISTORY) room.chatHistory.splice(0, room.chatHistory.length - MAX_CHAT_HISTORY);
    this.broadcastRoom(room, {
      type: 'party:chat',
      data: { code: room.code, name: member.name, text: cleanText, at: now }
    });
    return true;
  }

  /** Floating emoji reaction for Watch Party Lounge, validated against a small allow-list. */
  reaction(ws: WebSocket, rawCode: string, emoji?: string): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const clean = String(emoji ?? '').trim();
    if (!ALLOWED_REACTIONS.includes(clean)) return false;
    const now = Date.now();
    const prevAt = this.lastReactionAt.get(ws) ?? 0;
    if (now - prevAt < 350) return false;
    this.lastReactionAt.set(ws, now);
    room.lastActivityAt = now;
    this.broadcastRoom(room, {
      type: 'party:reaction',
      data: { code: room.code, name: member.name, emoji: clean, at: now }
    });
    return true;
  }

  /** Host-only: lock the room so new guests cannot join until unlocked. */
  setLocked(rawCode: string, hostToken: string | undefined, locked: unknown): { ok: true; locked: boolean } | { ok: false; status: number; error: string } {
    const room = this.getActiveRoom(rawCode);
    if (!room) return { ok: false, status: 404, error: 'party room not found' };
    if (!tokenEquals(room.hostToken, String(hostToken ?? ''))) return { ok: false, status: 403, error: 'invalid hostToken' };
    room.locked = Boolean(locked);
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, {
      type: 'party:settings',
      data: {
        code: room.code,
        locked: Boolean(room.locked),
        allowGuestControl: Boolean(room.allowGuestControl),
        roomName: room.roomName,
        ambiance: room.ambiance
      }
    });
    return { ok: true, locked: Boolean(room.locked) };
  }

  /** Host-only: update room name and/or Watch Party Lounge ambiance theme. */
  customize(
    rawCode: string,
    hostToken: string | undefined,
    opts: { roomName?: unknown; ambiance?: unknown }
  ): { ok: true; roomName: string; ambiance: PartyAmbiance } | { ok: false; status: number; error: string } {
    const room = this.getActiveRoom(rawCode);
    if (!room) return { ok: false, status: 404, error: 'party room not found' };
    if (!tokenEquals(room.hostToken, String(hostToken ?? ''))) return { ok: false, status: 403, error: 'invalid hostToken' };
    let nextAmbiance: PartyAmbiance | undefined;
    if (opts.ambiance !== undefined) {
      const parsed = sanitizeAmbiance(opts.ambiance);
      if (!parsed) return { ok: false, status: 400, error: 'invalid ambiance' };
      nextAmbiance = parsed;
    }
    if (opts.roomName !== undefined) room.roomName = sanitizeRoomName(opts.roomName);
    if (nextAmbiance !== undefined) room.ambiance = nextAmbiance;
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, {
      type: 'party:settings',
      data: {
        code: room.code,
        locked: Boolean(room.locked),
        allowGuestControl: Boolean(room.allowGuestControl),
        roomName: room.roomName,
        ambiance: room.ambiance
      }
    });
    return { ok: true, roomName: room.roomName, ambiance: room.ambiance };
  }

  private requireMemberControl(
    ws: WebSocket,
    rawCode: string,
    hostToken?: string
  ): { room: PartyRoom; member: PartyMember } | null {
    const room = this.getActiveRoom(rawCode);
    if (!room) {
      sendJson(ws, { type: 'party:error', data: { code: normalizeCode(rawCode), status: 404, error: 'party room not found' } });
      return null;
    }
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return null;
    }
    const isHost = Boolean(hostToken && tokenEquals(room.hostToken, String(hostToken)));
    if (!room.allowGuestControl && !isHost) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'Only the Watch Party host can control the queue' } });
      return null;
    }
    return { room, member };
  }

  /** Add a stream URL to the room's shared queue (member + host/allowGuestControl). */
  queueAdd(ws: WebSocket, rawCode: string, opts: { hostToken?: string; title?: unknown; url?: unknown; type?: unknown }): boolean {
    const ctx = this.requireMemberControl(ws, rawCode, opts.hostToken);
    if (!ctx) return false;
    const { room, member } = ctx;
    const cleanUrl = String(opts.url ?? '').trim();
    if (!isValidPartyUrl(cleanUrl)) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 400, error: 'valid stream url required' } });
      return false;
    }
    if (room.queue.length >= MAX_QUEUE_ITEMS) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 400, error: 'queue is full' } });
      return false;
    }
    const now = Date.now();
    const item: PartyQueueItem = {
      id: randomBytes(4).toString('hex'),
      title: String(opts.title ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 120) || 'Stream',
      url: cleanUrl,
      type: sanitizeQueueType(opts.type),
      addedBy: member.name,
      addedAt: now
    };
    room.queue.push(item);
    room.lastActivityAt = now;
    this.broadcastRoom(room, { type: 'party:queue', data: { code: room.code, queue: room.queue.map((q) => ({ ...q })) } });
    return true;
  }

  /** Remove an item from the shared queue (member + host/allowGuestControl). */
  queueRemove(ws: WebSocket, rawCode: string, opts: { hostToken?: string; itemId?: unknown }): boolean {
    const ctx = this.requireMemberControl(ws, rawCode, opts.hostToken);
    if (!ctx) return false;
    const { room } = ctx;
    const id = String(opts.itemId ?? '').trim();
    const idx = room.queue.findIndex((q) => q.id === id);
    if (idx < 0) return false;
    room.queue.splice(idx, 1);
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, { type: 'party:queue', data: { code: room.code, queue: room.queue.map((q) => ({ ...q })) } });
    return true;
  }

  /** Switch the Watch Party room to a queued stream and broadcast media-change + queue + sync. */
  queuePlay(ws: WebSocket, rawCode: string, opts: { hostToken?: string; itemId?: unknown }): boolean {
    const ctx = this.requireMemberControl(ws, rawCode, opts.hostToken);
    if (!ctx) return false;
    const { room } = ctx;
    const id = String(opts.itemId ?? '').trim();
    const idx = room.queue.findIndex((q) => q.id === id);
    if (idx < 0) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 404, error: 'queue item not found' } });
      return false;
    }
    const [item] = room.queue.splice(idx, 1);
    const now = Date.now();
    room.url = item.url;
    room.title = item.title;
    room.type = item.type;
    delete room.headers;
    room.lastActivityAt = now;
    room.state = { playing: true, time: 0, rate: 1, updatedAt: now };

    const queueCopy = room.queue.map((q) => ({ ...q }));
    this.broadcastRoom(room, {
      type: 'party:media-change',
      data: { code: room.code, title: room.title, url: room.url, type: room.type }
    });
    this.broadcastRoom(room, {
      type: 'party:queue',
      data: { code: room.code, queue: queueCopy }
    });
    this.broadcastRoom(room, {
      type: 'party:sync',
      data: {
        code: room.code,
        state: { ...room.state },
        serverTimeMs: now,
        members: room.members.size,
        allowGuestControl: Boolean(room.allowGuestControl),
        locked: Boolean(room.locked),
        roomName: room.roomName,
        ambiance: room.ambiance,
        queue: queueCopy,
        poll: clonePoll(room.poll),
        roster: this.rosterOf(room)
      }
    });
    return true;
  }

  /** Create a live group poll (2-5 unique options) in the Watch Party room (host or allowGuestControl). */
  pollCreate(ws: WebSocket, rawCode: string, opts: { hostToken?: string; question?: unknown; options?: unknown }): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const isHost = Boolean(member.host || (opts.hostToken && tokenEquals(room.hostToken, String(opts.hostToken))));
    if (!room.allowGuestControl && !isHost) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'Only the Watch Party host can create polls' } });
      return false;
    }
    const question = String(opts.question ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 120);
    if (!question || !Array.isArray(opts.options)) return false;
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
    if (cleanOptions.length < 2) return false;
    const now = Date.now();
    room.lastActivityAt = now;
    room.poll = {
      id: randomBytes(4).toString('hex'),
      question,
      options: cleanOptions.map((text, idx) => ({ id: `opt-${idx + 1}`, text, votes: [] })),
      createdBy: member.name,
      createdByPeerId: member.peerId,
      createdAt: now,
      closed: false
    };
    this.broadcastRoom(room, { type: 'party:poll', data: { code: room.code, poll: clonePoll(room.poll) } });
    return true;
  }

  /** Cast or switch a room member's vote on the active poll. */
  pollVote(ws: WebSocket, rawCode: string, opts: { pollId?: unknown; optionId?: unknown }): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const poll = room.poll;
    if (!poll || poll.closed || poll.id !== String(opts.pollId ?? '')) return false;
    const optionId = String(opts.optionId ?? '');
    const target = poll.options.find((o) => o.id === optionId);
    if (!target) return false;
    for (const opt of poll.options) {
      opt.votes = opt.votes.filter((id) => id !== member.peerId);
    }
    target.votes.push(member.peerId);
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, { type: 'party:poll', data: { code: room.code, poll: clonePoll(poll) } });
    return true;
  }

  /** Close (or clear) the active poll (host or poll creator). */
  pollClose(ws: WebSocket, rawCode: string, opts: { hostToken?: string; pollId?: unknown; clear?: unknown }): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    if (!room.poll) return false;
    const reqPollId = opts.pollId !== undefined ? String(opts.pollId) : '';
    if (reqPollId && reqPollId !== room.poll.id) return false;
    const isHost = Boolean(member.host || (opts.hostToken && tokenEquals(room.hostToken, String(opts.hostToken))));
    const isCreator = room.poll.createdByPeerId === member.peerId;
    if (!isHost && !isCreator) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'Only the host or poll creator can close this poll' } });
      return false;
    }
    if (room.poll.closed || opts.clear === true) room.poll = null;
    else room.poll.closed = true;
    room.lastActivityAt = Date.now();
    this.broadcastRoom(room, { type: 'party:poll', data: { code: room.code, poll: clonePoll(room.poll) } });
    return true;
  }

  /** Rate-limited live typing indicator broadcast to other peers in the room. */
  typing(ws: WebSocket, rawCode: string, isTyping: unknown): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const now = Date.now();
    const prevAt = this.lastTypingAt.get(ws) ?? 0;
    if (now - prevAt < 500) return false;
    this.lastTypingAt.set(ws, now);
    room.lastActivityAt = now;
    this.broadcastRoom(
      room,
      { type: 'party:typing', data: { code: room.code, peerId: member.peerId, name: member.name, typing: Boolean(isTyping) } },
      ws
    );
    return true;
  }

  /** Rate-limited quick room activity (coin flip, dice roll, random queue pick) + chat announcement. */
  activity(ws: WebSocket, rawCode: string, kind: unknown): boolean {
    const room = this.getActiveRoom(rawCode);
    if (!room) return false;
    const member = room.members.get(ws);
    if (!member) {
      sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
      return false;
    }
    const cleanKind = String(kind ?? '').trim().toLowerCase();
    if (cleanKind !== 'coin' && cleanKind !== 'dice' && cleanKind !== 'pick') return false;
    const now = Date.now();
    const prevAt = this.lastActivityAtMap.get(ws) ?? 0;
    if (now - prevAt < 600) return false;
    this.lastActivityAtMap.set(ws, now);
    room.lastActivityAt = now;

    let result: string;
    let summaryText: string;
    if (cleanKind === 'coin') {
      result = (randomBytes(1)[0] & 1) === 0 ? 'Heads' : 'Tails';
      summaryText = `🪙 Flipped ${result}`;
    } else if (cleanKind === 'dice') {
      result = String(randomInt(1, 7));
      summaryText = `🎲 Rolled ${result}`;
    } else if (room.queue.length > 0) {
      result = room.queue[randomInt(0, room.queue.length)].title;
      summaryText = `🎲 Picked: ${result}`;
    } else {
      result = 'Queue is empty';
      summaryText = '🎲 Queue is empty';
    }

    this.broadcastRoom(room, {
      type: 'party:activity',
      data: { code: room.code, kind: cleanKind, by: member.name, result, at: now }
    });
    room.chatHistory.push({ name: member.name, text: summaryText, at: now });
    if (room.chatHistory.length > MAX_CHAT_HISTORY) room.chatHistory.splice(0, room.chatHistory.length - MAX_CHAT_HISTORY);
    this.broadcastRoom(room, {
      type: 'party:chat',
      data: { code: room.code, name: member.name, text: summaryText, at: now }
    });
    return true;
  }

  /** Host-only: remove a guest peer from the room. */
  kick(rawCode: string, hostToken: string | undefined, peerId: unknown): { ok: true } | { ok: false; status: number; error: string } {
    const room = this.getActiveRoom(rawCode);
    if (!room) return { ok: false, status: 404, error: 'party room not found' };
    if (!tokenEquals(room.hostToken, String(hostToken ?? ''))) return { ok: false, status: 403, error: 'invalid hostToken' };
    const target = String(peerId ?? '');
    if (!/^[a-f0-9]{16}$/.test(target)) return { ok: false, status: 400, error: 'invalid peerId' };
    for (const [sock, m] of room.members) {
      if (m.peerId !== target || m.host) continue;
      room.members.delete(sock);
      this.socketRoom.delete(sock);
      sendJson(sock, { type: 'party:kicked', data: { code: room.code, reason: 'removed by host' } });
      room.lastActivityAt = Date.now();
      this.broadcastRoom(room, { type: 'party:peer-leave', data: { code: room.code, peerId: m.peerId } });
      this.broadcastMembers(room);
      return { ok: true };
    }
    return { ok: false, status: 404, error: 'peer not found' };
  }

  /** Host-only: end the Watch Party room for everyone and remove it from memory. */
  end(ws: WebSocket, rawCode: string, hostToken?: string): { ok: true } | { ok: false; status: number; error: string } {
    const room = this.getActiveRoom(rawCode);
    if (!room) return { ok: false, status: 404, error: 'party room not found' };
    const member = room.members.get(ws);
    const isHost = Boolean(member?.host || (hostToken && tokenEquals(room.hostToken, String(hostToken))));
    if (!isHost) return { ok: false, status: 403, error: 'invalid hostToken' };
    this.broadcastRoom(room, { type: 'party:ended', data: { code: room.code, by: member?.name || 'Host' } }, ws);
    for (const sock of room.members.keys()) this.socketRoom.delete(sock);
    room.members.clear();
    this.rooms.delete(room.code);
    return { ok: true };
  }

  leave(ws: WebSocket, rawCode?: string): void {
    const targetCode = rawCode ? normalizeCode(rawCode) : this.socketRoom.get(ws);
    if (!targetCode) return;
    if (this.socketRoom.get(ws) === targetCode) this.socketRoom.delete(ws);
    const room = this.rooms.get(targetCode);
    if (!room) return;
    const gone = room.members.get(ws);
    if (room.members.delete(ws)) {
      room.lastActivityAt = Date.now();
      if (gone) this.broadcastRoom(room, { type: 'party:peer-leave', data: { code: room.code, peerId: gone.peerId } });
      this.broadcastMembers(room);
    }
  }

  /** Handle Watch Party JSON frames on WS /ws. */
  handleWsMessage(ws: WebSocket, msg: Record<string, unknown>): boolean {
    const kind = String(msg.type ?? msg.op ?? '');
    if (!kind.startsWith('party:')) return false;
    const nested = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, unknown>) : null;
    const pick = <T = unknown>(k: string): T => (msg[k] !== undefined ? msg[k] : nested?.[k]) as T;
    const code = String(pick('code') ?? '');

    if (kind === 'party:join') {
      this.join(ws, code, pick<string | undefined>('name'), pick<string | undefined>('hostToken'));
      return true;
    }
    if (kind === 'party:reaction') {
      this.reaction(ws, code, pick<string | undefined>('emoji'));
      return true;
    }
    if (kind === 'party:lock') {
      const out = this.setLocked(code, pick<string | undefined>('hostToken'), pick('locked'));
      if (!out.ok) sendJson(ws, { type: 'party:error', data: { code, status: out.status, error: out.error } });
      return true;
    }
    if (kind === 'party:customize') {
      const out = this.customize(code, pick<string | undefined>('hostToken'), {
        roomName: pick('roomName'),
        ambiance: pick('ambiance')
      });
      if (!out.ok) sendJson(ws, { type: 'party:error', data: { code, status: out.status, error: out.error } });
      return true;
    }
    if (kind === 'party:queue-add') {
      const streamType = pick('streamType') ?? nested?.type ?? (msg.op ? msg.type : undefined);
      this.queueAdd(ws, code, {
        hostToken: pick<string | undefined>('hostToken'),
        title: pick('title'),
        url: pick('url'),
        type: streamType
      });
      return true;
    }
    if (kind === 'party:queue-remove') {
      this.queueRemove(ws, code, {
        hostToken: pick<string | undefined>('hostToken'),
        itemId: pick('itemId')
      });
      return true;
    }
    if (kind === 'party:queue-play') {
      this.queuePlay(ws, code, {
        hostToken: pick<string | undefined>('hostToken'),
        itemId: pick('itemId')
      });
      return true;
    }
    if (kind === 'party:poll-create') {
      this.pollCreate(ws, code, {
        hostToken: pick<string | undefined>('hostToken'),
        question: pick('question'),
        options: pick('options')
      });
      return true;
    }
    if (kind === 'party:poll-vote') {
      this.pollVote(ws, code, { pollId: pick('pollId'), optionId: pick('optionId') });
      return true;
    }
    if (kind === 'party:poll-close') {
      this.pollClose(ws, code, {
        hostToken: pick<string | undefined>('hostToken'),
        pollId: pick('pollId'),
        clear: pick('clear')
      });
      return true;
    }
    if (kind === 'party:typing') {
      this.typing(ws, code, pick('typing'));
      return true;
    }
    if (kind === 'party:activity') {
      this.activity(ws, code, pick('kind'));
      return true;
    }
    if (kind === 'party:kick') {
      const out = this.kick(code, pick<string | undefined>('hostToken'), pick('peerId'));
      if (!out.ok) sendJson(ws, { type: 'party:error', data: { code, status: out.status, error: out.error } });
      return true;
    }
    if (kind === 'party:state') {
      const room = this.getActiveRoom(code);
      const token = pick<string | undefined>('hostToken');
      if (room && !room.members.has(ws) && !(token && tokenEquals(room.hostToken, String(token)))) {
        sendJson(ws, { type: 'party:error', data: { code: room.code, status: 403, error: 'not a member of this party room' } });
        return true;
      }
      const out = this.updateState(code, {
        hostToken: token,
        playing: Boolean(pick('playing')),
        time: Number(pick('time') ?? 0),
        rate: pick<number | undefined>('rate')
      });
      if (!out.ok) {
        sendJson(ws, {
          type: 'party:error',
          data: { code, status: out.status, error: out.error }
        });
      }
      return true;
    }
    if (kind === 'party:chat') {
      this.chat(ws, code, pick<string | undefined>('name'), pick<string | undefined>('text'));
      return true;
    }
    if (kind === 'party:signal') {
      this.signal(ws, code, pick('to'), pick('signal'));
      return true;
    }
    if (kind === 'party:media') {
      this.media(ws, code, pick('audio'), pick('video'), pick('screen'));
      return true;
    }
    if (kind === 'party:end') {
      const out = this.end(ws, code, pick<string | undefined>('hostToken'));
      if (!out.ok) sendJson(ws, { type: 'party:error', data: { code, status: out.status, error: out.error } });
      return true;
    }
    if (kind === 'party:leave') {
      this.leave(ws, code || undefined);
      return true;
    }
    return false;
  }
}
