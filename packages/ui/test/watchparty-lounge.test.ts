import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EasyPlayNative } from '../src/api-types';
import { PartyMeshCall } from '../src/party-call';

const uiRoot = existsSync(resolve(process.cwd(), 'src/styles/player.css'))
  ? resolve(process.cwd())
  : resolve(process.cwd(), 'packages/ui');

function hasGroupedPseudoSelector(css: string, pseudo: string): boolean {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = clean.split('}');
  for (const block of blocks) {
    const braceIdx = block.indexOf('{');
    if (braceIdx < 0) continue;
    const selector = block.slice(0, braceIdx);
    if (selector.includes(pseudo) && selector.includes(',')) return true;
  }
  return false;
}

test('Watch Party Lounge: full-screen overlay drawer, swipe/auto-hide, halo & PiP CSS is Chrome 53 safe', () => {
  const playerCss = readFileSync(resolve(uiRoot, 'src/styles/player.css'), 'utf8');
  const mobileCss = readFileSync(resolve(uiRoot, 'src/styles/mobile.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');

  // Critical fix: descendant `.player.is-exo video` hid Watch Party `.p-call-tile video` cameras!
  assert.equal(/\.player\.is-exo\s+video\b/.test(playerCss), false, 'must use direct child > video, never descendant');
  assert.match(playerCss, /\.player\.is-exo\s*>\s*video\b/);
  assert.match(playerCss, /\.player\s*>\s*video\s*\{[\s\S]*width:\s*100%;[\s\S]*height:\s*100%;/);

  // True full-screen video: zero is-party-docked shrinking or 42vh/58vh split rules
  for (const [name, css] of [['player.css', playerCss], ['mobile.css', mobileCss], ['tv.css', tvCss]]) {
    assert.equal(/is-party-docked/.test(css), false, `${name} must not contain legacy is-party-docked`);
  }
  assert.equal(/height:\s*42vh/.test(mobileCss), false, 'mobile.css must not shrink video to 42vh');
  assert.equal(/max-height:\s*58vh/.test(mobileCss), false, 'mobile.css must not reserve 58vh split');

  // Translucent overlay drawer, edge peek pill, chat toast, tap-to-reveal cam controls & voice halo
  assert.match(playerCss, /\.p-call-tile\s+video[\s\S]*opacity:\s*1;[\s\S]*visibility:\s*visible;/);
  assert.match(playerCss, /\.p-party\s*\{[\s\S]*position:\s*fixed;[\s\S]*width:\s*344px;[\s\S]*max-width:\s*86vw;/);
  assert.match(playerCss, /\.p-party\.is-open\b/);
  assert.match(playerCss, /\.p-party\.is-closed\b/);
  assert.match(playerCss, /\.p-party-edge-pill\b/);
  assert.match(playerCss, /\.p-party-toast\b/);
  assert.match(playerCss, /\.p-call-tiles-head\.is-hidden\b/);
  assert.match(playerCss, /\.p-call-orb\b/);
  assert.match(playerCss, /\.p-call-halo[\s\S]*--ep-voice-level/);
  assert.match(playerCss, /\.p-call-tiles-list[\s\S]*padding:\s*18px;/);
  assert.match(playerCss, /\.player\.is-native-pip\s+\.p-party\b/);
  assert.match(playerCss, /\.player\.is-native-pip\s+\.p-party-edge-pill\b/);
  assert.match(playerCss, /\.player\.is-native-pip\s+\.p-party-toast\b/);
  assert.match(playerCss, /\.player\.is-native-pip\s+\.p-call-tiles\b[\s\S]*opacity:\s*0\s*!important/);
  assert.match(playerCss, /\.p-call-grid\b/);
  assert.match(playerCss, /\.p-call-dock\b/);
  assert.match(playerCss, /\.p-spec-pill[\s\S]*text-overflow:\s*ellipsis;/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-call-dock/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-party-queue-item/);
  assert.match(tvCss, /html\[data-overscan="1"\]\s+\.player\s+\.p-party\b/);
  assert.match(tvCss, /html\.is-tv\s+\.p-call-halo/);

  // Spotlight, per-peer volume, ambiance themes, typing, queue, polls & activities CSS
  assert.match(playerCss, /\.p-call-tile\.is-spotlight[\s\S]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(playerCss, /\.p-call-vol\b/);
  assert.match(playerCss, /\.p-party\[data-ambiance="living"\]/);
  assert.match(playerCss, /\.p-party\[data-ambiance="drivein"\]/);
  assert.match(playerCss, /\.p-party\[data-ambiance="neon"\]/);
  assert.match(playerCss, /\.p-party-typing\b/);
  assert.match(playerCss, /\.p-party-queue\b/);
  assert.match(playerCss, /\.p-party-poll\b/);
  assert.match(playerCss, /\.p-party-activities\b/);

  // Strict Chrome 53 / older Android WebView CSS safety
  for (const [name, css] of [['player.css', playerCss], ['mobile.css', mobileCss], ['tv.css', tvCss]]) {
    assert.equal(/(^|[;\s{])inset\s*:/.test(css), false, `${name} must not use inset: shorthand`);
    assert.equal(/#[0-9a-fA-F]{8}\b/.test(css), false, `${name} must not use 8-digit hex`);
    assert.equal(hasGroupedPseudoSelector(css, ':focus-visible'), false, `${name} must not group :focus-visible with commas`);
    assert.equal(hasGroupedPseudoSelector(css, ':focus-within'), false, `${name} must not group :focus-within with commas`);
  }
});

test('Watch Party Lounge: PartyMeshCall camera/spotlight/per-peer volume + cinema drawer/PiP/auto-hide wiring', () => {
  const callTs = readFileSync(resolve(uiRoot, 'src/party-call.ts'), 'utf8');
  const callTsx = readFileSync(resolve(uiRoot, 'src/components/PartyCall.tsx'), 'utf8');
  const overlaysTsx = readFileSync(resolve(uiRoot, 'src/components/PlayerOverlays.tsx'), 'utf8');
  const playerTsx = readFileSync(resolve(uiRoot, 'src/player.tsx'), 'utf8');
  const menusTsx = readFileSync(resolve(uiRoot, 'src/player/menus.tsx'), 'utf8');
  const navTs = readFileSync(resolve(uiRoot, 'src/nav.ts'), 'utf8');
  const mainActivity = readFileSync(resolve(uiRoot, '../mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java'), 'utf8');
  const exoJava = readFileSync(resolve(uiRoot, '../mobile/android/app/src/main/java/app/easyplay/mobile/NativeExoPlayer.java'), 'utf8');
  const swift = readFileSync(resolve(uiRoot, '../mobile/ios/App/App/NativeAvPlayer.swift'), 'utf8');

  // Fresh MediaStream + localStreamVersion guarantees WebView/WKWebView video decode; local mic stats VAD fixed
  assert.match(callTs, /localStreamVersion\s*\+=\s*1/);
  assert.match(callTs, /this\.localStream\s*=\s*v\s*\?\s*new MediaStream\(\[v\]\)\s*:\s*new MediaStream\(\)/);
  assert.match(callTs, /async flipCamera\(/);
  assert.match(callTs, /OverconstrainedError/);
  assert.match(callTs, /this\.audioOn\s*\?\s*mediaSourceAudio\s*:\s*0/);

  // VideoTile uses onLoadedMetadata + streamVersion + GPU p-call-halo; PartyCallTiles tap-only tools & propagation guard
  assert.match(callTsx, /onLoadedMetadata=/);
  assert.match(callTsx, /\[stream,\s*streamVersion,\s*showVideo,\s*micOn\]/);
  assert.match(callTsx, /\(!panelOpen\s*\|\|\s*prefs\.mode\s*===\s*'float'\)/);
  assert.match(callTsx, /if\s*\(prefs\.mode\s*===\s*'float'\s*&&\s*panelOpen\)\s*return null;/);
  assert.match(callTsx, /export const PartyCallGrid\b/);
  assert.match(callTsx, /export function PartyCallDock\b/);
  assert.match(callTsx, /spotlightId/);
  assert.match(callTsx, /!peers\.some\(\(p\)\s*=>\s*p\.peerId\s*===\s*spotlightId\)/);
  assert.match(callTsx, /is-spotlight/);
  assert.match(callTsx, /p-call-vol/);
  assert.match(callTsx, /p-call-halo/);
  assert.match(callTsx, /useState\(false\)[\s\S]*toolsOpen/);
  assert.match(callTsx, /p-call-orb/);
  assert.match(callTsx, /e\.stopPropagation\(\);[\s\S]*closest\('button/);
  assert.match(callTsx, /el\.volume\s*=/);
  assert.match(callTsx, /el\.muted\s*=/);

  // WatchPartyOverlay preserves smoke-site selectors & adds swipe-right dismiss, 8000ms auto-hide, edge pill & chat toast
  assert.match(overlaysTsx, /<PartyCallGrid call=\{call\} \/>/);
  assert.match(overlaysTsx, /<PartyCallDock call=\{call\} \/>/);
  assert.match(overlaysTsx, /useState<'chat' \| 'queue' \| 'polls' \| 'room'>\('chat'\)/);
  assert.match(overlaysTsx, /data-ambiance=\{ambiance\}/);
  assert.match(overlaysTsx, /Create Watch Party/);
  assert.match(overlaysTsx, /p-party-chat-in/);
  assert.match(overlaysTsx, /p-party-msgs/);
  assert.match(overlaysTsx, /p-party-edge-pill/);
  assert.match(overlaysTsx, /p-party-toast/);
  assert.match(overlaysTsx, /if\s*\(!open\s*&&\s*!code\)\s*return/);
  assert.match(overlaysTsx, /translateX\(\$\{Math\.max\(0,\s*dx\)\}px\)/);
  assert.match(overlaysTsx, /8000/);
  assert.match(overlaysTsx, /party:customize/);
  assert.match(overlaysTsx, /party:queue-add/);
  assert.match(overlaysTsx, /party:queue-play/);
  assert.match(overlaysTsx, /party:queue-remove/);
  assert.match(overlaysTsx, /party:poll-create/);
  assert.match(overlaysTsx, /party:poll-vote/);
  assert.match(overlaysTsx, /party:poll-close/);
  assert.match(overlaysTsx, /easyplay:party-typing/);
  assert.match(overlaysTsx, /party:typing/);
  assert.match(overlaysTsx, /party:activity/);
  assert.match(overlaysTsx, /Roll Dice/);
  assert.match(overlaysTsx, /Flip Coin/);
  assert.match(overlaysTsx, /Pick Random/);
  assert.match(overlaysTsx, /easyplay:party-media-change/);
  assert.match(overlaysTsx, /openPlayer\(/);

  // Player uses full-screen is-party-open (not is-party-docked), (0,0,0,0) insets, swipe-to-open, 7000ms menu auto-hide & PiP cleanup
  assert.equal(/is-party-docked/.test(playerTsx), false, 'player.tsx must not use legacy is-party-docked');
  assert.match(playerTsx, /partyOpen\s*&&\s*!nativePip\s*&&\s*!inPip\s*\?\s*' is-party-open'\s*:\s*''/);
  assert.match(playerTsx, /exoSetViewportInsets\?\.\(0,\s*0,\s*0,\s*0\)/);
  assert.match(playerTsx, /avSetViewportInsets\?\.\(0,\s*0,\s*0,\s*0\)/);
  assert.match(playerTsx, /\.p-call-tiles,\s*\.p-party-toast,\s*\.p-party-edge-pill/);
  assert.match(playerTsx, /partyBadgeRef/);
  assert.match(playerTsx, /dismissOpenPlayerOverlays/);
  assert.match(playerTsx, /7000/);
  assert.match(playerTsx, /setPartyOpen\(false\)/);
  assert.match(menusTsx, /p\.setControlsVisible\(false\)/);
  assert.match(navTs, /\.p-party\.is-open/);
  assert.match(navTs, /list\.contains\('p-party'\)\s*&&\s*!list\.contains\('is-open'\)/);

  // Android WebView grants local camera/mic capture with runtime check + synchronous PiP viewport reset; iOS supports avSetViewportInsets
  assert.match(mainActivity, /public void onPermissionRequest\(/);
  assert.match(mainActivity, /RESOURCE_VIDEO_CAPTURE/);
  assert.match(mainActivity, /Manifest\.permission\.CAMERA/);
  assert.match(mainActivity, /exoSetViewportInsets\(/);
  assert.match(mainActivity, /ep\.setInPipMode\(isInPictureInPictureMode\)/);
  assert.match(exoJava, /public void setInPipMode\(final boolean inPip\)/);
  assert.match(swift, /case "avSetViewportInsets":/);
});

test('Watch Party Lounge: zero legacy competitor branding remains in code or styles', () => {
  const files = [
    resolve(uiRoot, 'src/party-call.ts'),
    resolve(uiRoot, 'src/components/PartyCall.tsx'),
    resolve(uiRoot, 'src/components/PlayerOverlays.tsx'),
    resolve(uiRoot, 'src/styles/player.css'),
    resolve(uiRoot, 'src/styles/mobile.css'),
    resolve(uiRoot, 'src/styles/tv.css'),
    resolve(uiRoot, 'src/party-relay.ts'),
    resolve(uiRoot, '../server/src/watchparty.ts')
  ];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.equal(/kosmi/i.test(text), false, `${file} must not contain competitor branding`);
  }
});

interface MockTrack {
  id: string;
  kind: 'audio' | 'video';
  readyState: 'live' | 'ended';
  enabled: boolean;
  muted: boolean;
  onunmute: (() => void) | null;
  onmute: (() => void) | null;
  onended: (() => void) | null;
  stop: () => void;
}

class MockMediaStream {
  readonly tracks: MockTrack[];
  constructor(tracks: MockTrack[] = []) {
    this.tracks = [...tracks];
  }
  getTracks(): MockTrack[] { return [...this.tracks]; }
  getAudioTracks(): MockTrack[] { return this.tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks(): MockTrack[] { return this.tracks.filter((t) => t.kind === 'video'); }
  addTrack(t: MockTrack): void { this.tracks.push(t); }
}

function makeTrack(id: string, kind: 'audio' | 'video'): MockTrack {
  const track: MockTrack = {
    id,
    kind,
    readyState: 'live',
    enabled: true,
    muted: false,
    onunmute: null,
    onmute: null,
    onended: null,
    stop: () => { track.readyState = 'ended'; }
  };
  return track;
}

interface MockStatsReport {
  type: string;
  kind?: string;
  mediaType?: string;
  audioLevel?: number;
}

interface MockTransceiver {
  direction: string;
  receiver: { track: MockTrack | null };
  sender: {
    track: MockTrack | null;
    replaceTrack: (t: MockTrack | null) => Promise<void>;
  };
}

class MockRTCPeerConnection {
  static instances: MockRTCPeerConnection[] = [];
  static deferReplaceTrack = false;

  connectionState = 'connected';
  iceConnectionState = 'connected';
  iceGatheringState = 'complete';
  signalingState = 'stable';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  ontrack: ((ev: { track: MockTrack }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  transceivers: MockTransceiver[] = [];
  receivers: Array<{ track: MockTrack | null }> = [];
  statsReports: MockStatsReport[] = [];
  events: string[] = [];
  pendingReplaceResolvers: Array<() => void> = [];
  closed = false;

  constructor() {
    MockRTCPeerConnection.instances.push(this);
  }

  addTransceiver(kind: 'audio' | 'video', opts?: { direction?: string }): MockTransceiver {
    const tr: MockTransceiver = {
      direction: opts?.direction || 'sendrecv',
      receiver: { track: makeTrack(`rx-${kind}-${this.transceivers.length}`, kind) },
      sender: {
        track: null,
        replaceTrack: (t: MockTrack | null) => {
          this.events.push(`replaceTrack:${kind}:${t ? t.id : 'null'}`);
          tr.sender.track = t;
          if (!MockRTCPeerConnection.deferReplaceTrack) return Promise.resolve();
          return new Promise<void>((resolve) => {
            this.pendingReplaceResolvers.push(resolve);
          });
        }
      }
    };
    this.transceivers.push(tr);
    return tr;
  }

  flushReplaceTracks(): void {
    const list = this.pendingReplaceResolvers.splice(0);
    for (const r of list) r();
  }

  getTransceivers(): MockTransceiver[] { return this.transceivers; }
  getReceivers(): Array<{ track: MockTrack | null }> { return this.receivers; }

  async createOffer(): Promise<{ type: 'offer'; sdp: string }> {
    this.events.push('createOffer');
    return { type: 'offer', sdp: 'v=0\r\noffer' };
  }

  async createAnswer(): Promise<{ type: 'answer'; sdp: string }> {
    this.events.push('createAnswer');
    return { type: 'answer', sdp: 'v=0\r\nanswer' };
  }

  async setLocalDescription(desc: { type: string; sdp: string }): Promise<void> {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }

  async setRemoteDescription(desc: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = desc;
    if (desc.type === 'offer' && this.transceivers.length === 0) {
      this.addTransceiver('audio', { direction: 'sendrecv' });
      this.addTransceiver('video', { direction: 'sendrecv' });
    }
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  async addIceCandidate(): Promise<void> {}
  addEventListener(): void {}
  removeEventListener(): void {}

  async getStats(): Promise<Map<string, MockStatsReport>> {
    const m = new Map<string, MockStatsReport>();
    this.statsReports.forEach((rep, i) => m.set(`stat-${i}`, rep));
    return m;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

function installPartyCallEnv() {
  MockRTCPeerConnection.instances = [];
  MockRTCPeerConnection.deferReplaceTrack = false;

  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevMsDesc = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
  const prevRtcDesc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');

  const listeners = new Map<string, Set<(ev: { detail: unknown }) => void>>();
  const iosCalls: boolean[] = [];
  const androidCalls: boolean[] = [];
  let audioAmplitude = 0;
  let resumeCalls = 0;
  let closeCalls = 0;
  let seq = 0;
  let nextMediaGate: (() => void) | null = null;

  class MockAudioContext {
    state: 'suspended' | 'running' | 'closed' = 'suspended';
    resume(): Promise<void> {
      resumeCalls += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    close(): Promise<void> {
      closeCalls += 1;
      this.state = 'closed';
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return { connect: () => {}, disconnect: () => {} };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        disconnect: () => {},
        getByteTimeDomainData: (buf: Uint8Array) => {
          for (let i = 0; i < buf.length; i++) {
            buf[i] = audioAmplitude === 0 ? 128 : (i % 2 === 0 ? 128 + audioAmplitude : 128 - audioAmplitude);
          }
        }
      };
    }
  }

  const nativeBridge: EasyPlayNative = {
    exoSetVoiceChat: (active: boolean) => { androidCalls.push(active); }
  };

  const mockWin = {
    isSecureContext: true,
    RTCPeerConnection: MockRTCPeerConnection,
    AudioContext: MockAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    EasyPlayIosNative: { avSetVoiceChat: (active: boolean) => { iosCalls.push(active); } },
    EasyPlayNative: nativeBridge,
    addEventListener: (name: string, fn: (ev: { detail: unknown }) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
    },
    removeEventListener: (name: string, fn: (ev: { detail: unknown }) => void) => {
      listeners.get(name)?.delete(fn);
    },
    dispatch: (name: string, detail: unknown) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn({ detail });
    }
  };

  const mockNav = {
    mediaDevices: {
      getUserMedia: async (constraints: { audio?: unknown; video?: unknown }) => {
        if (nextMediaGate) {
          await new Promise<void>((resolve) => {
            const gate = nextMediaGate!;
            nextMediaGate = null;
            gate();
            globalThis.setTimeout(resolve, 15);
          });
        }
        seq += 1;
        const tracks: MockTrack[] = [];
        if (constraints.audio) tracks.push(makeTrack(`mic-${seq}`, 'audio'));
        if (constraints.video) tracks.push(makeTrack(`cam-${seq}`, 'video'));
        return new MockMediaStream(tracks);
      },
      getDisplayMedia: async () => {
        seq += 1;
        return new MockMediaStream([makeTrack(`scr-${seq}`, 'video')]);
      }
    }
  };

  Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: mockNav, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MediaStream', { value: MockMediaStream, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'RTCPeerConnection', { value: MockRTCPeerConnection, configurable: true, writable: true });

  return {
    win: mockWin,
    iosCalls,
    androidCalls,
    setAmplitude: (amp: number) => { audioAmplitude = amp; },
    getResumeCalls: () => resumeCalls,
    getCloseCalls: () => closeCalls,
    setBeforeMediaResolve: (fn: () => void) => { nextMediaGate = fn; },
    restore: () => {
      if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
      else delete (globalThis as Record<string, unknown>).window;
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
      else delete (globalThis as Record<string, unknown>).navigator;
      if (prevMsDesc) Object.defineProperty(globalThis, 'MediaStream', prevMsDesc);
      else delete (globalThis as Record<string, unknown>).MediaStream;
      if (prevRtcDesc) Object.defineProperty(globalThis, 'RTCPeerConnection', prevRtcDesc);
      else delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    }
  };
}

test('PartyMeshCall: streamVersion bumps on remote ontrack, onunmute, onmute & onPeerMedia video/screen toggles', async () => {
  const env = installPartyCallEnv();
  const sent: unknown[] = [];
  const call = new PartyMeshCall('ab12', { send: (m) => sent.push(m), name: 'Alice' });
  try {
    call.start();
    env.win.dispatch('easyplay:party-welcome', {
      code: 'AB12',
      peerId: 'me',
      peers: [{ peerId: 'p1', name: 'Bob', audio: false, video: false }]
    });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(MockRTCPeerConnection.instances.length, 1);
    const pc = MockRTCPeerConnection.instances[0];
    let peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 0);
    assert.equal(peer.speakingLevel, 0);

    const videoTrack = makeTrack('remote-v1', 'video');
    pc.receivers = [{ track: videoTrack }];
    const s0 = peer.stream;
    pc.ontrack?.({ track: videoTrack });

    peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 1);
    assert.notStrictEqual(peer.stream, s0);
    assert.equal(peer.stream.getVideoTracks().length, 1);

    const s1 = peer.stream;
    videoTrack.onunmute?.();
    peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 2);
    assert.notStrictEqual(peer.stream, s1);

    const s2 = peer.stream;
    videoTrack.onmute?.();
    peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 3);
    assert.notStrictEqual(peer.stream, s2);

    // Remote media toggle on video bumps streamVersion
    const s3 = peer.stream;
    env.win.dispatch('easyplay:party-peer-media', { code: 'AB12', peerId: 'p1', name: 'Bob', audio: false, video: true });
    peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 4);
    assert.notStrictEqual(peer.stream, s3);

    // Remote audio-only toggle does NOT unnecessarily bump video streamVersion, but triggers native voice chat
    env.win.dispatch('easyplay:party-peer-media', { code: 'AB12', peerId: 'p1', name: 'Bob', audio: true, video: true });
    peer = call.list().find((p) => p.peerId === 'p1')!;
    assert.equal(peer.streamVersion, 4);
    assert.equal(env.iosCalls.at(-1), true);
    assert.equal(env.androidCalls.at(-1), true);
  } finally {
    call.stop();
    env.restore();
  }
});

test('PartyMeshCall: primeVad, getSpeakingLevel, subscribeLevels, dual-engine stats VAD, 260ms hang & stop cleanup', async () => {
  const env = installPartyCallEnv();
  const call = new PartyMeshCall('cd34', { send: () => {}, name: 'Host' });
  try {
    let resumeAtAcquire = 0;
    env.setBeforeMediaResolve(() => {
      resumeAtAcquire = env.getResumeCalls();
    });

    const levelEvents: Array<Record<string, number>> = [];
    const unsubLevels = call.subscribeLevels((lvls) => levelEvents.push({ ...lvls }));
    assert.equal(levelEvents.length, 1);
    assert.deepEqual(levelEvents[0], {});

    let structuralEmits = 0;
    const unsubStruct = call.subscribe(() => { structuralEmits += 1; });

    call.start();
    env.win.dispatch('easyplay:party-welcome', {
      code: 'CD34',
      peerId: 'me',
      peers: [{ peerId: 'p2', name: 'Sam', audio: true, video: false }]
    });
    await new Promise((r) => setTimeout(r, 15));

    await call.setMic(true);
    // primeVad synchronously resumed AudioContext BEFORE getUserMedia resolved
    assert.equal(resumeAtAcquire >= 1, true);
    assert.equal(env.iosCalls.includes(true), true);
    assert.equal(env.androidCalls.includes(true), true);

    // Drive voice signal through Web Audio analyser (RMS well above 0.015)
    structuralEmits = 0;
    const levelsBeforeSpeech = levelEvents.length;
    env.setAmplitude(48);
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(call.isSpeaking('self'), true);
    assert.equal(call.getSpeakingLevel('self') > 0.2, true);
    assert.equal(levelEvents.length > levelsBeforeSpeech, true);
    assert.equal(levelEvents.at(-1)!.self > 0.2, true);
    // Structural subscribe only fired once on false->true transition, NOT every 55ms
    assert.equal(structuralEmits, 1);

    // Silence input: speaking stays true during 260ms hang window, then drops
    env.setAmplitude(0);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(call.isSpeaking('self'), true);
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(call.isSpeaking('self'), false);

    // Remote peer getStats() fallback drives speakingLevel even when Web Audio is silent
    const pc = MockRTCPeerConnection.instances[0];
    pc.statsReports = [{ type: 'inbound-rtp', kind: 'audio', audioLevel: 0.22 }];
    await new Promise((r) => setTimeout(r, 170));
    assert.equal(call.getSpeakingLevel('p2') > 0.2, true);
    assert.equal(call.isSpeaking('p2'), true);
    const p2Entry = call.list().find((p) => p.peerId === 'p2')!;
    assert.equal(p2Entry.speakingLevel > 0.2, true);

    // Local mic media-source stats VAD drives 'self' when audioOn is true (even if Web Audio analyser is silent) and does NOT pollute silent remote peer
    pc.statsReports = [{ type: 'media-source', kind: 'audio', audioLevel: 0.24 }];
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(call.getSpeakingLevel('self') > 0.2, true);
    assert.equal(call.isSpeaking('self'), true);
    await new Promise((r) => setTimeout(r, 280));
    assert.equal(call.isSpeaking('p2'), false);
    assert.equal(call.getSpeakingLevel('p2') < p2Entry.speakingLevel, true);

    // Turning mic off ignores media-source stats and clears 'self' speaking state
    await call.setMic(false);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(call.isSpeaking('self'), false);
    assert.equal(call.getSpeakingLevel('self'), 0);

    // Unsubscribing stops further level updates
    unsubLevels();
    const frozenLen = levelEvents.length;
    pc.statsReports = [{ type: 'inbound-rtp', kind: 'audio', audioLevel: 0 }];
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(levelEvents.length, frozenLen);

    unsubStruct();
    call.stop();
    assert.equal(call.audioOn, false);
    assert.equal(call.getSpeakingLevel('self'), 0);
    assert.equal(call.getSpeakingLevel('p2'), 0);
    assert.equal(env.getCloseCalls(), 1);
    assert.equal(env.iosCalls.at(-1), false);
    assert.equal(env.androidCalls.at(-1), false);
  } finally {
    call.stop();
    env.restore();
  }
});

test('PartyMeshCall: syncSenders awaits replaceTrack before createOffer, createAnswer, and media toggles', async () => {
  const env = installPartyCallEnv();
  const sent: Array<Record<string, unknown>> = [];
  const call = new PartyMeshCall('ef56', { send: (m) => sent.push(m as Record<string, unknown>), name: 'Host' });
  try {
    await call.setMic(true);
    MockRTCPeerConnection.deferReplaceTrack = true;

    call.start();
    env.win.dispatch('easyplay:party-welcome', {
      code: 'EF56',
      peerId: 'z-dialer',
      peers: [{ peerId: 'a-peer', name: 'GuestA', audio: false, video: false }]
    });
    await new Promise((r) => setTimeout(r, 15));

    const dialPc = MockRTCPeerConnection.instances[0];
    assert.ok(dialPc.pendingReplaceResolvers.length > 0, 'replaceTrack should be pending before createOffer');
    assert.equal(dialPc.events.includes('createOffer'), false, 'createOffer must wait for syncSenders');

    dialPc.flushReplaceTracks();
    await new Promise((r) => setTimeout(r, 15));
    dialPc.flushReplaceTracks();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(dialPc.events.includes('createOffer'), true, 'createOffer runs after replaceTrack resolves');

    // Incoming offer must await syncSenders before createAnswer
    env.win.dispatch('easyplay:party-signal', {
      code: 'EF56',
      from: 'b-peer',
      data: { type: 'offer', sdp: 'v=0\r\nremote' }
    });
    await new Promise((r) => setTimeout(r, 15));
    const answerPc = MockRTCPeerConnection.instances[1];
    assert.ok(answerPc.pendingReplaceResolvers.length > 0, 'replaceTrack should be pending before createAnswer');
    assert.equal(answerPc.events.includes('createAnswer'), false, 'createAnswer must wait for syncSenders');

    answerPc.flushReplaceTracks();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(answerPc.events.includes('createAnswer'), true, 'createAnswer runs after replaceTrack resolves');

    // setCamera awaits replaceTrack before resolving & announcing media
    sent.length = 0;
    let camDone = false;
    const camPromise = call.setCamera(true).then(() => { camDone = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(camDone, false, 'setCamera must await replaceTrack');
    assert.equal(sent.some((m) => m.type === 'party:media'), false);
    for (const pc of MockRTCPeerConnection.instances) pc.flushReplaceTracks();
    await camPromise;
    assert.equal(camDone, true);
    assert.equal(sent.some((m) => m.type === 'party:media' && m.video === true), true);

    // flipCamera awaits replaceTrack
    let flipDone = false;
    const flipPromise = call.flipCamera().then(() => { flipDone = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(flipDone, false, 'flipCamera must await replaceTrack');
    for (const pc of MockRTCPeerConnection.instances) pc.flushReplaceTracks();
    await flipPromise;
    assert.equal(flipDone, true);

    // setScreen awaits replaceTrack
    let scrDone = false;
    const scrPromise = call.setScreen(true).then(() => { scrDone = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(scrDone, false, 'setScreen must await replaceTrack');
    for (const pc of MockRTCPeerConnection.instances) pc.flushReplaceTracks();
    await scrPromise;
    assert.equal(scrDone, true);
  } finally {
    MockRTCPeerConnection.deferReplaceTrack = false;
    for (const pc of MockRTCPeerConnection.instances) pc.flushReplaceTracks();
    call.stop();
    env.restore();
  }
});
