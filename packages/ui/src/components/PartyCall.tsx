/**
 * easyPLAY Watch Party call UI: mic / camera toggles, voice-reactive floating
 * camera overlay (6 shapes, contour-wrapping toolbar, two-finger pinch resize,
 * free drag + magnetic edge snap + side-edge stash tab) and docked lounge grid.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from '../store';
import type { CallPeer, PartyMeshCall } from '../party-call';
import { sendToServer } from '../api';
import { loadPartyEngine } from '../tv-vendor';
import {
  IconCamera, IconCameraFlip, IconCameraOff, IconChevronLeft, IconChevronRight,
  IconExpand, IconFloatWindow, IconMic, IconMicOff, IconMinimize, IconPeople,
  IconPinDock, IconScreenShare, IconVolume, IconVolumeMute, IconWatchParty,
  PartyShapeIcon
} from '../icons';
import {
  PARTY_CAM_SHAPES,
  clampOverlayWidth,
  computeContourBarLayout,
  computePinchWidth,
  computeStashTabTop,
  computeTileHeight,
  defaultWidthForShape,
  getShapeSpec,
  isValidPartyCamShape,
  resolveDragDropOutcome,
  type PartyCamShape
} from './party-call-geometry';

export { PARTY_CAM_SHAPES, type PartyCamShape };

const PARTY_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

export type PartyCamMode = 'float' | 'dock';
export type PartyCamCorner = 'tl' | 'tr' | 'bl' | 'br';

export interface PartyCamPrefs {
  shape: PartyCamShape;
  sizePx: number;
  mode: PartyCamMode;
  corner: PartyCamCorner;
}

const PREF_SHAPE_KEY = 'easyplay.partyCamShape';
const PREF_SIZE_PX_KEY = 'easyplay.partyCamSizePx';
const LEGACY_SIZE_KEY = 'easyplay.partyCamSize';
const PREF_MODE_KEY = 'easyplay.partyCamMode';
const PREF_CORNER_KEY = 'easyplay.partyCamCorner';
const PREF_EVENT = 'easyplay:party-cam-prefs';

const CORNER_ORDER: ReadonlyArray<PartyCamCorner> = ['tl', 'tr', 'br', 'bl'];

function readPref<T extends string>(key: string, allowed: ReadonlyArray<T>, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    return raw && (allowed as ReadonlyArray<string>).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function readShapePref(): PartyCamShape {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(PREF_SHAPE_KEY);
      if (isValidPartyCamShape(raw)) return raw;
    }
  } catch { /* private mode */ }
  return 'circle';
}

function readSizePxPref(shape: PartyCamShape): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(PREF_SIZE_PX_KEY);
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
          return clampOverlayWidth(shape, parsed, vw, vh);
        }
      }
      const legacy = localStorage.getItem(LEGACY_SIZE_KEY);
      const base = defaultWidthForShape(shape, vw);
      if (legacy === 'sm') return clampOverlayWidth(shape, Math.round(base * 0.82), vw, vh);
      if (legacy === 'lg') return clampOverlayWidth(shape, Math.round(base * 1.26), vw, vh);
    }
  } catch { /* private mode */ }
  return defaultWidthForShape(shape, vw);
}

export function readPartyCamPrefs(): PartyCamPrefs {
  const shape = readShapePref();
  return {
    shape,
    sizePx: readSizePxPref(shape),
    mode: readPref(PREF_MODE_KEY, ['float', 'dock'], 'float'),
    corner: readPref(PREF_CORNER_KEY, CORNER_ORDER, 'tl')
  };
}

export function writePartyCamPrefs(patch: Partial<PartyCamPrefs>): PartyCamPrefs {
  try {
    if (typeof localStorage !== 'undefined') {
      if (patch.shape && isValidPartyCamShape(patch.shape)) {
        localStorage.setItem(PREF_SHAPE_KEY, patch.shape);
      }
      if (typeof patch.sizePx === 'number' && Number.isFinite(patch.sizePx) && patch.sizePx > 0) {
        const activeShape = patch.shape && isValidPartyCamShape(patch.shape) ? patch.shape : readShapePref();
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
        localStorage.setItem(PREF_SIZE_PX_KEY, String(clampOverlayWidth(activeShape, patch.sizePx, vw, vh)));
      }
      if (patch.mode) localStorage.setItem(PREF_MODE_KEY, patch.mode);
      if (patch.corner) localStorage.setItem(PREF_CORNER_KEY, patch.corner);
    }
  } catch { /* private mode */ }
  const next = readPartyCamPrefs();
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(PREF_EVENT, { detail: next }));
    }
  } catch { /* ignore */ }
  return next;
}

export function usePartyCamPrefs(): [PartyCamPrefs, (patch: Partial<PartyCamPrefs>) => void] {
  const [prefs, setPrefs] = useState<PartyCamPrefs>(() => readPartyCamPrefs());
  useEffect(() => {
    const sync = (): void => setPrefs(readPartyCamPrefs());
    window.addEventListener(PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const update = useCallback((patch: Partial<PartyCamPrefs>): void => {
    setPrefs(writePartyCamPrefs(patch));
  }, []);
  return [prefs, update];
}

function rtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
}
function captureSupported(): boolean {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return false;
  return typeof window === 'undefined' || window.isSecureContext !== false;
}

const parkedCalls = new Map<string, { call: PartyMeshCall; timer: number }>();

export function clearParkedCall(code: string): void {
  const norm = (code || '').trim().toUpperCase();
  if (!norm) return;
  const parked = parkedCalls.get(norm);
  if (!parked) return;
  parkedCalls.delete(norm);
  window.clearTimeout(parked.timer);
  try { parked.call.stop(); } catch { /* ignore */ }
}

function isMediaSwitchActiveFor(code: string): boolean {
  if (typeof window === 'undefined') return false;
  const sw = (window as unknown as { __epPartySwitch?: { code?: string; expiresAt?: number } }).__epPartySwitch;
  return Boolean(sw && String(sw.code || '').trim().toUpperCase() === code && Number(sw.expiresAt || 0) > Date.now());
}

export function usePartyCall(code: string, name: string, hostToken?: string): PartyMeshCall | null {
  const [call, setCall] = useState<PartyMeshCall | null>(null);
  useEffect(() => {
    const normCode = (code || '').trim().toUpperCase();
    if (!normCode || !rtcSupported()) { setCall(null); return; }
    let alive = true;
    let c: PartyMeshCall | null = null;
    const parked = parkedCalls.get(normCode);
    if (parked) {
      parkedCalls.delete(normCode);
      window.clearTimeout(parked.timer);
      c = parked.call;
      c.setIdentity(name, hostToken);
      setCall(c);
    } else {
      void loadPartyEngine().then((m) => {
        if (!alive) return;
        const instance = new m.PartyMeshCall(normCode, { name, hostToken, send: sendToServer });
        c = instance;
        instance.start();
        setCall(instance);
      }).catch(() => { if (alive) setCall(null); });
    }
    return () => {
      alive = false;
      if (c) {
        if (isMediaSwitchActiveFor(normCode)) {
          const prev = parkedCalls.get(normCode);
          if (prev) {
            window.clearTimeout(prev.timer);
            if (prev.call !== c) prev.call.stop();
          }
          const refCall = c;
          const timer = window.setTimeout(() => {
            const cur = parkedCalls.get(normCode);
            if (cur && cur.call === refCall) {
              parkedCalls.delete(normCode);
              refCall.stop();
            }
          }, 4000);
          parkedCalls.set(normCode, { call: refCall, timer });
        } else {
          c.stop();
        }
      }
      setCall(null);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);

  useEffect(() => {
    call?.setIdentity(name, hostToken);
  }, [call, name, hostToken]);

  return call;
}

function useCallVersion(call: PartyMeshCall | null): number {
  const [v, setV] = useState(0);
  useEffect(() => (call ? call.subscribe(() => setV((n) => n + 1)) : undefined), [call]);
  return v;
}

type MediaActionKind = 'mic' | 'cam' | 'screen' | 'flip';

function useCallMediaActions(call: PartyMeshCall | null): {
  busy: '' | MediaActionKind;
  toggle: (kind: MediaActionKind) => Promise<void>;
} {
  const [busy, setBusy] = useState<'' | MediaActionKind>('');
  const toggle = useCallback(async (kind: MediaActionKind): Promise<void> => {
    if (!call) return;
    setBusy(kind);
    try {
      if (kind === 'mic') await call.setMic(!call.audioOn);
      else if (kind === 'cam') await call.setCamera(!call.videoOn);
      else if (kind === 'flip') await call.flipCamera();
      else if (!PARTY_TV_CLASSIC) await call.setScreen(!call.screenOn);
    } catch (err) {
      const e = err as Error & { name?: string };
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      const label = kind === 'mic' ? 'microphone' : kind === 'cam' || kind === 'flip' ? 'camera' : 'screen';
      toast(denied ? `Allow ${label} sharing to use it in the Watch Party` : (e?.message || `Could not start ${label}`), 'error');
    } finally {
      setBusy('');
    }
  }, [call]);
  return { busy, toggle };
}

const VideoTile = memo(function VideoTile({
  stream,
  streamVersion,
  label,
  muted,
  isSelf,
  mirror,
  showVideo,
  micOn,
  speaking,
  spotlight,
  shape = 'circle',
  call,
  levelId,
  onToggleSpotlight,
  flipAction,
  flipBusy,
  status
}: {
  stream: MediaStream | null;
  streamVersion?: number;
  label: string;
  muted: boolean;
  isSelf?: boolean;
  mirror?: boolean;
  showVideo: boolean;
  micOn: boolean;
  speaking?: boolean;
  spotlight?: boolean;
  shape?: PartyCamShape;
  call?: PartyMeshCall | null;
  levelId?: string;
  onToggleSpotlight?: () => void;
  flipAction?: () => void;
  flipBusy?: boolean;
  status?: string;
}): JSX.Element {
  const tileRef = useRef<HTMLDivElement | null>(null);
  const ref = useRef<HTMLVideoElement | null>(null);
  const [localMuted, setLocalMuted] = useState(false);
  const [localVolume, setLocalVolume] = useState(100);
  const [volOpen, setVolOpen] = useState(false);
  const effectiveMuted = Boolean(isSelf || muted || localMuted || localVolume === 0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream, streamVersion, showVideo, micOn]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.muted = Boolean(isSelf || effectiveMuted);
    if (!isSelf) el.volume = Math.max(0, Math.min(1, localVolume / 100));
  }, [effectiveMuted, isSelf, localVolume, stream]);

  useEffect(() => {
    const el = tileRef.current;
    if (!el) return;
    const applyLevel = (rawLvl: number): void => {
      const lvl = Number.isFinite(rawLvl) ? Math.max(0, Math.min(1, rawLvl)) : 0;
      el.style.setProperty('--ep-voice-level', lvl.toFixed(3));
      el.classList.toggle('is-speaking', lvl > 0.04 || Boolean(speaking));
    };
    if (!call || !levelId || typeof call.subscribeLevels !== 'function') {
      applyLevel(speaking ? 0.65 : 0);
      return;
    }
    const initLvl = typeof call.getSpeakingLevel === 'function' ? call.getSpeakingLevel(levelId) : 0;
    applyLevel(initLvl);
    if (typeof call.subscribeLevel === 'function') return call.subscribeLevel(levelId, applyLevel);
    return call.subscribeLevels((levels) => {
      applyLevel(levels[levelId] ?? 0);
    });
  }, [call, levelId, speaking]);

  const initial = (label || '?').trim().slice(0, 1).toUpperCase();
  const peerMuted = localMuted || localVolume === 0;
  const initSpeakLvl = call && levelId && typeof call.getSpeakingLevel === 'function' ? call.getSpeakingLevel(levelId) : 0;
  const isSpeakingNow = Boolean(speaking) || initSpeakLvl > 0.04;
  return (
    <div
      ref={tileRef}
      className={`p-call-tile is-${shape} ${showVideo ? 'has-video' : ''} ${isSpeakingNow ? 'is-speaking' : ''} ${spotlight ? 'is-spotlight' : ''}`}
      onClick={onToggleSpotlight}
    >
      <span className="p-call-halo" aria-hidden="true" />
      <div className="p-call-media">
        {/* Remote audio plays through this element even when the camera is off */}
        <video
          ref={ref}
          autoPlay
          playsInline
          muted={Boolean(isSelf || effectiveMuted)}
          className={mirror ? 'mirror' : ''}
          onLoadedMetadata={() => {
            const el = ref.current;
            if (el && stream) void el.play().catch(() => undefined);
          }}
        />
        {!showVideo && <div className="p-call-avatar" aria-hidden="true">{initial}</div>}
      </div>
      {shape === 'hex' && (
        <svg className="p-call-hex-frame" viewBox="0 0 100 104" preserveAspectRatio="none" aria-hidden="true">
          <polygon points="50,2 96,26 96,78 50,102 4,78 4,26" />
        </svg>
      )}
      {!isSelf && (
        <div className={`p-call-vol ${volOpen ? 'is-open' : ''}`} onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            data-nav
            className="p-call-mute"
            onClick={(e) => {
              e.stopPropagation();
              if (peerMuted) {
                setLocalMuted(false);
                if (localVolume === 0) setLocalVolume(100);
              } else {
                setLocalMuted(true);
              }
            }}
            title={peerMuted ? `Unmute ${label} locally` : `Mute ${label} locally`}
            aria-label={peerMuted ? `Unmute ${label}` : `Mute ${label}`}
          >
            {peerMuted ? <IconVolumeMute size={12} /> : <IconVolume size={12} />}
          </button>
          <button
            type="button"
            data-nav
            className="p-call-vol-tgl"
            onClick={(e) => { e.stopPropagation(); setVolOpen((v) => !v); }}
            title={`Volume ${peerMuted ? 0 : localVolume}%`}
            aria-label={`Adjust ${label} volume`}
          >
            ▾
          </button>
          <input
            type="range"
            min={0}
            max={100}
            value={peerMuted ? 0 : localVolume}
            className="p-call-vol-slider"
            aria-label={`${label} volume`}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const v = Math.max(0, Math.min(100, Number(e.target.value) || 0));
              setLocalVolume(v);
              setLocalMuted(v === 0);
            }}
          />
        </div>
      )}
      {(onToggleSpotlight || (flipAction && showVideo)) && (
        <div className="p-call-top-r" onClick={(e) => e.stopPropagation()}>
          {flipAction && showVideo && (
            <button
              type="button"
              data-nav
              className="p-call-flip"
              disabled={flipBusy}
              onClick={(e) => { e.stopPropagation(); flipAction(); }}
              title="Switch front/back camera"
              aria-label="Switch camera"
            >
              <IconCameraFlip size={12} />
            </button>
          )}
          {onToggleSpotlight && (
            <button
              type="button"
              data-nav
              className={`p-call-enlarge ${spotlight ? 'on' : ''}`}
              onClick={(e) => { e.stopPropagation(); onToggleSpotlight(); }}
              title={spotlight ? 'Restore tile size' : 'Enlarge tile'}
              aria-label={spotlight ? 'Restore tile size' : 'Enlarge tile'}
            >
              <IconExpand size={12} />
            </button>
          )}
        </div>
      )}
      <div className="p-call-label">
        <span className="p-call-mic-ic">{micOn ? <IconMic size={11} /> : <IconMicOff size={11} />}</span>
        <span className="p-call-name">{label}</span>
        <span className="p-call-eq" aria-hidden="true"><i /><i /><i /></span>
        {status && status !== 'connected' && status !== 'completed' && <span className="p-call-status">{status}</span>}
      </div>
    </div>
  );
});

function hasLiveVideoTrack(stream: MediaStream | null): boolean {
  if (!stream || typeof stream.getVideoTracks !== 'function') return false;
  return stream.getVideoTracks().some((t) => t.readyState !== 'ended');
}

/** Embedded Split-Theatre Watch Party participant grid inside the docked lounge (when camMode === 'dock'). */
export const PartyCallGrid = memo(function PartyCallGrid({
  call,
  panelOpen = true
}: {
  call: PartyMeshCall | null;
  panelOpen?: boolean;
}): JSX.Element | null {
  useCallVersion(call);
  const [prefs] = usePartyCamPrefs();
  const { busy, toggle } = useCallMediaActions(call);
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  const peers: CallPeer[] = call ? call.list() : [];
  const anyActive = Boolean(call && (call.audioOn || call.videoOn || call.screenOn || peers.some((p) => p.audio || p.video || p.screen)));

  useEffect(() => {
    if (!spotlightId) return;
    if (!anyActive || (spotlightId !== 'self' && !peers.some((p) => p.peerId === spotlightId))) {
      setSpotlightId(null);
    }
  }, [spotlightId, anyActive, peers]);

  if (prefs.mode === 'float' && panelOpen) return null;
  if (!call || !anyActive) return null;

  const localShowVideo = Boolean((call.videoOn || call.screenOn) && (hasLiveVideoTrack(call.localStream) || call.videoOn || call.screenOn));
  const toggleSpotlight = (id: string): void => setSpotlightId((cur) => (cur === id ? null : id));
  return (
    <div className={`p-call-grid ${peers.length === 0 ? 'solo' : ''} ${spotlightId ? 'has-spotlight' : ''}`} data-shape={prefs.shape}>
      <VideoTile
        stream={call.localStream}
        streamVersion={call.localStreamVersion}
        label={call.screenOn ? 'Your screen' : 'You'}
        muted
        isSelf
        mirror={call.videoOn && !call.screenOn && call.facingMode === 'user'}
        showVideo={localShowVideo}
        micOn={call.audioOn}
        speaking={call.isSpeaking('self')}
        spotlight={spotlightId === 'self'}
        shape={prefs.shape}
        call={call}
        levelId="self"
        onToggleSpotlight={() => toggleSpotlight('self')}
        flipAction={call.videoOn && !call.screenOn ? () => { void toggle('flip'); } : undefined}
        flipBusy={busy === 'flip'}
      />
      {peers.map((p) => (
        <VideoTile
          key={p.peerId}
          stream={p.stream}
          streamVersion={p.streamVersion}
          label={p.screen ? `${p.name} · screen` : p.name}
          muted={false}
          showVideo={Boolean((p.video || p.screen) && hasLiveVideoTrack(p.stream))}
          micOn={p.audio}
          speaking={p.speaking}
          spotlight={spotlightId === p.peerId}
          shape={prefs.shape}
          call={call}
          levelId={p.peerId}
          onToggleSpotlight={() => toggleSpotlight(p.peerId)}
          status={p.connection}
        />
      ))}
    </div>
  );
});

function measureParentViewport(el: HTMLElement): { parent: HTMLElement | null; w: number; h: number; rightInset: number } {
  const parent = (el.offsetParent as HTMLElement | null) ?? (el.closest('.player') as HTMLElement | null);
  if (!parent) {
    return {
      parent: null,
      w: typeof window !== 'undefined' ? window.innerWidth : 1280,
      h: typeof window !== 'undefined' ? window.innerHeight : 720,
      rightInset: 0
    };
  }
  const rect = parent.getBoundingClientRect();
  return {
    parent,
    w: rect.width > 0 ? rect.width : (typeof window !== 'undefined' ? window.innerWidth : 1280),
    h: rect.height > 0 ? rect.height : (typeof window !== 'undefined' ? window.innerHeight : 720),
    rightInset: 0
  };
}

function getRightInset(parent: HTMLElement | null, panelOpen: boolean): number {
  if (!parent || !panelOpen) return 0;
  const rect = parent.getBoundingClientRect();
  if (rect.width < 720) return 0;
  const partyEl = parent.querySelector('.p-party') as HTMLElement | null;
  const partyRect = partyEl?.getBoundingClientRect();
  return partyRect && partyRect.width > 0 ? partyRect.width : 344;
}

function clampFloatingCoords(
  rawLeft: number,
  rawTop: number,
  el: HTMLElement,
  panelOpen: boolean
): { left: number; top: number } {
  const parent = (el.offsetParent as HTMLElement | null) ?? (el.closest('.player') as HTMLElement | null);
  if (!parent) return { left: Math.max(8, rawLeft), top: Math.max(8, rawTop) };
  const parentRect = parent.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const rightInset = getRightInset(parent, panelOpen);
  const pad = 8;
  const maxLeft = Math.max(pad, parentRect.width - rightInset - elRect.width - pad);
  const maxTop = Math.max(pad, parentRect.height - elRect.height - pad);
  return {
    left: Math.round(Math.max(pad, Math.min(maxLeft, rawLeft))),
    top: Math.round(Math.max(pad, Math.min(maxTop, rawTop)))
  };
}

interface ContourActionItem {
  key: string;
  title: string;
  ariaLabel: string;
  className: string;
  disabled?: boolean;
  onClick: () => void;
  content: ReactNode;
}

/** Floating Camera Overlay over the video stage (active when minimized OR when camMode === 'float'). */
export const PartyCallTiles = memo(function PartyCallTiles({
  call,
  panelOpen,
  unread,
  onReopen
}: {
  call: PartyMeshCall | null;
  panelOpen?: boolean;
  unread?: number;
  onReopen?: () => void;
}): JSX.Element | null {
  useCallVersion(call);
  const [prefs, updatePrefs] = usePartyCamPrefs();
  const { busy, toggle } = useCallMediaActions(call);
  const [stashedSide, setStashedSide] = useState<'left' | 'right' | null>(null);
  const [stashTop, setStashTop] = useState<number>(120);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [shapePickerOpen, setShapePickerOpen] = useState(false);
  const [barPlacement, setBarPlacement] = useState<'top' | 'bottom'>('top');
  const [dragPos, setDragPos] = useState<{ left: number; top: number; edge?: 'left' | 'right' | 'top' | 'bottom' } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pinching, setPinching] = useState(false);
  const [liveWidthPx, setLiveWidthPx] = useState<number | null>(null);
  const [stashHintSide, setStashHintSide] = useState<'left' | 'right' | null>(null);
  const [vpSize, setVpSize] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720
  }));

  const tilesRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef(0);
  const toolsTimerRef = useRef(0);
  const hoverTimerRef = useRef(0);
  const pinchFadeTimerRef = useRef(0);
  const openedByHoverRef = useRef(false);
  const preStashPosRef = useRef<{ left: number; top: number; edge?: 'left' | 'right' | 'top' | 'bottom' } | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());

  const panelOpenRef = useRef(Boolean(panelOpen));
  panelOpenRef.current = Boolean(panelOpen);
  const stashedRef = useRef(stashedSide);
  stashedRef.current = stashedSide;
  const toolsOpenRef = useRef(toolsOpen);
  toolsOpenRef.current = toolsOpen;
  const shapePickerOpenRef = useRef(shapePickerOpen);
  shapePickerOpenRef.current = shapePickerOpen;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const liveWidthRef = useRef<number | null>(liveWidthPx);
  liveWidthRef.current = liveWidthPx;

  const clearToolsTimers = useCallback((): void => {
    window.clearTimeout(toolsTimerRef.current);
    window.clearTimeout(hoverTimerRef.current);
  }, []);

  const scheduleToolsHide = useCallback((ms = 3500): void => {
    window.clearTimeout(toolsTimerRef.current);
    toolsTimerRef.current = window.setTimeout(() => {
      if (shapePickerOpenRef.current) return;
      openedByHoverRef.current = false;
      setToolsOpen(false);
    }, ms);
  }, []);

  const peers: CallPeer[] = call ? call.list() : [];
  const localActive = Boolean(call && (call.audioOn || call.videoOn || call.screenOn));
  const anyMedia = Boolean(call && (localActive || peers.some((p) => p.audio || p.video || p.screen)));
  const visible = Boolean(call && anyMedia && (!panelOpen || prefs.mode === 'float'));

  useEffect(() => {
    const syncVp = (): void => {
      const el = tilesRef.current;
      if (el) {
        const m = measureParentViewport(el);
        setVpSize({ w: m.w, h: m.h });
      } else if (typeof window !== 'undefined') {
        setVpSize({ w: window.innerWidth, h: window.innerHeight });
      }
    };
    syncVp();
    window.addEventListener('resize', syncVp);
    return () => window.removeEventListener('resize', syncVp);
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      clearToolsTimers();
      window.clearTimeout(pinchFadeTimerRef.current);
      openedByHoverRef.current = false;
      setToolsOpen(false);
      setShapePickerOpen(false);
      setLiveWidthPx(null);
      setPinching(false);
      setStashHintSide(null);
      activePointersRef.current.clear();
    }
  }, [visible, clearToolsTimers]);

  useEffect(() => () => {
    clearToolsTimers();
    window.clearTimeout(pinchFadeTimerRef.current);
    window.clearTimeout(suppressTimerRef.current);
  }, [clearToolsTimers]);

  useEffect(() => {
    if (!toolsOpen && !shapePickerOpen) return;
    const onDocDown = (e: PointerEvent): void => {
      const el = tilesRef.current;
      if (el && !el.contains(e.target as Node)) {
        clearToolsTimers();
        openedByHoverRef.current = false;
        setShapePickerOpen(false);
        setToolsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDocDown, true);
    return () => document.removeEventListener('pointerdown', onDocDown, true);
  }, [toolsOpen, shapePickerOpen, clearToolsTimers]);

  useEffect(() => {
    if (!visible) return;
    const el = tilesRef.current;
    if (!el) return;

    let dragState: {
      pointerId: number;
      startX: number;
      startY: number;
      lastX: number;
      lastT: number;
      vx: number;
      initLeft: number;
      initTop: number;
      moved: boolean;
      rectW: number;
      rectH: number;
      vpW: number;
      vpH: number;
      rightInset: number;
    } | null = null;

    let pinchState: {
      startDist: number;
      startWidth: number;
      startMidX: number;
      startMidY: number;
      startLeft: number;
      startTop: number;
      vpW: number;
      vpH: number;
      rafId: number;
      pendingWidth: number | null;
    } | null = null;

    const getTwoPoints = (): [{ x: number; y: number }, { x: number; y: number }] | null => {
      if (activePointersRef.current.size < 2) return null;
      const iter = activePointersRef.current.values();
      const p1 = iter.next().value as { x: number; y: number } | undefined;
      const p2 = iter.next().value as { x: number; y: number } | undefined;
      return p1 && p2 ? [p1, p2] : null;
    };

    const startPinch = (): void => {
      const pair = getTwoPoints();
      if (!pair || stashedRef.current) return;
      const [p1, p2] = pair;
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const vp = measureParentViewport(el);
      const parentRect = vp.parent ? vp.parent.getBoundingClientRect() : { left: 0, top: 0 };
      const elRect = el.getBoundingClientRect();
      const curPrefs = prefsRef.current;
      const curW = clampOverlayWidth(curPrefs.shape, liveWidthRef.current ?? curPrefs.sizePx, vp.w, vp.h);

      dragState = null;
      setDragging(false);
      setStashHintSide(null);
      suppressClickRef.current = true;
      setPinching(true);

      pinchState = {
        startDist: Math.max(8, dist),
        startWidth: curW,
        startMidX: (p1.x + p2.x) / 2,
        startMidY: (p1.y + p2.y) / 2,
        startLeft: elRect.left - parentRect.left,
        startTop: elRect.top - parentRect.top,
        vpW: vp.w,
        vpH: vp.h,
        rafId: 0,
        pendingWidth: null
      };
    };

    const commitPinch = (): void => {
      if (!pinchState) return;
      if (pinchState.rafId) window.cancelAnimationFrame(pinchState.rafId);
      const finalW = pinchState.pendingWidth ?? liveWidthRef.current ?? prefsRef.current.sizePx;
      const shape = prefsRef.current.shape;
      const clampedW = clampOverlayWidth(shape, finalW, pinchState.vpW, pinchState.vpH);
      pinchState = null;
      updatePrefs({ sizePx: clampedW });
      setPinching(false);
      window.clearTimeout(pinchFadeTimerRef.current);
      pinchFadeTimerRef.current = window.setTimeout(() => setLiveWidthPx(null), 900);
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 120);
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.stopPropagation();
      const target = e.target as HTMLElement | null;
      if (
        activePointersRef.current.size === 0 &&
        target?.closest('button, input, select, textarea, a, .p-call-vol, .p-call-tiles-head, .p-call-shape-picker, .p-call-resize-grip')
      ) {
        return;
      }

      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointersRef.current.size >= 2) {
        startPinch();
        return;
      }
      if (!e.isPrimary || stashedRef.current) return;

      const vp = measureParentViewport(el);
      if (!vp.parent) return;
      const parentRect = vp.parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastT: Date.now(),
        vx: 0,
        initLeft: elRect.left - parentRect.left,
        initTop: elRect.top - parentRect.top,
        moved: false,
        rectW: elRect.width,
        rectH: elRect.height,
        vpW: vp.w,
        vpH: vp.h,
        rightInset: getRightInset(vp.parent, panelOpenRef.current)
      };
    };

    const onPointerMove = (ev: PointerEvent): void => {
      if (activePointersRef.current.has(ev.pointerId)) {
        activePointersRef.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      }
      if (pinchState && activePointersRef.current.size >= 2) {
        const pair = getTwoPoints();
        if (!pair) return;
        const [p1, p2] = pair;
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const shape = prefsRef.current.shape;
        const nextW = computePinchWidth(
          pinchState.startWidth,
          pinchState.startDist,
          dist,
          shape,
          pinchState.vpW,
          pinchState.vpH
        );
        pinchState.pendingWidth = nextW;
        if (!pinchState.rafId) {
          pinchState.rafId = window.requestAnimationFrame(() => {
            if (!pinchState) return;
            pinchState.rafId = 0;
            if (pinchState.pendingWidth !== null) {
              setLiveWidthPx(pinchState.pendingWidth);
            }
          });
        }
        return;
      }

      if (!dragState || ev.pointerId !== dragState.pointerId) return;
      const dx = ev.clientX - dragState.startX;
      const dy = ev.clientY - dragState.startY;
      const now = Date.now();
      const dt = Math.max(1, now - dragState.lastT);
      const instVx = (ev.clientX - dragState.lastX) / dt;
      dragState.vx = dragState.vx * 0.45 + instVx * 0.55;
      dragState.lastX = ev.clientX;
      dragState.lastT = now;

      if (!dragState.moved) {
        if (Math.hypot(dx, dy) < 6) return;
        dragState.moved = true;
        suppressClickRef.current = true;
        setDragging(true);
        setShapePickerOpen(false);
        try { el.setPointerCapture?.(ev.pointerId); } catch { /* optional */ }
      }

      const rawLeft = dragState.initLeft + dx;
      const rawTop = dragState.initTop + dy;
      const usableW = Math.max(dragState.rectW + 16, dragState.vpW - dragState.rightInset);
      const minAllowLeft = -Math.min(48, dragState.rectW * 0.42);
      const maxAllowLeft = usableW - dragState.rectW + Math.min(48, dragState.rectW * 0.42);
      const clampedTop = Math.round(Math.max(8, Math.min(Math.max(8, dragState.vpH - dragState.rectH - 8), rawTop)));
      const clampedLeft = Math.round(Math.max(minAllowLeft, Math.min(maxAllowLeft, rawLeft)));
      setDragPos({ left: clampedLeft, top: clampedTop });

      if (rawLeft <= -Math.min(28, dragState.rectW * 0.28)) {
        setStashHintSide('left');
      } else if (rawLeft + dragState.rectW >= usableW + Math.min(28, dragState.rectW * 0.28)) {
        setStashHintSide('right');
      } else {
        setStashHintSide(null);
      }
    };

    const onPointerFinish = (ev: PointerEvent, canceled: boolean): void => {
      activePointersRef.current.delete(ev.pointerId);
      if (pinchState && activePointersRef.current.size < 2) {
        commitPinch();
      }
      if (!dragState || ev.pointerId !== dragState.pointerId) return;
      const st = dragState;
      dragState = null;
      setStashHintSide(null);

      if (st.moved) {
        try { el.releasePointerCapture?.(ev.pointerId); } catch { /* optional */ }
        setDragging(false);
        const rawLeft = st.initLeft + (ev.clientX - st.startX);
        const rawTop = st.initTop + (ev.clientY - st.startY);
        const outcome = resolveDragDropOutcome({
          rawLeft,
          rawTop,
          elWidth: st.rectW,
          elHeight: st.rectH,
          viewportW: st.vpW,
          viewportH: st.vpH,
          rightInset: st.rightInset,
          velocityX: st.vx,
          pad: 8
        });
        if (!canceled && outcome.kind === 'stash' && outcome.stashSide) {
          preStashPosRef.current = {
            left: Math.round(Math.max(8, Math.min(Math.max(8, st.vpW - st.rightInset - st.rectW - 8), st.initLeft))),
            top: outcome.top
          };
          setStashTop(computeStashTabTop(outcome.top, st.vpH, outcome.stashSide, !panelOpenRef.current));
          setToolsOpen(false);
          setShapePickerOpen(false);
          setStashedSide(outcome.stashSide);
        } else {
          setDragPos({ left: outcome.left, top: outcome.top, edge: outcome.edge });
        }
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 90);
      } else if (!canceled && !stashedRef.current) {
        if (ev.pointerType === 'mouse' && openedByHoverRef.current) {
          openedByHoverRef.current = false;
          scheduleToolsHide(3500);
        } else {
          setShapePickerOpen(false);
          setToolsOpen((cur) => {
            const next = !cur;
            clearToolsTimers();
            openedByHoverRef.current = false;
            if (next) scheduleToolsHide(3500);
            return next;
          });
        }
      }
    };

    const onUp = (ev: PointerEvent): void => onPointerFinish(ev, false);
    const onCancel = (ev: PointerEvent): void => onPointerFinish(ev, true);

    const onWheel = (ev: WheelEvent): void => {
      if (!ev.ctrlKey || stashedRef.current) return;
      ev.preventDefault();
      ev.stopPropagation();
      const vp = measureParentViewport(el);
      const curPrefs = prefsRef.current;
      const baseW = liveWidthRef.current ?? curPrefs.sizePx;
      const nextW = clampOverlayWidth(curPrefs.shape, baseW * (1 - ev.deltaY * 0.004), vp.w, vp.h);
      setLiveWidthPx(nextW);
      updatePrefs({ sizePx: nextW });
      window.clearTimeout(pinchFadeTimerRef.current);
      pinchFadeTimerRef.current = window.setTimeout(() => setLiveWidthPx(null), 900);
    };

    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('wheel', onWheel);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      activePointersRef.current.clear();
      if (pinchState && pinchState.rafId) window.cancelAnimationFrame(pinchState.rafId);
    };
  }, [visible, clearToolsTimers, scheduleToolsHide, updatePrefs]);

  const hasDragPos = dragPos !== null;
  useEffect(() => {
    if (!visible || !hasDragPos || stashedSide) return;
    const reclamp = (): void => {
      const el = tilesRef.current;
      if (!el) return;
      setDragPos((cur) => {
        if (!cur) return cur;
        const next = clampFloatingCoords(cur.left, cur.top, el, Boolean(panelOpen));
        return next.left === cur.left && next.top === cur.top ? cur : { ...next, edge: cur.edge };
      });
    };
    const raf = window.requestAnimationFrame(reclamp);
    window.addEventListener('resize', reclamp);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', reclamp);
    };
  }, [visible, panelOpen, prefs.shape, prefs.sizePx, stashedSide, hasDragPos]);

  useLayoutEffect(() => {
    if (!visible || stashedSide) return;
    const el = tilesRef.current;
    if (!el) return;
    const vp = measureParentViewport(el);
    if (!vp.parent) {
      setBarPlacement(prefs.corner === 'bl' || prefs.corner === 'br' ? 'top' : 'top');
      return;
    }
    const parentRect = vp.parent.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const relTop = elRect.top - parentRect.top;
    setBarPlacement(relTop < 62 ? 'bottom' : 'top');
  }, [visible, dragPos, prefs.corner, prefs.shape, prefs.sizePx, stashedSide, toolsOpen]);

  if (!visible || !call) return null;

  const canCapture = captureSupported();
  const localShowVideo = Boolean((call.videoOn || call.screenOn) && (hasLiveVideoTrack(call.localStream) || call.videoOn || call.screenOn));
  const totalCount = peers.length + (localActive ? 1 : 0);
  const tileCount = Math.max(1, (localActive ? 1 : 0) + peers.length);
  const effectiveW = clampOverlayWidth(prefs.shape, liveWidthPx ?? prefs.sizePx, vpSize.w, vpSize.h);
  const singleTileH = computeTileHeight(prefs.shape, effectiveW);
  const stackH = tileCount * singleTileH + Math.max(0, tileCount - 1) * 12;

  const activeSpeaker = peers.find((p) => p.speaking)?.name || (call.isSpeaking('self') ? 'You' : '');
  const runTool = (fn: () => void): void => {
    fn();
    scheduleToolsHide(3500);
  };

  const stashFromToolbar = (): void => {
    const el = tilesRef.current;
    let side: 'left' | 'right' = prefs.corner === 'tr' || prefs.corner === 'br' ? 'right' : 'left';
    let curTop = 120;
    let vpH = vpSize.h;
    if (el) {
      const vp = measureParentViewport(el);
      vpH = vp.h;
      if (vp.parent) {
        const parentRect = vp.parent.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const relLeft = elRect.left - parentRect.left;
        const relTop = elRect.top - parentRect.top;
        side = relLeft + elRect.width / 2 >= vp.w / 2 ? 'right' : 'left';
        curTop = relTop;
        preStashPosRef.current = { left: Math.round(relLeft), top: Math.round(relTop) };
      }
    }
    clearToolsTimers();
    openedByHoverRef.current = false;
    setShapePickerOpen(false);
    setToolsOpen(false);
    setStashTop(computeStashTabTop(curTop, vpH, side, !panelOpen));
    setStashedSide(side);
  };

  const restoreFromStash = (): void => {
    setStashedSide(null);
    if (preStashPosRef.current) {
      setDragPos(preStashPosRef.current);
    }
    setToolsOpen(true);
    scheduleToolsHide(3500);
  };

  const startMouseCornerResize = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();
    e.preventDefault();
    const el = tilesRef.current;
    if (!el) return;
    const vp = measureParentViewport(el);
    const startX = e.clientX;
    const startW = effectiveW;
    let lastW = startW;
    clearToolsTimers();

    const onMove = (ev: PointerEvent): void => {
      const nextW = clampOverlayWidth(prefsRef.current.shape, startW + (ev.clientX - startX), vp.w, vp.h);
      lastW = nextW;
      setPinching(true);
      setLiveWidthPx(nextW);
    };
    const onDone = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onDone);
      window.removeEventListener('pointercancel', onDone);
      updatePrefs({ sizePx: lastW });
      setPinching(false);
      window.clearTimeout(pinchFadeTimerRef.current);
      pinchFadeTimerRef.current = window.setTimeout(() => setLiveWidthPx(null), 900);
      scheduleToolsHide(3500);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onDone);
    window.addEventListener('pointercancel', onDone);
  };

  const contourActions: ContourActionItem[] = [
    {
      key: 'mic',
      title: call.audioOn ? 'Mute mic' : 'Turn mic on',
      ariaLabel: call.audioOn ? 'Mute mic' : 'Turn mic on',
      className: `p-call-qbtn ${call.audioOn ? 'on' : ''}`,
      disabled: busy !== '' || !canCapture,
      onClick: () => runTool(() => { void toggle('mic'); }),
      content: call.audioOn ? <IconMic size={13} /> : <IconMicOff size={13} />
    },
    {
      key: 'cam',
      title: call.videoOn ? 'Turn camera off' : 'Turn camera on',
      ariaLabel: call.videoOn ? 'Turn camera off' : 'Turn camera on',
      className: `p-call-qbtn ${call.videoOn ? 'on' : ''}`,
      disabled: busy !== '' || !canCapture,
      onClick: () => runTool(() => { void toggle('cam'); }),
      content: call.videoOn ? <IconCamera size={13} /> : <IconCameraOff size={13} />
    },
    ...(call.videoOn && !call.screenOn ? [{
      key: 'flip',
      title: 'Switch front/back camera',
      ariaLabel: 'Switch camera',
      className: 'p-call-qbtn',
      disabled: busy !== '',
      onClick: () => runTool(() => { void toggle('flip'); }),
      content: <IconCameraFlip size={13} />
    }] : []),
    {
      key: 'shape',
      title: `Shape: ${getShapeSpec(prefs.shape).label}`,
      ariaLabel: 'Choose camera shape',
      className: `p-call-qbtn p-call-shape-btn${shapePickerOpen ? ' on' : ''}`,
      onClick: () => {
        clearToolsTimers();
        setShapePickerOpen((cur) => {
          const next = !cur;
          if (!next) scheduleToolsHide(3500);
          return next;
        });
      },
      content: <PartyShapeIcon shape={prefs.shape} size={13} />
    },
    ...(!panelOpen && onReopen ? [{
      key: 'lounge',
      title: 'Open Watch Party panel',
      ariaLabel: 'Open Watch Party panel',
      className: 'p-call-qbtn p-call-lounge-btn',
      onClick: () => {
        clearToolsTimers();
        setShapePickerOpen(false);
        setToolsOpen(false);
        onReopen();
      },
      content: (
        <>
          <IconWatchParty size={13} />
          {unread && unread > 0 ? <span className="p-party-unread-dot" aria-hidden="true" /> : null}
        </>
      )
    }] : []),
    {
      key: 'stash',
      title: 'Dock overlay to side tab',
      ariaLabel: 'Dock overlay to side tab',
      className: 'p-call-qbtn',
      onClick: stashFromToolbar,
      content: <IconMinimize size={13} />
    }
  ];

  const layoutH = barPlacement === 'top' ? singleTileH : stackH;
  const contour = computeContourBarLayout(prefs.shape, effectiveW, layoutH, contourActions.length, barPlacement);

  const wrapperStyle: Record<string, string | number | undefined> = stashedSide
    ? {
        top: `${stashTop}px`,
        bottom: 'auto',
        left: stashedSide === 'left' ? '0px' : 'auto',
        right: stashedSide === 'right' ? '0px' : 'auto',
        width: 'auto',
        ['--p-call-w' as string]: `${effectiveW}px`
      }
    : {
        ['--p-call-w' as string]: `${effectiveW}px`,
        width: `${effectiveW}px`,
        ...(dragPos ? { left: `${dragPos.left}px`, top: `${dragPos.top}px`, right: 'auto', bottom: 'auto' } : {})
      };

  const pickerRightAlign = !stashedSide && (
    dragPos ? dragPos.left + effectiveW / 2 > vpSize.w * 0.55 : prefs.corner === 'tr' || prefs.corner === 'br'
  );

  return (
    <div
      ref={tilesRef}
      data-shape={prefs.shape}
      data-bar={barPlacement}
      className={
        `p-call-tiles shape-${prefs.shape} corner-${prefs.corner}` +
        `${dragPos ? ' is-dragged' : ''}` +
        `${dragging ? ' is-dragging' : ''}` +
        `${pinching ? ' is-pinching' : ''}` +
        `${stashHintSide ? ` is-stash-hint-${stashHintSide}` : ''}` +
        `${stashedSide ? ` is-stashed is-stash-${stashedSide}` : ''}` +
        `${toolsOpen ? ' is-tools-open' : ''}`
      }
      style={wrapperStyle as React.CSSProperties}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse' || stashedSide) return;
        clearToolsTimers();
        if (!toolsOpenRef.current) {
          openedByHoverRef.current = true;
          setToolsOpen(true);
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse' || shapePickerOpenRef.current) return;
        openedByHoverRef.current = false;
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = window.setTimeout(() => setToolsOpen(false), 700);
      }}
      onClick={(e) => e.stopPropagation()}
      onClickCapture={(e) => {
        if (suppressClickRef.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
    >
      {!stashedSide && (
        <div
          className={`p-call-tiles-head is-${barPlacement}${toolsOpen ? '' : ' is-hidden'}`}
          aria-hidden={!toolsOpen}
        >
          <svg
            className="p-call-wrap-svg"
            viewBox={`${contour.viewBox.x} ${contour.viewBox.y} ${contour.viewBox.w} ${contour.viewBox.h}`}
            style={{
              left: `${contour.viewBox.x}px`,
              top: `${contour.viewBox.y}px`,
              width: `${contour.viewBox.w}px`,
              height: `${contour.viewBox.h}px`
            }}
            aria-hidden="true"
          >
            <path className="p-call-wrap-rim" d={contour.trackPath} />
            <path className="p-call-wrap-track" d={contour.trackPath} />
          </svg>
          {contourActions.map((act, idx) => {
            const pt = contour.points[idx] || { x: 0, y: 0 };
            return (
              <button
                key={act.key}
                type="button"
                data-nav
                className={act.className}
                style={{ left: `${pt.x}px`, top: `${pt.y}px` }}
                disabled={act.disabled}
                onClick={act.onClick}
                title={act.title}
                aria-label={act.ariaLabel}
              >
                {act.content}
              </button>
            );
          })}
          {shapePickerOpen && toolsOpen && (
            <div
              className={`p-call-shape-picker is-${barPlacement}${pickerRightAlign ? ' align-right' : ''}`}
              role="menu"
              aria-label="Choose overlay shape"
              onClick={(e) => e.stopPropagation()}
            >
              {PARTY_CAM_SHAPES.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  data-nav
                  role="menuitemradio"
                  aria-checked={prefs.shape === s.id}
                  className={`p-call-shape-opt ${prefs.shape === s.id ? 'on' : ''}`}
                  onClick={() => {
                    const nextW = clampOverlayWidth(s.id, defaultWidthForShape(s.id, vpSize.w), vpSize.w, vpSize.h);
                    updatePrefs({ shape: s.id, sizePx: nextW });
                    setShapePickerOpen(false);
                    scheduleToolsHide(3500);
                  }}
                >
                  <PartyShapeIcon shape={s.id} size={16} />
                  <span>{s.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!stashedSide && liveWidthPx !== null && (
        <div className="p-call-pinch-badge" aria-live="polite">{Math.round(effectiveW)}px</div>
      )}

      {!stashedSide && toolsOpen && (
        <button
          type="button"
          className="p-call-resize-grip"
          onPointerDown={startMouseCornerResize}
          title="Drag to resize overlay"
          aria-label="Resize overlay"
        >
          <IconExpand size={10} />
        </button>
      )}

      {stashedSide && (
        <button
          type="button"
          data-nav
          className={`p-call-stash-tab p-call-orb is-side-${stashedSide}${activeSpeaker ? ' is-speaking' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            restoreFromStash();
          }}
          title="Tap to restore camera overlay"
          aria-label="Restore Watch Party camera overlay"
        >
          <span className="p-call-stash-dir" aria-hidden="true">
            {stashedSide === 'left' ? <IconChevronRight size={13} /> : <IconChevronLeft size={13} />}
          </span>
          <span className="p-call-orb-count"><IconPeople size={13} /> <span>{Math.max(1, totalCount)}</span></span>
          {activeSpeaker && <span className="p-call-orb-spk">{activeSpeaker}</span>}
        </button>
      )}

      <div className={`p-call-tiles-list${stashedSide ? ' is-stashed' : ''}`} aria-hidden={Boolean(stashedSide)}>
        {localActive && (
          <VideoTile
            stream={call.localStream}
            streamVersion={call.localStreamVersion}
            label={call.screenOn ? 'Your screen' : 'You'}
            muted
            isSelf
            mirror={call.videoOn && !call.screenOn && call.facingMode === 'user'}
            showVideo={localShowVideo}
            micOn={call.audioOn}
            speaking={call.isSpeaking('self')}
            shape={prefs.shape}
            call={call}
            levelId="self"
          />
        )}
        {peers.map((p) => (
          <VideoTile
            key={p.peerId}
            stream={p.stream}
            streamVersion={p.streamVersion}
            label={p.screen ? `${p.name} · screen` : p.name}
            muted={false}
            showVideo={Boolean((p.video || p.screen) && hasLiveVideoTrack(p.stream))}
            micOn={p.audio}
            speaking={p.speaking}
            shape={prefs.shape}
            call={call}
            levelId={p.peerId}
            status={p.connection}
          />
        ))}
      </div>
    </div>
  );
});

/** Pinned bottom media bar inside the Watch Party lounge. */
export function PartyCallDock({ call }: { call: PartyMeshCall | null }): JSX.Element {
  useCallVersion(call);
  const [prefs, updatePrefs] = usePartyCamPrefs();
  const { busy, toggle } = useCallMediaActions(call);
  const [dockShapesOpen, setDockShapesOpen] = useState(false);

  if (!call) {
    return <div className="muted small p-call-note">Voice &amp; video chat is not supported on this device&apos;s browser.</div>;
  }
  const canCapture = captureSupported();
  const canScreen = !PARTY_TV_CLASSIC && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  const peers = call.list();
  const activeShapeLabel = getShapeSpec(prefs.shape).label;
  return (
    <div className="p-call-dock">
      <button type="button" data-nav className={`chipbtn ${call.audioOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('mic')}>
        {call.audioOn ? <IconMic size={13} /> : <IconMicOff size={13} />}
        <span>{call.audioOn ? 'Mic on' : 'Mic'}</span>
      </button>
      <button type="button" data-nav className={`chipbtn ${call.videoOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('cam')}>
        <IconCamera size={13} />
        <span>{call.videoOn ? 'Cam on' : 'Cam'}</span>
      </button>
      {call.videoOn && !call.screenOn && (
        <button type="button" data-nav className="chipbtn" disabled={busy !== ''} onClick={() => void toggle('flip')} title="Switch front/back camera">
          <IconCameraFlip size={13} />
          <span>Flip</span>
        </button>
      )}
      {canScreen && (
        <button type="button" data-nav className={`chipbtn ${call.screenOn ? 'on' : ''}`} disabled={busy !== ''} onClick={() => void toggle('screen')}>
          <IconScreenShare size={13} />
          <span>{call.screenOn ? 'Sharing' : 'Screen'}</span>
        </button>
      )}
      {peers.length === 0 && !call.audioOn && !call.videoOn && (
        <span className="muted small">Tap Mic or Cam to appear</span>
      )}
      <div className="p-call-prefs">
        <button
          type="button"
          data-nav
          className={`chipbtn p-call-pref-btn ${dockShapesOpen ? 'on' : ''}`}
          onClick={() => setDockShapesOpen((v) => !v)}
          aria-expanded={dockShapesOpen}
          aria-label="Choose camera overlay shape"
          title="Choose camera overlay shape"
        >
          <PartyShapeIcon shape={prefs.shape} size={13} />
          <span>Shape: {activeShapeLabel}</span>
        </button>
        <button
          type="button"
          data-nav
          className={`chipbtn p-call-pref-btn ${prefs.mode === 'float' ? 'on' : ''}`}
          onClick={() => updatePrefs({ mode: prefs.mode === 'float' ? 'dock' : 'float' })}
          aria-label="Camera placement"
          title="Float over video or dock in sidebar"
        >
          {prefs.mode === 'float' ? <IconFloatWindow size={13} /> : <IconPinDock size={13} />}
          <span>{prefs.mode === 'float' ? 'Float' : 'Dock'}</span>
        </button>
      </div>
      {dockShapesOpen && (
        <div className="p-call-shape-picker is-dock" role="menu" aria-label="Camera overlay shapes">
          {PARTY_CAM_SHAPES.map((s) => (
            <button
              key={s.id}
              type="button"
              data-nav
              role="menuitemradio"
              aria-checked={prefs.shape === s.id}
              className={`p-call-shape-opt ${prefs.shape === s.id ? 'on' : ''}`}
              onClick={() => {
                const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
                const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
                const nextW = clampOverlayWidth(s.id, defaultWidthForShape(s.id, vw), vw, vh);
                updatePrefs({ shape: s.id, sizePx: nextW });
                setDockShapesOpen(false);
              }}
            >
              <PartyShapeIcon shape={s.id} size={15} />
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      )}
      {prefs.mode === 'float' && (
        <div className="muted small p-call-pinch-tip">Pinch overlay to resize · drag to side edge to stash</div>
      )}
      {!canCapture && (
        <div className="muted small p-call-note">
          You can see and hear friends here; to share your own mic/camera open the HTTPS tunnel link or the easyPLAY app.
        </div>
      )}
    </div>
  );
}

/** Mic / camera controls shown inside the Watch Party panel. */
export function PartyCallControls({ call }: { call: PartyMeshCall | null }): JSX.Element {
  return <PartyCallDock call={call} />;
}
