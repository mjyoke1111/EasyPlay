/**
 * easyPLAY Watch Party call UI: mic / camera toggles, floating voice-reactive camera bubbles
 * (circle or box, S/M/L, corner snap & drag-to-reposition) and docked lounge grid.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '../store';
import type { CallPeer, PartyMeshCall } from '../party-call';
import { sendToServer } from '../api';
import { loadPartyEngine } from '../tv-vendor';

const PARTY_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

export type PartyCamShape = 'circle' | 'box';
export type PartyCamSize = 'sm' | 'md' | 'lg';
export type PartyCamMode = 'float' | 'dock';
export type PartyCamCorner = 'tl' | 'tr' | 'bl' | 'br';

export interface PartyCamPrefs {
  shape: PartyCamShape;
  size: PartyCamSize;
  mode: PartyCamMode;
  corner: PartyCamCorner;
}

const PREF_SHAPE_KEY = 'easyplay.partyCamShape';
const PREF_SIZE_KEY = 'easyplay.partyCamSize';
const PREF_MODE_KEY = 'easyplay.partyCamMode';
const PREF_CORNER_KEY = 'easyplay.partyCamCorner';
const PREF_EVENT = 'easyplay:party-cam-prefs';

const CORNER_ORDER: ReadonlyArray<PartyCamCorner> = ['tl', 'tr', 'br', 'bl'];
const SIZE_ORDER: ReadonlyArray<PartyCamSize> = ['sm', 'md', 'lg'];

function readPref<T extends string>(key: string, allowed: ReadonlyArray<T>, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    return raw && (allowed as ReadonlyArray<string>).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

export function readPartyCamPrefs(): PartyCamPrefs {
  return {
    shape: readPref(PREF_SHAPE_KEY, ['circle', 'box'], 'circle'),
    size: readPref(PREF_SIZE_KEY, SIZE_ORDER, 'md'),
    mode: readPref(PREF_MODE_KEY, ['float', 'dock'], 'float'),
    corner: readPref(PREF_CORNER_KEY, CORNER_ORDER, 'tl')
  };
}

export function writePartyCamPrefs(patch: Partial<PartyCamPrefs>): PartyCamPrefs {
  try {
    if (typeof localStorage !== 'undefined') {
      if (patch.shape) localStorage.setItem(PREF_SHAPE_KEY, patch.shape);
      if (patch.size) localStorage.setItem(PREF_SIZE_KEY, patch.size);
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
      className={`p-call-tile ${shape === 'circle' ? 'is-circle' : 'is-box'} ${showVideo ? 'has-video' : ''} ${isSpeakingNow ? 'is-speaking' : ''} ${spotlight ? 'is-spotlight' : ''}`}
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
            {peerMuted ? '🔇' : '🔊'}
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
              ↺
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
              ⛶
            </button>
          )}
        </div>
      )}
      <div className="p-call-label">
        <span>{micOn ? '🎤' : '🔇'}</span>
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
  let rightInset = 0;
  if (panelOpen && parentRect.width >= 720) {
    const partyEl = parent.querySelector('.p-party') as HTMLElement | null;
    const partyRect = partyEl?.getBoundingClientRect();
    rightInset = partyRect && partyRect.width > 0 ? partyRect.width : 344;
  }
  const pad = 8;
  const maxLeft = Math.max(pad, parentRect.width - rightInset - elRect.width - pad);
  const maxTop = Math.max(pad, parentRect.height - elRect.height - pad);
  return {
    left: Math.round(Math.max(pad, Math.min(maxLeft, rawLeft))),
    top: Math.round(Math.max(pad, Math.min(maxTop, rawTop)))
  };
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
  const [collapsed, setCollapsed] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [dragPos, setDragPos] = useState<{ left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const tilesRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef(0);
  const toolsTimerRef = useRef(0);
  const hoverTimerRef = useRef(0);
  const openedByHoverRef = useRef(false);
  const panelOpenRef = useRef(Boolean(panelOpen));
  panelOpenRef.current = Boolean(panelOpen);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const toolsOpenRef = useRef(toolsOpen);
  toolsOpenRef.current = toolsOpen;

  const clearToolsTimers = useCallback((): void => {
    window.clearTimeout(toolsTimerRef.current);
    window.clearTimeout(hoverTimerRef.current);
  }, []);

  const scheduleToolsHide = useCallback((ms = 3500): void => {
    window.clearTimeout(toolsTimerRef.current);
    toolsTimerRef.current = window.setTimeout(() => {
      openedByHoverRef.current = false;
      setToolsOpen(false);
    }, ms);
  }, []);

  const peers: CallPeer[] = call ? call.list() : [];
  const localActive = Boolean(call && (call.audioOn || call.videoOn || call.screenOn));
  const anyMedia = Boolean(call && (localActive || peers.some((p) => p.audio || p.video || p.screen)));
  const visible = Boolean(call && anyMedia && (!panelOpen || prefs.mode === 'float'));

  useEffect(() => {
    if (!visible) {
      clearToolsTimers();
      openedByHoverRef.current = false;
      setToolsOpen(false);
    }
  }, [visible, clearToolsTimers]);

  useEffect(() => () => {
    clearToolsTimers();
  }, [clearToolsTimers]);

  useEffect(() => {
    if (!toolsOpen) return;
    const onDocDown = (e: PointerEvent): void => {
      const el = tilesRef.current;
      if (el && !el.contains(e.target as Node)) {
        clearToolsTimers();
        openedByHoverRef.current = false;
        setToolsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDocDown, true);
    return () => document.removeEventListener('pointerdown', onDocDown, true);
  }, [toolsOpen, clearToolsTimers]);

  useEffect(() => {
    if (!visible) return;
    const el = tilesRef.current;
    if (!el) return;

    let moveFn: ((ev: PointerEvent) => void) | null = null;
    let upFn: ((ev: PointerEvent) => void) | null = null;
    let cancelFn: ((ev: PointerEvent) => void) | null = null;

    const onPointerDown = (e: PointerEvent): void => {
      if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
      // Prevent .player native touch gesture handler & HUD wake from hijacking cam controls or bubble taps
      e.stopPropagation();
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, input, select, textarea, a, .p-call-vol, .p-call-tiles-head')) {
        return;
      }
      const parent = (el.offsetParent as HTMLElement | null) ?? (el.closest('.player') as HTMLElement | null);
      if (!parent) return;
      const parentRect = parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const initLeft = elRect.left - parentRect.left;
      const initTop = elRect.top - parentRect.top;
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      let moved = false;

      const onMove = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < 6) return;
          moved = true;
          suppressClickRef.current = true;
          setDragging(true);
          try { el.setPointerCapture?.(pointerId); } catch { /* optional */ }
        }
        setDragPos(clampFloatingCoords(initLeft + dx, initTop + dy, el, panelOpenRef.current));
      };

      const onFinish = (ev: PointerEvent, canceled: boolean): void => {
        if (ev.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        moveFn = null;
        upFn = null;
        cancelFn = null;
        if (moved) {
          try { el.releasePointerCapture?.(pointerId); } catch { /* optional */ }
          setDragging(false);
          window.clearTimeout(suppressTimerRef.current);
          suppressTimerRef.current = window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 90);
        } else if (!canceled && !collapsedRef.current) {
          if (ev.pointerType === 'mouse' && openedByHoverRef.current) {
            openedByHoverRef.current = false;
            scheduleToolsHide(3500);
          } else {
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
      const onUp = (ev: PointerEvent): void => onFinish(ev, false);
      const onCancel = (ev: PointerEvent): void => onFinish(ev, true);

      moveFn = onMove;
      upFn = onUp;
      cancelFn = onCancel;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    };

    el.addEventListener('pointerdown', onPointerDown);
    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      if (moveFn) window.removeEventListener('pointermove', moveFn);
      if (upFn) window.removeEventListener('pointerup', upFn);
      if (cancelFn) window.removeEventListener('pointercancel', cancelFn);
      window.clearTimeout(suppressTimerRef.current);
    };
  }, [visible, clearToolsTimers, scheduleToolsHide]);

  const hasDragPos = dragPos !== null;

  useEffect(() => {
    if (!visible || !hasDragPos) return;
    const reclamp = (): void => {
      const el = tilesRef.current;
      if (!el) return;
      setDragPos((cur) => {
        if (!cur) return cur;
        const next = clampFloatingCoords(cur.left, cur.top, el, Boolean(panelOpen));
        return next.left === cur.left && next.top === cur.top ? cur : next;
      });
    };
    const raf = window.requestAnimationFrame(reclamp);
    window.addEventListener('resize', reclamp);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', reclamp);
    };
  }, [visible, panelOpen, prefs.shape, prefs.size, collapsed, hasDragPos]);

  if (!visible || !call) return null;

  const canCapture = captureSupported();
  const localShowVideo = Boolean((call.videoOn || call.screenOn) && (hasLiveVideoTrack(call.localStream) || call.videoOn || call.screenOn));
  const totalCount = peers.length + (localActive ? 1 : 0);
  const nextShape: PartyCamShape = prefs.shape === 'circle' ? 'box' : 'circle';
  const nextSize: PartyCamSize = SIZE_ORDER[(SIZE_ORDER.indexOf(prefs.size) + 1) % SIZE_ORDER.length];
  const nextCorner: PartyCamCorner = CORNER_ORDER[(CORNER_ORDER.indexOf(prefs.corner) + 1) % CORNER_ORDER.length];

  const activeSpeaker = peers.find((p) => p.speaking)?.name || (call.isSpeaking('self') ? 'You' : '');
  const runTool = (fn: () => void): void => {
    fn();
    scheduleToolsHide(3500);
  };

  return (
    <div
      ref={tilesRef}
      data-shape={prefs.shape}
      className={`p-call-tiles sz-${prefs.size} corner-${prefs.corner}${dragPos ? ' is-dragged' : ''}${dragging ? ' is-dragging' : ''}${collapsed ? ' collapsed' : ''}${toolsOpen ? ' is-tools-open' : ''}`}
      style={dragPos ? { left: `${dragPos.left}px`, top: `${dragPos.top}px`, right: 'auto', bottom: 'auto' } : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse' || collapsed) return;
        clearToolsTimers();
        if (!toolsOpenRef.current) {
          openedByHoverRef.current = true;
          setToolsOpen(true);
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return;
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
      <div className={`p-call-tiles-head${toolsOpen && !collapsed ? '' : ' is-hidden'}`} aria-hidden={!toolsOpen || collapsed}>
        <button
          type="button"
          data-nav
          className={`p-call-qbtn ${call.audioOn ? 'on' : ''}`}
          disabled={busy !== '' || !canCapture}
          onClick={() => runTool(() => { void toggle('mic'); })}
          title={call.audioOn ? 'Mute mic' : 'Turn mic on'}
          aria-label={call.audioOn ? 'Mute mic' : 'Turn mic on'}
        >
          {call.audioOn ? '🎤' : '🔇'}
        </button>
        <button
          type="button"
          data-nav
          className={`p-call-qbtn ${call.videoOn ? 'on' : ''}`}
          disabled={busy !== '' || !canCapture}
          onClick={() => runTool(() => { void toggle('cam'); })}
          title={call.videoOn ? 'Turn camera off' : 'Turn camera on'}
          aria-label={call.videoOn ? 'Turn camera off' : 'Turn camera on'}
        >
          📷
        </button>
        {call.videoOn && !call.screenOn && (
          <button
            type="button"
            data-nav
            className="p-call-qbtn"
            disabled={busy !== ''}
            onClick={() => runTool(() => { void toggle('flip'); })}
            title="Switch front/back camera"
            aria-label="Switch camera"
          >
            ↺
          </button>
        )}
        <button
          type="button"
          data-nav
          className="p-call-qbtn"
          onClick={() => runTool(() => updatePrefs({ shape: nextShape }))}
          title="Circle or box camera"
          aria-label="Circle or box camera"
        >
          {prefs.shape === 'circle' ? '◯' : '▢'}
        </button>
        <button
          type="button"
          data-nav
          className="p-call-qbtn p-call-qsz"
          onClick={() => runTool(() => updatePrefs({ size: nextSize }))}
          title={`Camera bubble size (${prefs.size.toUpperCase()})`}
          aria-label={`Camera bubble size ${prefs.size.toUpperCase()}`}
        >
          {prefs.size === 'sm' ? 'S' : prefs.size === 'md' ? 'M' : 'L'}
        </button>
        <button
          type="button"
          data-nav
          className="p-call-qbtn"
          onClick={() => runTool(() => {
            setDragPos(null);
            updatePrefs({ corner: nextCorner });
          })}
          title="Move camera corner"
          aria-label="Move camera corner"
        >
          ✥
        </button>
        {!panelOpen && onReopen && (
          <button
            type="button"
            data-nav
            className="p-call-collapse p-call-lounge-btn"
            onClick={() => {
              clearToolsTimers();
              setToolsOpen(false);
              onReopen();
            }}
            title="Open Watch Party panel"
          >
            🍿 Lounge{unread && unread > 0 ? <span className="p-party-unread">{unread}</span> : null}
          </button>
        )}
        <button
          type="button"
          data-nav
          className="p-call-collapse"
          onClick={() => {
            clearToolsTimers();
            openedByHoverRef.current = false;
            setToolsOpen(false);
            setCollapsed(true);
          }}
          title="Hide cameras"
          aria-label="Hide cameras"
        >
          ▾
        </button>
      </div>
      {collapsed && (
        <div
          role="button"
          tabIndex={0}
          data-nav
          className={`p-call-orb${activeSpeaker ? ' is-speaking' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setCollapsed(false);
            setToolsOpen(true);
            scheduleToolsHide(3500);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setCollapsed(false);
              setToolsOpen(true);
              scheduleToolsHide(3500);
            }
          }}
          title="Show cameras"
          aria-label="Show cameras"
        >
          <span className="p-call-orb-count">👥 {Math.max(1, totalCount)}</span>
          {activeSpeaker && <span className="p-call-orb-spk">{activeSpeaker}</span>}
        </div>
      )}
      {!collapsed && (
        <div className="p-call-tiles-list">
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
      )}
    </div>
  );
});

/** Pinned bottom media bar inside the Watch Party lounge. */
export function PartyCallDock({ call }: { call: PartyMeshCall | null }): JSX.Element {
  useCallVersion(call);
  const [prefs, updatePrefs] = usePartyCamPrefs();
  const { busy, toggle } = useCallMediaActions(call);
  if (!call) {
    return <div className="muted small p-call-note">Voice &amp; video chat is not supported on this device&apos;s browser.</div>;
  }
  const canCapture = captureSupported();
  const canScreen = !PARTY_TV_CLASSIC && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  const peers = call.list();
  return (
    <div className="p-call-dock">
      <button type="button" data-nav className={`chipbtn ${call.audioOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('mic')}>
        {call.audioOn ? '🎤 Mic on' : '🔇 Mic'}
      </button>
      <button type="button" data-nav className={`chipbtn ${call.videoOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('cam')}>
        {call.videoOn ? '📷 Cam on' : '📷 Cam'}
      </button>
      {call.videoOn && !call.screenOn && (
        <button type="button" data-nav className="chipbtn" disabled={busy !== ''} onClick={() => void toggle('flip')} title="Switch front/back camera">
          ↺ Flip
        </button>
      )}
      {canScreen && (
        <button type="button" data-nav className={`chipbtn ${call.screenOn ? 'on' : ''}`} disabled={busy !== ''} onClick={() => void toggle('screen')}>
          {call.screenOn ? '🖥 Sharing' : '🖥 Screen'}
        </button>
      )}
      {peers.length === 0 && !call.audioOn && !call.videoOn && (
        <span className="muted small">Tap Mic or Cam to appear</span>
      )}
      <div className="p-call-prefs">
        <button
          type="button"
          data-nav
          className={`chipbtn p-call-pref-btn ${prefs.shape === 'circle' ? 'on' : ''}`}
          onClick={() => updatePrefs({ shape: prefs.shape === 'circle' ? 'box' : 'circle' })}
          aria-label="Camera bubble shape"
          title="Circle or box camera bubble"
        >
          {prefs.shape === 'circle' ? '◯ Circle' : '▢ Box'}
        </button>
        <button
          type="button"
          data-nav
          className={`chipbtn p-call-pref-btn ${prefs.mode === 'float' ? 'on' : ''}`}
          onClick={() => updatePrefs({ mode: prefs.mode === 'float' ? 'dock' : 'float' })}
          aria-label="Camera placement"
          title="Float over video or dock in sidebar"
        >
          {prefs.mode === 'float' ? '🫧 Float' : '📌 Dock'}
        </button>
        <div className="p-call-size-grp" role="group" aria-label="Camera bubble size">
          {SIZE_ORDER.map((sz) => (
            <button
              key={sz}
              type="button"
              data-nav
              className={`chipbtn p-call-size-btn ${prefs.size === sz ? 'on' : ''}`}
              aria-pressed={prefs.size === sz}
              title={`Bubble size ${sz.toUpperCase()}`}
              onClick={() => updatePrefs({ size: sz })}
            >
              {sz.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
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
