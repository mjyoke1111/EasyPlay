import { randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocket } from 'ws';
import type { PartyState } from '@easyplay/core';
import { isSafeKey } from './ssrf';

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
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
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

export interface PartyChatEntry {
  name: string;
  text: string;
  at: number;
}

const MAX_CHAT_HISTORY = 50;
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '🎉', '😢', '👏'];

interface PartyRoom {
  code: string;
  hostToken: string;
  allowGuestControl?: boolean;
  locked?: boolean;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  createdAt: number;
  lastActivityAt: number;
  state: PartyState & { updatedAt: number };
  members: Map<WebSocket, PartyMember>;
  chatHistory: PartyChatEntry[];
}

export interface CreatePartyInput {
  title?: string;
  url: string;
  type?: string;
  headers?: Record<string, string>;
  hostName?: string;
  allowGuestControl?: boolean;
}

export interface PartySummary {
  code: string;
  title: string;
  url: string;
  type: string;
  headers?: Record<string, string>;
  allowGuestControl: boolean;
  locked: boolean;
  state: PartyState & { updatedAt: number };
  members: number;
  roster: PartyPeerInfo[];
  serverTimeMs: number;
}

function tokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
}

function normalizeCode(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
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
      const bytes = randomBytes(6);
      let code = '';
      for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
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
      sendJson(sock, { type: 'party:signal', data: { code: room.code, from: from.peerId, data: JSON.parse(raw) as unknown } });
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
    const state: PartyState & { updatedAt: number } = {
      playing: false,
      time: 0,
      rate: 1,
      updatedAt: now
    };
    const headers = sanitizeHeaders(input.headers);
    const room: PartyRoom = {
      code,
      hostToken,
      allowGuestControl,
      locked: false,
      title: String(input.title ?? '').trim().slice(0, 160) || 'Watch Party',
      url: String(input.url ?? '').trim(),
      type: String(input.type ?? 'hls').trim().slice(0, 24) || 'hls',
      ...(headers ? { headers } : {}),
      createdAt: now,
      lastActivityAt: now,
      state,
      members: new Map(),
      chatHistory: []
    };
    this.rooms.set(code, room);
    return { code, hostToken, allowGuestControl, createdAt: now, state: { ...state }, members: 0 };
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
      allowGuestControl: Boolean(room.allowGuestControl),
      locked: Boolean(room.locked),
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
        code: room.code, state: room.state, serverTimeMs: now, members: room.members.size,
        allowGuestControl: Boolean(room.allowGuestControl), locked: Boolean(room.locked),
        roster: this.rosterOf(room)
      }
    });
    // Kosmi-style voice/video: hand the joiner its peer id plus everyone already in the room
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

  /** Floating emoji reaction (Kosmi-style), validated against a small allow-list. */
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
    this.broadcastRoom(room, { type: 'party:settings', data: { code: room.code, locked: Boolean(room.locked), allowGuestControl: Boolean(room.allowGuestControl) } });
    return { ok: true, locked: Boolean(room.locked) };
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

  /** Handle Watch Party JSON frames on WS /ws (`party:join`, `party:state`, `party:chat`, `party:signal`, `party:media`, `party:leave`). */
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
    if (kind === 'party:leave') {
      this.leave(ws, code || undefined);
      return true;
    }
    return false;
  }
}
