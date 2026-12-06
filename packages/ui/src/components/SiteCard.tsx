import { memo } from 'react';
import { cleanHost } from '@easyplay/core';
import { api } from '../api';
import { tt } from '../i18n';
import { useLongPress } from '../menu';
import { navigate, openMenu, toast } from '../store';

export interface SiteItem {
  name: string;
  url: string;
  group?: string;
  tags?: string[];
  pick?: boolean;
  index?: boolean;
  mirrors?: string[];
  section?: string;
  badge?: string;
}

/** Normalized host without `www.`. */
export const hostOfSite = cleanHost;

/** Deterministic muted hue per site name. */
export function colorFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 45%, 28%)`;
}

/**
 * Group sites into category sections:
 * `Picks` first, then each list group in first-seen order (`More sites` for languages),
 * and `More lists` (`index: true`) at the end.
 */
export function groupSites(
  sites: SiteItem[],
  isLanguage = false
): Array<{ title: string; items: SiteItem[] }> {
  const buckets = new Map<string, SiteItem[]>();
  const add = (key: string, item: SiteItem): void => {
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(item);
  };

  for (const s of sites) {
    const bucket = s.pick
      ? 'Picks'
      : s.index
        ? 'More lists'
        : isLanguage
          ? 'More sites'
          : s.group?.trim() || 'Other';
    add(bucket, s);
  }

  const out: Array<{ title: string; items: SiteItem[] }> = [];
  const picks = buckets.get('Picks');
  if (picks?.length) out.push({ title: 'Picks', items: picks });

  for (const [title, items] of buckets.entries()) {
    if (title === 'Picks' || title === 'More lists') continue;
    out.push({ title, items });
  }

  const moreLists = buckets.get('More lists');
  if (moreLists?.length) out.push({ title: 'More lists', items: moreLists });
  return out;
}

/**
 * Site card with colored letter tile + lazy favicon,
 * tag/host subtitle, optional picked accent border, heart marker, and hold-OK/right-click menu.
 */
export const SiteCard = memo(function SiteCard({
  s,
  onOpen,
  onOpenMirror,
  slim = false,
  picked = false,
  moving = false,
  favorited = false,
  favKey,
  onFavoriteChange,
  onMove,
  onResetOrder
}: {
  s: SiteItem;
  onOpen: () => void;
  onOpenMirror?: (url: string, name: string) => void;
  slim?: boolean;
  picked?: boolean;
  moving?: boolean;
  favorited?: boolean;
  favKey?: string;
  onFavoriteChange?: () => void;
  onMove?: () => void;
  onResetOrder?: () => void;
}): JSX.Element {
  const host = hostOfSite(s.url);
  const mirrors = (s.mirrors ?? []).filter((m) => /^https?:\/\//i.test(m));
  const openMirror = (url: string): void => {
    if (onOpenMirror) {
      onOpenMirror(url, s.name);
      return;
    }
    navigate(`/browse?${new URLSearchParams({ url, title: s.name }).toString()}`);
  };

  const long = useLongPress((at) =>
    openMenu(
      [
        { label: `Open ${s.name}`, onSelect: onOpen },
        favorited && favKey
          ? {
              label: 'Remove from favorites',
              danger: true,
              onSelect: () =>
                void api.favorites
                  .remove(favKey)
                  .then(() => {
                    toast(tt('Removed from favorites'), 'ok');
                    onFavoriteChange?.();
                  })
                  .catch((err) => toast((err as Error).message, 'error'))
            }
          : {
              label: 'Add to favorites',
              onSelect: () =>
                void api.favorites
                  .add({ url: s.url, title: s.name, kind: 'site', site: host })
                  .then(() => {
                    toast(tt('Added to favorites'), 'ok');
                    onFavoriteChange?.();
                  })
                  .catch((err) => toast((err as Error).message, 'error'))
            },
        ...(onMove ? [{ label: '↔ Move', onSelect: onMove }] : []),
        ...(onResetOrder ? [{ label: '↺ Reset custom order', onSelect: onResetOrder }] : []),
        ...mirrors.map((m) => ({
          label: `Open mirror · ${hostOfSite(m) || m}`,
          onSelect: () => openMirror(m)
        })),
        ...(host
          ? [
              {
                label: `Turn ad blocking off for ${host}`,
                onSelect: () =>
                  void api.siteRules
                    .set(host, { adblock: false })
                    .then(() => toast(`Ad blocking off for ${host}`, 'ok'))
                    .catch((err) => toast((err as Error).message, 'error'))
              }
            ]
          : [])
      ],
      at
    )
  );

  const sub = (s.tags ?? []).join(' · ') || host || s.url;

  return (
    <button
      className={`site-card${slim ? ' slim' : ''}${picked ? ' picked' : ''}${moving ? ' moving' : ''}`}
      data-nav
      title={s.url}
      {...long}
      onClick={() => {
        if (long.wasLong()) return;
        onOpen();
      }}
    >
      <span className="site-avatar" style={{ background: colorFor(s.name || host || '?') }}>
        <span className="site-letter">{(s.name || host || '?').slice(0, 1).toUpperCase()}</span>
        {host && (
          <img
            className="site-fav"
            src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`}
            alt=""
            loading="lazy"
            decoding="async"
            onLoad={(e) => {
              if (e.currentTarget.naturalWidth >= 16) e.currentTarget.classList.add('ok');
            }}
            onError={(e) => {
              e.currentTarget.style.display = 'none';
            }}
          />
        )}
      </span>
      <span className="site-card-info">
        <span className="sn">
          {favorited && <span className="site-fav-heart">♥ </span>}
          <span className="site-name-text">{s.name}</span>
          {s.badge && <span className="site-badge">{s.badge}</span>}
        </span>
        <span className="st">{sub}</span>
      </span>
    </button>
  );
});

/** "All (N) ›" trailing card on horizontal site rows. */
export function AllSitesCard({
  count,
  onClick,
  slim = false
}: {
  count: number;
  onClick: () => void;
  slim?: boolean;
}): JSX.Element {
  return (
    <button className={`site-card all-card${slim ? ' slim' : ''}`} data-nav onClick={onClick}>
      <span className="sn">All ({count}) ›</span>
    </button>
  );
}

/** Language card showing language name and site count. */
export function LanguageCard({
  name,
  count,
  onClick
}: {
  name: string;
  count: number;
  onClick: () => void;
}): JSX.Element {
  return (
    <button className="site-card lang-card" data-nav onClick={onClick}>
      <span className="site-avatar" style={{ background: colorFor(name) }}>
        <span className="site-letter">{name.slice(0, 2).toUpperCase()}</span>
      </span>
      <span className="site-card-info">
        <span className="sn">{name}</span>
        <span className="st">{count === 1 ? '1 site' : `${count} sites`}</span>
      </span>
    </button>
  );
}
