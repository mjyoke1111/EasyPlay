/**
 * Modular Cinema Player v3 Overlays:
 * - WatchPartyOverlay: create/join 6-char room, live clock-drift playback sync, floating quick chat
 * - MiniEpgDrawer: in-player Live TV EPG guide with Now/Next progress bars & instant channel zap
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { PartyCallControls, PartyCallTiles, usePartyCall } from './PartyCall';
import { api, clientIdentity, copyText, isStandaloneMode, sendToServer, serverBase, type PartyRoomInfo, type PartyState, type PlayerRequest } from '../api';
import { openPlayer, toast } from '../store';
import { qrSvg, type EpgProgram } from '@easyplay/core';

export interface PartyChatMsg {
  name: string;
  text: string;
  at: number;
}

export interface WatchPartyOverlayProps {
  open: boolean;
  onClose: () => void;
  req: PlayerRequest;
  playing: boolean;
  time: number;
  speed: number;
  onSyncApply: (targetSec: number, shouldPlay: boolean, rate: number) => void;
  onPartyChange?: (info: { code: string; members: number } | null) => void;
}

function hostStore(code: string, token?: string): string {
  const k = `easyplay.partyHost.${code.toUpperCase()}`;
  try {
    if (!code) return '';
    if (token === undefined) return sessionStorage.getItem(k) || '';
    if (token) sessionStorage.setItem(k, token); else sessionStorage.removeItem(k);
  } catch { /* private mode */ }
  return '';
}
const loadHostToken = (c: string): string => hostStore(c);
const saveHostToken = (c: string, t: string): void => { hostStore(c, t); };
const clearHostToken = (c: string): void => { hostStore(c, ''); };

function fmtClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export const WatchPartyOverlay = memo(function WatchPartyOverlay({
  open,
  onClose,
  req,
  playing,
  time,
  speed,
  onSyncApply,
  onPartyChange
}: WatchPartyOverlayProps): JSX.Element | null {
  const [code, setCode] = useState<string>(() => (req.partyCode || '').trim().toUpperCase());
  const [hostToken, setHostToken] = useState<string>(() => req.partyHostToken || '');
  const [createGuestControl, setCreateGuestControl] = useState(false);
  const [guestControlEnabled, setGuestControlEnabled] = useState(false);
  const [joinInput, setJoinInput] = useState('');
  const [members, setMembers] = useState(1);
  const [busy, setBusy] = useState(false);
  const [chatOpen, setChatOpen] = useState(true);
  const [qrOpen, setQrOpen] = useState(true);
  const [chatInput, setChatInput] = useState('');
  const [messages, setMessages] = useState<PartyChatMsg[]>([]);
  const [syncDriftMs, setSyncDriftMs] = useState<number | null>(null);
  const [roster, setRoster] = useState<Array<{ peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean }>>([]);
  const [locked, setLocked] = useState(false);
  const [reactions, setReactions] = useState<Array<{ id: number; emoji: string; name: string }>>([]);
  const myPeerIdRef = useRef('');
  const reactionSeqRef = useRef(0);

  const me = useMemo(() => clientIdentity(), []);
  const call = usePartyCall(code, me.name, hostToken);
  const codeRef = useRef(code);
  codeRef.current = code;
  const hostTokenRef = useRef(hostToken);
  hostTokenRef.current = hostToken;
  const guestControlRef = useRef(guestControlEnabled);
  guestControlRef.current = guestControlEnabled;
  const timeRef = useRef(time);
  timeRef.current = time;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const suppressBroadcastUntilRef = useRef(0);
  const lastBroadcastKeyRef = useRef('');
  const lastGuestStateRef = useRef({ playing, speed, time });
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const onSyncApplyRef = useRef(onSyncApply);
  onSyncApplyRef.current = onSyncApply;
  const onPartyChangeRef = useRef(onPartyChange);
  onPartyChangeRef.current = onPartyChange;

  const inviteUrl = useMemo(() => {
    if (!code || isStandaloneMode()) return '';
    const origin =
      typeof location !== 'undefined' && /^https?:$/i.test(location.protocol) && location.origin && location.origin !== 'null'
        ? location.origin
        : serverBase() || (typeof location !== 'undefined' ? location.origin : '');
    return origin ? `${origin.replace(/\/+$/, '')}/#/party/${code}` : '';
  }, [code]);

  const inviteQrDataUri = useMemo(() => {
    if (!inviteUrl) return '';
    try {
      return `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(inviteUrl, 120))}`;
    } catch {
      return '';
    }
  }, [inviteUrl]);

  useEffect(() => {
    onPartyChangeRef.current?.(code ? { code, members } : null);
  }, [code, members]);

  // Restore host identity after a refresh / reconnect for the same room code.
  useEffect(() => {
    if (!code || hostToken) return;
    const saved = loadHostToken(code);
    if (saved) setHostToken(saved);
  }, [code, hostToken]);

  useEffect(() => () => {
    if (codeRef.current) sendToServer({ type: 'party:leave', code: codeRef.current });
  }, []);

  // Auto-join if req came with partyCode (reset state when switched to a different room)
  useEffect(() => {
    const initial = (req.partyCode || '').trim().toUpperCase();
    if (!initial) return;
    if (codeRef.current && codeRef.current !== initial) {
      sendToServer({ type: 'party:leave', code: codeRef.current });
      setMessages([]);
      setRoster([]);
      setReactions([]);
      setSyncDriftMs(null);
    }
    setCode(initial);
    setHostToken(loadHostToken(initial));
    sendToServer({ type: 'party:join', code: initial, name: me.name, hostToken: loadHostToken(initial) });
    void api.party.get(initial).then((room) => {
      setMembers(room.members || 1);
      setGuestControlEnabled(Boolean(room.allowGuestControl));
      setLocked(Boolean(room.locked));
      setRoster(Array.isArray(room.roster) ? room.roster : []);
      applyRemoteState(room.state, room.serverTimeMs);
    }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.partyCode]);

  const applyRemoteState = (state: PartyState | undefined, serverTimeMs?: number): void => {
    if (!state || typeof state.time !== 'number') return;
    const now = Date.now();
    const elapsedSec = state.playing && serverTimeMs ? Math.max(0, (now - serverTimeMs) / 1000) : 0;
    const expectedSec = Math.max(0, state.time + elapsedSec * (state.rate || 1));
    const drift = expectedSec - timeRef.current;
    setSyncDriftMs(Math.round(drift * 1000));
    const needSeek = Math.abs(drift) > 1.25;
    const needPlayToggle = Boolean(state.playing) !== playingRef.current;
    const needRate = Boolean(state.rate && Math.abs(state.rate - speedRef.current) > 0.05);
    if (needSeek || needPlayToggle || needRate) {
      suppressBroadcastUntilRef.current = now + 900;
      lastGuestStateRef.current = {
        playing: Boolean(state.playing),
        speed: state.rate || 1,
        time: needSeek ? expectedSec : timeRef.current
      };
      onSyncApplyRef.current(needSeek ? expectedSec : timeRef.current, Boolean(state.playing), state.rate || 1);
    }
  };

  // Listen to WS party broadcasts forwarded by App.tsx
  useEffect(() => {
    if (!code) return;
    const on = (name: string, fn: (d: Record<string, any>) => void): [string, EventListener] => {
      const h = (ev: Event): void => {
        const d = (ev as CustomEvent<Record<string, any>>).detail;
        if (d && (!d.code || String(d.code).toUpperCase() === codeRef.current)) fn(d);
      };
      window.addEventListener(name, h);
      return [name, h];
    };
    const ls = [
      on('easyplay:party-sync', (d) => {
        if (typeof d.members === 'number') setMembers(d.members);
        if (typeof d.allowGuestControl === 'boolean') setGuestControlEnabled(d.allowGuestControl);
        if (typeof d.locked === 'boolean') setLocked(d.locked);
        if (Array.isArray(d.roster)) setRoster(d.roster);
        const allowRemote = guestControlRef.current && Date.now() >= suppressBroadcastUntilRef.current;
        if (!hostTokenRef.current || allowRemote || Math.abs((d.state?.time ?? timeRef.current) - timeRef.current) > 2.5) applyRemoteState(d.state, d.serverTimeMs);
      }),
      on('easyplay:party-chat', (d) => {
        if (!d.text) return;
        setMessages((p) => [...p.slice(-49), { name: d.name || 'Guest', text: String(d.text), at: d.at || Date.now() }]);
      }),
      on('easyplay:party-members', (d) => {
        if (typeof d.members === 'number') setMembers(d.members);
        if (Array.isArray(d.roster)) setRoster(d.roster);
      }),
      on('easyplay:party-welcome', (d) => { if (d.peerId) myPeerIdRef.current = d.peerId; }),
      on('easyplay:party-history', (d) => {
        if (!Array.isArray(d.messages)) return;
        setMessages(d.messages.slice(-50).filter((m: { text?: string }) => m.text).map((m: { name?: string; text?: string; at?: number }) => ({ name: m.name || 'Guest', text: String(m.text), at: m.at || Date.now() })));
      }),
      on('easyplay:party-reaction', (d) => {
        if (!d.emoji) return;
        const id = ++reactionSeqRef.current;
        setReactions((p) => [...p.slice(-14), { id, emoji: String(d.emoji), name: d.name || 'Guest' }]);
        window.setTimeout(() => setReactions((p) => p.filter((r) => r.id !== id)), 3200);
      }),
      on('easyplay:party-settings', (d) => {
        if (typeof d.locked === 'boolean') setLocked(d.locked);
        if (typeof d.allowGuestControl === 'boolean') setGuestControlEnabled(d.allowGuestControl);
      }),
      on('easyplay:party-kicked', () => {
        toast('You were removed from the Watch Party by the host', 'error');
        setCode(''); setHostToken(''); setMembers(1); setMessages([]); setRoster([]); setSyncDriftMs(null);
        clearHostToken(codeRef.current);
      }),
      on('easyplay:party-error', (d) => {
        const raw = String(d.error || d.message || '').trim();
        const hostOnly = d.status === 403 || /host|forbidden|token/i.test(raw);
        toast(hostOnly ? 'Only the Watch Party host can control playback' : (raw || 'Watch Party error'), 'error');
      })
    ];
    return () => { for (const [n, h] of ls) window.removeEventListener(n, h); };
  }, [code]);

  // Instant play/pause/seek broadcast (host with hostToken, or guest ONLY when guestControlEnabled)
  useEffect(() => {
    if (!code) return;
    if (!hostToken && !guestControlEnabled) return;
    const now = Date.now();
    if (now < suppressBroadcastUntilRef.current) {
      lastGuestStateRef.current = { playing, speed, time };
      return;
    }
    if (hostToken) {
      const key = `${playing ? 1 : 0}:${speed}:${Math.round(time / 2)}`;
      if (key === lastBroadcastKeyRef.current) return;
      lastBroadcastKeyRef.current = key;
      sendToServer({ type: 'party:state', code, hostToken, playing, time, rate: speed });
      return;
    }
    // Guest with guest control enabled: broadcast only on explicit play/pause, rate change, or seek jump
    const prev = lastGuestStateRef.current;
    const playChanged = prev.playing !== playing;
    const speedChanged = Math.abs(prev.speed - speed) > 0.05;
    const seekJumped = Math.abs(time - prev.time) > 3.5;
    lastGuestStateRef.current = { playing, speed, time };
    if (!playChanged && !speedChanged && !seekJumped) return;
    sendToServer({ type: 'party:state', code, playing, time, rate: speed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, hostToken, guestControlEnabled, playing, speed, Math.floor(time / 3)]);

  useEffect(() => {
    if (!code || !hostToken) return;
    const tmr = window.setInterval(() => {
      if (Date.now() < suppressBroadcastUntilRef.current) return;
      const token = hostTokenRef.current;
      if (!token) return;
      sendToServer({ type: 'party:state', code: codeRef.current, hostToken: token, playing: playingRef.current, time: timeRef.current, rate: speedRef.current });
    }, 5000);
    return () => window.clearInterval(tmr);
  }, [code, hostToken]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [messages.length]);

  const createRoom = async (): Promise<void> => {
    if (req.url.startsWith('blob:')) {
      toast('Watch Party needs a network or server-indexed Local Media stream', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await api.party.create({
        title: req.name || req.title || 'easyPLAY',
        url: req.url,
        type: req.type,
        headers: req.headers,
        hostName: me.name,
        allowGuestControl: createGuestControl
      });
      const guestCtrl = Boolean(res.allowGuestControl !== undefined ? res.allowGuestControl : createGuestControl);
      setCode(res.code);
      setHostToken(res.hostToken);
      saveHostToken(res.code, res.hostToken);
      setGuestControlEnabled(guestCtrl);
      setLocked(Boolean((res as { locked?: boolean }).locked));
      setMembers(res.members || 1);
      setQrOpen(true);
      sendToServer({ type: 'party:join', code: res.code, name: me.name, hostToken: res.hostToken });
      sendToServer({ type: 'party:state', code: res.code, hostToken: res.hostToken, playing: playingRef.current, time: timeRef.current, rate: speedRef.current });
      void copyText(res.code);
      toast(`Watch Party ${res.code} created (code copied!)`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not create Watch Party', 'error');
    } finally {
      setBusy(false);
    }
  };

  const joinRoom = async (): Promise<void> => {
    const clean = joinInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length < 4) { toast('Enter a valid room code', 'error'); return; }
    setBusy(true);
    try {
      const room: PartyRoomInfo = await api.party.get(clean);
      setJoinInput('');
      if (room.url && room.url !== req.url) {
        const savedHost = loadHostToken(room.code);
        openPlayer({
          url: room.url,
          title: room.title || `Watch Party ${room.code}`,
          type: room.type,
          headers: room.headers,
          partyCode: room.code,
          partyHostToken: savedHost || undefined,
          startSec: room.state?.time || 0
        });
        toast(`Joined Watch Party ${room.code}`, 'ok');
        return;
      }
      setCode(room.code);
      const savedHost = loadHostToken(room.code);
      setHostToken(savedHost);
      setGuestControlEnabled(Boolean(room.allowGuestControl));
      setLocked(Boolean(room.locked));
      setMembers(room.members || 1);
      setRoster(Array.isArray(room.roster) ? room.roster : []);
      sendToServer({ type: 'party:join', code: room.code, name: me.name, hostToken: savedHost });
      applyRemoteState(room.state, room.serverTimeMs);
      toast(`Synced to Watch Party ${room.code}`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Room not found', 'error');
    } finally {
      setBusy(false);
    }
  };

  const leaveRoom = (): void => {
    if (code) {
      sendToServer({ type: 'party:leave', code });
      clearHostToken(code);
    }
    setCode('');
    setHostToken('');
    setGuestControlEnabled(false);
    setLocked(false);
    setMembers(1);
    setRoster([]);
    setMessages([]);
    setReactions([]);
    setSyncDriftMs(null);
    toast('Left Watch Party', 'info');
  };

  const sendChat = (): void => {
    const text = chatInput.trim();
    if (!text || !code) return;
    setChatInput('');
    sendToServer({ type: 'party:chat', code, name: me.name, text });
  };

  const sendReaction = (emoji: string): void => {
    if (!code) return;
    sendToServer({ type: 'party:reaction', code, emoji });
  };

  const toggleLock = (): void => {
    if (!code || !hostToken) return;
    const next = !locked;
    sendToServer({ type: 'party:lock', code, hostToken, locked: next });
    setLocked(next);
  };

  const kickPeer = (peerId: string): void => {
    if (!code || !hostToken || !peerId) return;
    sendToServer({ type: 'party:kick', code, hostToken, peerId });
  };

  const forceSyncNow = (): void => {
    if (!code) return;
    if (hostToken) {
      sendToServer({ type: 'party:state', code, hostToken, playing: playingRef.current, time: timeRef.current, rate: speedRef.current });
      void api.party.setState(code, { hostToken, playing: playingRef.current, time: timeRef.current, rate: speedRef.current })
        .then(() => toast('Synced all viewers to your playback', 'ok'))
        .catch((err) => toast((err as Error).message || 'Could not sync room', 'error'));
    } else {
      void api.party.get(code).then((room) => {
        setMembers(room.members || members);
        setGuestControlEnabled(Boolean(room.allowGuestControl));
        applyRemoteState(room.state, room.serverTimeMs);
        toast('Synced to host', 'ok');
      }).catch((err) => toast((err as Error).message, 'error'));
    }
  };

  const floaters = reactions.length > 0 ? (
    <div className="p-party-floaters" aria-hidden="true">
      {reactions.map((r) => (
        <span key={r.id} className="p-party-floater" title={r.name}>{r.emoji}</span>
      ))}
    </div>
  ) : null;

  if (!open) return <><PartyCallTiles call={call} />{floaters}</>;

  return (
    <>
    <PartyCallTiles call={call} />
    {floaters}
    <div className="p-party" role="dialog" aria-label="Watch Party" onClick={(e) => e.stopPropagation()}>
      <div className="p-party-head">
        <div className="p-party-title">
          <span>🍿 Watch Party</span>
          {code && <span className="p-party-code">{code}</span>}
          {code && <span className="p-party-members">👥 {members}</span>}
        </div>
        <div className="p-party-actions">
          {code && (
            <button type="button" data-nav className="p-party-mini" onClick={() => setChatOpen((o) => !o)} title="Toggle chat">
              💬
            </button>
          )}
          <button type="button" data-nav className="p-party-mini" onClick={onClose} title="Close">✕</button>
        </div>
      </div>

      {!code ? (
        <div className="p-party-setup">
          <p className="muted small" style={{ margin: '0 0 10px' }}>
            Watch in real-time sync with friends anywhere — with voice &amp; video chat. Create a room or join with a 6-character code.
          </p>
          <button
            type="button"
            data-nav
            className={`chipbtn ${createGuestControl ? 'on' : ''}`}
            style={{ width: '100%', marginBottom: 8, textAlign: 'left' }}
            onClick={() => setCreateGuestControl((v) => !v)}
          >
            {createGuestControl ? '☑ Allow guests to control playback' : '☐ Allow guests to control playback'}
          </button>
          <button type="button" data-nav className="primary" style={{ width: '100%', marginBottom: 10 }} disabled={busy} onClick={() => void createRoom()}>
            {busy ? 'Creating…' : '✨ Create Watch Party'}
          </button>
          <div className="p-party-join">
            <input
              data-nav="native"
              placeholder="Enter 6-char code"
              maxLength={8}
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void joinRoom(); } }}
            />
            <button type="button" data-nav disabled={busy || !joinInput.trim()} onClick={() => void joinRoom()}>Join</button>
          </div>
        </div>
      ) : (
        <div className="p-party-body">
          <div className="p-party-bar">
            <button
              type="button"
              data-nav
              className="chipbtn"
              onClick={() => void copyText(code).then((ok) => toast(ok ? `Code ${code} copied` : code, ok ? 'ok' : 'info'))}
            >
              📋 Copy {code}
            </button>
            {inviteUrl && (
              <button
                type="button"
                data-nav
                className="chipbtn"
                onClick={() => void copyText(inviteUrl).then((ok) => toast(ok ? 'Invite link copied!' : inviteUrl, ok ? 'ok' : 'info'))}
              >
                🔗 Copy Invite Link
              </button>
            )}
            {inviteQrDataUri && (
              <button
                type="button"
                data-nav
                className={`chipbtn ${qrOpen ? 'on' : ''}`}
                onClick={() => setQrOpen((o) => !o)}
              >
                📱 QR
              </button>
            )}
            <button type="button" data-nav className="chipbtn" onClick={forceSyncNow}>
              ↻ {hostToken ? 'Sync all' : 'Sync now'}
            </button>
            {hostToken && (
              <button type="button" data-nav className={`chipbtn ${locked ? 'on' : ''}`} onClick={toggleLock}>
                {locked ? '🔒 Locked' : '🔓 Lock room'}
              </button>
            )}
            <button type="button" data-nav className="chipbtn" onClick={leaveRoom}>Leave</button>
          </div>
          {roster.length > 0 && (
            <div className="p-party-roster">
              {roster.map((p) => (
                <div key={p.peerId} className="p-party-member-row">
                  <span className="p-party-member-name">
                    {p.host ? '👑 ' : ''}{p.name}{p.peerId === myPeerIdRef.current ? ' (you)' : ''}
                  </span>
                  <span className="muted small">
                    {p.audio ? '🎤' : '🔇'} {p.video || p.screen ? (p.screen ? '🖥' : '📷') : ''}
                  </span>
                  {hostToken && !p.host && (
                    <button type="button" data-nav className="p-party-mini" onClick={() => kickPeer(p.peerId)} title={`Remove ${p.name}`}>✕</button>
                  )}
                </div>
              ))}
            </div>
          )}
          <PartyCallControls call={call} />
          <div className="p-party-reactions" role="group" aria-label="Send a reaction">
            {['👍', '❤️', '😂', '😮', '🔥', '🎉'].map((emoji) => (
              <button key={emoji} type="button" data-nav className="p-party-reaction-btn" onClick={() => sendReaction(emoji)} aria-label={`React ${emoji}`}>{emoji}</button>
            ))}
          </div>
          {qrOpen && inviteQrDataUri && (
            <div
              className="p-party-qr"
              style={{
                display: 'flex',
                alignItems: 'center',
                padding: '8px',
                marginBottom: '8px',
                borderRadius: '10px',
                background: 'rgba(0, 0, 0, 0.25)',
                border: '1px solid var(--border)'
              }}
            >
              <img
                className="qr-box"
                src={inviteQrDataUri}
                width={96}
                height={96}
                alt={`Watch Party ${code} invite QR`}
                style={{ borderRadius: '8px', background: '#ffffff', flexShrink: 0 }}
              />
              <div style={{ marginLeft: '10px', minWidth: 0, fontSize: '0.78rem', lineHeight: 1.35 }}>
                <div style={{ fontWeight: 600, marginBottom: '2px' }}>Scan to join {code}</div>
                <div className="muted" style={{ wordBreak: 'break-all' }}>{inviteUrl}</div>
              </div>
            </div>
          )}
          <div className="muted small" style={{ padding: '2px 0 6px' }}>
            {hostToken
              ? `Host · ${guestControlEnabled ? 'Guest control ON' : 'Broadcasting live'}`
              : `${guestControlEnabled ? 'Guest · Can control' : 'Guest · Host controls'}${syncDriftMs !== null ? ` · drift ${syncDriftMs > 0 ? '+' : ''}${syncDriftMs}ms` : ''}`}
          </div>
          {chatOpen && (
            <div className="p-party-chat">
              <div className="p-party-msgs">
                {!messages.length && <div className="muted small">Say hello — messages appear live for everyone in {code}.</div>}
                {messages.map((m, i) => (
                  <div key={`${m.at}-${i}`} className="p-party-msg">
                    <b>{m.name}</b> <span className="p-party-ts">{fmtClock(m.at)}</span>
                    <div>{m.text}</div>
                  </div>
                ))}
                <div ref={chatEndRef} />
              </div>
              <div className="p-party-chat-in">
                <input
                  data-nav="native"
                  placeholder="Chat message…"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); sendChat(); } }}
                />
                <button type="button" data-nav onClick={sendChat}>Send</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
    </>
  );
});

type SiblingChannel = NonNullable<PlayerRequest['channels']>[number];

export interface MiniEpgDrawerProps {
  open: boolean;
  onClose: () => void;
  channels: SiblingChannel[];
  activeChannelId?: string;
  activeUrl: string;
  onZap: (c: SiblingChannel) => void;
}

export const MiniEpgDrawer = memo(function MiniEpgDrawer({
  open,
  onClose,
  channels,
  activeChannelId,
  activeUrl,
  onZap
}: MiniEpgDrawerProps): JSX.Element | null {
  const [filter, setFilter] = useState('');
  const [grid, setGrid] = useState<Record<string, EpgProgram[]>>({});
  const [loading, setLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const playlistId = channels[0]?.playlistId || '';

  useEffect(() => {
    if (!open || !playlistId) return;
    let alive = true;
    setLoading(true);
    const start = Date.now() - 30 * 60_000;
    const end = start + 4 * 3600_000;
    const ids = channels.slice(0, 60).map((c) => c.id);
    void api.iptv
      .epgGrid(playlistId, { start, end, channels: ids, limit: 60 })
      .then((res) => { if (alive) setGrid(res.grid || {}); })
      .catch(() => undefined)
      .finally(() => { if (alive) setLoading(false); });
    const tmr = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => { alive = false; window.clearInterval(tmr); };
  }, [open, playlistId, channels]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter((c) => {
      if (c.name.toLowerCase().indexOf(q) >= 0) return true;
      if ((c.group || '').toLowerCase().indexOf(q) >= 0) return true;
      const progs = grid[c.id] || [];
      return progs.some((p) => p.title.toLowerCase().indexOf(q) >= 0);
    });
  }, [channels, filter, grid]);

  if (!open) return null;

  return (
    <div className="p-epg-drawer" role="dialog" aria-label="Live TV Mini-EPG" onClick={(e) => e.stopPropagation()}>
      <div className="p-epg-head">
        <div>
          <b>📺 TV Guide</b>
          <span className="muted small" style={{ marginLeft: 8 }}>{filtered.length} channels</span>
        </div>
        <button type="button" data-nav className="p-party-mini" onClick={onClose} title="Close">✕</button>
      </div>
      <div className="p-epg-search">
        <input
          data-nav="native"
          placeholder="Filter channels or shows…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      {loading && <div className="muted small" style={{ padding: '6px 12px' }}>Loading guide…</div>}
      <div className="p-epg-list">
        {filtered.slice(0, 120).map((ch, idx) => {
          const isActive = activeChannelId ? ch.id === activeChannelId : ch.url === activeUrl;
          const progs = grid[ch.id] || [];
          let curProg: EpgProgram | undefined;
          let nextProg: EpgProgram | undefined;
          for (let i = 0; i < progs.length; i++) {
            const st = Date.parse(progs[i].start);
            const sp = Date.parse(progs[i].stop);
            if (st <= nowMs && sp > nowMs) {
              curProg = progs[i];
              nextProg = progs[i + 1];
              break;
            }
            if (st > nowMs && !nextProg) {
              nextProg = progs[i];
            }
          }
          let pct = 0;
          if (curProg) {
            const st = Date.parse(curProg.start);
            const sp = Date.parse(curProg.stop);
            if (sp > st) pct = Math.max(2, Math.min(100, ((nowMs - st) / (sp - st)) * 100));
          }
          return (
            <button
              key={ch.id}
              type="button"
              data-nav
              className={`p-epg-row ${isActive ? 'on' : ''}`}
              onClick={() => { onZap(ch); onClose(); }}
            >
              <span className="p-epg-num">{idx + 1}</span>
              {ch.logo ? (
                <img className="p-epg-logo" src={ch.logo} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              ) : (
                <span className="p-epg-logo-ph">📺</span>
              )}
              <div className="p-epg-info">
                <div className="p-epg-ch">{ch.name}</div>
                {curProg ? (
                  <>
                    <div className="p-epg-now">{curProg.title}</div>
                    <div className="p-epg-bar"><div style={{ width: `${pct}%` }} /></div>
                  </>
                ) : (
                  <div className="p-epg-now muted">{ch.group || 'Live stream'}</div>
                )}
                {nextProg && <div className="p-epg-next">Next: {nextProg.title}</div>}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
});

export interface SeekDeltaPillProps {
  deltaSec: number;
  stepSec?: number;
  targetTimeLabel?: string;
}

export function SeekDeltaPill({
  deltaSec,
  stepSec,
  targetTimeLabel
}: SeekDeltaPillProps): JSX.Element | null {
  if (!deltaSec) return null;
  const isFwd = deltaSec > 0;
  const signed = `${isFwd ? '+' : ''}${deltaSec}s`;
  const showStep = Boolean(stepSec && stepSec > 10 && Math.abs(deltaSec) !== stepSec);
  return (
    <div className={`p-seek-pill ${isFwd ? 'is-fwd' : 'is-rew'}`} role="status" aria-live="polite">
      <span className="p-seek-pill-dir" aria-hidden="true">{isFwd ? '»' : '«'}</span>
      <span className="p-seek-pill-val">{signed}</span>
      {showStep && <span className="p-seek-pill-step">{stepSec}s step</span>}
      {targetTimeLabel && <span className="p-seek-pill-time">{targetTimeLabel}</span>}
    </div>
  );
}

export interface ExternalPlayerAction {
  id: string;
  label: string;
  onLaunch: () => void;
}

export interface CodecFailoverNoticeProps {
  title: string;
  detail?: string;
  inline?: boolean;
  actions: ExternalPlayerAction[];
  onOpenExternalMenu: () => void;
  onDismiss?: () => void;
}

export function CodecFailoverNotice({
  title,
  detail,
  inline,
  actions,
  onOpenExternalMenu,
  onDismiss
}: CodecFailoverNoticeProps): JSX.Element {
  return (
    <div
      className={`p-codec-notice${inline ? ' is-inline' : ''}`}
      role="alert"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="p-codec-head">
        <span className="p-codec-badge">DV / Codec</span>
        <span className="p-codec-title">{title}</span>
        {!inline && onDismiss && (
          <button
            type="button"
            data-nav
            className="p-party-mini p-codec-close"
            onClick={onDismiss}
            title="Dismiss"
            aria-label="Dismiss"
          >
            ✕
          </button>
        )}
      </div>
      {detail && <div className="p-codec-detail">{detail}</div>}
      <div className="p-codec-actions">
        {actions.map((act, idx) => (
          <button
            key={act.id}
            type="button"
            data-nav
            className={idx === 0 ? 'primary' : 'chipbtn'}
            onClick={act.onLaunch}
          >
            ▶ {act.label}
          </button>
        ))}
        <button
          type="button"
          data-nav
          className={actions.length === 0 ? 'primary' : 'chipbtn'}
          onClick={onOpenExternalMenu}
        >
          {actions.length > 0 ? 'More players…' : 'Open in External Player'}
        </button>
      </div>
    </div>
  );
}

export interface PlayerShortcutsOverlayProps {
  open: boolean;
  live: boolean;
  onClose: () => void;
}

const SHORTCUT_ITEMS: ReadonlyArray<readonly [string, string, boolean?]> = [
  ['Space / Enter', 'Play / Pause'],
  ['← / →', 'Seek −10s / +10s (hold ramps to 60s)', true],
  ['↑ / ↓', 'Volume up / down'],
  ['F / Dbl-click', 'Toggle Fullscreen (L/R dbl-click seeks ±10s)'],
  ['M', 'Mute / Unmute'],
  ['C / Red', 'Subtitles & sync'],
  ['S', 'Sources & mirrors'],
  ['P', 'Picture-in-Picture'],
  ['I', 'Stream stats overlay'],
  ['E', 'Picture & Sound studio (EQ, Boost, Brightness)'],
  ['B', 'Cycle Volume Boost (100%–400%)'],
  ['V', 'Cycle Picture Preset (Cinema, Vivid, HDR Pop…)'],
  ['[ / ] / \\', 'A–B Loop start / end / clear', true],
  [', / .', 'Step −1 / +1 frame (paused)', true],
  ['G / Blue', 'Live TV Mini-EPG guide'],
  ['0–9 / Ch±', 'Direct channel zap (Live TV)'],
  ['Green / Yellow', 'TV Picture preset / Aspect zoom'],
  ['Esc / Back', 'Close menu or exit player (hold = Home)'],
  ['?', 'Toggle this shortcuts sheet']
];

export const PlayerShortcutsOverlay = memo(function PlayerShortcutsOverlay({ open, live, onClose }: PlayerShortcutsOverlayProps): JSX.Element | null {
  if (!open) return null;
  const rows = SHORTCUT_ITEMS.filter((item) => !(live && item[2]));
  return (
    <div
      className="p-shortcuts-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard and remote shortcuts"
      onClick={(e) => { e.stopPropagation(); onClose(); }}
    >
      <div className="p-shortcuts-card" onClick={(e) => e.stopPropagation()}>
        <div className="p-shortcuts-head">
          <h3>Keyboard &amp; Remote Shortcuts</h3>
          <button type="button" data-nav className="p-menu-icon" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </div>
        <div className="p-shortcuts-grid">
          {rows.map(([keys, desc]) => (
            <div key={keys} className="p-shortcut-row">
              <kbd className="p-kbd">{keys}</kbd>
              <span className="p-shortcut-desc">{desc}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});
