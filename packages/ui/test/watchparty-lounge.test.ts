import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EasyPlayNative } from '../src/api-types';
import { PartyMeshCall } from '../src/party-call';
import {
  BROKERS,
  MiniMqtt,
  RelayRoom,
  RoomCrypto,
  ed25519KeypairFromSeed,
  ed25519Sign,
  ed25519Verify,
  hasRelayRoom,
  isValidPartyUrl,
  mergePollVote,
  relayCreate,
  relayHandle,
  selectBrokerIndex,
  sha256Hex,
  sha256Js
} from '../src/party-relay';
import {
  extractLocalSeekTime,
  normalizePartyCode,
  sanitizePartyHeaders,
  unwrapShareablePartyUrl
} from '../src/player/party-utils';
import { createEngineController } from '../src/player/engines';
import { capAutoLevel, findCueBinary, pickBestLevelIdx } from '../src/player';
import {
  PARTY_CAM_SHAPES,
  clampOverlayWidth,
  computeContourBarLayout,
  computePinchWidth,
  computeStashTabTop,
  computeTileHeight,
  defaultWidthForShape,
  isValidPartyCamShape,
  resolveDragDropOutcome
} from '../src/components/party-call-geometry';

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
    await new Promise((r) => setTimeout(r, 230));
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

test('party-relay crypto: pure-JS SHA-256, AES-256-GCM cross-interop, and Ed25519 match node:crypto', async () => {
  const sample = 'easyplay-party-topic:AB12CD';
  const expectedTopicHash = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');

  // Verify pure-JS SHA-256 fallback without crypto.subtle
  const jsHashHex = Buffer.from(sha256Js(new TextEncoder().encode(sample))).toString('hex');
  assert.equal(jsHashHex, expectedTopicHash);

  const prevCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr) }
  });
  try {
    const noSubtleTopic = await sha256Hex(sample);
    assert.equal(noSubtleTopic, expectedTopicHash);
    assert.equal(noSubtleTopic.slice(0, 24), expectedTopicHash.slice(0, 24));
  } finally {
    if (prevCryptoDesc) Object.defineProperty(globalThis, 'crypto', prevCryptoDesc);
    else delete (globalThis as Record<string, unknown>).crypto;
  }

  // AES-256-GCM mutual compatibility between hardware WebCrypto and pure-JS TV fallback
  const jsCrypto = new RoomCrypto({ forceJs: true });
  const webCrypto = new RoomCrypto();
  await jsCrypto.init('AB12CD');
  await webCrypto.init('AB12CD');

  const sealedByJs = await jsCrypto.seal({ k: 'chat', text: 'hello tv' });
  assert.equal(sealedByJs[0], 1);
  assert.deepEqual(await webCrypto.open(sealedByJs), { k: 'chat', text: 'hello tv' });

  const sealedByWeb = await webCrypto.seal({ k: 'state', playing: true, time: 42 });
  assert.deepEqual(await jsCrypto.open(sealedByWeb), { k: 'state', playing: true, time: 42 });

  // Verify raw node:crypto decryption of pure-JS cipher frame
  const roomKey = crypto.createHash('sha256').update('easyplay-party-key:AB12CD', 'utf8').digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', roomKey, sealedByJs.subarray(1, 13));
  decipher.setAuthTag(sealedByJs.subarray(sealedByJs.length - 16));
  const decrypted = Buffer.concat([
    decipher.update(sealedByJs.subarray(13, sealedByJs.length - 16)),
    decipher.final()
  ]).toString('utf8');
  assert.deepEqual(JSON.parse(decrypted), { k: 'chat', text: 'hello tv' });

  // Reject unauthenticated plaintext byte-0 frames
  const spoofedPlain = Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ k: 'kick' }))]);
  assert.equal(await jsCrypto.open(spoofedPlain), null);
  assert.equal(await webCrypto.open(spoofedPlain), null);

  // Verify pure-JS Ed25519 sign/verify + cross-check with Node public key verification
  const seed = sha256Js(new TextEncoder().encode('easyplay-host-test-seed'));
  const { pub } = ed25519KeypairFromSeed(seed);
  const msg = new TextEncoder().encode('ep-host:meta:test');
  const sig = ed25519Sign(msg, seed, pub);
  assert.equal(ed25519Verify(msg, sig, pub), true);
  assert.equal(ed25519Verify(new TextEncoder().encode('tampered'), sig, pub), false);
  const spkiDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pub)]);
  const nodePub = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, msg, nodePub, sig), true);
});

test('party-relay: deterministic broker pinning stays fixed across reconnects', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevWsDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const prevCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  const idxWithSubtle = await selectBrokerIndex('PIN99X');
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr) }
  });
  const idxWithoutSubtle = await selectBrokerIndex('PIN99X');
  if (prevCryptoDesc) Object.defineProperty(globalThis, 'crypto', prevCryptoDesc);
  else delete (globalThis as Record<string, unknown>).crypto;

  assert.equal(idxWithSubtle, idxWithoutSubtle);
  assert.equal(idxWithSubtle >= 0 && idxWithSubtle < BROKERS.length, true);

  const dialedUrls: string[] = [];
  const sockets: Array<{ url: string; close: () => void; onclose?: () => void }> = [];
  class PinMockWs {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
      dialedUrls.push(url);
      sockets.push(this);
    }
    send(): void {}
    close(): void { this.readyState = 3; }
  }

  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: PinMockWs });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout: (fn: () => void) => setTimeout(fn, 10),
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true
    }
  });

  const mqtt = new MiniMqtt(idxWithSubtle);
  try {
    mqtt.connect();
    assert.equal(dialedUrls.length, 1);
    assert.equal(dialedUrls[0], BROKERS[idxWithSubtle]);
    sockets[0].onclose?.();
    await new Promise((r) => setTimeout(r, 25));
    sockets[1]?.onclose?.();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(dialedUrls.length >= 2, true);
    for (const url of dialedUrls) assert.equal(url, BROKERS[idxWithSubtle]);
  } finally {
    mqtt.close();
    if (prevWsDesc) Object.defineProperty(globalThis, 'WebSocket', prevWsDesc);
    else delete (globalThis as Record<string, unknown>).WebSocket;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('party-relay: host auth, URL validation, per-peer poll merge, refresh re-auth & kick close', async () => {
  assert.equal(isValidPartyUrl('https://cdn.example.com/v.m3u8'), true);
  assert.equal(isValidPartyUrl('http://192.168.1.50:8080/v.mp4'), true);
  assert.equal(isValidPartyUrl('/api/local/stream/42'), true);
  assert.equal(isValidPartyUrl('/api/proxy?url=https://x'), false);
  assert.equal(isValidPartyUrl('javascript:alert(1)'), false);
  assert.equal(isValidPartyUrl('file:///etc/passwd'), false);
  assert.equal(isValidPartyUrl('data:text/html,hi'), false);

  const poll0 = {
    id: 'p1',
    question: 'What next?',
    options: [
      { id: 'opt-1', text: 'Movie A', votes: ['peerA'] },
      { id: 'opt-2', text: 'Movie B', votes: [] }
    ],
    createdBy: 'Host',
    createdAt: Date.now()
  };
  const poll1 = mergePollVote(poll0, 'peerB', 'opt-2');
  const poll2 = mergePollVote(poll1, 'peerC', 'opt-1');
  assert.deepEqual(poll2?.options[0].votes, ['peerA', 'peerC']);
  assert.deepEqual(poll2?.options[1].votes, ['peerB']);

  // End-to-end host/guest broker simulation
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevWsDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const prevSessDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  const sessMap = new Map<string, string>();
  const mockSess = {
    getItem: (k: string) => sessMap.get(k) ?? null,
    setItem: (k: string, v: string) => { sessMap.set(k, v); },
    removeItem: (k: string) => { sessMap.delete(k); }
  };

  function encodeMqttStr(s: string): Buffer {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from([(b.length >> 8) & 255, b.length & 255]), b]);
  }
  function encodeVarLen(n: number): Buffer {
    const out: number[] = [];
    do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; out.push(d); } while (n > 0);
    return Buffer.from(out);
  }
  function makePubPkt(topic: string, payload: Buffer): ArrayBuffer {
    const body = Buffer.concat([encodeMqttStr(topic), payload]);
    const pkt = Buffer.concat([Buffer.from([0x30]), encodeVarLen(body.length), body]);
    return pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength);
  }

  const brokerSubs = new Map<BrokerMockWs, Set<string>>();
  const retained = new Map<string, Buffer>();
  class BrokerMockWs {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
      brokerSubs.set(this, new Set());
      setTimeout(() => { if (!this.closed) this.onopen?.(); }, 1);
    }
    send(raw: Uint8Array): void {
      const buf = Buffer.from(raw);
      const type = buf[0] >> 4;
      let mult = 1, len = 0, i = 1, byte = 0;
      do { byte = buf[i++]; len += (byte & 127) * mult; mult *= 128; } while (byte & 128);
      const body = buf.subarray(i, i + len);
      if (type === 1) {
        const connack = Buffer.from([0x20, 0x02, 0x00, 0x00]);
        this.onmessage?.({ data: connack.buffer.slice(connack.byteOffset, connack.byteOffset + connack.byteLength) });
      } else if (type === 8) {
        const tl = (body[2] << 8) | body[3];
        const topic = body.subarray(4, 4 + tl).toString('utf8');
        brokerSubs.get(this)?.add(topic);
        const ret = retained.get(topic);
        if (ret && ret.length) this.onmessage?.({ data: makePubPkt(topic, ret) });
      } else if (type === 3) {
        const retain = (buf[0] & 1) === 1;
        const tl = (body[0] << 8) | body[1];
        const topic = body.subarray(2, 2 + tl).toString('utf8');
        const payload = Buffer.from(body.subarray(2 + tl));
        if (retain) retained.set(topic, payload);
        for (const [peerWs, subs] of brokerSubs) {
          if (peerWs !== this && !peerWs.closed && subs.has(topic) && payload.length) {
            peerWs.onmessage?.({ data: makePubPkt(topic, payload) });
          }
        }
      }
    }
    close(): void {
      this.closed = true;
      this.readyState = 3;
    }
  }

  const emittedEvents: Array<{ type: string; detail: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: mockSess });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: BrokerMockWs });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (ev: { type: string; detail?: Record<string, unknown> }) => {
        emittedEvents.push({ type: ev.type, detail: (ev.detail ?? {}) as Record<string, unknown> });
        return true;
      }
    }
  });
  if (typeof (globalThis as { CustomEvent?: unknown }).CustomEvent !== 'function') {
    (globalThis as { CustomEvent: unknown }).CustomEvent = class MockCustomEvent {
      constructor(readonly type: string, init?: { detail?: unknown }) {
        (this as unknown as { detail: unknown }).detail = init?.detail;
      }
    };
  }

  let createdCode = '';
  let guestRoom: RelayRoom | null = null;
  let refreshedHost: RelayRoom | null = null;
  try {
    const created = await relayCreate({ title: 'Cinema Stream', url: 'https://cdn.example/main.m3u8' });
    createdCode = created.code;
    assert.equal(mockSess.getItem(`easyplay.partyHost.${createdCode}`), created.hostToken);
    await new Promise((r) => setTimeout(r, 25));

    // Guest room subscribes to same broker
    guestRoom = new RelayRoom(createdCode);
    await new Promise((r) => setTimeout(r, 25));
    await guestRoom.join('Mallory');
    assert.equal(guestRoom.meta?.title, 'Cinema Stream');

    // Forged unsigned / invalid media-change & kick from guest over encrypted broker must be ignored!
    const topicPrefix = `easyplay/p/${(await sha256Hex(`easyplay-party-topic:${createdCode}`)).slice(0, 24)}`;
    const guestBox = new RoomCrypto();
    await guestBox.init(createdCode);
    const createdSockets = [...brokerSubs.keys()];
    const hostWs = createdSockets[0];
    const forgedMedia = await guestBox.seal({
      k: 'media-change',
      from: guestRoom.peerId,
      title: 'Evil',
      url: '/api/proxy?url=http://169.254.169.254',
      type: 'hls',
      queue: [],
      state: { playing: true, time: 0, rate: 1, updatedAt: Date.now() },
      host: false
    });
    hostWs.onmessage?.({ data: makePubPkt(`${topicPrefix}/all`, Buffer.from(forgedMedia)) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(emittedEvents.some((e) => e.type === 'easyplay:party-media-change'), false);

    // Refreshed host restores auth strictly via persisted sessionStorage + retained meta.hostPub
    refreshedHost = new RelayRoom(createdCode);
    refreshedHost.setPendingHostToken(mockSess.getItem(`easyplay.partyHost.${createdCode}`) || '');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(refreshedHost.isHost(), true);
    await refreshedHost.join('Host');

    const forgedKickOnHost = await guestBox.seal({ k: 'kick', peerId: refreshedHost.peerId });
    createdSockets[createdSockets.length - 1].onmessage?.({
      data: makePubPkt(`${topicPrefix}/to/${refreshedHost.peerId}`, Buffer.from(forgedKickOnHost))
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(emittedEvents.some((e) => e.type === 'easyplay:party-kicked'), false);

    // Per-peer poll merge over MQTT: concurrent pollVotes merge cleanly without overwriting
    await guestRoom.pollCreate({ question: 'Snack?', options: ['Popcorn', 'Nachos'] });
    await new Promise((r) => setTimeout(r, 20));
    const pollId = guestRoom.poll?.id || '';
    assert.equal(Boolean(pollId), true);
    await Promise.all([
      guestRoom.pollVote({ pollId, optionId: 'opt-1' }),
      refreshedHost.pollVote({ pollId, optionId: 'opt-2' })
    ]);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(refreshedHost.poll?.options[0].votes.includes(guestRoom.peerId), true);
    assert.deepEqual(refreshedHost.poll?.options[1].votes.includes(refreshedHost.peerId), true);
    assert.deepEqual(guestRoom.poll?.options[0].votes.includes(guestRoom.peerId), true);
    assert.deepEqual(guestRoom.poll?.options[1].votes.includes(refreshedHost.peerId), true);

    // Real host kicks guest via MQTT: verify guest receives party-kicked & RelayRoom closes cleanly
    await refreshedHost.kick(guestRoom.peerId);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(emittedEvents.some((e) => e.type === 'easyplay:party-kicked'), true);
    const guestWs = createdSockets[1];
    assert.equal(guestWs.closed, true);
    assert.equal(hasRelayRoom(createdCode), true);
    relayHandle({ type: 'party:leave', code: createdCode });
    assert.equal(hasRelayRoom(createdCode), false);
  } finally {
    await guestRoom?.leave().catch(() => undefined);
    await refreshedHost?.leave().catch(() => undefined);
    if (createdCode) relayHandle({ type: 'party:leave', code: createdCode });
    if (prevSessDesc) Object.defineProperty(globalThis, 'sessionStorage', prevSessDesc);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
    if (prevWsDesc) Object.defineProperty(globalThis, 'WebSocket', prevWsDesc);
    else delete (globalThis as Record<string, unknown>).WebSocket;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('engines onStallWatch: uses Range bytes=0-0, cancels body, and aborts via AbortController', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  const scheduled: Array<{ id: number; fn: () => void }> = [];
  let nextId = 1;
  let canceledCount = 0;
  const seenSignals: AbortSignal[] = [];
  const seenRanges: string[] = [];

  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'https:', origin: 'https://easyplay.test', href: 'https://easyplay.test/' }
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout: (fn: () => void) => { const id = nextId++; scheduled.push({ id, fn }); return id; },
      clearTimeout: (id?: number) => {
        const idx = scheduled.findIndex((t) => t.id === id);
        if (idx >= 0) scheduled.splice(idx, 1);
      },
      setInterval: () => 0,
      clearInterval: () => {}
    }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (_url: string, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenRanges.push(hdrs.Range || '');
      if (init?.signal) seenSignals.push(init.signal);
      if (seenSignals.length === 1) {
        return { body: { cancel: () => { canceledCount += 1; return Promise.resolve(); } } } as unknown as Response;
      }
      return new Promise<Response>(() => { /* leaves prewarm pending to verify abort */ });
    }
  });

  const controller = createEngineController({
    video: { paused: false, duration: 100, currentTime: 10, readyState: 2 } as HTMLVideoElement,
    url: 'https://cdn.example/primary.m3u8',
    req: {
      url: 'https://cdn.example/primary.m3u8',
      title: 'Test',
      backups: [{ url: 'https://cdn.example/backup.m3u8', type: 'hls', host: 'cdn.example' }]
    },
    live: false,
    proxied: false,
    isCancelled: () => false,
    isNativeActive: () => false,
    hlsRef: { current: null },
    dashRef: { current: null },
    mpegtsRef: { current: null },
    startedRef: { current: true },
    hlsNetRetriesRef: { current: 0 },
    mediaErrRef: { current: { count: 0, lastAt: 0 } },
    midNetErrRef: { current: { count: 0, lastAt: 0 } },
    proxyResumeSecRef: { current: 0 },
    initialResumeRef: { current: 0 },
    directProxyRetriedRef: { current: false },
    netBytesRef: { current: 0 },
    prefAudioLangRef: { current: '' },
    errorRef: { current: null },
    setLevels: () => {},
    setLevelIdx: () => {},
    setAudioTracks: () => {},
    setAudioIdx: () => {},
    setTrackTick: () => {},
    setError: () => {},
    tryStartPlay: () => {},
    tryDirectProxyFallback: () => false,
    tryBackupMirror: () => false,
    tryAutoReRace: () => false,
    handleFatalPlaybackError: async () => {},
    maxQualityCap: () => 0,
    capAutoLevel: () => {},
    pickBestLevelIdx: () => 0,
    matchesAudioPref: () => false,
    lsGet: () => null
  });

  try {
    controller.onStallWatch();
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(seenRanges, ['bytes=0-0']);
    assert.equal(canceledCount, 1);

    controller.onStallWatch();
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seenSignals.length, 2);
    assert.equal(seenSignals[1].aborted, false);
    controller.clearStallWatch();
    assert.equal(seenSignals[1].aborted, true);
  } finally {
    controller.destroyAll();
    if (prevFetchDesc) Object.defineProperty(globalThis, 'fetch', prevFetchDesc);
    else delete (globalThis as Record<string, unknown>).fetch;
    if (prevLocDesc) Object.defineProperty(globalThis, 'location', prevLocDesc);
    else delete (globalThis as Record<string, unknown>).location;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('player helpers: pickBestLevelIdx lowest-level fallback and overlapping findCueBinary join', () => {
  const highLevels = [
    { height: 1080, bitrate: 6_000_000 },
    { height: 720, bitrate: 2_500_000 }
  ] as unknown as Parameters<typeof pickBestLevelIdx>[0];
  assert.equal(pickBestLevelIdx(highLevels, 480), 1);

  const tiedHeight = [
    { height: 720, bitrate: 4_000_000 },
    { height: 720, bitrate: 1_500_000 }
  ] as unknown as Parameters<typeof pickBestLevelIdx>[0];
  assert.equal(pickBestLevelIdx(tiedHeight, 480), 1);

  const hlsMock = { autoLevelCapping: -1 } as unknown as Parameters<typeof capAutoLevel>[0];
  capAutoLevel(hlsMock, highLevels, 480);
  assert.equal(hlsMock.autoLevelCapping, 1);

  const cues = Array.from({ length: 20 }, (_, i) => {
    if (i === 6) return { start: 12, end: 14, text: 'Speaker A: Hi' };
    if (i === 7) return { start: 12.2, end: 14.2, text: 'Speaker B: Hello' };
    const start = i < 6 ? i * 2 : i * 2 + 1;
    return { start, end: start + 1.5, text: `Line ${i}` };
  });
  assert.equal(findCueBinary(cues, 12.5), 'Speaker A: Hi\nSpeaker B: Hello');
});

test('PartyMeshCall: stopped check after getUserMedia and flipCamera acquires new camera before stopping old', async () => {
  const env = installPartyCallEnv();
  const call = new PartyMeshCall('GH78', { send: () => {}, name: 'CamHost' });
  try {
    // Leaked track from stopped async acquire is stopped immediately
    let releaseCam!: () => void;
    env.setBeforeMediaResolve(() => {
      releaseCam = () => call.stop();
    });
    const camReq = call.setCamera(true).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    releaseCam?.();
    await camReq;
    assert.equal(call.videoOn, false);
  } finally {
    call.stop();
    env.restore();
  }

  // Flip camera acquires next track before stopping previous one
  const env2 = installPartyCallEnv();
  const call2 = new PartyMeshCall('IJ90', { send: () => {}, name: 'FlipHost' });
  const events: string[] = [];
  const nav = navigator as unknown as {
    mediaDevices: { getUserMedia: (c: Record<string, unknown>) => Promise<MockMediaStream> };
  };
  const origGum = nav.mediaDevices.getUserMedia;
  let camSeq = 0;
  nav.mediaDevices.getUserMedia = async () => {
    camSeq += 1;
    events.push(`acquire-${camSeq}`);
    const t = makeTrack(`cam-${camSeq}`, 'video');
    const baseStop = t.stop;
    t.stop = () => {
      events.push(`stop-${t.id}`);
      baseStop();
    };
    return new MockMediaStream([t]);
  };
  try {
    await call2.setCamera(true);
    await call2.flipCamera();
    const acq2Idx = events.indexOf('acquire-2');
    const stop1Idx = events.indexOf('stop-cam-1');
    assert.equal(acq2Idx >= 0 && stop1Idx > acq2Idx, true, 'acquire-2 must run before stop-cam-1');
  } finally {
    nav.mediaDevices.getUserMedia = origGum;
    call2.stop();
    env2.restore();
  }
});

test('Watch Party overlay geometry: 6 shapes, pinch resize, magnetic snap/stash, and contour-wrapping track layouts', () => {
  assert.deepEqual(
    PARTY_CAM_SHAPES.map((s) => s.id),
    ['circle', 'squircle', 'box', 'portrait', 'pill', 'hex']
  );
  assert.equal(isValidPartyCamShape('hex'), true);
  assert.equal(isValidPartyCamShape('squircle'), true);
  assert.equal(isValidPartyCamShape('triangle'), false);

  const clamped = clampOverlayWidth('circle', 999, 1280, 720);
  assert.equal(clamped, 280);
  assert.equal(clampOverlayWidth('circle', 12, 1280, 720), 76);
  assert.equal(computePinchWidth(120, 100, 150, 'circle', 1280, 720), 180);
  assert.equal(computePinchWidth(120, 4, 150, 'circle', 1280, 720), 120, 'Tiny initial finger distance must not jump size');

  // Mid-screen drag -> free placement; near edge -> magnetic snap; past edge or fast flick -> side-edge stash tab
  const free = resolveDragDropOutcome({ rawLeft: 260, rawTop: 180, elWidth: 124, elHeight: 124, viewportW: 1280, viewportH: 720 });
  assert.equal(free.kind, 'free');
  assert.deepEqual({ left: free.left, top: free.top }, { left: 260, top: 180 });

  const snapped = resolveDragDropOutcome({ rawLeft: 18, rawTop: 180, elWidth: 124, elHeight: 124, viewportW: 1280, viewportH: 720 });
  assert.equal(snapped.kind, 'snap');
  assert.equal(snapped.edge, 'left');
  assert.equal(snapped.left, 8);

  const stashedLeft = resolveDragDropOutcome({ rawLeft: -36, rawTop: 220, elWidth: 124, elHeight: 124, viewportW: 1280, viewportH: 720 });
  assert.equal(stashedLeft.kind, 'stash');
  assert.equal(stashedLeft.stashSide, 'left');

  const stashedRightFlick = resolveDragDropOutcome({
    rawLeft: 1152,
    rawTop: 320,
    elWidth: 124,
    elHeight: 124,
    viewportW: 1280,
    viewportH: 720,
    velocityX: 0.72
  });
  assert.equal(stashedRightFlick.kind, 'stash');
  assert.equal(stashedRightFlick.stashSide, 'right');

  // Stash tab on right edge avoids colliding with the right-center Watch Party edge pill
  const nudgedTop = computeStashTabTop(360, 720, 'right', true);
  assert.ok(nudgedTop < Math.round(720 * 0.36) || nudgedTop > Math.round(720 * 0.64), `Expected collision avoidance, got top=${nudgedTop}`);

  // All 6 shapes x top/bottom generate symmetric non-overlapping contour bar coordinates & valid SVG track path
  for (const s of PARTY_CAM_SHAPES) {
    const w = defaultWidthForShape(s.id, 1280);
    const h = computeTileHeight(s.id, w);
    for (const placement of ['top', 'bottom'] as const) {
      const layout = computeContourBarLayout(s.id, w, h, 5, placement);
      assert.equal(layout.points.length, 5, `${s.id}/${placement} must return 5 button coords`);
      assert.match(layout.trackPath, /^M\s/, `${s.id}/${placement} must emit valid SVG track path`);
      for (let i = 1; i < layout.points.length; i++) {
        const a = layout.points[i - 1];
        const b = layout.points[i];
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        assert.ok(dist >= 30, `${s.id}/${placement} adjacent contour buttons too close (${dist.toFixed(1)}px)`);
      }
    }
  }
  const circleTop = computeContourBarLayout('circle', 124, 124, 5, 'top');
  const radii = circleTop.points.map((pt) => Math.hypot(pt.x - 62, pt.y - 62));
  assert.ok(Math.max(...radii) - Math.min(...radii) < 0.5, 'circle contour buttons must sit on a concentric arc');
  const hexTop = computeContourBarLayout('hex', 132, 137, 5, 'top');
  assert.ok(hexTop.points[2].y < hexTop.points[0].y && hexTop.points[2].y < hexTop.points[4].y, 'hex contour bar must peak over apex');
});

test('Watch Party overlay & drawer enforce SVG chrome, 6-shape picker, directional handles, and remove size presets', () => {
  const playerCss = readFileSync(resolve(uiRoot, 'src/styles/player.css'), 'utf8');
  const mobileCss = readFileSync(resolve(uiRoot, 'src/styles/mobile.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');
  const callTsx = readFileSync(resolve(uiRoot, 'src/components/PartyCall.tsx'), 'utf8');
  const overlaysTsx = readFileSync(resolve(uiRoot, 'src/components/PlayerOverlays.tsx'), 'utf8');
  const controlsTsx = readFileSync(resolve(uiRoot, 'src/player/controls.tsx'), 'utf8');
  const menusTsx = readFileSync(resolve(uiRoot, 'src/player/menus.tsx'), 'utf8');
  const tvCommon = readFileSync(resolve(uiRoot, '../../scripts/tv-common.mjs'), 'utf8');

  // Legacy discrete SM/MD/LG and S/M/L size presets are removed everywhere
  for (const [name, content] of [
    ['PartyCall.tsx', callTsx],
    ['player.css', playerCss],
    ['mobile.css', mobileCss],
    ['tv.css', tvCss]
  ]) {
    assert.equal(/p-call-size-grp|p-call-size-btn|\bsz-(?:sm|md|lg)\b/.test(content), false, `${name} must not keep legacy SM/MD/LG size classes`);
  }

  // All 6 shapes, contour track, pinch resize, stash tab & directional handles wired
  for (const cls of ['is-circle', 'is-squircle', 'is-box', 'is-portrait', 'is-pill', 'is-hex']) {
    assert.ok(playerCss.includes(`.p-call-tile.${cls}`), `player.css missing .p-call-tile.${cls}`);
  }
  assert.match(playerCss, /\.p-party-close-handle\b/);
  assert.match(playerCss, /\.p-party-edge-chevron\b/);
  assert.match(playerCss, /\.p-call-shape-picker\b/);
  assert.match(playerCss, /\.p-call-stash-tab\b/);
  assert.match(playerCss, /\.p-call-wrap-track\b/);
  assert.match(playerCss, /\.p-call-pinch-badge\b/);
  assert.match(playerCss, /\.p-call-hex-frame\b/);
  assert.match(overlaysTsx, /p-party-close-handle/);
  assert.match(overlaysTsx, /p-party-edge-chevron/);
  assert.match(overlaysTsx, /PartyReactionGlyph/);
  assert.match(callTsx, /p-call-shape-picker/);
  assert.match(callTsx, /p-call-stash-tab/);
  assert.match(callTsx, /computeContourBarLayout/);
  assert.match(tvCommon, /sizePx:\s*124/);

  // Zero cheap OS emojis in Watch Party chrome across components & player party pill/menu
  const forbiddenUiEmojis = /[🍿📋📊🫧📌🛋🚗⚡🔗📱🔒🔓👑]/u;
  for (const [name, content] of [
    ['PartyCall.tsx', callTsx],
    ['PlayerOverlays.tsx', overlaysTsx]
  ]) {
    assert.equal(forbiddenUiEmojis.test(content), false, `${name} must use SVG icons instead of raw UI emojis`);
  }
  assert.equal(/🍿/u.test(controlsTsx), false, 'player/controls.tsx must not use popcorn emoji in Watch Party badge');
  assert.equal(/🍿/u.test(menusTsx), false, 'player/menus.tsx must not use popcorn emoji in Watch Party menu');
});

test('party-utils: unwrap proxy/local URLs, sanitize headers, normalize codes & parse seek payloads', () => {
  assert.equal(normalizePartyCode(' ab-w6 xn! '), 'ABW6XN');
  assert.equal(normalizePartyCode('1234567890abcdef'), '1234567890AB');

  assert.equal(extractLocalSeekTime(42.5), 42.5);
  assert.equal(extractLocalSeekTime({ time: 18.25 }), 18.25);
  assert.equal(extractLocalSeekTime({ time: -5 }), null);
  assert.equal(extractLocalSeekTime({ foo: 'bar' }), null);
  assert.equal(extractLocalSeekTime(null), null);

  const safeHdrs = sanitizePartyHeaders({
    Referer: 'https://ref.example/',
    Cookie: 'sid=secret',
    Authorization: 'Bearer secret',
    'User-Agent': 'EasyPlay/1.0',
    'X-Bad': 'a\r\nb'
  });
  assert.deepEqual(safeHdrs, { referer: 'https://ref.example/', 'user-agent': 'EasyPlay/1.0' });

  const unwrapped = unwrapShareablePartyUrl(
    'http://127.0.0.1:8085/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8&ref=https%3A%2F%2Forig.example%2F&ua=CustomUA&ck=secretCookie&pin=1234'
  );
  assert.equal(unwrapped.ok, true);
  if (unwrapped.ok) {
    assert.equal(unwrapped.localOnly, false);
    assert.equal(unwrapped.url, 'https://cdn.example.com/master.m3u8');
    assert.deepEqual(unwrapped.headers, { referer: 'https://orig.example/', 'user-agent': 'CustomUA' });
  }

  const localStream = unwrapShareablePartyUrl('http://127.0.0.1:8085/api/local/stream/deadbeef?pin=1234');
  assert.equal(localStream.ok, true);
  if (localStream.ok) {
    assert.equal(localStream.localOnly, true);
    assert.equal(localStream.url, '/api/local/stream/deadbeef');
  }

  assert.equal(unwrapShareablePartyUrl('/api/downloads/abc').ok, false);
  assert.equal(unwrapShareablePartyUrl('http://127.0.0.1:9000/secret.mp4').ok, false);
  assert.equal(unwrapShareablePartyUrl('blob:https://example.com/123').ok, false);
  assert.equal(unwrapShareablePartyUrl('javascript:alert(1)').ok, false);
});

test('party-relay: active meta-req/meta-res discovery (no retain), signed host queue, party:end & cleanup', async () => {
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevWsDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const prevSessDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  const sessMap = new Map<string, string>();
  const mockSess = {
    getItem: (k: string) => sessMap.get(k) ?? null,
    setItem: (k: string, v: string) => { sessMap.set(k, v); },
    removeItem: (k: string) => { sessMap.delete(k); }
  };

  function encodeMqttStr(s: string): Buffer {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from([(b.length >> 8) & 255, b.length & 255]), b]);
  }
  function encodeVarLen(n: number): Buffer {
    const out: number[] = [];
    do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; out.push(d); } while (n > 0);
    return Buffer.from(out);
  }
  function makePubPkt(topic: string, payload: Buffer, retain = false): ArrayBuffer {
    const body = Buffer.concat([encodeMqttStr(topic), payload]);
    const pkt = Buffer.concat([Buffer.from([0x30 | (retain ? 1 : 0)]), encodeVarLen(body.length), body]);
    return pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength);
  }

  // Simulate EMQX-like broker that drops retained messages on subscribe!
  const brokerSubs = new Map<NoRetainWs, Set<string>>();
  const clearedRetained: string[] = [];
  class NoRetainWs {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
      brokerSubs.set(this, new Set());
      setTimeout(() => { if (!this.closed) this.onopen?.(); }, 1);
    }
    send(raw: Uint8Array): void {
      const buf = Buffer.from(raw);
      const type = buf[0] >> 4;
      let mult = 1, len = 0, i = 1, byte = 0;
      do { byte = buf[i++]; len += (byte & 127) * mult; mult *= 128; } while (byte & 128);
      const body = buf.subarray(i, i + len);
      if (type === 1) {
        const connack = Buffer.from([0x20, 0x02, 0x00, 0x00]);
        this.onmessage?.({ data: connack.buffer.slice(connack.byteOffset, connack.byteOffset + connack.byteLength) });
      } else if (type === 8) {
        const tl = (body[2] << 8) | body[3];
        brokerSubs.get(this)?.add(body.subarray(4, 4 + tl).toString('utf8'));
      } else if (type === 3) {
        const retain = (buf[0] & 1) === 1;
        const tl = (body[0] << 8) | body[1];
        const topic = body.subarray(2, 2 + tl).toString('utf8');
        const payload = Buffer.from(body.subarray(2 + tl));
        if (retain && payload.length === 0) clearedRetained.push(topic);
        if (!payload.length) return;
        for (const [peerWs, subs] of brokerSubs) {
          if (peerWs !== this && !peerWs.closed && subs.has(topic)) {
            peerWs.onmessage?.({ data: makePubPkt(topic, payload, false) });
          }
        }
      }
    }
    close(): void { this.closed = true; this.readyState = 3; }
  }

  const emittedEvents: Array<{ type: string; detail: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: mockSess });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: NoRetainWs });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (ev: { type: string; detail?: Record<string, unknown> }) => {
        emittedEvents.push({ type: ev.type, detail: (ev.detail ?? {}) as Record<string, unknown> });
        return true;
      }
    }
  });
  if (typeof (globalThis as { CustomEvent?: unknown }).CustomEvent !== 'function') {
    (globalThis as { CustomEvent: unknown }).CustomEvent = class MockCustomEvent {
      constructor(readonly type: string, init?: { detail?: unknown }) {
        (this as unknown as { detail: unknown }).detail = init?.detail;
      }
    };
  }

  const waitUntil = async (pred: () => boolean, timeoutMs = 2000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 15));
    }
    return pred();
  };

  let createdCode = '';
  let qCreatedCode = '';
  let guestRoom: RelayRoom | null = null;
  let qGuest: RelayRoom | null = null;
  try {
    // Only live brokers remain (dead test.mosquitto.org removed)
    assert.equal(BROKERS.includes('wss://test.mosquitto.org:8081'), false);
    assert.ok(BROKERS.includes('wss://broker.hivemq.com:8884/mqtt'));
    assert.ok(BROKERS.includes('wss://broker.emqx.io:8084/mqtt'));

    const created = await relayCreate({
      title: 'Cross-Platform Feature',
      url: 'https://cdn.example/cross.m3u8',
      allowGuestControl: false,
      media: { imdb: 'tt1234567', season: 1, episode: 2, name: 'Cross-Platform Feature' }
    });
    createdCode = created.code;
    await new Promise((r) => setTimeout(r, 25));

    // Independent guest discovers room & media metadata via active meta-req/meta-res (no retained messages!)
    guestRoom = new RelayRoom(createdCode);
    const guestMeta = await guestRoom.waitMeta(2000);
    assert.equal(guestMeta?.code, createdCode);
    assert.equal(guestMeta?.title, 'Cross-Platform Feature');
    assert.equal(guestMeta?.media?.imdb, 'tt1234567');
    await guestRoom.join('GuestPhone');
    await new Promise((r) => setTimeout(r, 25));
    relayHandle({ type: 'party:end', code: createdCode, hostToken: created.hostToken });
    const endedSeen = await waitUntil(
      () => emittedEvents.some((e) => e.type === 'easyplay:party-ended' && e.detail.code === createdCode),
      2000
    );
    assert.equal(endedSeen, true);
    assert.equal(hasRelayRoom(createdCode), false);
    assert.ok(clearedRetained.some((t) => t.endsWith('/meta')));
    assert.ok(clearedRetained.some((t) => t.endsWith('/hist')));

    // Verify signed host queue frame works even when allowGuestControl is false
    const qCreated = await relayCreate({ title: 'Queue Host', url: 'https://cdn.example/q.m3u8', allowGuestControl: false });
    qCreatedCode = qCreated.code;
    relayHandle({ type: 'party:join', code: qCreated.code, name: 'Host', hostToken: qCreated.hostToken });
    qGuest = new RelayRoom(qCreated.code);
    assert.equal((await qGuest.waitMeta(2000))?.code, qCreated.code);
    await qGuest.join('QueueGuest');
    await new Promise((r) => setTimeout(r, 25));
    relayHandle({
      type: 'party:queue-add',
      code: qCreated.code,
      hostToken: qCreated.hostToken,
      title: 'Next Feature',
      url: 'https://cdn.example/next.m3u8',
      streamType: 'hls'
    });
    const queueSynced = await waitUntil(() => qGuest?.meta?.queue?.length === 1, 2000);
    assert.equal(queueSynced, true);
    assert.equal(qGuest.meta?.queue?.length, 1);
    assert.equal(qGuest.meta?.queue?.[0].title, 'Next Feature');
    await qGuest.leave();
    qGuest = null;
    relayHandle({ type: 'party:leave', code: qCreated.code });
    qCreatedCode = '';
  } finally {
    await guestRoom?.leave().catch(() => undefined);
    await qGuest?.leave().catch(() => undefined);
    if (createdCode) relayHandle({ type: 'party:leave', code: createdCode });
    if (qCreatedCode) relayHandle({ type: 'party:leave', code: qCreatedCode });
    if (prevSessDesc) Object.defineProperty(globalThis, 'sessionStorage', prevSessDesc);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
    if (prevWsDesc) Object.defineProperty(globalThis, 'WebSocket', prevWsDesc);
    else delete (globalThis as Record<string, unknown>).WebSocket;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test('Watch Party overlap & Leave/End contracts across CSS, UI, and App shell', () => {
  const playerCss = readFileSync(resolve(uiRoot, 'src/styles/player.css'), 'utf8');
  const mobileCss = readFileSync(resolve(uiRoot, 'src/styles/mobile.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');
  const overlaysTsx = readFileSync(resolve(uiRoot, 'src/components/PlayerOverlays.tsx'), 'utf8');
  const controlsTsx = readFileSync(resolve(uiRoot, 'src/player/controls.tsx'), 'utf8');
  const menusTsx = readFileSync(resolve(uiRoot, 'src/player/menus.tsx'), 'utf8');
  const appTsx = readFileSync(resolve(uiRoot, 'src/App.tsx'), 'utf8');

  // Top-bar overflow & overlap prevention
  assert.equal(/max-width:\s*min\(56vw,\s*240px\)/.test(mobileCss), false, 'mobile .p-spec-pill must not use 56vw');
  assert.equal(/max-width:\s*min\(46vw,\s*310px\)/.test(playerCss), false, 'desktop .p-spec-pill must not use 46vw');
  assert.match(playerCss, /\.p-title\s*\{[^}]*overflow:\s*hidden;/);
  assert.match(playerCss, /\.p-top-pills\b/);
  assert.match(playerCss, /\.p-party-pill-group\b/);
  assert.match(playerCss, /\.p-party-pill-leave\b/);
  assert.match(playerCss, /\.p-party-leave-btn\b/);
  assert.match(playerCss, /\.player\.p-hud-open\s+\.p-party-edge-pill:not\(\.has-unread\)/);
  assert.match(mobileCss, /\.p-top\s*\{[\s\S]*grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto;/);
  assert.match(mobileCss, /\.p-top\s+\.p-top-pills\s*\{[\s\S]*grid-column:\s*1 \/ -1;/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-top-pills/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-party-pill-group/);

  // Explicit Leave / End UI & clean teardown wired everywhere
  assert.match(overlaysTsx, /p-party-leave-btn/);
  assert.match(overlaysTsx, /party:end/);
  assert.match(overlaysTsx, /easyplay:party-ended/);
  assert.match(overlaysTsx, /easyplay:party-request-leave/);
  assert.match(overlaysTsx, /extractLocalSeekTime/);
  assert.match(controlsTsx, /p-party-pill-leave/);
  assert.match(controlsTsx, /p-top-pills/);
  assert.match(menusTsx, /End Watch Party/);
  assert.match(menusTsx, /Leave Watch Party/);
  assert.match(appTsx, /PartyJoinScreen/);
  assert.match(appTsx, /'party:ended':\s*'easyplay:party-ended'/);

  // Strict Chrome 53 TV CSS checks remain intact
  for (const [name, css] of [['player.css', playerCss], ['mobile.css', mobileCss], ['tv.css', tvCss]]) {
    assert.equal(/(^|[;\s{])inset\s*:/.test(css), false, `${name} must not use inset: shorthand`);
    assert.equal(/#[0-9a-fA-F]{8}\b/.test(css), false, `${name} must not use 8-digit hex`);
    assert.equal(hasGroupedPseudoSelector(css, ':focus-visible'), false, `${name} must not group :focus-visible`);
  }
});
