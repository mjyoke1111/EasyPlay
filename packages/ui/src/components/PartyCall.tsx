/**
 * Kosmi-style Watch Party call UI: mic / camera toggles and floating participant tiles that stay
 * on screen above the player while everyone watches in sync.
 */
import { memo, useEffect, useRef, useState } from 'react';
import { toast } from '../store';
import type { CallPeer, PartyMeshCall } from '../party-call';
import { sendToServer } from '../api';
import { loadPartyEngine } from '../tv-vendor';

function rtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
}
function captureSupported(): boolean {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return false;
  return typeof window === 'undefined' || window.isSecureContext !== false;
}

export function usePartyCall(code: string, name: string): PartyMeshCall | null {
  const [call, setCall] = useState<PartyMeshCall | null>(null);
  useEffect(() => {
    if (!code || !rtcSupported()) { setCall(null); return; }
    let alive = true;
    let c: PartyMeshCall | null = null;
    void loadPartyEngine().then((m) => {
      if (!alive) return;
      c = new m.PartyMeshCall(code, { name, send: sendToServer });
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
export function PartyCallTiles({ call }: { call: PartyMeshCall | null }): JSX.Element | null {
  useCallVersion(call);
  const [collapsed, setCollapsed] = useState(false);
  if (!call) return null;
  const peers: CallPeer[] = call.list();
  const anyMedia = call.audioOn || call.videoOn || peers.some((p) => p.audio || p.video);
  if (!anyMedia) return null;
  return (
    <div className={`p-call-tiles ${collapsed ? 'collapsed' : ''}`} onClick={(e) => e.stopPropagation()}>
      <button type="button" data-nav className="p-call-collapse" onClick={() => setCollapsed((c) => !c)} title={collapsed ? 'Show cameras' : 'Hide cameras'}>
        {collapsed ? `👥 ${peers.length + 1}` : '▾'}
      </button>
      {!collapsed && (
        <>
          {call.videoOn && (
            <VideoTile stream={call.localStream} label="You" muted mirror showVideo micOn={call.audioOn} />
          )}
          {peers.map((p) => (
            <VideoTile
              key={p.peerId}
              stream={p.stream}
              label={p.name}
              muted={false}
              showVideo={p.video && p.stream.getVideoTracks().length > 0}
              micOn={p.audio}
              status={p.connection}
            />
          ))}
        </>
      )}
    </div>
  );
}

/** Mic / camera controls shown inside the Watch Party panel. */
export function PartyCallControls({ call }: { call: PartyMeshCall | null }): JSX.Element {
  useCallVersion(call);
  const [busy, setBusy] = useState<'' | 'mic' | 'cam'>('');
  if (!call) {
    return <div className="muted small p-call-note">Voice &amp; video chat is not supported on this device&apos;s browser.</div>;
  }
  const canCapture = captureSupported();
  const peers = call.list();
  const toggle = async (kind: 'mic' | 'cam'): Promise<void> => {
    setBusy(kind);
    try {
      if (kind === 'mic') await call.setMic(!call.audioOn);
      else await call.setCamera(!call.videoOn);
    } catch (err) {
      const e = err as Error & { name?: string };
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      toast(denied ? `Allow ${kind === 'mic' ? 'microphone' : 'camera'} access to join with ${kind === 'mic' ? 'voice' : 'video'}` : (e?.message || 'Could not start media'), 'error');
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
      <span className="muted small">
        {peers.length ? `${peers.filter((p) => p.audio || p.video).length}/${peers.length} friends on voice/video` : 'Waiting for friends…'}
      </span>
      {!canCapture && (
        <div className="muted small p-call-note">
          You can see and hear friends here; to share your own mic/camera open the HTTPS tunnel link or the easyPLAY app.
        </div>
      )}
    </div>
  );
}
