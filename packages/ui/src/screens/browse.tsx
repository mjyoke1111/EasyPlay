import { useCallback, useEffect, useRef, useState } from 'react';
import { hostOf as coreHostOf, cleanHost, siteStem } from '@easyplay/core';
import { api, serverBase, isStandaloneMode, nativeAndroidBridge, type SiteSnapshot } from '../api';
import { openPlayer, toast, navigate, ui, useStoreSelector } from '../store';
import { IconHome, IconPlay, IconRefresh, IconSearch } from '../icons';
import { t, tt } from '../i18n';
import { IS_BYO_SOURCES, goBack, lsGet, lsSet } from './shared';
import { pickHighestResStream } from '../ux-helpers';

const PAGE_W = 1280;
const PAGE_H = 720;
const STEP_PCT: Record<string, number> = { idle: 18, loading: 32, searching: 52, starting: 76, ready: 96, failed: 100 };
const CAT_URLS = IS_BYO_SOURCES
  ? { load: '', done: '', fail: '' }
  : {
      load: 'https://media.tenor.com/sbfBfp3FeY8AAAAC/oia-uia.gif',
      done: 'https://media.tenor.com/avEEZ4V8XcEAAAAC/cat-excited.gif',
      fail: 'https://media.tenor.com/UUKnw5eOmRAAAAAM/cat-funny.gif'
    };

const CURSOR_LOOKS: Array<{ id: string; glyph?: string; className?: string }> = [
  { id: 'dot' }, { id: 'ring', className: 'ring' }, { id: 'crosshair', className: 'cross' },
  { id: 'arrow', glyph: '➤' }, { id: 'finger', glyph: '👆' }, { id: 'cat', glyph: '🐱' },
  { id: 'rocket', glyph: '🚀' }, { id: 'duck', glyph: '🦆' }, { id: 'pizza', glyph: '🍕' },
  { id: 'ghost', glyph: '👻' }, { id: 'donut', glyph: '🍩' }, { id: 'star', glyph: '⭐' },
  { id: 'heart', glyph: '💛' }, { id: 'bolt', glyph: '⚡' }, { id: 'claw', glyph: '🦀' }
];

const UI_CHROME_SELECTOR = '.browse-top, .browse-chips, .browse-tools-pop, .browse-chain, .browse-status, .browse-live, .launch-curtain, .rail';
const KEY_MAP: Record<string, string> = {
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  Enter: 'Enter', ' ': 'Space', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace'
};

interface BrowseParams {
  session?: string; url?: string; title?: string; search?: string; year?: string;
  season?: string; episode?: string; imdb?: string; tmdb?: string; anime?: string;
  chain?: string; name?: string; poster?: string; backdrop?: string; fromStart?: string;
  manual?: string; siteUrl?: string; pageUrl?: string;
}

function parseParams(): BrowseParams {
  const hash = window.location.hash.replace(/^#/, '');
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '')) out[k] = v;
  return out;
}

const hostOf = (url: string): string => coreHostOf(url, url);

export function Browse(): JSX.Element {
  const params = useRef<BrowseParams>(parseParams()).current;
  const [site, setSite] = useState<SiteSnapshot | null>(null);
  const [frameSrc, setFrameSrc] = useState('');
  const [addr, setAddr] = useState(params.url ?? '');
  const [opening, setOpening] = useState(true);
  const [fatal, setFatal] = useState('');
  const [nativeOverlayActive, setNativeOverlayActive] = useState(false);
  const [realMouse, setRealMouse] = useState(false);
  const [typing, setTyping] = useState(false);
  const [cursorMode, setCursorMode] = useState(() => lsGet('easyplay.cursor', '1') !== '0');
  const [cursor, setCursor] = useState({ x: PAGE_W / 2, y: PAGE_H / 2 });
  const [lookIdx, setLookIdx] = useState(() => {
    const n = Number(lsGet('easyplay.cursorLook', '0'));
    return Number.isFinite(n) && n >= 0 && n < CURSOR_LOOKS.length ? n : 0;
  });
  const [cursorSize, setCursorSize] = useState(() => Number(lsGet('easyplay.cursorSize', '26')) || 26);
  const [fit, setFit] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const [stepsHidden, setStepsHidden] = useState(false);
  const [adblockOff, setAdblockOff] = useState(false);
  const [playerOff, setPlayerOff] = useState(false);
  const [playerMode, setPlayerMode] = useState<'auto' | 'manual' | 'off'>('auto');
  const playerModeRef = useRef<'auto' | 'manual' | 'off'>('auto');
  const [warpOffSite, setWarpOffSite] = useState(false);
  const [loadingStyle, setLoadingStyle] = useState<'spinner' | 'cats'>('spinner');
  const [catGifFailed, setCatGifFailed] = useState(false);
  const [showAddressBar, setShowAddressBar] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(false);

  const cursorRef = useRef({ x: PAGE_W / 2, y: PAGE_H / 2 });
  const toolsOpenRef = useRef(false);
  const typingRef = useRef(false);
  const idRef = useRef(params.session ?? '');
  const lastHandedUrlRef = useRef('');
  const fastUntil = useRef(0);
  const frameTimer = useRef<number | undefined>(undefined);
  const epTimer = useRef<number | undefined>(undefined);
  const epBackupTimer = useRef<number | undefined>(undefined);
  const triedStemsRef = useRef<Set<string>>(new Set());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const closedRef = useRef(false);
  const hasFrameRef = useRef(false);
  const curtainRef = useRef(true);
  const earlyEventsRef = useRef<Map<string, SiteSnapshot>>(new Map());
  const browseChain = useStoreSelector(ui, (s) => s.browseChain);
  const player = useStoreSelector(ui, (s) => s.player);
  const pollModeRef = useRef({ player: Boolean(player), playerOff, step: 'opening' });
  const prevPlayerRef = useRef(player);
  const nextSourceRef = useRef(false);
  const autoHopsRef = useRef(0);
  const advancingRef = useRef(false);

  const host = site ? hostOf(site.url) : params.url ? hostOf(params.url) : '';
  const stream = pickHighestResStream(site?.streams ?? []);
  const showCurtain = !stepsHidden && !fatal && !nativeOverlayActive && !playerOff && (opening || (site !== null && site.step !== 'idle'));
  toolsOpenRef.current = toolsOpen;
  typingRef.current = typing;
  curtainRef.current = showCurtain;
  pollModeRef.current = { player: Boolean(player), playerOff, step: site?.step ?? 'opening' };

  const mergeEarly = useCallback((created: SiteSnapshot): SiteSnapshot => {
    const early = earlyEventsRef.current.get(created.id);
    if (!early) return created;
    earlyEventsRef.current.delete(created.id);
    return early.step === 'ready' || early.streams.length > created.streams.length || early.servers.length > created.servers.length
      ? early
      : created;
  }, []);

  const scheduleEpisode = useCallback((sessionId: string, season: number, episode: number): void => {
    if (season <= 0 || episode <= 0) return;
    window.clearTimeout(epTimer.current);
    window.clearTimeout(epBackupTimer.current);
    const sendEp = (): void => {
      if (!closedRef.current && idRef.current === sessionId) {
        void api.site.episode(sessionId, season, episode).catch(() => undefined);
      }
    };
    epTimer.current = window.setTimeout(sendEp, 800);
    epBackupTimer.current = window.setTimeout(sendEp, 2800);
  }, []);

  useEffect(() => {
    void import('../player');
    void api.settings.get().then((s) => {
      const pm = s.sitePlayerMode === 'manual' || s.sitePlayerMode === 'off' ? s.sitePlayerMode : 'auto';
      playerModeRef.current = pm; setPlayerMode(pm); if (pm !== 'auto') setPlayerOff(true);
      setLoadingStyle(s.loadingStyle === 'cats' ? 'cats' : 'spinner');
      setShowAddressBar(s.showAddressBar !== false);
      if (!lsGet('easyplay.cursor') && s.cursorMode != null) {
        setCursorMode(s.cursorMode === 'focus' ? false : s.cursorMode === 'pointer' ? true : Boolean(s.cursorMode));
      }
      if (!lsGet('easyplay.cursorLook') && typeof s.cursorLook === 'number' && s.cursorLook >= 0 && s.cursorLook < CURSOR_LOOKS.length) {
        setLookIdx(s.cursorLook);
      }
      if (!lsGet('easyplay.cursorSize') && typeof s.cursorSize === 'number' && s.cursorSize >= 12 && s.cursorSize <= 64) {
        setCursorSize(s.cursorSize);
      }
    }).catch(() => undefined);
    const h = hostOf(params.url ?? '');
    if (h) {
      void api.siteRules.list().then((rules) => {
        setAdblockOff(rules[h]?.adblock === false);
        setPlayerOff(playerModeRef.current !== 'auto' || rules[h]?.nativePlayer === false);
        setWarpOffSite(rules[h]?.warp === false);
      }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    const nat = nativeAndroidBridge();
    if (isStandaloneMode() && nat?.openSite && params.url) {
      nat.openSite(
        params.url,
        params.title || hostOf(params.url),
        JSON.stringify({
          imdb: params.imdb, tmdb: params.tmdb, name: params.name, poster: params.poster, backdrop: params.backdrop,
          season: params.season ? Number(params.season) : undefined,
          episode: params.episode ? Number(params.episode) : undefined,
          anime: params.anime === '1'
        })
      );
      setOpening(false);
      setNativeOverlayActive(true);
      return () => { nat.closeSite?.(); };
    }
    void (async () => {
      try {
        const status = await api.site.status();
        if (!status.available) { setFatal(`The site browser needs a browser on the server. ${status.why}`); setOpening(false); return; }
        if (idRef.current) {
          const existing = await api.site.get(idRef.current);
          if (!cancelled) { setSite(existing); setAddr(existing.url); setOpening(false); }
          return;
        }
        if (!params.url && !params.search) { setFatal('No site address given.'); setOpening(false); return; }
        const created = await api.site.open({
          url: params.url ?? `https://www.google.com/search?q=${encodeURIComponent(params.search ?? '')}`,
          title: params.title, search: params.search, year: params.year, autoPlay: params.manual !== '1'
        });
        if (cancelled) return;
        idRef.current = created.id;
        const fresh = mergeEarly(created);
        setSite(fresh);
        setAddr(fresh.url);
        setOpening(false);
        scheduleEpisode(created.id, Number(params.season ?? 0), Number(params.episode ?? 0));
      } catch (err) {
        if (!cancelled) { setFatal((err as Error).message); setOpening(false); }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      window.clearTimeout(epTimer.current);
      window.clearTimeout(epBackupTimer.current);
      const id = idRef.current;
      idRef.current = '';
      if (id && ui.get().player?.siteSession !== id) void api.site.close(id).catch(() => undefined);
    };
  }, []);

  const nextFrame = useCallback((delay: number) => {
    window.clearTimeout(frameTimer.current);
    const blocked = (): boolean => !idRef.current || closedRef.current || document.hidden || ((ui.get().player || curtainRef.current) && hasFrameRef.current);
    if (blocked()) return;
    frameTimer.current = window.setTimeout(() => {
      if (!blocked()) setFrameSrc(api.site.frameUrl(idRef.current));
    }, delay);
  }, []);

  useEffect(() => {
    if (idRef.current && !opening && ((!player && !showCurtain) || !hasFrameRef.current)) {
      nextFrame(hasFrameRef.current ? 100 : 20);
    }
    return () => window.clearTimeout(frameTimer.current);
  }, [opening, player, showCurtain, nextFrame]);

  useEffect(() => {
    const onSiteEvent = (ev: Event): void => {
      const next = (ev as CustomEvent<SiteSnapshot>).detail;
      if (!next?.id || closedRef.current) return;
      if (next.id !== idRef.current) {
        earlyEventsRef.current.set(next.id, next);
        if (earlyEventsRef.current.size > 20) {
          const oldest = earlyEventsRef.current.keys().next().value;
          if (oldest) earlyEventsRef.current.delete(oldest);
        }
        return;
      }
      setSite(next);
      setAddr((cur) => (cur === next.url ? cur : next.url));
    };
    window.addEventListener('easyplay:site', onSiteEvent);
    return () => window.removeEventListener('easyplay:site', onSiteEvent);
  }, []);

  useEffect(() => {
    if (opening) return;
    let gone = false;
    let ticks = 0;
    const poll = async (): Promise<void> => {
      const id = idRef.current;
      if (!id || closedRef.current || gone || document.hidden) return;
      const mode = pollModeRef.current;
      const fastPoll = !mode.player && !mode.playerOff && mode.step !== 'ready' && mode.step !== 'idle' && mode.step !== 'failed';
      ticks += 1;
      if (!fastPoll && (ui.get().connected || ticks % 6 !== 0)) return;
      if (mode.player && ticks % 12 !== 0) return;
      try {
        const next = await api.site.get(id);
        if (closedRef.current) return;
        setSite(next);
        setAddr((cur) => (cur === next.url ? cur : next.url));
      } catch (err) {
        if (/404|not found/i.test((err as Error).message)) gone = true;
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1200);
    return () => window.clearInterval(timer);
  }, [opening]);

  const playStream = useCallback(
    (st: { url: string; type: string; headers?: Record<string, string> }) => {
      const h = hostOf(site?.url ?? params.url ?? '');
      const chainState = ui.get().browseChain;
      const chainSiteUrl = params.chain === '1' ? chainState?.sites[chainState.idx]?.url : undefined;
      openPlayer({
        url: st.url,
        title: site?.title ? `${site.title} · ${h}` : h,
        type: st.type as import('@easyplay/core').StreamType,
        headers: st.headers,
        site: h,
        siteUrl: chainSiteUrl || params.siteUrl || params.url || site?.url,
        pageUrl: site?.url || params.pageUrl || params.url,
        fromStart: params.fromStart === '1' || Boolean(chainState?.meta.fromStart) || undefined,
        siteSession: idRef.current,
        subtitles: site?.subtitles,
        imdb: params.imdb,
        tmdb: params.tmdb,
        name: params.name,
        poster: params.poster,
        backdrop: params.backdrop || chainState?.meta.backdrop,
        anime: params.anime === '1',
        season: Number(params.season ?? 0) || undefined,
        episode: Number(params.episode ?? 0) || undefined,
        seriesKey: params.imdb && params.season ? `${params.imdb}-s${params.season}` : undefined
      });
    },
    [site, params]
  );

  useEffect(() => {
    const best = pickHighestResStream(site?.streams ?? []);
    if (!site || playerOff || site.step !== 'ready' || !best) return;
    if (best.url === lastHandedUrlRef.current) return;
    lastHandedUrlRef.current = best.url;
    autoHopsRef.current = 0;
    setStepsHidden(true);
    if (params.chain === '1') {
      const h = hostOf(site.url);
      if (h) void api.siteRules.outcome(h, true).catch(() => undefined);
    }
    playStream(best);
    toast(`Playing from ${hostOf(site.url)}`, 'ok');
  }, [site, playStream, playerOff, params.chain]);

  const advanceChain = useCallback(
    async (ok: boolean, manual = false): Promise<void> => {
      const curChain = ui.get().browseChain;
      const curHost = hostOf(site?.url ?? addr);
      if (curHost) {
        triedStemsRef.current.add(siteStem(cleanHost(curHost)) || cleanHost(curHost));
        void api.siteRules.outcome(curHost, ok).catch(() => undefined);
      }
      if (!curChain || params.chain !== '1') return;
      let nextIdx = curChain.idx + 1;
      while (nextIdx < curChain.sites.length) {
        const cand = curChain.sites[nextIdx];
        const stem = siteStem(cleanHost(cand.host || cand.url)) || cleanHost(cand.host || cand.url);
        if (!stem || !triedStemsRef.current.has(stem)) break;
        nextIdx += 1;
      }
      if (nextIdx >= curChain.sites.length) { toast('No working source found in the list — try picking one manually', 'error'); return; }
      if (!manual && autoHopsRef.current >= 6) { toast('Auto-failover paused — tap Next source or pick another site', 'info'); return; }
      if (advancingRef.current) return;
      advancingRef.current = true;
      if (!manual) autoHopsRef.current += 1;
      const oldId = idRef.current;
      idRef.current = '';
      hasFrameRef.current = false;
      setSite(null);
      setFrameSrc('');
      setStepsHidden(false);
      setPlayerOff(false);
      lastHandedUrlRef.current = '';
      setOpening(true);
      if (oldId) void api.site.close(oldId).catch(() => undefined);
      const nextItem = curChain.sites[nextIdx];
      const nextStem = siteStem(cleanHost(nextItem.host || nextItem.url)) || cleanHost(nextItem.host || nextItem.url);
      if (nextStem) triedStemsRef.current.add(nextStem);
      ui.set({ browseChain: { ...curChain, idx: nextIdx } });
      try {
        const created = await api.site.open({
          url: nextItem.url,
          title: `${curChain.meta.name ?? curChain.meta.title} · ${nextItem.host}`,
          search: nextItem.search ? (nextItem.query ?? curChain.meta.name) : undefined,
          year: curChain.meta.year,
          autoPlay: true
        });
        if (closedRef.current) { void api.site.close(created.id).catch(() => undefined); return; }
        idRef.current = created.id;
        const fresh = mergeEarly(created);
        setSite(fresh);
        setAddr(fresh.url);
        setOpening(false);
        scheduleEpisode(created.id, Number(curChain.meta.season ?? 0), Number(curChain.meta.episode ?? 0));
      } catch (err) {
        toast((err as Error).message, 'error');
        setOpening(false);
      } finally {
        advancingRef.current = false;
      }
    },
    [site?.url, addr, params.chain, mergeEarly, scheduleEpisode]
  );

  useEffect(() => {
    if (params.chain === '1' && browseChain && site && !lastHandedUrlRef.current && !opening && (site.step === 'failed' || site.challenged)) {
      void advanceChain(false, false);
    }
  }, [params.chain, browseChain, site, opening, advanceChain]);

  useEffect(() => {
    const onNextSource = (): void => { nextSourceRef.current = true; void advanceChain(false, true); };
    window.addEventListener('easyplay:next-source', onNextSource);
    return () => window.removeEventListener('easyplay:next-source', onNextSource);
  }, [advanceChain]);

  useEffect(() => {
    const prev = prevPlayerRef.current;
    prevPlayerRef.current = player;
    if (prev && !player) {
      if (nextSourceRef.current) { nextSourceRef.current = false; return; }
      if (idRef.current && prev.siteSession === idRef.current) {
        setRealMouse(false);
        setStepsHidden(true);
        void api.site.backFromPlayer(idRef.current).then(setSite).catch(() => undefined);
      }
    }
  }, [player]);

  const send = useCallback((body: Record<string, unknown>) => {
    if (!idRef.current) return;
    fastUntil.current = Date.now() + 2500;
    void api.site.input(idRef.current, body).catch(() => undefined);
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = (): void => {
      const r = el.getBoundingClientRect();
      const ratio = PAGE_W / PAGE_H;
      let w = r.width;
      let h = w / ratio;
      if (h > r.height) { h = r.height; w = h * ratio; }
      setFit({ left: (r.width - w) / 2, top: (r.height - h) / 2, width: w, height: h });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const onStageClick = (ev: React.MouseEvent): void => {
    const stage = stageRef.current;
    if (!stage || fit.width < 2) return;
    const r = stage.getBoundingClientRect();
    const x = ((ev.clientX - r.left - fit.left) / fit.width) * PAGE_W;
    const y = ((ev.clientY - r.top - fit.top) / fit.height) * PAGE_H;
    if (x >= 0 && y >= 0 && x <= PAGE_W && y <= PAGE_H) send({ kind: 'pointer', x: Math.round(x), y: Math.round(y), action: 'click' });
  };

  const goTo = async (): Promise<void> => {
    const url = addr.trim();
    if (!idRef.current || !url) return;
    lastHandedUrlRef.current = '';
    try {
      setSite(await api.site.navigate(idRef.current, /^https?:\/\//i.test(url) ? url : `https://${url}`));
      fastUntil.current = Date.now() + 3000;
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  useEffect(() => {
    if (!toolsOpen) return;
    const onWinDown = (ev: MouseEvent): void => {
      if (!(ev.target as HTMLElement | null)?.closest('.browse-tools-wrap')) setToolsOpen(false);
    };
    window.addEventListener('mousedown', onWinDown);
    return () => window.removeEventListener('mousedown', onWinDown);
  }, [toolsOpen]);

  useEffect(() => {
    const onBrowseBack = (ev: Event): void => {
      if (ev.defaultPrevented || ui.get().player) return;
      if (toolsOpenRef.current) { ev.preventDefault(); setToolsOpen(false); return; }
      if (typingRef.current) { ev.preventDefault(); setTyping(false); return; }
      if (curtainRef.current) { ev.preventDefault(); setStepsHidden(true); }
    };
    document.addEventListener('easyplay:back', onBrowseBack);
    return () => document.removeEventListener('easyplay:back', onBrowseBack);
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (ui.get().player) return;
      const tag = (ev.target as HTMLElement | null)?.tagName?.toLowerCase() ?? '';
      if (tag === 'input' || tag === 'textarea') return;
      if (curtainRef.current) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); setStepsHidden(true); }
        return;
      }
      if (toolsOpenRef.current) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); setToolsOpen(false); }
        return;
      }
      const activeEl = (document.activeElement as HTMLElement | null) ?? (ev.target as HTMLElement | null);
      if (activeEl?.closest(UI_CHROME_SELECTOR) || !idRef.current) return;
      if (typing) {
        if (ev.key === 'Escape') { setTyping(false); return; }
        if (ev.key === 'Enter' || ev.key === 'Backspace') { send({ kind: 'key', key: ev.key }); return; }
        if (ev.key.length === 1) { send({ kind: 'text', value: ev.key }); ev.preventDefault(); }
        return;
      }
      if (cursorMode) {
        const moves: Record<string, [number, number]> = { ArrowUp: [0, -44], ArrowDown: [0, 44], ArrowLeft: [-44, 0], ArrowRight: [44, 0] };
        const move = moves[ev.key];
        if (move) {
          setRealMouse(false);
          ev.preventDefault();
          ev.stopPropagation();
          const next = { x: Math.max(4, Math.min(PAGE_W - 4, cursorRef.current.x + move[0])), y: Math.max(4, Math.min(PAGE_H - 4, cursorRef.current.y + move[1])) };
          cursorRef.current = next;
          setCursor(next);
          return;
        }
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          send({ kind: 'pointer', x: Math.round(cursorRef.current.x), y: Math.round(cursorRef.current.y), action: 'click' });
          return;
        }
      }
      const mapped = KEY_MAP[ev.key];
      if (!mapped) return;
      ev.preventDefault();
      ev.stopPropagation();
      send({ kind: 'key', key: mapped });
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [send, typing, cursorMode]);

  useEffect(() => {
    if (!showCurtain) return;
    const t = window.setTimeout(() => {
      document.querySelector<HTMLElement>('.launch-curtain .curtain-actions button.primary[data-nav]')?.focus();
    }, 30);
    return () => window.clearTimeout(t);
  }, [showCurtain, browseChain?.idx]);

  const updateSiteRule = (patch: { adblock?: boolean; nativePlayer?: boolean; warp?: boolean }, msg: string): void => {
    const h = hostOf(site?.url ?? params.url ?? '');
    if (!h) return;
    void api.siteRules
      .set(h, { ...(adblockOff ? { adblock: false } : {}), ...(playerOff ? { nativePlayer: false } : {}), ...(warpOffSite ? { warp: false } : {}), ...patch })
      .then(() => toast(msg, 'ok'))
      .catch((err) => toast((err as Error).message, 'error'));
  };

  const probePage = (): void => {
    lastHandedUrlRef.current = '';
    setPlayerOff(false);
    setToolsOpen(false);
    if (idRef.current) void api.site.probe(idRef.current).then(setSite).catch(() => undefined);
  };

  const look = CURSOR_LOOKS[lookIdx];
  const backdropImg = params.backdrop || browseChain?.meta.backdrop || params.poster || browseChain?.meta.poster || '';
  const posterImg = params.poster || browseChain?.meta.poster || '';
  const curtainTitle = params.name || browseChain?.meta.name || params.title || host || 'easyPLAY';
  const epSeason = Number(params.season || browseChain?.meta.season || 0);
  const epNum = Number(params.episode || browseChain?.meta.episode || 0);
  const progressPct = opening ? 22 : STEP_PCT[site?.step ?? 'loading'] ?? 32;
  const reducedMotion = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const showCats = !IS_BYO_SOURCES && loadingStyle === 'cats' && !catGifFailed && !reducedMotion;
  const catSrc = site?.step === 'failed' ? CAT_URLS.fail : site?.step === 'ready' ? CAT_URLS.done : CAT_URLS.load;

  return (
    <div className={`browse ${typing ? 'typing' : ''}`}>
      <div className="browse-top">
        <button className="browse-home" data-nav onClick={() => navigate('/home')} title="Home" aria-label="Home"><IconHome size={20} /></button>
        <button data-nav title="Back in the page" onClick={() => { if (idRef.current) void api.site.back(idRef.current).then(setSite).catch(() => undefined); }}>←</button>
        {showAddressBar && (
          <>
            <input
              className="browse-addr"
              data-nav="native"
              value={addr}
              onChange={(e) => setAddr(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void goTo(); } }}
              placeholder={t('browse.address')}
            />
            <button data-nav onClick={() => void goTo()} title="Go"><IconSearch size={18} /></button>
          </>
        )}
        <button data-nav onClick={() => { setFrameSrc(''); nextFrame(30); if (idRef.current) void api.site.get(idRef.current).then(setSite).catch(() => undefined); }} title="Reload the picture">
          <IconRefresh size={18} />
        </button>
        {stream && (
          <button className="primary browse-play-pill" data-nav onClick={() => playStream(stream)} title={t('browse.play')}>
            <IconPlay size={16} /> Play in easyPLAY
          </button>
        )}
        <div className="browse-tools-wrap">
          <button data-nav className={toolsOpen ? 'primary' : ''} onClick={() => setToolsOpen((o) => !o)} title="Tools" aria-label="Tools">⋯</button>
          {toolsOpen && (
            <div className="browse-tools-pop">
              <button data-nav className={typing ? 'on' : ''} title="Type into the page" onClick={() => { setTyping((v) => !v); setToolsOpen(false); }}>
                <span>⌨ Type into page</span><b>{typing ? 'On' : 'Off'}</b>
              </button>
              <button data-nav className={cursorMode ? 'on' : ''} title="Cursor / focus mode" onClick={() => {
                const next = !cursorMode;
                setCursorMode(next);
                if (next) setRealMouse(false);
                lsSet('easyplay.cursor', next ? '1' : '0');
                toast(next ? 'Cursor mode: arrows move it, OK taps' : 'Focus mode: arrows move the page focus', 'info');
              }}>
                <span>⌖ Cursor mode</span><b>{cursorMode ? 'Pointer' : 'Focus'}</b>
              </button>
              <button data-nav title="Cursor look and size (press to cycle look)" onClick={() => {
                const next = (lookIdx + 1) % CURSOR_LOOKS.length;
                setLookIdx(next);
                lsSet('easyplay.cursorLook', String(next));
              }}>
                <span>{look.glyph ?? '◉'} Cursor look</span><b>{look.id}</b>
              </button>
              <button data-nav title="Cycle cursor size" onClick={() => {
                const next = cursorSize >= 48 ? 26 : cursorSize + 8;
                setCursorSize(next);
                lsSet('easyplay.cursorSize', String(next));
              }}>
                <span>◎ Cursor size</span><b>{cursorSize}px</b>
              </button>
              <button data-nav className={!playerOff ? 'on' : ''} onClick={() => { const next = !playerOff; setPlayerOff(next); updateSiteRule({ nativePlayer: !next }, `Player ${next ? 'off' : 'on'} for ${host}`); }}>
                <span>▶ Auto-open easyPLAY</span><b>{playerOff ? 'Off' : 'On'}</b>
              </button>
              <button data-nav className={!adblockOff ? 'on' : ''} onClick={() => { const next = !adblockOff; setAdblockOff(next); updateSiteRule({ adblock: !next }, `Ad blocking ${next ? 'off' : 'on'} for ${host}`); }}>
                <span>🛡 Ad blocking</span><b>{adblockOff ? 'Off' : 'On'}</b>
              </button>
              <button data-nav className={warpOffSite ? 'on' : ''} onClick={() => { const next = !warpOffSite; setWarpOffSite(next); updateSiteRule({ warp: !next }, `WARP ${next ? 'off' : 'on'} for ${host}`); }}>
                <span>⇄ Route via WARP</span><b>{warpOffSite ? 'Bypass' : 'Default'}</b>
              </button>
              <button data-nav onClick={probePage}><span>🔎 Detect video on page</span></button>
              {stream && (
                <button data-nav onClick={() => {
                  setToolsOpen(false);
                  void api.downloads.add(stream.url, site?.title || host, stream.type === 'dash' ? 'dash' : stream.type === 'hls' ? 'hls' : 'file')
                    .then(() => toast(tt('Download started — see Downloads'), 'ok'))
                    .catch((err) => toast((err as Error).message, 'error'));
                }}>
                  <span>⬇ Download stream</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {params.chain === '1' && browseChain && (
        <div className="browse-chain">
          <span className="chain-dot" />
          <span>Source <b>{browseChain.idx + 1}/{browseChain.sites.length}</b> · <b>{browseChain.sites[browseChain.idx]?.host ?? host}</b></span>
          <div className="spacer" />
          {browseChain.idx + 1 < browseChain.sites.length && <button data-nav onClick={() => void advanceChain(false, true)}>Next source ⏭</button>}
          <button data-nav onClick={() => { ui.set({ browseChain: null }); navigate('/home'); }}>Stop</button>
        </div>
      )}

      <div className="browse-status">
        <span className={`dot ${site?.step === 'failed' ? 'bad' : site?.step === 'ready' ? 'ok' : ''}`} />
        <span>{site?.message || (opening ? 'Opening the site…' : '')}</span>
        {site && site.blocked > 0 && <span className="muted small">{site.blocked} ads blocked</span>}
        <button data-nav className="browse-detect-btn" onClick={probePage}>Detect video</button>
        {site?.step === 'failed' && (
          <button data-nav onClick={() => { lastHandedUrlRef.current = ''; if (idRef.current) void api.site.play(idRef.current).then(setSite).catch(() => undefined); }}>
            Press Play
          </button>
        )}
      </div>

      {nativeOverlayActive && !fatal && (
        <div className="browse-fatal" role="status">
          <p>Site opened — close it when done or return here to try another source.</p>
          <button data-nav onClick={() => goBack()}>Go back</button>
          {params.url && (
            <button data-nav className="primary" onClick={() => {
              const nat = nativeAndroidBridge();
              nat?.openSite?.(
                params.url!,
                params.title || hostOf(params.url!),
                JSON.stringify({
                  imdb: params.imdb, tmdb: params.tmdb, name: params.name, poster: params.poster, backdrop: params.backdrop,
                  season: params.season ? Number(params.season) : undefined,
                  episode: params.episode ? Number(params.episode) : undefined,
                  anime: params.anime === '1'
                })
              );
            }}>Re-open site</button>
          )}
        </div>
      )}

      {fatal && (
        <div className="browse-fatal">
          <p>{fatal}</p>
          <button data-nav onClick={() => navigate('/sites')}>Sources</button>
          <button data-nav onClick={() => navigate('/home')}>Home</button>
        </div>
      )}

      <div className="browse-stage" ref={stageRef} onClick={onStageClick} onMouseMove={() => { if (!ui.get().player && !curtainRef.current) setRealMouse(true); }}>
        <div className="browse-frame" style={fit}>
          {frameSrc ? (
            <img
              src={frameSrc}
              alt=""
              draggable={false}
              onLoad={() => { hasFrameRef.current = true; nextFrame(Date.now() < fastUntil.current ? 180 : 550); }}
              onError={() => nextFrame(1200)}
            />
          ) : (
            <div className="browse-placeholder">
              <span className="spinner" />
              <span>{opening ? 'Opening the site…' : 'Waiting for the picture…'}</span>
            </div>
          )}
          {cursorMode && !realMouse && !/(^|\.)(x|twitter)\.com$/.test(host) && (
            <span
              className={`browse-cursor ${look.glyph ? 'emoji' : look.className ?? ''}`}
              style={{
                left: `${(cursor.x / PAGE_W) * 100}%`,
                top: `${(cursor.y / PAGE_H) * 100}%`,
                width: look.glyph ? undefined : cursorSize,
                height: look.glyph ? undefined : cursorSize,
                fontSize: look.glyph ? cursorSize : undefined,
                marginLeft: -cursorSize / 2,
                marginTop: -cursorSize / 2
              }}
            >
              {look.glyph ?? ''}
            </span>
          )}
        </div>
        {stream && playerMode !== 'off' && (
          <button type="button" className="browse-live primary" data-nav onClick={() => { setPlayerOff(false); playStream(stream); }}>
            ▶ {host} · Open in easyPLAY
          </button>
        )}
      </div>

      {showCurtain && (
        <div className="launch-curtain" onClick={() => setStepsHidden(true)}>
          {backdropImg && <div className="curtain-bg" style={{ backgroundImage: `url(${backdropImg})` }} />}
          <div className="curtain-vignette" />
          <div className="curtain-card" onClick={(e) => e.stopPropagation()}>
            {posterImg ? (
              <img className="curtain-poster" src={posterImg} alt="" onError={(e) => (e.currentTarget.style.display = 'none')} />
            ) : showCats ? (
              <img className="curtain-cat" src={catSrc} alt="" onError={() => setCatGifFailed(true)} />
            ) : (
              <div className="curtain-emblem"><IconPlay size={28} /></div>
            )}
            {posterImg && showCats && <img className="curtain-cat" src={catSrc} alt="" onError={() => setCatGifFailed(true)} />}
            <div className="curtain-info">
              <h2>{curtainTitle}</h2>
              {epSeason > 0 && epNum > 0 && <span className="curtain-ep">Season {epSeason} · Episode {epNum}</span>}
              <div className="curtain-status-row">
                {!showCats && <div className="curtain-rings"><span className="ring-a" /><span className="ring-b" /></div>}
                <span>{opening ? 'Connecting…' : site?.message || 'Preparing stream…'}</span>
              </div>
              <div className="curtain-bar"><div className="curtain-bar-fill" style={{ width: `${progressPct}%` }} /></div>
              <div className="curtain-meta">
                {host && (
                  <span className="curtain-host">
                    <img src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`} alt="" onError={(e) => (e.currentTarget.style.display = 'none')} />
                    {host}
                  </span>
                )}
                {params.chain === '1' && browseChain && <span>Source {browseChain.idx + 1} of {browseChain.sites.length}</span>}
                {site && site.blocked > 0 && <span>{site.blocked} ads blocked</span>}
              </div>
              <div className="curtain-actions">
                {params.chain === '1' && browseChain && browseChain.idx + 1 < browseChain.sites.length && (
                  <button className="primary" data-nav onClick={() => void advanceChain(false, true)}>Next source ⏭</button>
                )}
                <button data-nav onClick={() => setStepsHidden(true)}>Show page</button>
                <button data-nav onClick={() => {
                  if (idRef.current) void api.site.close(idRef.current).catch(() => undefined);
                  idRef.current = '';
                  ui.set({ browseChain: null });
                  goBack();
                }}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {(site?.servers?.length ?? 0) > 0 && (
        <div className="browse-chips">
          <span className="muted small">On the page:</span>
          {(site!.servers ?? []).map((s) => (
            <button
              key={s.k + s.label}
              data-nav
              className={`chipbtn ${s.on ? 'on' : ''}`}
              onClick={() => {
                if (!idRef.current) return;
                lastHandedUrlRef.current = '';
                setPlayerOff(false);
                void api.site.choose(idRef.current, s.k, s.label, s.kind).then(setSite).catch(() => undefined);
              }}
            >
              {s.kind === 'q' ? '⚙' : s.kind === 'a' ? '🔊' : '🗄'} {s.label}
            </button>
          ))}
        </div>
      )}

      <p className="muted small browse-hint">
        Arrows move on the page · Enter clicks · ⌨ types · the stream opens in the player by itself
        {serverBase() && ` · server ${serverBase().replace(/^https?:\/\//, '')}`}
      </p>
    </div>
  );
}
