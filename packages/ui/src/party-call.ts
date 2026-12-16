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
  connection: string;
  speaking?: boolean;
}

interface PeerConn {
  info: CallPeerInfo;
  pc: RTCPeerConnection;
  stream: MediaStream;
  offerer: boolean;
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

function waitIceComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      window.clearTimeout(tmr);
      resolve();
    };
    const onChange = (): void => { if (pc.iceGatheringState === 'complete') done(); };
    const tmr = window.setTimeout(done, timeoutMs);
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
  private readonly vadTimers = new Map<string, number>();
  private vadCtx: AudioContext | null = null;

  private readonly name: string;
  private readonly hostToken: string;

  constructor(code: string, opts: { send: (msg: unknown) => void; iceServers?: RTCIceServer[]; name?: string; hostToken?: string }) {
    this.code = code.toUpperCase();
    this.name = opts.name || 'Guest';
    this.hostToken = opts.hostToken || '';
    this.send = opts.send;
    this.iceServers = opts.iceServers && opts.iceServers.length ? opts.iceServers : DEFAULT_ICE_SERVERS;
    this.localStream = typeof MediaStream === 'function' ? new MediaStream() : null;
  }

  isSpeaking(id: string): boolean {
    return this.speakingIds.has(id);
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
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const src = ctx.createMediaStreamSource(new MediaStream([track]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const timer = window.setInterval(() => {
        if (this.stopped || track.readyState === 'ended') { this.stopVad(id); return; }
        analyser.getByteFrequencyData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) if (buf[i] > peak) peak = buf[i];
        const active = peak > 24;
        const had = this.speakingIds.has(id);
        if (active !== had) {
          if (active) this.speakingIds.add(id);
          else this.speakingIds.delete(id);
          this.emit();
        }
      }, 220);
      this.vadTimers.set(id, timer);
    } catch { /* ignore Web Audio VAD failures on restricted devices */ }
  }

  private stopVad(id: string): void {
    const t = this.vadTimers.get(id);
    if (t !== undefined) {
      window.clearInterval(t);
      this.vadTimers.delete(id);
    }
    if (this.speakingIds.delete(id)) this.emit();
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
        connection: pc ? pc.pc.connectionState || pc.pc.iceConnectionState : 'new',
        speaking: this.speakingIds.has(info.peerId)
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
    // Re-join (idempotent on the server) so a welcome with our peer id arrives after listeners attach
    this.send({ type: 'party:join', code: this.code, name: this.name, ...(this.hostToken ? { hostToken: this.hostToken } : {}) });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const [name, h] of this.handlers) window.removeEventListener(name, h);
    this.handlers.length = 0;
    for (const id of [...this.vadTimers.keys()]) this.stopVad(id);
    this.speakingIds.clear();
    if (this.vadCtx) { try { void this.vadCtx.close(); } catch { /* ignore */ } this.vadCtx = null; }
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
    this.syncIosVoiceChat(false);
    this.emit();
  }

  private syncIosVoiceChat(active: boolean): void {
    try {
      (window as unknown as { EasyPlayIosNative?: { avSetVoiceChat?: (on: boolean) => void } }).EasyPlayIosNative?.avSetVoiceChat?.(active);
    } catch { /* non-iOS */ }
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
    this.emit();
  }

  private onPeerMedia(p: CallPeerInfo): void {
    if (!p || !p.peerId || p.peerId === this.myId) return;
    const cur = this.roster.get(p.peerId);
    const screen = p.screen !== undefined ? Boolean(p.screen) : Boolean(cur?.screen);
    this.roster.set(p.peerId, {
      peerId: p.peerId, name: p.name || cur?.name || 'Guest', audio: Boolean(p.audio), video: Boolean(p.video),
      ...(screen ? { screen: true } : {}),
      ...(cur?.host ? { host: true } : {})
    });
    this.emit();
  }

  private dropPeer(peerId: string): void {
    this.closePeer(peerId, false);
    this.roster.delete(peerId);
    this.emit();
  }

  private closePeer(peerId: string, sayBye: boolean): void {
    this.stopVad(peerId);
    const c = this.peers.get(peerId);
    if (!c) return;
    this.peers.delete(peerId);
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

  private makePeer(info: CallPeerInfo, offerer: boolean): PeerConn {
    const existing = this.peers.get(info.peerId);
    if (existing) return existing;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const stream = new MediaStream();
    const conn: PeerConn = { info, pc, stream, offerer, pendingIce: [], restarting: false };
    pc.ontrack = (e: RTCTrackEvent) => {
      if (!stream.getTracks().some((t) => t.id === e.track.id)) stream.addTrack(e.track);
      if (e.track.kind === 'audio') this.startVad(info.peerId, e.track);
      e.track.onunmute = () => this.emit();
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      this.emit();
      if (pc.connectionState === 'failed' && conn.offerer && !conn.restarting && !this.stopped) {
        conn.restarting = true;
        void this.sendOffer(conn, true).finally(() => { conn.restarting = false; });
      }
    };
    this.peers.set(info.peerId, conn);
    return conn;
  }

  /** Attach current local tracks to a connection's audio/video transceivers (no renegotiation). */
  private syncSenders(conn: PeerConn): void {
    for (const t of conn.pc.getTransceivers()) {
      const kind = t.receiver.track ? t.receiver.track.kind : '';
      if (kind !== 'audio' && kind !== 'video') continue;
      try { if (t.direction !== 'sendrecv') t.direction = 'sendrecv'; } catch { /* stopped */ }
      const want = kind === 'audio' ? (this.audioOn ? this.audioTrack : null) : this.videoTrackToSend();
      if (t.sender.track !== want) void t.sender.replaceTrack(want).catch(() => undefined);
    }
  }

  private async dial(info: CallPeerInfo): Promise<void> {
    if (!rtcSupported()) return;
    const conn = this.makePeer(info, true);
    if (!conn.pc.getTransceivers().length) {
      conn.pc.addTransceiver('audio', { direction: 'sendrecv' });
      conn.pc.addTransceiver('video', { direction: 'sendrecv' });
    }
    this.syncSenders(conn);
    await this.sendOffer(conn, false);
  }

  private async sendOffer(conn: PeerConn, iceRestart: boolean): Promise<void> {
    try {
      const offer = await conn.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      await conn.pc.setLocalDescription(offer);
      await waitIceComplete(conn.pc, 3500);
      const sdp = conn.pc.localDescription ? conn.pc.localDescription.sdp : offer.sdp || '';
      if (!this.stopped) this.signal(conn.info.peerId, { type: 'offer', sdp });
    } catch { /* peer went away */ }
  }

  private async onSignal(from: string, data: SignalData | undefined): Promise<void> {
    if (!from || !data || typeof data !== 'object' || !rtcSupported()) return;
    if (data.type === 'bye') { this.closePeer(from, false); this.emit(); return; }
    const info = this.roster.get(from) ?? { peerId: from, name: 'Guest', audio: false, video: false };
    if (!this.roster.has(from)) this.roster.set(from, info);
    try {
      if (data.type === 'offer') {
        let conn = this.peers.get(from);
        // A fresh offer from a peer we were also dialing: the lower id yields (glare-safe)
        if (conn && conn.offerer && conn.pc.signalingState === 'have-local-offer') {
          if (this.myId < from) { this.closePeer(from, false); conn = undefined; } else return;
        }
        conn = conn ?? this.makePeer(info, false);
        await conn.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        this.syncSenders(conn);
        await this.flushIce(conn);
        const answer = await conn.pc.createAnswer();
        await conn.pc.setLocalDescription(answer);
        await waitIceComplete(conn.pc, 3500);
        const sdp = conn.pc.localDescription ? conn.pc.localDescription.sdp : answer.sdp || '';
        if (!this.stopped) this.signal(from, { type: 'answer', sdp });
      } else if (data.type === 'answer') {
        const conn = this.peers.get(from);
        if (!conn || conn.pc.signalingState !== 'have-local-offer') return;
        await conn.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        await this.flushIce(conn);
      } else if (data.type === 'ice') {
        const conn = this.peers.get(from);
        if (!conn) return;
        if (!conn.pc.remoteDescription) conn.pendingIce.push(data.candidate);
        else await conn.pc.addIceCandidate(data.candidate).catch(() => undefined);
      }
    } catch { /* malformed SDP or closed connection */ }
    this.emit();
  }

  private async flushIce(conn: PeerConn): Promise<void> {
    const list = conn.pendingIce.splice(0);
    for (const c of list) await conn.pc.addIceCandidate(c).catch(() => undefined);
  }

  private async acquire(kind: 'audio' | 'video'): Promise<MediaStreamTrack> {
    if (kind === 'audio') {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const track = s.getAudioTracks()[0];
      if (!track) throw new Error('No microphone found');
      return track;
    }
    const preferred: MediaStreamConstraints = {
      video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, facingMode: this.facingMode }
    };
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia(preferred);
    } catch (err) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'OverconstrainedError' || name === 'NotFoundError' || name === 'ConstraintNotSatisfiedError') {
        s = await navigator.mediaDevices.getUserMedia({ video: true });
      } else {
        throw err;
      }
    }
    const track = s.getVideoTracks()[0];
    if (!track) throw new Error('No camera found');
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
    if (typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__) throw new Error('Screen sharing is not supported on this device');
    if (on) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
        throw new Error('Screen sharing is not supported on this device');
      }
      if (!this.screenTrack || this.screenTrack.readyState === 'ended') {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false });
        const track = s.getVideoTracks()[0];
        if (!track) throw new Error('No screen source selected');
        track.onended = () => { if (this.screenOn) void this.setScreen(false).catch(() => undefined); };
        this.screenTrack = track;
      }
      this.screenOn = true;
    } else {
      if (this.screenTrack) { this.screenTrack.stop(); this.screenTrack = null; }
      this.screenOn = false;
    }
    this.refreshLocal();
    for (const c of this.peers.values()) this.syncSenders(c);
    this.announceMedia();
    this.emit();
  }

  async setMic(on: boolean): Promise<void> {
    if (on && !captureSupported()) throw new Error('Microphone needs HTTPS (use the easyPLAY tunnel link) or the app');
    if (on) {
      this.syncIosVoiceChat(true);
      if (!this.audioTrack || this.audioTrack.readyState === 'ended') {
        try { this.audioTrack = await this.acquire('audio'); } catch (err) { this.syncIosVoiceChat(false); throw err; }
      }
      this.audioTrack.enabled = true;
      this.startVad('self', this.audioTrack);
    } else if (this.audioTrack) {
      this.stopVad('self');
      this.audioTrack.stop();
      this.audioTrack = null;
      this.syncIosVoiceChat(false);
    } else {
      this.stopVad('self');
      this.syncIosVoiceChat(false);
    }
    this.audioOn = on;
    for (const c of this.peers.values()) this.syncSenders(c);
    this.announceMedia();
    this.emit();
  }

  async flipCamera(): Promise<void> {
    if (!captureSupported()) throw new Error('Camera needs HTTPS (use the easyPLAY tunnel link) or the app');
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    if (!this.videoOn) {
      this.emit();
      return;
    }
    if (this.videoTrack) {
      this.videoTrack.stop();
      this.videoTrack = null;
    }
    this.videoTrack = await this.acquire('video');
    this.refreshLocal();
    for (const c of this.peers.values()) this.syncSenders(c);
    this.announceMedia();
    this.emit();
  }

  async setCamera(on: boolean): Promise<void> {
    if (on && !captureSupported()) throw new Error('Camera needs HTTPS (use the easyPLAY tunnel link) or the app');
    if (on) {
      if (!this.videoTrack || this.videoTrack.readyState === 'ended') this.videoTrack = await this.acquire('video');
    } else if (this.videoTrack) {
      this.videoTrack.stop();
      this.videoTrack = null;
    }
    this.videoOn = on;
    this.refreshLocal();
    for (const c of this.peers.values()) this.syncSenders(c);
    this.announceMedia();
    this.emit();
  }
}
