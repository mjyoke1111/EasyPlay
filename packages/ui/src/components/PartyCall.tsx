/**
 * Kosmi-style Watch Party call UI: mic / camera toggles and floating participant tiles that stay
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
  label,
  muted,
  mirror,
  showVideo,
  micOn,
  status
}: {
  stream: MediaStream | null;
  label: string;
  muted: boolean;
  mirror?: boolean;
  showVideo: boolean;
  micOn: boolean;
  status?: string;
}): JSX.Element {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream, showVideo, micOn]);
  const initial = (label || '?').trim().slice(0, 1).toUpperCase();
  return (
    <div className={`p-call-tile ${showVideo ? 'has-video' : ''}`}>
      {/* Remote audio plays through this element even when the camera is off */}
      <video ref={ref} autoPlay playsInline muted={muted} className={mirror ? 'mirror' : ''} />
      {!showVideo && <div className="p-call-avatar" aria-hidden="true">{initial}</div>}
      <div className="p-call-label">
        <span>{micOn ? '🎤' : '🔇'}</span>
        <span className="p-call-name">{label}</span>
        {status && status !== 'connected' && status !== 'completed' && <span className="p-call-status">{status}</span>}
      </div>
    </div>
  );
});

/** Floating participant strip (rendered whether or not the Watch Party panel is open). */
export const PartyCallTiles = memo(function PartyCallTiles({ call }: { call: PartyMeshCall | null }): JSX.Element | null {
  useCallVersion(call);
  const [collapsed, setCollapsed] = useState(false);
  if (!call) return null;
  const peers: CallPeer[] = call.list();
  const anyMedia = call.audioOn || call.videoOn || call.screenOn || peers.some((p) => p.audio || p.video || p.screen);
  if (!anyMedia) return null;
  return (
    <div className={`p-call-tiles ${collapsed ? 'collapsed' : ''}`} onClick={(e) => e.stopPropagation()}>
      <button type="button" data-nav className="p-call-collapse" onClick={() => setCollapsed((c) => !c)} title={collapsed ? 'Show cameras' : 'Hide cameras'}>
        {collapsed ? `👥 ${peers.length + 1}` : '▾'}
      </button>
      {!collapsed && (
        <>
          {(call.videoOn || call.screenOn) && (
            <VideoTile stream={call.localStream} label={call.screenOn ? 'Your screen' : 'You'} muted={!call.screenOn} mirror={!call.screenOn} showVideo micOn={call.audioOn} />
          )}
          {peers.map((p) => (
            <VideoTile
              key={p.peerId}
              stream={p.stream}
              label={p.screen ? `${p.name} · screen` : p.name}
              muted={false}
              showVideo={Boolean((p.video || p.screen) && p.stream.getVideoTracks().length > 0)}
              micOn={p.audio}
              status={p.connection}
            />
          ))}
        </>
      )}
    </div>
  );
});

/** Mic / camera controls shown inside the Watch Party panel. */
export function PartyCallControls({ call }: { call: PartyMeshCall | null }): JSX.Element {
  useCallVersion(call);
  const [busy, setBusy] = useState<'' | 'mic' | 'cam' | 'screen'>('');
  if (!call) {
    return <div className="muted small p-call-note">Voice &amp; video chat is not supported on this device&apos;s browser.</div>;
  }
  const canCapture = captureSupported();
  const canScreen = !PARTY_TV_CLASSIC && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  const peers = call.list();
  const toggle = async (kind: 'mic' | 'cam' | 'screen'): Promise<void> => {
    setBusy(kind);
    try {
      if (kind === 'mic') await call.setMic(!call.audioOn);
      else if (kind === 'cam') await call.setCamera(!call.videoOn);
      else if (!PARTY_TV_CLASSIC) await call.setScreen(!call.screenOn);
    } catch (err) {
      const e = err as Error & { name?: string };
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      const label = kind === 'mic' ? 'microphone' : kind === 'cam' ? 'camera' : 'screen';
      toast(denied ? `Allow ${label} sharing to use it in the Watch Party` : (e?.message || `Could not start ${label}`), 'error');
    } finally {
      setBusy('');
    }
  };
  return (
    <div className="p-call-controls">
      <button type="button" data-nav className={`chipbtn ${call.audioOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('mic')}>
        {call.audioOn ? '🎤 Mic on' : '🔇 Join voice'}
      </button>
      <button type="button" data-nav className={`chipbtn ${call.videoOn ? 'on' : ''}`} disabled={busy !== '' || !canCapture} onClick={() => void toggle('cam')}>
        {call.videoOn ? '📷 Camera on' : '📷 Camera'}
      </button>
      <button type="button" data-nav className={`chipbtn ${call.screenOn ? 'on' : ''}`} disabled={busy !== '' || !canScreen} onClick={() => void toggle('screen')}>
        {call.screenOn ? '🖥 Sharing screen' : '🖥 Share screen'}
      </button>
      <span className="muted small">
        {peers.length ? `${peers.filter((p) => p.audio || p.video || p.screen).length}/${peers.length} friends on voice/video` : 'Waiting for friends…'}
      </span>
      {!canCapture && (
        <div className="muted small p-call-note">
          You can see and hear friends here; to share your own mic/camera open the HTTPS tunnel link or the easyPLAY app.
        </div>
      )}
    </div>
  );
}
