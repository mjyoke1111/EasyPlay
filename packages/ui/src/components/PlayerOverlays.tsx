/**
 * Modular Cinema Player v3 Overlays:
 * - WatchPartyOverlay: easyPLAY Watch Party Lounge (sync, WebRTC A/V, queue, polls, ambiance, chat & activities)
 * - MiniEpgDrawer: in-player Live TV EPG guide with Now/Next progress bars & instant channel zap
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PartyCallDock, PartyCallGrid, PartyCallTiles, clearParkedCall, usePartyCall } from './PartyCall';
import {
  api, clientIdentity, copyText, getPartyTransport, isStandaloneMode, sendToServer, serverBase,
  type PartyAmbiance, type PartyPoll, type PartyQueueItem, type PartyRoomInfo,
  type PartyState, type PlayerRequest, type StreamType
} from '../api';
import {
  IconCamera, IconChat, IconCheck, IconChevronLeft, IconChevronRight, IconClose,
  IconCoin, IconCopy, IconCrown, IconDice, IconGear, IconHome, IconLink, IconLock,
  IconMic, IconMicOff, IconMinimize, IconMovies, IconPeople, IconPlay, IconPoll, IconQrCode,
  IconQueue, IconRefresh, IconScreenShare, IconSend, IconSparkles, IconTV, IconUnlock,
  IconWatchParty, PartyReactionGlyph
} from '../icons';
import { extractLocalSeekTime, normalizePartyCode, unwrapShareablePartyUrl } from '../player/party-utils';
import { openPlayer, toast } from '../store';
import { qrSvg, type EpgProgram } from '@easyplay/core';
export {
  CodecFailoverNotice,
  SeekDeltaPill,
  type CodecFailoverNoticeProps,
  type ExternalPlayerAction,
  type SeekDeltaPillProps
} from './PlayerPills';

export interface PartyChatMsg {
  name: string;
  text: string;
  at: number;
}

export interface WatchPartyOverlayProps {
  open: boolean;
  onClose: () => void;
  onReopen?: () => void;
  req: PlayerRequest;
  playing: boolean;
  time?: number;
  getTime?: () => number;
  speed: number;
  onSyncApply: (targetSec: number, shouldPlay: boolean, rate: number) => void;
  onPartyChange?: (info: { code: string; members: number; hostToken?: string } | null) => void;
  onLeaveParty?: () => void;
}

const AMBIANCES: ReadonlyArray<{ id: PartyAmbiance; label: string }> = [
  { id: 'cinema', label: 'Cinema' },
  { id: 'living', label: 'Cozy' },
  { id: 'drivein', label: 'Drive-In' },
  { id: 'neon', label: 'Neon' }
];

function renderAmbianceIcon(id: PartyAmbiance, size = 13): ReactNode {
  if (id === 'living') return <IconHome size={size} />;
  if (id === 'drivein') return <IconTV size={size} />;
  if (id === 'neon') return <IconSparkles size={size} />;
  return <IconMovies size={size} />;
}

function renderPartyMessageText(text: string): ReactNode {
  if (text.indexOf('🎲 ') === 0) return <><IconDice size={13} className="p-party-inline-ic" /> {text.slice(2).trim()}</>;
  if (text.indexOf('🪙 ') === 0) return <><IconCoin size={13} className="p-party-inline-ic" /> {text.slice(2).trim()}</>;
  return text;
}

const isPartyAmbiance = (v: unknown): v is PartyAmbiance =>
  v === 'cinema' || v === 'living' || v === 'drivein' || v === 'neon';

function isValidPartyMediaUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  if (/^(?:javascript|file|data|blob|vbscript):/i.test(raw)) return false;
  return /^https?:\/\/[^/\s]/i.test(raw) || raw.startsWith('/api/local/stream/');
}

interface ParkedPartyState {
  code: string;
  hostToken: string;
  guestControlEnabled: boolean;
  members: number;
  activeTab: 'chat' | 'queue' | 'polls' | 'room';
  unreadCount: number;
  messages: PartyChatMsg[];
  roster: Array<{ peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean }>;
  locked: boolean;
  roomName: string;
  ambiance: PartyAmbiance;
  queue: PartyQueueItem[];
  poll: PartyPoll | null;
  myPeerId: string;
  kind: 'mirror' | 'media-change';
  expiresAt: number;
}

const parkedPartyStates = new Map<string, ParkedPartyState>();

function peekParkedPartyState(code: string): ParkedPartyState | null {
  const c = code.trim().toUpperCase();
  if (!c) return null;
  const hit = parkedPartyStates.get(c);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    parkedPartyStates.delete(c);
    return null;
  }
  return hit;
}

function inferPartyStreamType(url: string): StreamType {
  const u = url.toLowerCase();
  if (u.includes('.mpd')) return 'dash';
  if (/\.(mp4|m4v|mov)(\?|$)/i.test(u)) return 'mp4';
  if (/\.ts(\?|$)/i.test(u)) return 'ts';
  return 'hls';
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
  onReopen,
  req,
  playing,
  time,
  getTime,
  speed,
  onSyncApply,
  onPartyChange,
  onLeaveParty
}: WatchPartyOverlayProps): JSX.Element | null {
  const initialReqCode = (req.partyCode || '').trim().toUpperCase();
  const initialParked = peekParkedPartyState(initialReqCode);
  const [code, setCode] = useState<string>(() => initialReqCode);
  const [hostToken, setHostToken] = useState<string>(() => req.partyHostToken || initialParked?.hostToken || '');
  const [createGuestControl, setCreateGuestControl] = useState(false);
  const [createRoomName, setCreateRoomName] = useState('');
  const [createAmbiance, setCreateAmbiance] = useState<PartyAmbiance>('cinema');
  const [guestControlEnabled, setGuestControlEnabled] = useState(() => initialParked?.guestControlEnabled ?? false);
  const [joinInput, setJoinInput] = useState('');
  const [members, setMembers] = useState(() => initialParked?.members ?? 1);
  const [busy, setBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<'chat' | 'queue' | 'polls' | 'room'>('chat');
  useEffect(() => {
    if (initialParked?.activeTab && initialParked.activeTab !== 'chat') setActiveTab(initialParked.activeTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [unreadCount, setUnreadCount] = useState(() => initialParked?.unreadCount ?? 0);
  const [qrOpen, setQrOpen] = useState(true);
  const [chatInput, setChatInput] = useState('');
  const [messages, setMessages] = useState<PartyChatMsg[]>(() => initialParked?.messages ?? []);
  const [syncDriftMs, setSyncDriftMs] = useState<number | null>(null);
  const [roster, setRoster] = useState<Array<{ peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean }>>(() => initialParked?.roster ?? []);
  const [locked, setLocked] = useState(() => initialParked?.locked ?? false);
  const [reactions, setReactions] = useState<Array<{ id: number; emoji: string; name: string }>>([]);
  const [roomName, setRoomName] = useState(() => initialParked?.roomName ?? '');
  const [roomNameDraft, setRoomNameDraft] = useState(() => initialParked?.roomName ?? '');
  const [ambiance, setAmbiance] = useState<PartyAmbiance>(() => initialParked?.ambiance ?? 'cinema');
  const [queue, setQueue] = useState<PartyQueueItem[]>(() => initialParked?.queue ?? []);
  const [queueAddOpen, setQueueAddOpen] = useState(false);
  const [queueUrl, setQueueUrl] = useState('');
  const [queueTitle, setQueueTitle] = useState('');
  const [poll, setPoll] = useState<PartyPoll | null>(() => initialParked?.poll ?? null);
  const [pollFormOpen, setPollFormOpen] = useState(false);
  const [pollQ, setPollQ] = useState('');
  const [pollOpts, setPollOpts] = useState<string[]>(['', '']);
  const [typingPeers, setTypingPeers] = useState<Array<{ key: string; name: string; expiresAt: number }>>([]);
  const [lastActivity, setLastActivity] = useState<{ kind: string; by: string; result: string; at: number } | null>(null);
  const [chatToast, setChatToast] = useState<{ id: number; name: string; text: string } | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const myPeerIdRef = useRef(initialParked?.myPeerId ?? '');
  const restoredSwitchKindRef = useRef<'mirror' | 'media-change' | null>(initialParked?.kind ?? null);
  const reactionSeqRef = useRef(0);
  const chatToastSeqRef = useRef(0);
  const chatToastTmrRef = useRef(0);
  const pointerHoveringRef = useRef(false);
  const pointerActiveRef = useRef(false);
  const suppressPanelClickRef = useRef(false);
  const suppressPanelClickTmrRef = useRef(0);
  const edgeSwipeRef = useRef<{ id: number; x: number; opened: boolean } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const reqRef = useRef(req);
  reqRef.current = req;
  const switchingMediaRef = useRef(false);
  const typingActiveRef = useRef(false);
  const lastTypingSentRef = useRef(0);
  const typingIdleTmrRef = useRef(0);

  useEffect(() => {
    if (open) {
      window.clearTimeout(chatToastTmrRef.current);
      setChatToast(null);
      if (activeTab === 'chat') setUnreadCount(0);
    } else {
      pointerHoveringRef.current = false;
      pointerActiveRef.current = false;
    }
  }, [open, activeTab]);

  useEffect(() => {
    if (typingPeers.length === 0) return;
    const tmr = window.setInterval(() => {
      const now = Date.now();
      setTypingPeers((prev) => {
        const next = prev.filter((p) => p.expiresAt > now);
        return next.length === prev.length ? prev : next;
      });
    }, 600);
    return () => window.clearInterval(tmr);
  }, [typingPeers.length]);

  const me = useMemo(() => clientIdentity(), []);
  const call = usePartyCall(code, me.name, hostToken);
  const codeRef = useRef(code);
  codeRef.current = code;
  const hostTokenRef = useRef(hostToken);
  hostTokenRef.current = hostToken;
  const guestControlRef = useRef(guestControlEnabled);
  guestControlRef.current = guestControlEnabled;
  const membersRef = useRef(members);
  membersRef.current = members;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const rosterRef = useRef(roster);
  rosterRef.current = roster;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const roomNameRef = useRef(roomName);
  roomNameRef.current = roomName;
  const ambianceRef = useRef(ambiance);
  ambianceRef.current = ambiance;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const pollRef = useRef(poll);
  pollRef.current = poll;
  const unreadCountRef = useRef(unreadCount);
  unreadCountRef.current = unreadCount;
  const getTimeRef = useRef(getTime);
  getTimeRef.current = getTime;
  const propTimeRef = useRef(time);
  propTimeRef.current = time;
  const readTime = (): number => (typeof getTimeRef.current === 'function' ? getTimeRef.current() : (propTimeRef.current ?? 0));
  const timeRef = useRef(readTime());
  timeRef.current = readTime();
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const suppressBroadcastUntilRef = useRef(0);
  const lastBroadcastKeyRef = useRef('');
  const lastGuestStateRef = useRef({ playing, speed, time: readTime(), atMs: Date.now() });
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const onSyncApplyRef = useRef(onSyncApply);
  onSyncApplyRef.current = onSyncApply;
  const onPartyChangeRef = useRef(onPartyChange);
  onPartyChangeRef.current = onPartyChange;
  const onLeavePartyRef = useRef(onLeaveParty);
  onLeavePartyRef.current = onLeaveParty;
  const callRef = useRef(call);
  callRef.current = call;

  const parkRoomForMediaSwitch = (kind: 'mirror' | 'media-change'): void => {
    const c = codeRef.current;
    if (!c) return;
    switchingMediaRef.current = true;
    parkedPartyStates.set(c, {
      code: c,
      hostToken: hostTokenRef.current,
      guestControlEnabled: guestControlRef.current,
      members: membersRef.current,
      activeTab: activeTabRef.current,
      unreadCount: unreadCountRef.current,
      messages: messagesRef.current,
      roster: rosterRef.current,
      locked: lockedRef.current,
      roomName: roomNameRef.current,
      ambiance: ambianceRef.current,
      queue: queueRef.current,
      poll: pollRef.current,
      myPeerId: myPeerIdRef.current,
      kind,
      expiresAt: Date.now() + 4000
    });
    const w = window as unknown as { __epPartySwitch?: { code: string; kind: 'mirror' | 'media-change'; open: boolean; members: number; hostToken?: string; expiresAt: number } };
    w.__epPartySwitch = {
      code: c,
      kind,
      open: openRef.current,
      members: membersRef.current,
      ...(hostTokenRef.current ? { hostToken: hostTokenRef.current } : {}),
      expiresAt: Date.now() + 4000
    };
  };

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
    onPartyChangeRef.current?.(code ? { code, members, ...(hostToken ? { hostToken } : {}) } : null);
  }, [code, members, hostToken]);

  // Restore host identity after a refresh / reconnect for the same room code.
  useEffect(() => {
    if (!code || hostToken) return;
    const saved = loadHostToken(code);
    if (saved) setHostToken(saved);
  }, [code, hostToken]);

  useEffect(() => {
    const onSwitching = (ev: Event): void => {
      const d = (ev as CustomEvent<{ code?: string; kind?: 'mirror' | 'media-change' }>).detail;
      const targetCode = String(d?.code || '').trim().toUpperCase();
      if (!codeRef.current || (targetCode && targetCode !== codeRef.current)) return;
      parkRoomForMediaSwitch(d?.kind === 'media-change' ? 'media-change' : 'mirror');
    };
    window.addEventListener('easyplay:party-media-switching', onSwitching);
    return () => window.removeEventListener('easyplay:party-media-switching', onSwitching);
  }, []);

  useEffect(() => () => {
    window.clearTimeout(typingIdleTmrRef.current);
    window.clearTimeout(chatToastTmrRef.current);
    window.clearTimeout(suppressPanelClickTmrRef.current);
    const sw = (window as unknown as { __epPartySwitch?: { code: string; expiresAt: number } }).__epPartySwitch;
    const isSwitching = switchingMediaRef.current || Boolean(sw && sw.code === codeRef.current && sw.expiresAt > Date.now());
    if (codeRef.current && !isSwitching) {
      sendToServer({ type: 'party:leave', code: codeRef.current });
    }
  }, []);

  const applyRoomMeta = (d: {
    members?: number;
    allowGuestControl?: boolean;
    locked?: boolean;
    roster?: PartyRoomInfo['roster'];
    roomName?: unknown;
    ambiance?: unknown;
    queue?: unknown;
    poll?: unknown;
  }): void => {
    if (typeof d.members === 'number') setMembers(d.members);
    if (typeof d.allowGuestControl === 'boolean') setGuestControlEnabled(d.allowGuestControl);
    if (typeof d.locked === 'boolean') setLocked(d.locked);
    if (Array.isArray(d.roster)) setRoster(d.roster);
    if (typeof d.roomName === 'string') {
      setRoomName(d.roomName);
      setRoomNameDraft(d.roomName);
    }
    if (isPartyAmbiance(d.ambiance)) setAmbiance(d.ambiance);
    if (Array.isArray(d.queue)) setQueue(d.queue as PartyQueueItem[]);
    if (d.poll !== undefined) setPoll((d.poll as PartyPoll | null) ?? null);
  };

  const resetRoomLocalState = (): void => {
    window.clearTimeout(typingIdleTmrRef.current);
    window.clearTimeout(chatToastTmrRef.current);
    typingActiveRef.current = false;
    setChatToast(null);
    setMessages([]);
    setRoster([]);
    setReactions([]);
    setSyncDriftMs(null);
    setRoomName('');
    setRoomNameDraft('');
    setAmbiance('cinema');
    setQueue([]);
    setQueueAddOpen(false);
    setPoll(null);
    setPollFormOpen(false);
    setTypingPeers([]);
    setLastActivity(null);
    setUnreadCount(0);
    setActiveTab('chat');
  };

  // Auto-join if req came with partyCode (reset state when switched to a different room)
  useEffect(() => {
    const initial = (req.partyCode || '').trim().toUpperCase();
    if (!initial) return;
    const switchKind = restoredSwitchKindRef.current;
    restoredSwitchKindRef.current = null;
    if (parkedPartyStates.has(initial)) {
      window.setTimeout(() => { parkedPartyStates.delete(initial); }, 800);
    }
    if (codeRef.current && codeRef.current !== initial) {
      sendToServer({ type: 'party:leave', code: codeRef.current });
      resetRoomLocalState();
    }
    const token = req.partyHostToken || loadHostToken(initial);
    if (req.partyHostToken) saveHostToken(initial, req.partyHostToken);
    setCode(initial);
    setHostToken(token);
    if (switchKind === 'mirror') return;
    if (!isStandaloneMode() && !getPartyTransport(initial)) {
      void api.party.get(initial).then((room) => {
        applyRoomMeta(room);
        sendToServer({ type: 'party:join', code: initial, name: me.name, hostToken: token });
        applyRemoteState(room.state, room.serverTimeMs);
      }).catch(() => {
        sendToServer({ type: 'party:join', code: initial, name: me.name, hostToken: token });
      });
    } else {
      sendToServer({ type: 'party:join', code: initial, name: me.name, hostToken: token });
      void api.party.get(initial).then((room) => {
        applyRoomMeta(room);
        applyRemoteState(room.state, room.serverTimeMs);
      }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.partyCode]);

  const applyRemoteState = (state: PartyState | undefined, serverTimeMs?: number): void => {
    if (!state || typeof state.time !== 'number') return;
    const now = Date.now();
    const curTime = readTime();
    timeRef.current = curTime;
    const elapsedSec = state.playing && serverTimeMs ? Math.max(0, (now - serverTimeMs) / 1000) : 0;
    const expectedSec = Math.max(0, state.time + elapsedSec * (state.rate || 1));
    const drift = expectedSec - curTime;
    setSyncDriftMs(Math.round(drift * 1000));
    const needSeek = Math.abs(drift) > 1.25;
    const needPlayToggle = Boolean(state.playing) !== playingRef.current;
    const needRate = Boolean(state.rate && Math.abs(state.rate - speedRef.current) > 0.05);
    if (needSeek || needPlayToggle || needRate) {
      suppressBroadcastUntilRef.current = now + 900;
      lastGuestStateRef.current = {
        playing: Boolean(state.playing),
        speed: state.rate || 1,
        time: needSeek ? expectedSec : curTime,
        atMs: now
      };
      onSyncApplyRef.current(needSeek ? expectedSec : curTime, Boolean(state.playing), state.rate || 1);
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
        applyRoomMeta(d);
        const curTime = readTime();
        timeRef.current = curTime;
        const allowRemote = guestControlRef.current && Date.now() >= suppressBroadcastUntilRef.current;
        if (!hostTokenRef.current || allowRemote || Math.abs((d.state?.time ?? curTime) - curTime) > 2.5) applyRemoteState(d.state, d.serverTimeMs);
      }),
      on('easyplay:party-chat', (d) => {
        if (!d.text) return;
        const sender = String(d.name || 'Guest');
        const text = String(d.text);
        setMessages((p) => [...p.slice(-49), { name: sender, text, at: d.at || Date.now() }]);
        setTypingPeers((prev) => prev.filter((p) => p.name !== sender));
        if (!openRef.current || activeTabRef.current !== 'chat') setUnreadCount((u) => Math.min(99, u + 1));
        if (!openRef.current) {
          const snippet = text.length > 72 ? `${text.slice(0, 71)}…` : text;
          setChatToast({ id: ++chatToastSeqRef.current, name: sender, text: snippet });
          window.clearTimeout(chatToastTmrRef.current);
          chatToastTmrRef.current = window.setTimeout(() => setChatToast(null), 3500);
        }
      }),
      on('easyplay:party-typing', (d) => {
        const peerId = String(d.peerId || '');
        if (peerId && peerId === myPeerIdRef.current) return;
        const name = String(d.name || 'Guest').trim() || 'Guest';
        const key = peerId || name;
        if (!d.typing) {
          setTypingPeers((prev) => prev.filter((p) => p.key !== key));
          return;
        }
        const expiresAt = Date.now() + 3000;
        setTypingPeers((prev) => [...prev.filter((p) => p.key !== key).slice(-4), { key, name, expiresAt }]);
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
        applyRoomMeta(d);
      }),
      on('easyplay:party-queue', (d) => {
        if (Array.isArray(d.queue)) setQueue(d.queue as PartyQueueItem[]);
      }),
      on('easyplay:party-poll', (d) => {
        setPoll((d.poll as PartyPoll | null | undefined) ?? null);
      }),
      on('easyplay:party-activity', (d) => {
        const result = String(d.result || '');
        if (!result) return;
        const by = String(d.by || 'Guest');
        setLastActivity({ kind: String(d.kind || ''), by, result, at: Number(d.at) || Date.now() });
        if (activeTabRef.current !== 'polls' && activeTabRef.current !== 'chat') {
          toast(`${by}: ${result}`, 'info');
        }
      }),
      on('easyplay:party-media-change', (d) => {
        const nextUrl = String(d.url || '').trim();
        if (!isValidPartyMediaUrl(nextUrl)) return;
        const nextTitle = String(d.title || reqRef.current.title || 'Watch Party').trim();
        const nextHeaders = d.headers && typeof d.headers === 'object' && !Array.isArray(d.headers)
          ? (d.headers as Record<string, string>)
          : undefined;
        parkRoomForMediaSwitch('media-change');
        window.dispatchEvent(new CustomEvent('easyplay:party-media-switching', { detail: { code: codeRef.current, kind: 'media-change', open: openRef.current } }));
        window.setTimeout(() => { switchingMediaRef.current = false; }, 500);
        openPlayer({
          url: nextUrl,
          title: nextTitle,
          type: d.type as StreamType | undefined,
          headers: nextHeaders,
          partyCode: codeRef.current,
          partyHostToken: hostTokenRef.current || undefined,
          startSec: 0
        });
        toast(`Now playing: ${nextTitle}`, 'ok');
      }),
      on('easyplay:party-kicked', () => {
        performLocalExit('You were removed from the Watch Party by the host', 'error');
      }),
      on('easyplay:party-ended', (d) => {
        const by = String(d.by || 'Host').trim() || 'Host';
        performLocalExit(`${by} ended the Watch Party`, 'info');
      }),
      on('easyplay:party-error', (d) => {
        const raw = String(d.error || d.message || '').trim();
        const hostOnly = d.status === 403 || /host|forbidden|token/i.test(raw);
        toast(hostOnly ? (raw || 'Only the Watch Party host can do that') : (raw || 'Watch Party error'), 'error');
      })
    ];
    const onWsReconnected = (): void => {
      const curCode = codeRef.current;
      if (!curCode) return;
      const token = hostTokenRef.current || loadHostToken(curCode);
      if (token && !hostTokenRef.current) setHostToken(token);
      sendToServer({ type: 'party:join', code: curCode, name: me.name, ...(token ? { hostToken: token } : {}) });
    };
    window.addEventListener('easyplay:ws-reconnected', onWsReconnected);
    return () => {
      window.removeEventListener('easyplay:ws-reconnected', onWsReconnected);
      for (const [n, h] of ls) window.removeEventListener(n, h);
    };
  }, [code]);

  // Instant play/pause/rate broadcast (host with hostToken, or guest ONLY when guestControlEnabled)
  useEffect(() => {
    if (!code) return;
    if (!hostToken && !guestControlEnabled) return;
    const now = Date.now();
    const curTime = readTime();
    timeRef.current = curTime;
    if (now < suppressBroadcastUntilRef.current) {
      lastGuestStateRef.current = { playing, speed, time: curTime, atMs: now };
      return;
    }
    if (hostToken) {
      const key = `${playing ? 1 : 0}:${speed}:${Math.round(curTime / 2)}`;
      if (key === lastBroadcastKeyRef.current) return;
      lastBroadcastKeyRef.current = key;
      sendToServer({ type: 'party:state', code, hostToken, playing, time: curTime, rate: speed });
      return;
    }
    // Guest with guest control enabled: broadcast only on explicit play/pause, rate change, or seek jump
    const prev = lastGuestStateRef.current;
    const playChanged = prev.playing !== playing;
    const speedChanged = Math.abs(prev.speed - speed) > 0.05;
    const seekJumped = Math.abs(curTime - prev.time) > 3.5;
    lastGuestStateRef.current = { playing, speed, time: curTime, atMs: now };
    if (!playChanged && !speedChanged && !seekJumped) return;
    sendToServer({ type: 'party:state', code, playing, time: curTime, rate: speed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, hostToken, guestControlEnabled, playing, speed]);

  // Seek broadcast + 5s host heartbeat without reactive time prop re-renders
  useEffect(() => {
    if (!code || (!hostToken && !guestControlEnabled)) return;
    let lastBeatAt = Date.now();
    const onLocalSeek = (ev: Event): void => {
      if (Date.now() < suppressBroadcastUntilRef.current) return;
      const targetSec = extractLocalSeekTime((ev as CustomEvent).detail);
      const tNow = targetSec !== null ? targetSec : readTime();
      const now = Date.now();
      lastBeatAt = now;
      lastGuestStateRef.current = { playing: playingRef.current, speed: speedRef.current, time: tNow, atMs: now };
      if (hostTokenRef.current) {
        sendToServer({ type: 'party:state', code: codeRef.current, hostToken: hostTokenRef.current, playing: playingRef.current, time: tNow, rate: speedRef.current });
      } else if (guestControlRef.current) {
        sendToServer({ type: 'party:state', code: codeRef.current, playing: playingRef.current, time: tNow, rate: speedRef.current });
      }
    };
    window.addEventListener('easyplay:party-local-seek', onLocalSeek);
    const tmr = window.setInterval(() => {
      const now = Date.now();
      if (now < suppressBroadcastUntilRef.current) return;
      const curTime = readTime();
      timeRef.current = curTime;
      const prev = lastGuestStateRef.current;
      const dtSec = Math.max(0, (now - prev.atMs) / 1000);
      const expected = prev.playing ? prev.time + dtSec * prev.speed : prev.time;
      const seekJumped = Math.abs(curTime - expected) > (prev.playing ? 2.0 : 0.6);
      const token = hostTokenRef.current;
      if (token && (seekJumped || now - lastBeatAt >= 5000)) {
        lastBeatAt = now;
        lastGuestStateRef.current = { playing: playingRef.current, speed: speedRef.current, time: curTime, atMs: now };
        sendToServer({ type: 'party:state', code: codeRef.current, hostToken: token, playing: playingRef.current, time: curTime, rate: speedRef.current });
      } else if (!token && guestControlRef.current && seekJumped) {
        lastBeatAt = now;
        lastGuestStateRef.current = { playing: playingRef.current, speed: speedRef.current, time: curTime, atMs: now };
        sendToServer({ type: 'party:state', code: codeRef.current, playing: playingRef.current, time: curTime, rate: speedRef.current });
      }
    }, 1000);
    return () => {
      window.removeEventListener('easyplay:party-local-seek', onLocalSeek);
      window.clearInterval(tmr);
    };
  }, [code, hostToken, guestControlEnabled]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [messages.length]);

  // Keep closed drawer inert + non-focusable so hidden controls never trap D-pad or keyboard focus
  useEffect(() => {
    const el = panelRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (!el) return;
    if (open) {
      el.inert = false;
      el.removeAttribute('inert');
    } else {
      el.inert = true;
      el.setAttribute('inert', '');
      el.style.transition = '';
      el.style.transform = '';
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (active && el.contains(active)) active.blur();
    }
  }, [open, code]);

  // Direct finger-tracking swipe right to close the Watch Party overlay drawer
  useEffect(() => {
    if (!open) return;
    const panelEl = panelRef.current;
    if (!panelEl) return;

    let start: { id: number; x: number; y: number; t0: number } | null = null;
    let dragging = false;
    let rejected = false;
    let moveFn: ((ev: PointerEvent) => void) | null = null;
    let upFn: ((ev: PointerEvent) => void) | null = null;
    let cancelFn: ((ev: PointerEvent) => void) | null = null;

    const onDown = (e: PointerEvent): void => {
      if (e.pointerType === 'mouse' || !e.isPrimary) return;
      if ((e.target as HTMLElement | null)?.closest('input, textarea, select')) return;
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, t0: Date.now() };
      dragging = false;
      rejected = false;

      const onMove = (ev: PointerEvent): void => {
        if (!start || ev.pointerId !== start.id || rejected) return;
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (!dragging) {
          if (Math.abs(dy) >= 12 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
            rejected = true;
            return;
          }
          if (dx < -10) {
            rejected = true;
            return;
          }
          if (dx >= 10 && dx > Math.abs(dy) * 1.2) {
            dragging = true;
            suppressPanelClickRef.current = true;
            panelEl.style.transition = 'none';
          }
        }
        if (dragging) {
          panelEl.style.transform = `translateX(${Math.max(0, dx)}px)`;
        }
      };

      const onFinish = (ev: PointerEvent, canceled: boolean): void => {
        if (!start || ev.pointerId !== start.id) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        moveFn = null;
        upFn = null;
        cancelFn = null;
        const dx = Math.max(0, ev.clientX - start.x);
        const dy = ev.clientY - start.y;
        const dt = Math.max(1, Date.now() - start.t0);
        const wasDragging = dragging;
        const wasRejected = rejected;
        start = null;
        dragging = false;
        rejected = false;
        panelEl.style.transition = '';
        panelEl.style.transform = '';
        const velocity = dx / dt;
        const shouldDismiss = !canceled && !wasRejected && dx > Math.abs(dy) * 1.2 && (dx >= 56 || (dx >= 20 && velocity > 0.22));
        if (wasDragging) {
          window.clearTimeout(suppressPanelClickTmrRef.current);
          suppressPanelClickTmrRef.current = window.setTimeout(() => {
            suppressPanelClickRef.current = false;
          }, 90);
        }
        if (shouldDismiss) {
          onCloseRef.current();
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

    panelEl.addEventListener('pointerdown', onDown);
    return () => {
      panelEl.removeEventListener('pointerdown', onDown);
      if (moveFn) window.removeEventListener('pointermove', moveFn);
      if (upFn) window.removeEventListener('pointerup', upFn);
      if (cancelFn) window.removeEventListener('pointercancel', cancelFn);
      panelEl.style.transition = '';
      panelEl.style.transform = '';
    };
  }, [open, code]);

  // Auto-hide open Watch Party drawer after 8000ms of inactivity while video is playing
  useEffect(() => {
    if (!open || !code || !playing) return;
    const panelEl = panelRef.current;
    if (!panelEl) return;

    let timer = 0;
    const isInputFocusedInPanel = (): boolean => {
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (!active || !panelEl.contains(active)) return false;
      const tag = active.tagName.toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(active.isContentEditable);
    };
    const scheduleAutoHide = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!openRef.current || !codeRef.current || !playingRef.current) return;
        if (isInputFocusedInPanel() || pointerHoveringRef.current || pointerActiveRef.current) {
          scheduleAutoHide();
          return;
        }
        onCloseRef.current();
      }, 8000);
    };
    const onEnter = (e: PointerEvent): void => {
      if (e.pointerType === 'mouse') pointerHoveringRef.current = true;
    };
    const onLeave = (e: PointerEvent): void => {
      if (e.pointerType === 'mouse') {
        pointerHoveringRef.current = false;
        scheduleAutoHide();
      }
    };
    const onPointerDown = (): void => {
      pointerActiveRef.current = true;
      scheduleAutoHide();
    };
    const onPointerUp = (): void => {
      if (pointerActiveRef.current) {
        pointerActiveRef.current = false;
        scheduleAutoHide();
      }
    };
    const onActivity = (): void => scheduleAutoHide();

    scheduleAutoHide();
    panelEl.addEventListener('pointerenter', onEnter);
    panelEl.addEventListener('pointerleave', onLeave);
    panelEl.addEventListener('pointerdown', onPointerDown, true);
    panelEl.addEventListener('touchstart', onActivity, { capture: true, passive: true });
    panelEl.addEventListener('keydown', onActivity, true);
    panelEl.addEventListener('scroll', onActivity, { capture: true, passive: true });
    panelEl.addEventListener('input', onActivity, true);
    panelEl.addEventListener('focusout', onActivity, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    return () => {
      window.clearTimeout(timer);
      pointerHoveringRef.current = false;
      pointerActiveRef.current = false;
      panelEl.removeEventListener('pointerenter', onEnter);
      panelEl.removeEventListener('pointerleave', onLeave);
      panelEl.removeEventListener('pointerdown', onPointerDown, true);
      panelEl.removeEventListener('touchstart', onActivity, true);
      panelEl.removeEventListener('keydown', onActivity, true);
      panelEl.removeEventListener('scroll', onActivity, true);
      panelEl.removeEventListener('input', onActivity, true);
      panelEl.removeEventListener('focusout', onActivity, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
    };
  }, [open, code, playing]);

  const createRoom = async (): Promise<void> => {
    const unwrapped = unwrapShareablePartyUrl(req.url, req.headers);
    if (!unwrapped.ok) {
      toast(unwrapped.error, 'error');
      return;
    }
    setBusy(true);
    try {
      const cleanName = createRoomName.trim().slice(0, 60);
      const media = (req.imdb || req.tmdb || req.poster || req.backdrop || req.season || req.episode || req.name || req.anime)
        ? {
            ...(req.imdb ? { imdb: req.imdb } : {}),
            ...(req.tmdb ? { tmdb: req.tmdb } : {}),
            ...(req.season ? { season: req.season } : {}),
            ...(req.episode ? { episode: req.episode } : {}),
            ...(req.poster ? { poster: req.poster } : {}),
            ...(req.backdrop ? { backdrop: req.backdrop } : {}),
            ...(req.name ? { name: req.name } : {}),
            ...(req.anime ? { anime: true } : {})
          }
        : undefined;
      const res = await api.party.create({
        title: req.name || req.title || 'easyPLAY',
        url: unwrapped.url,
        type: req.type,
        headers: unwrapped.headers,
        hostName: me.name,
        allowGuestControl: createGuestControl,
        ...(cleanName ? { roomName: cleanName } : {}),
        ambiance: createAmbiance,
        ...(media ? { media } : {})
      });
      const guestCtrl = Boolean(res.allowGuestControl !== undefined ? res.allowGuestControl : createGuestControl);
      setCode(res.code);
      setHostToken(res.hostToken);
      saveHostToken(res.code, res.hostToken);
      setGuestControlEnabled(guestCtrl);
      setLocked(Boolean(res.locked));
      setMembers(res.members || 1);
      setRoomName(res.roomName ?? cleanName);
      setRoomNameDraft(res.roomName ?? cleanName);
      setAmbiance(isPartyAmbiance(res.ambiance) ? res.ambiance : createAmbiance);
      setQueue(Array.isArray(res.queue) ? res.queue : []);
      setPoll(res.poll ?? null);
      setQrOpen(true);
      sendToServer({ type: 'party:join', code: res.code, name: me.name, hostToken: res.hostToken });
      const curTime = readTime();
      sendToServer({ type: 'party:state', code: res.code, hostToken: res.hostToken, playing: playingRef.current, time: curTime, rate: speedRef.current });
      void copyText(res.code);
      toast(`Watch Party ${res.code} created (code copied!)`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Could not create Watch Party', 'error');
    } finally {
      setBusy(false);
    }
  };

  const joinRoom = async (): Promise<void> => {
    const clean = normalizePartyCode(joinInput);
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
          ...(room.media ? room.media : {}),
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
      applyRoomMeta(room);
      sendToServer({ type: 'party:join', code: room.code, name: me.name, hostToken: savedHost });
      applyRemoteState(room.state, room.serverTimeMs);
      toast(`Synced to Watch Party ${room.code}`, 'ok');
    } catch (err) {
      toast((err as Error).message || 'Room not found', 'error');
    } finally {
      setBusy(false);
    }
  };

  const performLocalExit = (msg: string, kind: 'info' | 'ok' | 'error' = 'info'): void => {
    const curCode = codeRef.current;
    codeRef.current = '';
    hostTokenRef.current = '';
    if (curCode) {
      parkedPartyStates.delete(curCode);
      clearParkedCall(curCode);
      clearHostToken(curCode);
      try {
        const w = window as unknown as { __epPartySwitch?: { code?: string } };
        if (w.__epPartySwitch && String(w.__epPartySwitch.code || '').trim().toUpperCase() === curCode) {
          delete w.__epPartySwitch;
        }
      } catch { /* ignore */ }
    }
    switchingMediaRef.current = false;
    try { callRef.current?.stop(); } catch { /* ignore */ }
    setCode('');
    setHostToken('');
    setGuestControlEnabled(false);
    setLocked(false);
    setMembers(1);
    resetRoomLocalState();
    onPartyChangeRef.current?.(null);
    onLeavePartyRef.current?.();
    onCloseRef.current();
    toast(msg, kind);
  };

  const leaveRoom = (): void => {
    const curCode = codeRef.current;
    const wasHost = Boolean(hostTokenRef.current);
    const tok = hostTokenRef.current;
    if (curCode) {
      sendToServer(
        wasHost
          ? { type: 'party:end', code: curCode, hostToken: tok }
          : { type: 'party:leave', code: curCode }
      );
    }
    performLocalExit(wasHost ? 'Watch Party ended' : 'Left Watch Party', 'info');
  };

  const leaveRoomRef = useRef(leaveRoom);
  leaveRoomRef.current = leaveRoom;

  useEffect(() => {
    const onReqLeave = (): void => {
      if (codeRef.current) leaveRoomRef.current();
      else {
        onPartyChangeRef.current?.(null);
        onLeavePartyRef.current?.();
        onCloseRef.current();
      }
    };
    window.addEventListener('easyplay:party-request-leave', onReqLeave);
    return () => window.removeEventListener('easyplay:party-request-leave', onReqLeave);
  }, []);

  const handleChatChange = (val: string): void => {
    setChatInput(val);
    if (!code) return;
    window.clearTimeout(typingIdleTmrRef.current);
    if (!val.trim()) {
      if (typingActiveRef.current) {
        typingActiveRef.current = false;
        sendToServer({ type: 'party:typing', code, typing: false });
      }
      return;
    }
    const now = Date.now();
    if (!typingActiveRef.current || now - lastTypingSentRef.current >= 1200) {
      typingActiveRef.current = true;
      lastTypingSentRef.current = now;
      sendToServer({ type: 'party:typing', code, typing: true });
    }
    typingIdleTmrRef.current = window.setTimeout(() => {
      if (typingActiveRef.current && codeRef.current) {
        typingActiveRef.current = false;
        sendToServer({ type: 'party:typing', code: codeRef.current, typing: false });
      }
    }, 2500);
  };

  const sendChat = (): void => {
    const text = chatInput.trim();
    if (!text || !code) return;
    setChatInput('');
    window.clearTimeout(typingIdleTmrRef.current);
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      sendToServer({ type: 'party:typing', code, typing: false });
    }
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

  const saveCustomize = (nextName: string, nextAmb: PartyAmbiance): void => {
    if (!code || !hostToken) return;
    const clean = nextName.trim().slice(0, 60);
    setRoomName(clean);
    setRoomNameDraft(clean);
    setAmbiance(nextAmb);
    sendToServer({ type: 'party:customize', code, hostToken, roomName: clean, ambiance: nextAmb });
    toast('Room theme updated', 'ok');
  };

  const submitQueueAdd = (): void => {
    const url = queueUrl.trim();
    if (!code) return;
    if (!url || (!/^https?:\/\//i.test(url) && !url.startsWith('/api/'))) {
      toast('Enter a valid http(s):// or /api/ stream URL', 'error');
      return;
    }
    sendToServer({
      type: 'party:queue-add',
      code,
      ...(hostToken ? { hostToken } : {}),
      title: queueTitle.trim().slice(0, 120) || 'Stream',
      url,
      streamType: inferPartyStreamType(url)
    });
    setQueueUrl('');
    setQueueTitle('');
    setQueueAddOpen(false);
    toast('Added to Watch Party queue', 'ok');
  };

  const submitPollCreate = (): void => {
    if (!code) return;
    const q = pollQ.trim().slice(0, 120);
    const opts = pollOpts.map((o) => o.trim().slice(0, 60)).filter(Boolean);
    if (!q || opts.length < 2) {
      toast('Enter a question and at least 2 options', 'error');
      return;
    }
    sendToServer({ type: 'party:poll-create', code, question: q, options: opts });
    setPollQ('');
    setPollOpts(['', '']);
    setPollFormOpen(false);
  };

  const forceSyncNow = (): void => {
    if (!code) return;
    const curTime = readTime();
    timeRef.current = curTime;
    if (hostToken) {
      sendToServer({ type: 'party:state', code, hostToken, playing: playingRef.current, time: curTime, rate: speedRef.current });
      void api.party.setState(code, { hostToken, playing: playingRef.current, time: curTime, rate: speedRef.current })
        .then(() => toast('Synced all viewers to your playback', 'ok'))
        .catch((err) => toast((err as Error).message || 'Could not sync room', 'error'));
    } else {
      void api.party.get(code).then((room) => {
        applyRoomMeta(room);
        applyRemoteState(room.state, room.serverTimeMs);
        toast('Synced to host', 'ok');
      }).catch((err) => toast((err as Error).message, 'error'));
    }
  };

  const canControl = Boolean(hostToken || guestControlEnabled);
  const typingText = typingPeers.length === 1
    ? `${typingPeers[0].name} is typing…`
    : typingPeers.length === 2
      ? `${typingPeers[0].name} and ${typingPeers[1].name} are typing…`
      : typingPeers.length > 2
        ? `${typingPeers[0].name} and ${typingPeers.length - 1} others are typing…`
        : '';
  const pollTotalVotes = poll ? poll.options.reduce((sum, o) => sum + o.votes.length, 0) : 0;

  const floaters = reactions.length > 0 ? (
    <div className="p-party-floaters" aria-hidden="true">
      {reactions.map((r) => (
        <span key={r.id} className="p-party-floater" title={r.name}>
          <PartyReactionGlyph emoji={r.emoji} size={30} />
        </span>
      ))}
    </div>
  ) : null;

  const callTiles = <PartyCallTiles call={call} panelOpen={open} unread={unreadCount} onReopen={onReopen} />;

  const edgePill = Boolean(code) && !open ? (
    <button
      type="button"
      className={`p-party-edge-pill${unreadCount > 0 ? ' has-unread' : ''}`}
      onPointerDown={(e) => {
        e.stopPropagation();
        edgeSwipeRef.current = { id: e.pointerId, x: e.clientX, opened: false };
      }}
      onPointerMove={(e) => {
        const st = edgeSwipeRef.current;
        if (st && st.id === e.pointerId && !st.opened && e.clientX - st.x <= -16) {
          st.opened = true;
          onReopen?.();
        }
      }}
      onPointerUp={(e) => { if (edgeSwipeRef.current?.id === e.pointerId) edgeSwipeRef.current = null; }}
      onPointerCancel={() => { edgeSwipeRef.current = null; }}
      onClick={(e) => {
        e.stopPropagation();
        onReopen?.();
      }}
      title="Open Watch Party drawer"
      aria-label={unreadCount > 0 ? `Open Watch Party drawer (${unreadCount} unread)` : 'Open Watch Party drawer'}
    >
      <span className="p-party-edge-chevron" aria-hidden="true"><IconChevronLeft size={13} /></span>
      <span className="p-party-edge-bar" aria-hidden="true" />
      {unreadCount > 0 && <span className="p-party-edge-dot">{unreadCount > 9 ? '9+' : unreadCount}</span>}
    </button>
  ) : null;

  const incomingToast = !open && chatToast ? (
    <button
      type="button"
      className="p-party-toast"
      onClick={(e) => {
        e.stopPropagation();
        window.clearTimeout(chatToastTmrRef.current);
        setChatToast(null);
        setActiveTab('chat');
        onReopen?.();
      }}
      aria-label={`New Watch Party message from ${chatToast.name}`}
    >
      <span className="p-party-toast-ic" aria-hidden="true"><IconChat size={14} /></span>
      <span className="p-party-toast-body">
        <b>{chatToast.name}:</b> {chatToast.text}
      </span>
    </button>
  ) : null;

  if (!open && !code) return <>{callTiles}{floaters}</>;

  return (
    <>
    {callTiles}
    {floaters}
    {edgePill}
    {incomingToast}
    <div
      ref={panelRef}
      tabIndex={-1}
      className={`p-party ${open ? 'is-open' : 'is-closed'}`}
      data-ambiance={ambiance}
      role="dialog"
      aria-hidden={!open}
      aria-label="Watch Party"
      onClick={(e) => e.stopPropagation()}
      onClickCapture={(e) => {
        if (suppressPanelClickRef.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
    >
      <div className="p-party-swipe-hint" aria-hidden="true" />
      <button
        type="button"
        data-nav
        className="p-party-close-handle"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        title="Swipe right or tap to hide Watch Party"
        aria-label="Swipe right or tap to hide Watch Party"
      >
        <IconChevronRight size={14} />
      </button>
      <div className="p-party-head">
        <div className="p-party-title">
          <span className="p-party-name"><IconWatchParty size={16} className="p-party-brand-ic" /><span>{roomName || 'Watch Party'}</span></span>
          {code && <span className="p-party-code">{code}</span>}
          {code && <span className="p-party-members"><IconPeople size={13} /><span>{members}</span></span>}
        </div>
        <div className="p-party-actions">
          {code && (
            <>
              <button
                type="button"
                data-nav
                className="p-party-mini"
                onClick={() => void copyText(code).then((ok) => toast(ok ? `Code ${code} copied` : code, ok ? 'ok' : 'info'))}
                title={`Copy room code ${code}`}
                aria-label={`Copy room code ${code}`}
              >
                <IconCopy size={14} />
              </button>
              <button
                type="button"
                data-nav
                className="p-party-leave-btn"
                onClick={leaveRoom}
                title={hostToken ? 'End Watch Party for everyone' : 'Leave Watch Party'}
                aria-label={hostToken ? 'End Watch Party' : 'Leave Watch Party'}
              >
                <IconClose size={12} />
                <span>{hostToken ? 'End' : 'Leave'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            data-nav
            className="p-party-mini"
            onClick={onClose}
            title={code ? 'Minimize Watch Party' : 'Close Watch Party'}
            aria-label={code ? 'Minimize Watch Party' : 'Close Watch Party'}
          >
            {code ? <IconMinimize size={14} /> : <IconClose size={14} />}
          </button>
        </div>
      </div>

      {!code ? (
        <div className="p-party-setup">
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            Watch in real-time sync with friends — with voice &amp; video chat, shared queue, polls &amp; lounge themes.
          </p>
          <input
            data-nav="native"
            placeholder="Room name (optional)"
            maxLength={60}
            value={createRoomName}
            onChange={(e) => setCreateRoomName(e.target.value)}
            style={{ width: '100%', marginBottom: 8 }}
          />
          <div className="p-party-bar">
            {AMBIANCES.map((a) => (
              <button
                key={a.id}
                type="button"
                data-nav
                className={`chipbtn ${createAmbiance === a.id ? 'on' : ''}`}
                onClick={() => setCreateAmbiance(a.id)}
              >
                {renderAmbianceIcon(a.id)}<span>{a.label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            data-nav
            className={`chipbtn p-party-guest-btn ${createGuestControl ? 'on' : ''}`}
            style={{ width: '100%', marginBottom: 8, textAlign: 'left' }}
            onClick={() => setCreateGuestControl((v) => !v)}
          >
            <span className={`p-party-chk ${createGuestControl ? 'on' : ''}`} aria-hidden="true">
              {createGuestControl ? <IconCheck size={11} /> : null}
            </span>
            <span>Allow guests to control playback</span>
          </button>
          <button type="button" data-nav className="primary p-party-create-btn" style={{ width: '100%', marginBottom: 10 }} disabled={busy} onClick={() => void createRoom()}>
            <IconSparkles size={14} /><span>{busy ? 'Creating…' : 'Create Watch Party'}</span>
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
          <PartyCallGrid call={call} />

          <div className="p-tabs p-party-tabs" role="tablist" aria-label="Watch Party sections">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'chat'}
              data-nav
              className={`p-tab ${activeTab === 'chat' ? 'on' : ''}`}
              onClick={() => setActiveTab('chat')}
            >
              <IconChat size={13} /><span>Chat</span>{unreadCount > 0 ? <span className="p-party-unread">{unreadCount}</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'queue'}
              data-nav
              className={`p-tab ${activeTab === 'queue' ? 'on' : ''}`}
              onClick={() => setActiveTab('queue')}
            >
              <IconQueue size={13} /><span>Queue</span>{queue.length > 0 ? <span className="p-party-unread">{queue.length}</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'polls'}
              data-nav
              className={`p-tab ${activeTab === 'polls' ? 'on' : ''}`}
              onClick={() => setActiveTab('polls')}
            >
              <IconPoll size={13} /><span>Polls</span>{poll && !poll.closed ? <span className="p-party-unread">•</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'room'}
              data-nav
              className={`p-tab ${activeTab === 'room' ? 'on' : ''}`}
              onClick={() => setActiveTab('room')}
            >
              <IconGear size={13} /><span>Room</span>
            </button>
          </div>

          {activeTab === 'chat' && (
            <>
              <div className="muted small" style={{ padding: '0 0 6px', flexShrink: 0 }}>
                {hostToken
                  ? `Host · ${guestControlEnabled ? 'Guest control ON' : 'Broadcasting live'}`
                  : `${guestControlEnabled ? 'Guest · Can control' : 'Guest · Host controls'}${syncDriftMs !== null ? ` · drift ${syncDriftMs > 0 ? '+' : ''}${syncDriftMs}ms` : ''}`}
              </div>
              <div className="p-party-reactions" role="group" aria-label="Send a reaction">
                {['👍', '❤️', '😂', '😮', '🔥', '🎉'].map((emoji) => (
                  <button key={emoji} type="button" data-nav className="p-party-reaction-btn" onClick={() => sendReaction(emoji)} aria-label={`React ${emoji}`}>
                    <PartyReactionGlyph emoji={emoji} size={18} />
                  </button>
                ))}
              </div>
              <div className="p-party-chat">
                <div className="p-party-msgs">
                  {!messages.length && <div className="muted small">Say hello — messages appear live for everyone in {code}.</div>}
                  {messages.map((m, i) => (
                    <div key={`${m.at}-${i}`} className="p-party-msg">
                      <b>{m.name}</b> <span className="p-party-ts">{fmtClock(m.at)}</span>
                      <div>{renderPartyMessageText(m.text)}</div>
                    </div>
                  ))}
                  <div ref={chatEndRef} />
                </div>
                {typingText && <div className="p-party-typing" aria-live="polite">{typingText}</div>}
                <div className="p-party-chat-in">
                  <input
                    data-nav="native"
                    placeholder="Chat message…"
                    value={chatInput}
                    onChange={(e) => handleChatChange(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); sendChat(); } }}
                  />
                  <button type="button" data-nav className="p-party-send-btn" onClick={sendChat}><IconSend size={13} /><span>Send</span></button>
                </div>
              </div>
            </>
          )}

          {activeTab === 'queue' && (
            <div className="p-party-queue-tab">
              <div className="p-party-bar">
                <button
                  type="button"
                  data-nav
                  className={`chipbtn ${queueAddOpen ? 'on' : ''}`}
                  disabled={!canControl}
                  onClick={() => setQueueAddOpen((v) => !v)}
                >
                  {queueAddOpen ? <><IconClose size={12} /><span>Cancel</span></> : <span>+ Add URL</span>}
                </button>
                <button
                  type="button"
                  data-nav
                  className="chipbtn"
                  disabled={!queue.length}
                  onClick={() => sendToServer({ type: 'party:activity', code, kind: 'pick' })}
                >
                  <IconDice size={13} /><span>Pick Random</span>
                </button>
              </div>
              {queueAddOpen && canControl && (
                <div className="p-party-queue-add">
                  <input
                    data-nav="native"
                    placeholder="Stream URL (https://… or /api/…)"
                    value={queueUrl}
                    onChange={(e) => setQueueUrl(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); submitQueueAdd(); } }}
                  />
                  <div className="p-party-queue-add-row">
                    <input
                      data-nav="native"
                      placeholder="Title (optional)"
                      maxLength={120}
                      value={queueTitle}
                      onChange={(e) => setQueueTitle(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); submitQueueAdd(); } }}
                    />
                    <button type="button" data-nav className="primary" onClick={submitQueueAdd}>Add</button>
                  </div>
                </div>
              )}
              <div className="p-party-queue">
                {!queue.length && (
                  <div className="muted small">
                    {canControl ? 'Queue is empty — add a stream URL to watch next together.' : 'Queue is empty.'}
                  </div>
                )}
                {queue.map((item) => (
                  <div key={item.id} className="p-party-queue-item">
                    <div className="p-party-queue-meta">
                      <div className="p-party-queue-title">{item.title}</div>
                      <div className="p-party-queue-by">Added by {item.addedBy} · {item.type.toUpperCase()}</div>
                    </div>
                    <div className="p-party-queue-actions">
                      <button
                        type="button"
                        data-nav
                        className="p-party-mini"
                        disabled={!canControl}
                        onClick={() => sendToServer({ type: 'party:queue-play', code, ...(hostToken ? { hostToken } : {}), itemId: item.id })}
                        title={canControl ? `Play ${item.title}` : 'Host controls playback'}
                        aria-label={`Play ${item.title}`}
                      >
                        <IconPlay size={12} />
                      </button>
                      {canControl && (
                        <button
                          type="button"
                          data-nav
                          className="p-party-mini"
                          onClick={() => sendToServer({ type: 'party:queue-remove', code, ...(hostToken ? { hostToken } : {}), itemId: item.id })}
                          title={`Remove ${item.title}`}
                          aria-label={`Remove ${item.title}`}
                        >
                          <IconClose size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'polls' && (
            <div className="p-party-polls-tab">
              <div className="p-party-bar">
                <button
                  type="button"
                  data-nav
                  className={`chipbtn ${pollFormOpen ? 'on' : ''}`}
                  onClick={() => setPollFormOpen((v) => !v)}
                >
                  {pollFormOpen ? <><IconClose size={12} /><span>Cancel</span></> : <span>+ New Poll</span>}
                </button>
              </div>
              {pollFormOpen && (
                <div className="p-party-poll-form">
                  <input
                    data-nav="native"
                    placeholder="Poll question…"
                    maxLength={120}
                    value={pollQ}
                    onChange={(e) => setPollQ(e.target.value)}
                  />
                  {pollOpts.map((opt, idx) => (
                    <div key={idx} className="p-party-poll-opt-in">
                      <input
                        data-nav="native"
                        placeholder={`Option ${idx + 1}`}
                        maxLength={60}
                        value={opt}
                        onChange={(e) => setPollOpts((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))}
                      />
                      {pollOpts.length > 2 && (
                        <button
                          type="button"
                          data-nav
                          className="p-party-mini"
                          onClick={() => setPollOpts((prev) => prev.filter((_, i) => i !== idx))}
                          title="Remove option"
                        >
                          <IconClose size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="p-party-bar">
                    {pollOpts.length < 4 && (
                      <button type="button" data-nav className="chipbtn" onClick={() => setPollOpts((prev) => [...prev, ''])}>
                        + Option
                      </button>
                    )}
                    <button type="button" data-nav className="primary" onClick={submitPollCreate}>Launch Poll</button>
                  </div>
                </div>
              )}
              {poll ? (
                <div className="p-party-poll">
                  <div className="p-party-poll-q">{poll.question}</div>
                  <div className="p-party-poll-meta">
                    by {poll.createdBy} · {pollTotalVotes} vote{pollTotalVotes === 1 ? '' : 's'}{poll.closed ? ' · Closed' : ''}
                  </div>
                  <div className="p-party-poll-opts">
                    {poll.options.map((opt) => {
                      const pct = pollTotalVotes > 0 ? Math.round((opt.votes.length / pollTotalVotes) * 100) : 0;
                      const voted = Boolean(myPeerIdRef.current && opt.votes.includes(myPeerIdRef.current));
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-nav
                          disabled={Boolean(poll.closed)}
                          className={`p-party-poll-opt ${voted ? 'on' : ''}`}
                          onClick={() => sendToServer({ type: 'party:poll-vote', code, pollId: poll.id, optionId: opt.id })}
                        >
                          <span className="p-party-poll-bar" style={{ width: `${pct}%` }} />
                          <span className="p-party-poll-row">
                            <span>{voted ? <IconCheck size={12} className="p-party-inline-ic" /> : null}{opt.text}</span>
                            <span>{opt.votes.length} ({pct}%)</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {(hostToken || poll.createdBy === me.name) && (
                    <button
                      type="button"
                      data-nav
                      className="chipbtn"
                      style={{ marginTop: 6 }}
                      onClick={() => sendToServer({ type: 'party:poll-close', code, ...(hostToken ? { hostToken } : {}), pollId: poll.id, ...(poll.closed ? { clear: true } : {}) })}
                    >
                      {poll.closed ? 'Clear Poll' : 'Close Poll'}
                    </button>
                  )}
                </div>
              ) : (
                !pollFormOpen && <div className="muted small" style={{ marginBottom: 8 }}>No active poll — start one to vote together.</div>
              )}
              <div className="p-party-activities">
                <div className="muted small" style={{ marginBottom: 6 }}>Quick Activities</div>
                <div className="p-party-bar">
                  <button type="button" data-nav className="chipbtn" onClick={() => sendToServer({ type: 'party:activity', code, kind: 'dice' })}>
                    <IconDice size={13} /><span>Roll Dice</span>
                  </button>
                  <button type="button" data-nav className="chipbtn" onClick={() => sendToServer({ type: 'party:activity', code, kind: 'coin' })}>
                    <IconCoin size={13} /><span>Flip Coin</span>
                  </button>
                </div>
                {lastActivity && (
                  <div className="p-party-activity-res">
                    <b>{lastActivity.by}</b>: {renderPartyMessageText(lastActivity.result)}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'room' && (
            <div className="p-party-room-tab">
              {hostToken ? (
                <div className="p-party-custom">
                  <div className="p-party-custom-row">
                    <input
                      data-nav="native"
                      placeholder="Custom room name…"
                      maxLength={60}
                      value={roomNameDraft}
                      onChange={(e) => setRoomNameDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); saveCustomize(roomNameDraft, ambiance); } }}
                    />
                    <button type="button" data-nav className="chipbtn" onClick={() => saveCustomize(roomNameDraft, ambiance)}>Save</button>
                  </div>
                  <div className="p-party-bar">
                    {AMBIANCES.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        data-nav
                        className={`chipbtn ${ambiance === a.id ? 'on' : ''}`}
                        onClick={() => saveCustomize(roomNameDraft, a.id)}
                      >
                        {renderAmbianceIcon(a.id)}<span>{a.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="muted small p-party-theme-label" style={{ marginBottom: 6 }}>
                  <span>Theme:</span> {renderAmbianceIcon(ambiance)} <span>{AMBIANCES.find((a) => a.id === ambiance)?.label || 'Cinema'}</span>
                </div>
              )}
              <div className="p-party-bar">
                <button
                  type="button"
                  data-nav
                  className="chipbtn"
                  onClick={() => void copyText(code).then((ok) => toast(ok ? `Code ${code} copied` : code, ok ? 'ok' : 'info'))}
                >
                  <IconCopy size={13} /><span>Copy {code}</span>
                </button>
                {inviteUrl && (
                  <button
                    type="button"
                    data-nav
                    className="chipbtn"
                    onClick={() => void copyText(inviteUrl).then((ok) => toast(ok ? 'Invite link copied!' : inviteUrl, ok ? 'ok' : 'info'))}
                  >
                    <IconLink size={13} /><span>Share link</span>
                  </button>
                )}
                {inviteQrDataUri && (
                  <button
                    type="button"
                    data-nav
                    className={`chipbtn ${qrOpen ? 'on' : ''}`}
                    onClick={() => setQrOpen((o) => !o)}
                  >
                    <IconQrCode size={13} /><span>QR</span>
                  </button>
                )}
                <button type="button" data-nav className="chipbtn" onClick={forceSyncNow}>
                  <IconRefresh size={13} /><span>{hostToken ? 'Sync all' : 'Sync now'}</span>
                </button>
                {hostToken && (
                  <button type="button" data-nav className={`chipbtn ${locked ? 'on' : ''}`} onClick={toggleLock}>
                    {locked ? <><IconLock size={13} /><span>Locked</span></> : <><IconUnlock size={13} /><span>Lock room</span></>}
                  </button>
                )}
                <button type="button" data-nav className="chipbtn p-party-leave-chip" onClick={leaveRoom}>
                  <IconClose size={13} /><span>{hostToken ? 'End Watch Party' : 'Leave Watch Party'}</span>
                </button>
              </div>
              <div className="muted small p-party-cross-note">
                Share code <b>{code}</b> — friends on any phone, PC, web, or Smart TV can join.
              </div>
              {roster.length > 0 && (
                <div className="p-party-roster">
                  {roster.map((p) => (
                    <div key={p.peerId} className="p-party-member-row">
                      <span className="p-party-member-name">
                        {p.host ? <IconCrown size={13} className="p-party-host-ic" /> : null}
                        <span>{p.name}{p.peerId === myPeerIdRef.current ? ' (you)' : ''}</span>
                      </span>
                      <span className="p-party-member-av muted small">
                        {p.audio ? <IconMic size={13} /> : <IconMicOff size={13} />}
                        {p.video || p.screen ? (p.screen ? <IconScreenShare size={13} /> : <IconCamera size={13} />) : null}
                      </span>
                      {hostToken && !p.host && (
                        <button type="button" data-nav className="p-party-mini" onClick={() => kickPeer(p.peerId)} title={`Remove ${p.name}`}><IconClose size={12} /></button>
                      )}
                    </div>
                  ))}
                </div>
              )}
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
            </div>
          )}

          <PartyCallDock call={call} />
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
  ['W', 'Watch Party drawer (C when in room)'],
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
