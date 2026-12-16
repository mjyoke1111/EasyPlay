/**
 * easyPLAY Watch Party call UI: mic / camera toggles and floating participant tiles that stay
 * on screen above the player while everyone watches in sync.
 */
import { memo, useEffect, useRef, useState } from 'react';
import { toast } from '../store';
import type { CallPeer, PartyMeshCall } from '../party-call';
import { sendToServer } from '../api';
import { loadPartyEngine } from '../tv-vendor';

const PARTY_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;

function rtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
}
function captureSupported(): boolean {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return false;
  return typeof window === 'undefined' || window.isSecureContext !== false;
}

export function usePartyCall(code: string, name: string, hostToken?: string): PartyMeshCall | null {
  const [call, setCall] = useState<PartyMeshCall | null>(null);
  useEffect(() => {
    if (!code || !rtcSupported()) { setCall(null); return; }
    let alive = true;
    let c: PartyMeshCall | null = null;
    void loadPartyEngine().then((m) => {
      if (!alive) return;
      c = new m.PartyMeshCall(code, { name, hostToken, send: sendToServer });
      c.start();
      setCall(c);
    }).catch(() => { if (alive) setCall(null); });
    return () => { alive = false; c?.stop(); setCall(null); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);
  return call;
}

function useCallVersion(call: PartyMeshCall | null): number {
  const [v, setV] = useState(0);
  useEffect(() => (call ? call.subscribe(() => setV((n) => n + 1)) : undefined), [call]);
  return v;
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
  onToggleSpotlight?: () => void;
  flipAction?: () => void;
  flipBusy?: boolean;
  status?: string;
}): JSX.Element {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [localMuted, setLocalMuted] = useState(false);
  const [localVolume, setLocalVolume] = useState(100);
  const [volOpen, setVolOpen] = useState(false);
  const effectiveMuted = muted || (!isSelf && (localMuted || localVolume === 0));

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream, streamVersion, showVideo, micOn]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.muted = effectiveMuted;
    if (!isSelf) el.volume = Math.max(0, Math.min(1, localVolume / 100));
  }, [effectiveMuted, isSelf, localVolume, stream]);

  const initial = (label || '?').trim().slice(0, 1).toUpperCase();
  const peerMuted = localMuted || localVolume === 0;
  return (
    <div
      className={`p-call-tile ${showVideo ? 'has-video' : ''} ${speaking ? 'is-speaking' : ''} ${spotlight ? 'is-spotlight' : ''}`}
      onClick={onToggleSpotlight}
    >
      {/* Remote audio plays through this element even when the camera is off */}
      <video
        ref={ref}
        autoPlay
        playsInline
        muted={effectiveMuted}
        className={mirror ? 'mirror' : ''}
        onLoadedMetadata={() => {
          const el = ref.current;
          if (el && stream) void el.play().catch(() => undefined);
        }}
      />
      {!showVideo && <div className="p-call-avatar" aria-hidden="true">{initial}</div>}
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
        {status && status !== 'connected' && status !== 'completed' && <span className="p-call-status">{status}</span>}
      </div>
    </div>
  );
});

function hasLiveVideoTrack(stream: MediaStream | null): boolean {
  if (!stream || typeof stream.getVideoTracks !== 'function') return false;
  return stream.getVideoTracks().some((t) => t.readyState !== 'ended');
}

/** Embedded Split-Theatre Watch Party participant grid inside the docked lounge. */
export const PartyCallGrid = memo(function PartyCallGrid({ call }: { call: PartyMeshCall | null }): JSX.Element | null {
  useCallVersion(call);
  const [flipBusy, setFlipBusy] = useState(false);
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  const peers: CallPeer[] = call ? call.list() : [];
  const anyActive = Boolean(call && (call.audioOn || call.videoOn || call.screenOn || peers.some((p) => p.audio || p.video || p.screen)));

  useEffect(() => {
    if (!spotlightId) return;
    if (!anyActive || (spotlightId !== 'self' && !peers.some((p) => p.peerId === spotlightId))) {
      setSpotlightId(null);
    }
  }, [spotlightId, anyActive, peers]);

  if (!call || !anyActive) return null;
  const localShowVideo = Boolean((call.videoOn || call.screenOn) && (hasLiveVideoTrack(call.localStream) || call.videoOn || call.screenOn));
  const toggleSpotlight = (id: string): void => setSpotlightId((cur) => (cur === id ? null : id));
  const doFlip = (): void => {
    setFlipBusy(true);
    void call.flipCamera().catch((err) => {
      toast((err as Error)?.message || 'Could not switch camera', 'error');
    }).finally(() => setFlipBusy(false));
  };
  return (
    <div className={`p-call-grid ${peers.length === 0 ? 'solo' : ''} ${spotlightId ? 'has-spotlight' : ''}`}>
      <VideoTile
        stream={call.localStream}
        streamVersion={call.localStreamVersion}
        label={call.screenOn ? 'Your screen' : 'You'}
        muted={!call.screenOn}
        isSelf
        mirror={call.videoOn && !call.screenOn && call.facingMode === 'user'}
        showVideo={localShowVideo}
        micOn={call.audioOn}
        speaking={call.isSpeaking('self')}
        spotlight={spotlightId === 'self'}
        onToggleSpotlight={() => toggleSpotlight('self')}
        flipAction={call.videoOn && !call.screenOn ? doFlip : undefined}
        flipBusy={flipBusy}
      />
      {peers.map((p) => (
        <VideoTile
          key={p.peerId}
          stream={p.stream}
          label={p.screen ? `${p.name} · screen` : p.name}
          muted={false}
          showVideo={Boolean((p.video || p.screen) && hasLiveVideoTrack(p.stream))}
          micOn={p.audio}
          speaking={p.speaking}
          spotlight={spotlightId === p.peerId}
          onToggleSpotlight={() => toggleSpotlight(p.peerId)}
          status={p.connection}
        />
      ))}
    </div>
  );
});

/** Floating participant strip (rendered ONLY when the Watch Party panel is minimized). */
export const PartyCallTiles = memo(function PartyCallTiles({
  call,
  panelOpen,
  onReopen
}: {
  call: PartyMeshCall | null;
  panelOpen?: boolean;
  onReopen?: () => void;
}): JSX.Element | null {
  useCallVersion(call);
  const [collapsed, setCollapsed] = useState(false);
  if (!call || panelOpen) return null;
  const peers: CallPeer[] = call.list();
  const anyMedia = call.audioOn || call.videoOn || call.screenOn || peers.some((p) => p.audio || p.video || p.screen);
  if (!anyMedia) return null;
  const localShowVideo = Boolean((call.videoOn || call.screenOn) && (hasLiveVideoTrack(call.localStream) || call.videoOn || call.screenOn));
  return (
    <div className={`p-call-tiles ${collapsed ? 'collapsed' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="p-call-tiles-head">
        {onReopen && (
          <button type="button" data-nav className="p-call-collapse" onClick={onReopen} title="Open Watch Party panel">
            🍿 Lounge
          </button>
        )}
        <button type="button" data-nav className="p-call-collapse" onClick={() => setCollapsed((c) => !c)} title={collapsed ? 'Show cameras' : 'Hide cameras'}>
          {collapsed ? `👥 ${peers.length + 1}` : '▾'}
        </button>
      </div>
      {!collapsed && (
        <>
          {(call.videoOn || call.screenOn) && (
            <VideoTile
              stream={call.localStream}
              streamVersion={call.localStreamVersion}
              label={call.screenOn ? 'Your screen' : 'You'}
              muted={!call.screenOn}
              isSelf
              mirror={!call.screenOn && call.facingMode === 'user'}
              showVideo={localShowVideo}
              micOn={call.audioOn}
              speaking={call.isSpeaking('self')}
            />
          )}
          {peers.map((p) => (
            <VideoTile
              key={p.peerId}
              stream={p.stream}
              label={p.screen ? `${p.name} · screen` : p.name}
              muted={false}
              showVideo={Boolean((p.video || p.screen) && hasLiveVideoTrack(p.stream))}
              micOn={p.audio}
              speaking={p.speaking}
              status={p.connection}
            />
          ))}
        </>
      )}
    </div>
  );
});

/** Pinned bottom media bar inside the Watch Party lounge. */
export function PartyCallDock({ call }: { call: PartyMeshCall | null }): JSX.Element {
  useCallVersion(call);
  const [busy, setBusy] = useState<'' | 'mic' | 'cam' | 'screen' | 'flip'>('');
  if (!call) {
    return <div className="muted small p-call-note">Voice &amp; video chat is not supported on this device&apos;s browser.</div>;
  }
  const canCapture = captureSupported();
  const canScreen = !PARTY_TV_CLASSIC && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  const peers = call.list();
  const toggle = async (kind: 'mic' | 'cam' | 'screen' | 'flip'): Promise<void> => {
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
  };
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
