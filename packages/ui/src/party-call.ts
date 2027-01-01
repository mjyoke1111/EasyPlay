import type { NativeAndroidBridge } from './api-types';

/**
 * easyPLAY Watch Party voice & video: a small WebRTC mesh (up to ~8 cameras) layered on the
 * existing Watch Party room. Signaling rides the easyPLAY server WebSocket (`party:signal`);
 * media flows peer-to-peer. ICE is gathered fully before an offer/answer is sent (one message per
 * negotiation) so the server's WS rate limit is never hit by candidate trickle.
 */

export interface CallPeerInfo {
  peerId: string;
  name: string;
  audio: boolean;
  video: boolean;
  screen?: boolean;
  host?: boolean;
}

export interface CallPeer extends CallPeerInfo {
  stream: MediaStream;
  streamVersion: number;
  connection: string;
  speaking?: boolean;
  speakingLevel: number;
}

interface PeerConn {
  info: CallPeerInfo;
  pc: RTCPeerConnection;
  stream: MediaStream;
  streamVersion: number;
  offerer: boolean;
  dialing: boolean;
  pendingIce: RTCIceCandidateInit[];
  restarting: boolean;
}

type SignalData =
  | { type: 'offer' | 'answer'; sdp: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit }
  | { type: 'bye' };

/** Keyless public STUN; add your own TURN via settings for strict NATs. */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

export const MAX_CALL_PEERS = 8;

export function rtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
}

/** Camera/mic capture needs getUserMedia AND a secure context (https / localhost / app shell). */
export function captureSupported(): boolean {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return false;
  return typeof window === 'undefined' || window.isSecureContext !== false;
}

function setTimer(fn: () => void, ms: number): number {
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') return Number(window.setTimeout(fn, ms));
  return Number(setTimeout(fn, ms));
}

function clearTimer(id: number): void {
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(id);
  else clearTimeout(id);
}

function setPoll(fn: () => void, ms: number): number {
  if (typeof window !== 'undefined' && typeof window.setInterval === 'function') return Number(window.setInterval(fn, ms));
  return Number(setInterval(fn, ms));
}

function clearPoll(id: number): void {
  if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') window.clearInterval(id);
  else clearInterval(id);
}

function waitIceComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimer(tmr);
      resolve();
    };
    const onChange = (): void => { if (pc.iceGatheringState === 'complete') done(); };
    const tmr = setTimer(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export class PartyMeshCall {
  readonly code: string;
  myId = '';
  audioOn = false;
  videoOn = false;
  screenOn = false;
  facingMode: 'user' | 'environment' = 'user';
  localStreamVersion = 0;
  private readonly peers = new Map<string, PeerConn>();
  private readonly roster = new Map<string, CallPeerInfo>();
  private audioTrack: MediaStreamTrack | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private screenTrack: MediaStreamTrack | null = null;
  localStream: MediaStream | null;
  private readonly listeners = new Set<() => void>();
  private readonly iceServers: RTCIceServer[];
  private readonly send: (msg: unknown) => void;
  private stopped = false;
  private readonly handlers: Array<[string, (ev: Event) => void]> = [];
  private readonly speakingIds = new Set<string>();
  private readonly speakingLevels = new Map<string, number>();
  private readonly speakingTimers = new Map<string, number>();
  private readonly levelListeners = new Set<(levels: Record<string, number>) => void>();
  private readonly levelIdListeners = new Map<string, Set<(level: number) => void>>();
  private readonly vadTimers = new Map<string, number>();
  private readonly statsActivePeers = new Set<string>();
  private sharedStatsTimer = 0;
  private statsPollInFlight = false;
  private readonly rawWebLevels = new Map<string, number>();
  private readonly rawStatsLevels = new Map<string, number>();
  private readonly lastEmittedLevels = new Map<string, number>();
  private readonly vadCleanups = new Map<string, () => void>();
  private vadCtx: AudioContext | null = null;

  private name: string;
  private hostToken: string;

  constructor(code: string, opts: { send: (msg: unknown) => void; iceServers?: RTCIceServer[]; name?: string; hostToken?: string }) {
    this.code = code.toUpperCase();
    this.name = opts.name || 'Guest';
    this.hostToken = opts.hostToken || '';
    this.send = opts.send;
    this.iceServers = opts.iceServers && opts.iceServers.length ? opts.iceServers : DEFAULT_ICE_SERVERS;
    this.localStream = typeof MediaStream === 'function' ? new MediaStream() : null;
  }

  setIdentity(name: string, hostToken?: string): void {
    if (name) this.name = name;
    if (hostToken !== undefined) this.hostToken = hostToken || '';
  }

  isSpeaking(id: string): boolean {
    return this.speakingIds.has(id);
  }

  getSpeakingLevel(id: string): number {
    return this.speakingLevels.get(id) ?? 0;
  }

  private getLevelsSnapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, lvl] of this.speakingLevels) {
      if (lvl > 0) out[id] = lvl;
    }
    return out;
  }

  subscribeLevels(fn: (levels: Record<string, number>) => void): () => void {
    this.levelListeners.add(fn);
    try { fn(this.getLevelsSnapshot()); } catch { /* listener error */ }
    return () => { this.levelListeners.delete(fn); };
  }

  /** Subscribe to one participant's voice level without building or fanning out a full snapshot. */
  subscribeLevel(id: string, fn: (level: number) => void): () => void {
    let set = this.levelIdListeners.get(id);
    if (!set) {
      set = new Set();
      this.levelIdListeners.set(id, set);
    }
    set.add(fn);
    try { fn(this.getSpeakingLevel(id)); } catch { /* listener error */ }
    return () => {
      const cur = this.levelIdListeners.get(id);
      if (!cur) return;
      cur.delete(fn);
      if (!cur.size) this.levelIdListeners.delete(id);
    };
  }

  private emitLevel(id: string, level: number): void {
    const set = this.levelIdListeners.get(id);
    if (!set || !set.size) return;
    for (const fn of set) { try { fn(level); } catch { /* listener error */ } }
  }

  private emitLevels(): void {
    if (!this.levelListeners.size) return;
    const snap = this.getLevelsSnapshot();
    for (const fn of this.levelListeners) { try { fn(snap); } catch { /* listener error */ } }
  }

  /** Synchronously prime/resume AudioContext inside user gesture before async getUserMedia. */
  private primeVad(): void {
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return;
    if (typeof window === 'undefined') return;
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (typeof Ctor !== 'function') return;
    try {
      if (!this.vadCtx || this.vadCtx.state === 'closed') this.vadCtx = new Ctor();
      if (this.vadCtx.state === 'suspended') void Promise.resolve(this.vadCtx.resume()).catch(() => undefined);
    } catch { /* ignore restricted AudioContext */ }
  }

  private updateVadMeter(id: string): void {
    const webAudioLvl = this.rawWebLevels.get(id) ?? 0;
    const statsLvl = this.rawStatsLevels.get(id) ?? 0;
    const raw = Math.max(webAudioLvl, statsLvl);
    const prev = this.speakingLevels.get(id) ?? 0;
    let next = raw > prev
      ? prev + (raw - prev) * 0.65
      : (raw > 0 ? raw + (prev - raw) * 0.78 : prev * 0.78);
    if (next < 0.005) next = 0;
    if (next === 0) this.speakingLevels.delete(id);
    else this.speakingLevels.set(id, next);

    const active = raw > 0.01;
    let speakingFlipped = false;
    if (active) {
      const dropTimer = this.speakingTimers.get(id);
      if (dropTimer !== undefined) {
        clearTimer(dropTimer);
        this.speakingTimers.delete(id);
      }
      if (!this.speakingIds.has(id)) {
        this.speakingIds.add(id);
        speakingFlipped = true;
      }
    } else if (this.speakingIds.has(id) && !this.speakingTimers.has(id)) {
      const tmr = setTimer(() => {
        this.speakingTimers.delete(id);
        if (this.stopped) return;
        if (this.speakingIds.delete(id)) {
          this.emit();
          this.emitLevels();
        }
      }, 260);
      this.speakingTimers.set(id, tmr);
    }

    const prevEmitted = this.lastEmittedLevels.get(id) ?? 0;
    const levelChanged = Math.abs(next - prevEmitted) >= 0.015 || (next === 0 && prevEmitted !== 0);
    if (speakingFlipped) this.emit();
    if (levelChanged || speakingFlipped) {
      if (next === 0) this.lastEmittedLevels.delete(id);
      else this.lastEmittedLevels.set(id, next);
      this.emitLevel(id, next);
      this.emitLevels();
    }
  }

  private clearVadStateIfIdle(id: string): void {
    if (this.vadTimers.has(id) || this.statsActivePeers.has(id)) return;
    const tmr = this.speakingTimers.get(id);
    if (tmr !== undefined) {
      clearTimer(tmr);
      this.speakingTimers.delete(id);
    }
    const hadLevel = this.speakingLevels.delete(id) || this.lastEmittedLevels.delete(id);
    const hadSpeaking = this.speakingIds.delete(id);
    if (hadSpeaking) this.emit();
    if (hadLevel) this.emitLevel(id, 0);
    if (hadLevel || hadSpeaking) this.emitLevels();
  }

  private startVad(id: string, track: MediaStreamTrack | null): void {
    this.stopVad(id);
    if (!track || track.kind !== 'audio') return;
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return;
    const Ctor = typeof window !== 'undefined'
      ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
    if (typeof Ctor !== 'function' || typeof MediaStream !== 'function') return;
    try {
      if (!this.vadCtx || this.vadCtx.state === 'closed') this.vadCtx = new Ctor();
      const ctx = this.vadCtx;
      if (ctx.state === 'suspended') void Promise.resolve(ctx.resume()).catch(() => undefined);
      const src = ctx.createMediaStreamSource(new MediaStream([track]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      this.vadCleanups.set(id, () => {
        try { src.disconnect(); } catch { /* ignore */ }
        try { analyser.disconnect(); } catch { /* ignore */ }
      });
      const buf = new Uint8Array(analyser.fftSize || 256);
      const timer = setPoll(() => {
        if (this.stopped || track.readyState === 'ended') { this.stopVad(id); return; }
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const d = buf[i] - 128;
          sum += d * d;
        }
        const rms = buf.length ? Math.sqrt(sum / buf.length) / 128 : 0;
        const raw = rms > 0.015 ? Math.min(1, Math.max(0, (rms - 0.015) / 0.16)) : 0;
        this.rawWebLevels.set(id, raw);
        this.updateVadMeter(id);
      }, 55);
      this.vadTimers.set(id, timer);
      this.syncStatsPolling();
    } catch { /* ignore Web Audio VAD failures on restricted devices */ }
  }

  private stopVad(id: string): void {
    const t = this.vadTimers.get(id);
    if (t !== undefined) {
      clearPoll(t);
      this.vadTimers.delete(id);
    }
    const cleanup = this.vadCleanups.get(id);
    if (cleanup) {
      this.vadCleanups.delete(id);
      cleanup();
    }
    this.rawWebLevels.delete(id);
    if (id === 'self') this.rawStatsLevels.delete(id);
    this.clearVadStateIfIdle(id);
    if (id !== 'self') this.syncStatsPolling();
  }

  private peerHasLiveAudio(conn: PeerConn): boolean {
    if (conn.info.audio) return true;
    const receivers = typeof conn.pc.getReceivers === 'function' ? conn.pc.getReceivers() : [];
    for (const r of receivers) {
      if (r?.track && r.track.kind === 'audio' && r.track.readyState !== 'ended') return true;
    }
    return false;
  }

  private peerNeedsStatsVad(peerId: string, conn: PeerConn): boolean {
    if (this.stopped || conn.pc.connectionState === 'closed') return false;
    if (typeof conn.pc.getStats !== 'function') return false;
    return this.peerHasLiveAudio(conn) && !this.vadTimers.has(peerId);
  }

  private syncStatsPolling(): void {
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return;
    if (this.stopped) {
      if (this.sharedStatsTimer) {
        clearPoll(this.sharedStatsTimer);
        this.sharedStatsTimer = 0;
      }
      for (const id of [...this.statsActivePeers]) {
        this.statsActivePeers.delete(id);
        this.rawStatsLevels.delete(id);
        this.clearVadStateIfIdle(id);
      }
      this.statsPollInFlight = false;
      return;
    }
    const nextActive = new Set<string>();
    for (const [peerId, conn] of this.peers) {
      if (this.peerNeedsStatsVad(peerId, conn)) nextActive.add(peerId);
    }
    for (const prevId of [...this.statsActivePeers]) {
      if (!nextActive.has(prevId)) {
        this.statsActivePeers.delete(prevId);
        this.rawStatsLevels.delete(prevId);
        this.clearVadStateIfIdle(prevId);
      }
    }
    for (const id of nextActive) this.statsActivePeers.add(id);

    if (this.statsActivePeers.size > 0) {
      if (!this.sharedStatsTimer) {
        this.sharedStatsTimer = setPoll(() => { void this.pollStatsTick(); }, 200);
      }
    } else if (this.sharedStatsTimer) {
      clearPoll(this.sharedStatsTimer);
      this.sharedStatsTimer = 0;
      this.statsPollInFlight = false;
    }
  }

  private async pollStatsTick(): Promise<void> {
    if (this.stopped || this.statsPollInFlight) return;
    this.syncStatsPolling();
    if (this.stopped || !this.statsActivePeers.size) return;
    this.statsPollInFlight = true;
    try {
      const tasks: Promise<void>[] = [];
      for (const peerId of [...this.statsActivePeers]) {
        const conn = this.peers.get(peerId);
        if (!conn || !this.peerNeedsStatsVad(peerId, conn)) continue;
        tasks.push(
          Promise.resolve(conn.pc.getStats())
            .then((stats) => {
              if (this.stopped || !this.statsActivePeers.has(peerId) || this.peers.get(peerId) !== conn) return;
              let inboundAudio = 0;
              let mediaSourceAudio = 0;
              let sawInbound = false;
              if (stats && typeof (stats as { forEach?: unknown }).forEach === 'function') {
                (stats as { forEach: (cb: (r: unknown) => void) => void }).forEach((report) => {
                  const r = report as {
                    type?: string; kind?: string; mediaType?: string; audioLevel?: number; remoteSource?: boolean;
                  };
                  if (!r || typeof r.audioLevel !== 'number') return;
                  const isAudio = r.kind === 'audio' || r.mediaType === 'audio' || (!r.kind && !r.mediaType);
                  if (!isAudio) return;
                  if (r.type === 'inbound-rtp' || (r.type === 'track' && r.remoteSource === true)) {
                    sawInbound = true;
                    if (r.audioLevel > inboundAudio) inboundAudio = r.audioLevel;
                  } else if (r.type === 'media-source') {
                    if (r.audioLevel > mediaSourceAudio) mediaSourceAudio = r.audioLevel;
                  }
                });
              }
              const inboundLevel = sawInbound ? inboundAudio : 0;
              const inboundLvl = Math.min(1, Math.max(0, (inboundLevel - 0.01) / 0.25));
              this.rawStatsLevels.set(peerId, inboundLvl);
              this.updateVadMeter(peerId);

              const localAudioLevel = this.audioOn ? mediaSourceAudio : 0;
              if (this.audioOn || this.rawStatsLevels.has('self')) {
                const selfStatsLvl = Math.min(1, Math.max(0, (localAudioLevel - 0.01) / 0.25));
                if (this.audioOn) this.rawStatsLevels.set('self', selfStatsLvl);
                else this.rawStatsLevels.delete('self');
                this.updateVadMeter('self');
              }
            })
            .catch(() => undefined)
        );
      }
      if (tasks.length) await Promise.all(tasks);
    } finally {
      this.statsPollInFlight = false;
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    for (const fn of this.listeners) { try { fn(); } catch { /* listener error */ } }
  }

  /** Remote participants (with live MediaStream) for rendering tiles. */
  list(): CallPeer[] {
    const out: CallPeer[] = [];
    for (const info of this.roster.values()) {
      const pc = this.peers.get(info.peerId);
      out.push({
        ...info,
        stream: pc ? pc.stream : (typeof MediaStream === 'function' ? new MediaStream() : (null as unknown as MediaStream)),
        streamVersion: pc ? pc.streamVersion : 0,
        connection: pc ? pc.pc.connectionState || pc.pc.iceConnectionState : 'new',
        speaking: this.speakingIds.has(info.peerId),
        speakingLevel: this.getSpeakingLevel(info.peerId)
      });
    }
    return out;
  }

  start(): void {
    const on = (name: string, fn: (d: Record<string, unknown>) => void): void => {
      const h = (ev: Event): void => {
        const d = (ev as CustomEvent<Record<string, unknown>>).detail;
        if (!d || String(d.code ?? '').toUpperCase() !== this.code || this.stopped) return;
        fn(d);
      };
      window.addEventListener(name, h);
      this.handlers.push([name, h]);
    };
    on('easyplay:party-welcome', (d) => this.onWelcome(d));
    on('easyplay:party-peer-join', (d) => this.onPeerJoin(d.peer as CallPeerInfo));
    on('easyplay:party-peer-leave', (d) => this.dropPeer(String(d.peerId ?? '')));
    on('easyplay:party-peer-media', (d) => this.onPeerMedia(d as unknown as CallPeerInfo));
    on('easyplay:party-signal', (d) => { void this.onSignal(String(d.from ?? ''), d.data as SignalData); });
    const onWsReconnect = (): void => {
      if (this.stopped) return;
      this.send({ type: 'party:join', code: this.code, name: this.name, ...(this.hostToken ? { hostToken: this.hostToken } : {}) });
    };
    window.addEventListener('easyplay:ws-reconnected', onWsReconnect);
    this.handlers.push(['easyplay:ws-reconnected', onWsReconnect]);
    // Re-join (idempotent on the server) so a welcome with our peer id arrives after listeners attach
    this.send({ type: 'party:join', code: this.code, name: this.name, ...(this.hostToken ? { hostToken: this.hostToken } : {}) });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const [name, h] of this.handlers) window.removeEventListener(name, h);
    this.handlers.length = 0;
    for (const id of [...this.vadTimers.keys()]) this.stopVad(id);
    this.syncStatsPolling();
    for (const tmr of this.speakingTimers.values()) clearTimer(tmr);
    this.speakingTimers.clear();
    this.speakingIds.clear();
    this.speakingLevels.clear();
    this.rawWebLevels.clear();
    this.rawStatsLevels.clear();
    this.lastEmittedLevels.clear();
    for (const id of [...this.levelIdListeners.keys()]) this.emitLevel(id, 0);
    this.levelIdListeners.clear();
    this.emitLevels();
    this.levelListeners.clear();
    if (this.vadCtx) { try { void Promise.resolve(this.vadCtx.close()).catch(() => undefined); } catch { /* ignore */ } this.vadCtx = null; }
    for (const id of [...this.peers.keys()]) this.closePeer(id, true);
    this.roster.clear();
    this.audioTrack?.stop();
    this.videoTrack?.stop();
    this.screenTrack?.stop();
    this.audioTrack = null;
    this.videoTrack = null;
    this.screenTrack = null;
    this.audioOn = false;
    this.videoOn = false;
    this.screenOn = false;
    this.refreshLocal();
    this.syncNativeVoiceChat(false);
    this.emit();
  }

  private hasAnyVoiceChat(): boolean {
    if (this.audioOn) return true;
    for (const p of this.roster.values()) {
      if (p.audio) return true;
    }
    return false;
  }

  private syncNativeVoiceChat(active: boolean): void {
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) return;
    if (typeof window === 'undefined') return;
    const w = window as unknown as {
      EasyPlayIosNative?: { avSetVoiceChat?: (on: boolean) => void };
      EasyPlayNative?: NativeAndroidBridge;
    };
    try {
      w.EasyPlayIosNative?.avSetVoiceChat?.(active);
    } catch { /* non-iOS */ }
    try {
      w.EasyPlayNative?.exoSetVoiceChat?.(active);
    } catch { /* non-Android */ }
  }

  private onWelcome(d: Record<string, unknown>): void {
    this.myId = String(d.peerId ?? '');
    const peers = Array.isArray(d.peers) ? (d.peers as CallPeerInfo[]) : [];
    for (const p of peers) {
      if (!p || !p.peerId || p.peerId === this.myId) continue;
      this.roster.set(p.peerId, {
        peerId: p.peerId, name: p.name || 'Guest', audio: Boolean(p.audio), video: Boolean(p.video),
        ...(p.screen ? { screen: true } : {}), ...(p.host ? { host: true } : {})
      });
    }
    if (this.hasAnyVoiceChat()) this.syncNativeVoiceChat(true);
    // The newcomer dials everyone already present (bounded mesh)
    let dialed = 0;
    for (const info of this.roster.values()) {
      if (dialed >= MAX_CALL_PEERS - 1) break;
      dialed += 1;
      if (!this.peers.has(info.peerId)) void this.dial(info);
    }
    this.announceMedia();
    this.emit();
  }

  private onPeerJoin(p: CallPeerInfo | undefined): void {
    if (!p || !p.peerId || p.peerId === this.myId) return;
    this.roster.set(p.peerId, {
      peerId: p.peerId, name: p.name || 'Guest', audio: Boolean(p.audio), video: Boolean(p.video),
      ...(p.screen ? { screen: true } : {}), ...(p.host ? { host: true } : {})
    });
    if (p.audio) this.syncNativeVoiceChat(true);
    this.emit();
  }

  private onPeerMedia(p: CallPeerInfo): void {
    if (!p || !p.peerId || p.peerId === this.myId) return;
    const cur = this.roster.get(p.peerId);
    const nextAudio = Boolean(p.audio);
    const nextVideo = Boolean(p.video);
    const screen = p.screen !== undefined ? Boolean(p.screen) : Boolean(cur?.screen);
    const videoChanged = Boolean(cur?.video) !== nextVideo || Boolean(cur?.screen) !== screen;
    const audioChanged = Boolean(cur?.audio) !== nextAudio;
    const updated: CallPeerInfo = {
      peerId: p.peerId, name: p.name || cur?.name || 'Guest', audio: nextAudio, video: nextVideo,
      ...(screen ? { screen: true } : {}),
      ...(cur?.host ? { host: true } : {})
    };
    this.roster.set(p.peerId, updated);
    const conn = this.peers.get(p.peerId);
    if (conn) {
      conn.info = updated;
      if (videoChanged) this.rebuildPeerStream(conn);
    }
    if (audioChanged) {
      this.syncNativeVoiceChat(this.hasAnyVoiceChat());
      this.syncStatsPolling();
    }
    this.emit();
  }

  private dropPeer(peerId: string): void {
    const hadAudio = Boolean(this.roster.get(peerId)?.audio);
    this.closePeer(peerId, false);
    this.roster.delete(peerId);
    if (hadAudio) this.syncNativeVoiceChat(this.hasAnyVoiceChat());
    this.emit();
  }

  private closePeer(peerId: string, sayBye: boolean): void {
    this.stopVad(peerId);
    const c = this.peers.get(peerId);
    if (!c) return;
    this.peers.delete(peerId);
    this.syncStatsPolling();
    if (sayBye) this.signal(peerId, { type: 'bye' });
    try { c.pc.close(); } catch { /* already closed */ }
  }

  private signal(to: string, data: SignalData): void {
    this.send({ type: 'party:signal', code: this.code, to, signal: data });
  }

  private announceMedia(): void {
    this.send({ type: 'party:media', code: this.code, audio: this.audioOn, video: this.videoOn, screen: this.screenOn });
  }

  private videoTrackToSend(): MediaStreamTrack | null {
    if (this.screenOn && this.screenTrack) return this.screenTrack;
    return this.videoOn ? this.videoTrack : null;
  }

  private rebuildPeerStream(conn: PeerConn, extraTrack?: MediaStreamTrack): void {
    const seen = new Set<string>();
    const liveTracks: MediaStreamTrack[] = [];
    const add = (t: MediaStreamTrack | null | undefined): void => {
      if (!t || t.readyState === 'ended' || seen.has(t.id)) return;
      seen.add(t.id);
      liveTracks.push(t);
    };
    const receivers = typeof conn.pc.getReceivers === 'function' ? conn.pc.getReceivers() : [];
    for (const r of receivers) add(r?.track);
    if (extraTrack) add(extraTrack);
    if (conn.stream && typeof conn.stream.getTracks === 'function') {
      for (const t of conn.stream.getTracks()) add(t);
    }
    if (typeof MediaStream === 'function') {
      conn.stream = new MediaStream(liveTracks);
    }
    conn.streamVersion += 1;
  }

  private makePeer(info: CallPeerInfo, offerer: boolean): PeerConn {
    const existing = this.peers.get(info.peerId);
    if (existing) return existing;
    const PeerConnCtor = typeof RTCPeerConnection === 'function'
      ? RTCPeerConnection
      : (window as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection;
    const pc = new PeerConnCtor({ iceServers: this.iceServers });
    const stream = typeof MediaStream === 'function' ? new MediaStream() : (null as unknown as MediaStream);
    const conn: PeerConn = { info, pc, stream, streamVersion: 0, offerer, dialing: false, pendingIce: [], restarting: false };
    pc.ontrack = (e: RTCTrackEvent) => {
      if (e.track.kind === 'audio') this.startVad(info.peerId, e.track);
      e.track.onunmute = () => {
        if (this.stopped || this.peers.get(info.peerId) !== conn) return;
        this.rebuildPeerStream(conn);
        this.emit();
      };
      e.track.onmute = () => {
        if (this.stopped || this.peers.get(info.peerId) !== conn) return;
        this.rebuildPeerStream(conn);
        this.emit();
      };
      this.rebuildPeerStream(conn, e.track);
      this.syncStatsPolling();
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      this.syncStatsPolling();
      this.emit();
      if (pc.connectionState === 'failed' && conn.offerer && !conn.restarting && !this.stopped) {
        conn.restarting = true;
        void this.sendOffer(conn, true).finally(() => { conn.restarting = false; });
      }
    };
    this.peers.set(info.peerId, conn);
    this.syncStatsPolling();
    return conn;
  }

  /** Attach current local tracks to a connection's audio/video transceivers (no renegotiation). */
  private async syncSenders(conn: PeerConn): Promise<void> {
    const tasks: Promise<void>[] = [];
    const transceivers = typeof conn.pc.getTransceivers === 'function' ? conn.pc.getTransceivers() : [];
    for (const t of transceivers) {
      const kind = t.receiver?.track?.kind || t.sender?.track?.kind || '';
      if (kind !== 'audio' && kind !== 'video') continue;
      try { if (t.direction !== 'sendrecv') t.direction = 'sendrecv'; } catch { /* stopped */ }
      const want = kind === 'audio' ? (this.audioOn ? this.audioTrack : null) : this.videoTrackToSend();
      if (t.sender && t.sender.track !== want && typeof t.sender.replaceTrack === 'function') {
        tasks.push(Promise.resolve(t.sender.replaceTrack(want)).catch(() => undefined));
      }
    }
    if (tasks.length) await Promise.all(tasks);
  }

  private async dial(info: CallPeerInfo): Promise<void> {
    if (!rtcSupported() || this.stopped) return;
    const conn = this.makePeer(info, true);
    conn.dialing = true;
    try {
      if (!conn.pc.getTransceivers().length) {
        conn.pc.addTransceiver('audio', { direction: 'sendrecv' });
        conn.pc.addTransceiver('video', { direction: 'sendrecv' });
      }
      await this.sendOffer(conn, false);
    } finally {
      conn.dialing = false;
    }
  }

  private async sendOffer(conn: PeerConn, iceRestart: boolean): Promise<void> {
    conn.dialing = true;
    try {
      await this.syncSenders(conn);
      if (this.stopped || this.peers.get(conn.info.peerId) !== conn) return;
      const offer = await conn.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (this.stopped || this.peers.get(conn.info.peerId) !== conn) return;
      await conn.pc.setLocalDescription(offer);
      if (this.stopped || this.peers.get(conn.info.peerId) !== conn) return;
      await waitIceComplete(conn.pc, 3500);
      if (this.stopped || this.peers.get(conn.info.peerId) !== conn) return;
      const sdp = conn.pc.localDescription ? conn.pc.localDescription.sdp : offer.sdp || '';
      this.signal(conn.info.peerId, { type: 'offer', sdp });
    } catch { /* peer went away */ }
    finally { conn.dialing = false; }
  }

  private async onSignal(from: string, data: SignalData | undefined): Promise<void> {
    if (!from || !data || typeof data !== 'object' || !rtcSupported() || this.stopped) return;
    if (data.type === 'bye') { this.closePeer(from, false); this.emit(); return; }
    const info = this.roster.get(from) ?? { peerId: from, name: 'Guest', audio: false, video: false };
    if (!this.roster.has(from)) this.roster.set(from, info);
    try {
      if (data.type === 'offer') {
        let conn = this.peers.get(from);
        // A fresh offer from a peer we were also dialing: the lower id yields (glare-safe)
        if (conn && (conn.dialing || (conn.offerer && conn.pc.signalingState === 'have-local-offer'))) {
          if (this.myId < from) { this.closePeer(from, false); conn = undefined; } else return;
        }
        conn = conn ?? this.makePeer(info, false);
        await conn.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        if (this.stopped || this.peers.get(from) !== conn) return;
        await this.syncSenders(conn);
        if (this.stopped || this.peers.get(from) !== conn) return;
        await this.flushIce(conn);
        if (this.stopped || this.peers.get(from) !== conn) return;
        const answer = await conn.pc.createAnswer();
        if (this.stopped || this.peers.get(from) !== conn) return;
        await conn.pc.setLocalDescription(answer);
        if (this.stopped || this.peers.get(from) !== conn) return;
        await waitIceComplete(conn.pc, 3500);
        if (this.stopped || this.peers.get(from) !== conn) return;
        const sdp = conn.pc.localDescription ? conn.pc.localDescription.sdp : answer.sdp || '';
        this.signal(from, { type: 'answer', sdp });
      } else if (data.type === 'answer') {
        const conn = this.peers.get(from);
        if (!conn || conn.pc.signalingState !== 'have-local-offer') return;
        await conn.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        if (this.stopped || this.peers.get(from) !== conn) return;
        await this.flushIce(conn);
      } else if (data.type === 'ice') {
        const conn = this.peers.get(from);
        if (!conn) return;
        if (!conn.pc.remoteDescription) conn.pendingIce.push(data.candidate);
        else await conn.pc.addIceCandidate(data.candidate).catch(() => undefined);
      }
    } catch { /* malformed SDP or closed connection */ }
    if (!this.stopped) this.emit();
  }

  private async flushIce(conn: PeerConn): Promise<void> {
    const list = conn.pendingIce.splice(0);
    for (const c of list) await conn.pc.addIceCandidate(c).catch(() => undefined);
  }

  private stopStreamTracks(s: MediaStream | null | undefined): void {
    if (!s || typeof s.getTracks !== 'function') return;
    for (const t of s.getTracks()) {
      try { t.stop(); } catch { /* ignore */ }
    }
  }

  private async acquire(kind: 'audio' | 'video'): Promise<MediaStreamTrack> {
    if (kind === 'audio') {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (this.stopped) { this.stopStreamTracks(s); throw new Error('Call stopped'); }
      const track = s.getAudioTracks()[0];
      if (!track) { this.stopStreamTracks(s); throw new Error('No microphone found'); }
      return track;
    }
    const preferred: MediaStreamConstraints = {
      video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, facingMode: this.facingMode }
    };
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia(preferred);
    } catch (err) {
      if (this.stopped) throw new Error('Call stopped');
      const name = (err as { name?: string })?.name || '';
      if (name === 'OverconstrainedError' || name === 'NotFoundError' || name === 'ConstraintNotSatisfiedError') {
        s = await navigator.mediaDevices.getUserMedia({ video: true });
      } else {
        throw err;
      }
    }
    if (this.stopped) { this.stopStreamTracks(s); throw new Error('Call stopped'); }
    const track = s.getVideoTracks()[0];
    if (!track) { this.stopStreamTracks(s); throw new Error('No camera found'); }
    return track;
  }

  private refreshLocal(): void {
    const v = this.videoTrackToSend();
    if (typeof MediaStream === 'function') {
      this.localStream = v ? new MediaStream([v]) : new MediaStream();
    } else {
      this.localStream = null;
    }
    this.localStreamVersion += 1;
  }

  /** Watch Party screen share: replaces the camera track with a display capture until stopped. */
  async setScreen(on: boolean): Promise<void> {
    if (this.stopped) return;
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) throw new Error('Screen sharing is not supported on this device');
    if (on) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
        throw new Error('Screen sharing is not supported on this device');
      }
      if (!this.screenTrack || this.screenTrack.readyState === 'ended') {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false });
        if (this.stopped) { this.stopStreamTracks(s); return; }
        const track = s.getVideoTracks()[0];
        if (!track) { this.stopStreamTracks(s); throw new Error('No screen source selected'); }
        track.onended = () => { if (!this.stopped && this.screenOn) void this.setScreen(false).catch(() => undefined); };
        this.screenTrack = track;
      }
      this.screenOn = true;
    } else {
      if (this.screenTrack) { this.screenTrack.stop(); this.screenTrack = null; }
      this.screenOn = false;
    }
    this.refreshLocal();
    await Promise.all([...this.peers.values()].map((c) => this.syncSenders(c)));
    if (this.stopped) return;
    this.announceMedia();
    this.emit();
  }

  async setMic(on: boolean): Promise<void> {
    if (this.stopped) return;
    if (on && !captureSupported()) throw new Error('Microphone needs HTTPS (use the easyPLAY tunnel link) or the app');
    if (on) {
      this.primeVad();
      this.syncNativeVoiceChat(true);
      if (!this.audioTrack || this.audioTrack.readyState === 'ended') {
        let nextTrack: MediaStreamTrack;
        try {
          nextTrack = await this.acquire('audio');
        } catch (err) {
          if (!this.stopped) this.syncNativeVoiceChat(this.hasAnyVoiceChat());
          throw err;
        }
        if (this.stopped) { try { nextTrack.stop(); } catch { /* ignore */ } return; }
        this.audioTrack = nextTrack;
      }
      this.audioTrack.enabled = true;
      this.startVad('self', this.audioTrack);
    } else if (this.audioTrack) {
      this.stopVad('self');
      this.audioTrack.stop();
      this.audioTrack = null;
    } else {
      this.stopVad('self');
    }
    this.audioOn = on;
    if (!on) this.syncNativeVoiceChat(this.hasAnyVoiceChat());
    await Promise.all([...this.peers.values()].map((c) => this.syncSenders(c)));
    if (this.stopped) return;
    this.announceMedia();
    this.emit();
  }

  async flipCamera(): Promise<void> {
    if (this.stopped) return;
    if (!captureSupported()) throw new Error('Camera needs HTTPS (use the easyPLAY tunnel link) or the app');
    const prevFacing = this.facingMode;
    this.facingMode = prevFacing === 'user' ? 'environment' : 'user';
    if (!this.videoOn) {
      this.emit();
      return;
    }
    const prevTrack = this.videoTrack;
    let nextTrack: MediaStreamTrack;
    try {
      nextTrack = await this.acquire('video');
    } catch (err) {
      this.facingMode = prevFacing;
      throw err;
    }
    if (this.stopped) {
      try { nextTrack.stop(); } catch { /* ignore */ }
      if (prevTrack) { try { prevTrack.stop(); } catch { /* ignore */ } }
      return;
    }
    this.videoTrack = nextTrack;
    this.refreshLocal();
    await Promise.all([...this.peers.values()].map((c) => this.syncSenders(c)));
    if (prevTrack && prevTrack !== nextTrack) {
      try { prevTrack.stop(); } catch { /* ignore */ }
    }
    if (this.stopped) return;
    this.announceMedia();
    this.emit();
  }

  async setCamera(on: boolean): Promise<void> {
    if (this.stopped) return;
    if (on && !captureSupported()) throw new Error('Camera needs HTTPS (use the easyPLAY tunnel link) or the app');
    if (on) {
      if (!this.videoTrack || this.videoTrack.readyState === 'ended') {
        const nextTrack = await this.acquire('video');
        if (this.stopped) { try { nextTrack.stop(); } catch { /* ignore */ } return; }
        this.videoTrack = nextTrack;
      }
    } else if (this.videoTrack) {
      this.videoTrack.stop();
      this.videoTrack = null;
    }
    this.videoOn = on;
    this.refreshLocal();
    await Promise.all([...this.peers.values()].map((c) => this.syncSenders(c)));
    if (this.stopped) return;
    this.announceMedia();
    this.emit();
  }
}
