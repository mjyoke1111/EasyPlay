import { memo, useEffect, useRef, useState } from 'react';
import { api, buildQuery, cancelPrefetchTitle, isDesktop, desktopBridge, prefetchTitle, seedTitlePreview, type DesktopBridge } from '../api';
import { IconMovies, IconTrophy } from '../icons';
import { toast, ui, openMenu, openPlayer, navigate } from '../store';
import { isLowMemoryTv } from '../nav';
import { useLongPress } from '../menu';
import { useBackClose } from './shared';
import { peekMdbRating, subscribeMdbRating } from '../mdblist-batch';
import { detectStreamType, isImageStreamUrl } from '@easyplay/core';
import type { CatalogTitle, MdbBatchEntry, SportEvent, SportLink } from '@easyplay/core';

const DIRECT_STREAM_RE = /\.(m3u8|mpd|mp4|mkv|webm|ts)(\?|#|$)/i;
const predecodedBackdrops = new Set<string>();
function predecodeBackdrop(url: string): void {
  if (!url || isLowMemoryTv() || predecodedBackdrops.has(url) || typeof Image === 'undefined') return;
  if (predecodedBackdrops.size >= 48) {
    const oldest = predecodedBackdrops.values().next().value;
    if (oldest !== undefined) predecodedBackdrops.delete(oldest);
  }
  predecodedBackdrops.add(url);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
  } catch { /* ignore */ }
}

export const PosterCard = memo(function PosterCard({ t, rail, eager }: { t: CatalogTitle; rail?: boolean; eager?: boolean }): JSX.Element {
  const poster = t.poster || (t.id.startsWith('tt') ? `https://images.metahub.space/poster/medium/${t.id}/img` : '');
  const [imgErr, setImgErr] = useState(false);
  const [mdb, setMdb] = useState<MdbBatchEntry | undefined>(() => (t.id.startsWith('tt') ? peekMdbRating(t.id) : undefined));
  useEffect(() => {
    if (!t.id.startsWith('tt')) { setMdb(undefined); return; }
    setMdb(peekMdbRating(t.id));
    return subscribeMdbRating(t.id, (entry) => setMdb(entry));
  }, [t.id]);
  const imdbScore = t.rating || mdb?.imdb || '';
  const rtScore = t.rt || mdb?.rt || '';
  const openTitle = (): void => { seedTitlePreview(t); navigate(`/title/${t.type}/${t.id}`); };
  const instantPlay = (): void => { seedTitlePreview(t); navigate(`/title/${t.type}/${t.id}?autoplay=1`); };
  const warmBackdrop = (): void => {
    const bg = t.background || (t.id.startsWith('tt') ? `https://images.metahub.space/background/medium/${t.id}/img` : '');
    if (bg) predecodeBackdrop(bg);
  };
  const long = useLongPress((at) =>
    openMenu(
      [
        { label: '▶ Instant play', onSelect: instantPlay },
        {
          label: 'Add to My list',
          onSelect: () =>
            void api.mylist
              .toggle({ id: t.id, name: t.name, type: t.type, poster: t.poster, year: t.year })
              .then((r) => toast(r.added ? 'Added to My list' : 'Removed from My list', 'ok'))
              .catch((err) => toast((err as Error).message, 'error'))
        },
        { label: 'Open the title page', onSelect: openTitle }
      ],
      at
    )
  );
  return (
    <button
      className={`poster ${rail ? 'poster-in-rail' : ''} ${poster && !imgErr ? 'has-img' : ''}`}
      title={t.name}
      aria-label={t.name}
      data-nav
      {...long}
      onMouseEnter={() => { prefetchTitle(t.type, t.id, undefined, undefined, t.tmdb); warmBackdrop(); }}
      onMouseLeave={cancelPrefetchTitle}
      onFocus={() => { prefetchTitle(t.type, t.id, undefined, undefined, t.tmdb); warmBackdrop(); }}
      onBlur={cancelPrefetchTitle}
      onPointerDown={() => { seedTitlePreview(t); prefetchTitle(t.type, t.id, undefined, undefined, t.tmdb); }}
      onTouchStart={() => { seedTitlePreview(t); prefetchTitle(t.type, t.id, undefined, undefined, t.tmdb); }}
      onClick={() => { if (!long.wasLong()) openTitle(); }}
    >
      {poster && !imgErr ? (
        <div className="poster-art">
          <img
            src={poster}
            alt=""
            loading={eager ? 'eager' : 'lazy'}
            {...(eager ? ({ fetchPriority: 'high' } as Record<string, string>) : undefined)}
            decoding="async"
            onError={(e) => { setImgErr(true); e.currentTarget.style.opacity = '0'; }}
          />
          {(imdbScore || rtScore) && (
            <span className="poster-rating">
              {imdbScore && <span>★ {imdbScore}</span>}
              {imdbScore && rtScore && <span className="poster-rating-sep"> · </span>}
              {rtScore && <span>🍅 {rtScore}</span>}
            </span>
          )}
          {rail && <span className="poster-rail-overlay">{t.name}</span>}
        </div>
      ) : (
        <div className="poster-ph"><IconMovies size={32} /></div>
      )}
      <div className="poster-name">{t.name}</div>
      <div className="poster-meta">
        <span>{(t.year || '').split('–')[0]}</span>
        {imdbScore && <span>★ {imdbScore}</span>}
        {rtScore && <span>🍅 {rtScore}</span>}
        {t.ageRating && <span className="age-badge">{t.ageRating}</span>}
      </div>
    </button>
  );
});

export function formatEventTime(ev: SportEvent): string {
  if (ev.live) return 'LIVE';
  const diffMin = Math.max(0, Math.round((ev.start * 1000 - Date.now()) / 60000));
  const clock = new Date(ev.start * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diffMin < 60) return `In ${diffMin}m · ${clock}`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return `In ${h}h${m ? ` ${m}m` : ''} · ${clock}`;
}

export function openSportLink(ev: SportEvent, link: SportLink, desktop: DesktopBridge | null): void {
  const title = `${ev.title} · ${link.name}`;
  if (isImageStreamUrl(link.url) || DIRECT_STREAM_RE.test(link.url)) {
    openPlayer({
      url: link.url,
      title,
      site: link.name,
      live: true,
      forceProxy: true,
      type: isImageStreamUrl(link.url) ? 'ts' : detectStreamType(link.url)
    });
    return;
  }
  if (desktop) {
    desktop.openSite(link.url, title);
    toast(`Opening ${link.name}…`, 'info');
  } else if (ev.links.length > 1) {
    const idx = Math.max(0, ev.links.findIndex((l) => l.url === link.url && l.name === link.name));
    ui.set({ browseChain: { sites: ev.links.map((l) => ({ url: l.url, host: l.name })), idx, meta: { title: ev.title, name: ev.title } } });
    navigate(`/browse?${buildQuery({ url: link.url, title, chain: '1', name: ev.title }).toString()}`);
  } else {
    navigate(`/browse?${buildQuery({ url: link.url, title }).toString()}`);
  }
}

export const SportEventCard = memo(function SportEventCard({ ev, onPick }: { ev: SportEvent; onPick: (ev: SportEvent) => void }): JSX.Element {
  const desktop = isDesktop() ? desktopBridge() : null;
  const long = useLongPress((at) =>
    openMenu(
      [
        { label: `Watch on ${ev.links[0]?.name ?? 'site'}`, onSelect: () => ev.links[0] && openSportLink(ev, ev.links[0], desktop) },
        ...(ev.links.length > 1 ? [{ label: 'Choose site…', onSelect: () => onPick(ev) }] : [])
      ],
      at
    )
  );
  return (
    <button
      className="site-card ev-card"
      data-nav
      {...long}
      onClick={() => {
        if (long.wasLong()) return;
        if (ev.links.length === 1) openSportLink(ev, ev.links[0], desktop);
        else onPick(ev);
      }}
    >
      <div className="ev-top">
        {ev.logos.length > 0 ? (
          <span className="ev-badges">
            {ev.logos.slice(0, 2).map((src, i) => (
              <img key={src + i} src={src} alt="" loading="lazy" decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} />
            ))}
          </span>
        ) : (
          <span className="site-avatar"><IconTrophy size={20} /></span>
        )}
        <span className={ev.live ? 'ev-live' : 'ev-time'}>{formatEventTime(ev)}</span>
      </div>
      <span className="sn">{ev.title}</span>
      <span className="st">{[ev.league || ev.sport, `${ev.links.length} ${ev.links.length === 1 ? 'link' : 'links'}`].filter(Boolean).join(' · ')}</span>
    </button>
  );
});

export function SportLinkModal({ ev, onClose }: { ev: SportEvent | null; onClose: () => void }): JSX.Element | null {
  const desktop = isDesktop() ? desktopBridge() : null;
  const modalRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  useBackClose(Boolean(ev), onClose);

  useEffect(() => {
    if (!ev) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    const t = window.setTimeout(() => modalRef.current?.querySelector<HTMLElement>('[data-nav]')?.focus(), 20);
    return () => {
      window.clearTimeout(t);
      prevFocusRef.current?.focus();
    };
  }, [ev]);

  if (!ev) return null;
  return (
    <div className="menu-scrim" onClick={onClose}>
      <div ref={modalRef} className="cast-ask ev-modal" onClick={(e) => e.stopPropagation()}>
        {ev.logos.length > 0 && (
          <div className="ev-badges" style={{ justifyContent: 'center', marginBottom: 10 }}>
            {ev.logos.slice(0, 2).map((src, i) => (
              <img key={src + i} src={src} alt="" decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} />
            ))}
          </div>
        )}
        <h2>{ev.title}</h2>
        <p className="muted">{[ev.league, ev.sport, formatEventTime(ev)].filter(Boolean).join(' · ')}</p>
        <div className="ev-links">
          {ev.links.map((l, i) => (
            <button key={l.url + i} className={i === 0 ? 'primary' : ''} data-nav onClick={() => { onClose(); openSportLink(ev, l, desktop); }}>
              {l.name}
            </button>
          ))}
        </div>
        <div className="toolbar" style={{ justifyContent: 'center', marginTop: 14 }}>
          <button data-nav onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
