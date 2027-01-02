import { memo } from 'react';
import { cleanHost } from '@easyplay/core';
import { api, buildQuery } from '../api';
import { tt } from '../i18n';
import { useLongPress } from '../menu';
import { navigate, openMenu, toast } from '../store';

/** Classify a site card into a browsing kind (mirrors, aggregators, archives…) for filter chips. */
export function siteKindOf(s: { group?: string; tags?: string[] }): string {
  const g = (s.group ?? '').toLowerCase();
  const tags = (s.tags ?? []).map((x) => x.toLowerCase());
  if (/aggregator/.test(g) || tags.includes('aggregator')) return 'aggregators';
  if (/multi-server/.test(g)) return 'multi';
  if (/dedicated-server/.test(g)) return 'dedicated';
  if (/free w\/ ads/.test(g) || tags.includes('ad-toggle')) return 'free';
  if (/archive|classics/.test(g)) return 'archives';
  return 'other';
}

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
  health?: 'ok' | 'challenged' | 'dead';
  stable?: boolean;
  directExtract?: boolean;
  score?: number;
  avgMs?: number;
  maxHeight?: number;
  working?: 1 | 0 | -1;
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
    navigate(`/browse?${buildQuery({ url, title: s.name }).toString()}`);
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

  // Full address on the card so a site and its renamed/new domain tell apart; `*` marks mirrors
  let sub = host || s.url;
  try {
    const u = new URL(s.url);
    sub = `${u.hostname.replace(/^www\./i, '')}${u.pathname === '/' ? '' : u.pathname}`;
  } catch { /* keep host */ }
  if (mirrors.length) sub += ' *';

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
          {s.working === 1 && <span className="site-dot ok" title="Playing reliably" aria-hidden="true" />}
          {s.working === -1 && <span className="site-dot bad" title="Recently offline" aria-hidden="true" />}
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

export const SITE_KIND_ORDER: ReadonlyArray<readonly [string, string]> = [
  ['aggregators', 'Aggregators'], ['multi', 'Multi-server'], ['dedicated', 'Dedicated-server'],
  ['free', 'Free w/ ads'], ['archives', 'Archives'], ['other', 'Other']
];

/** Filter chips: Best + one chip per site kind with a count (kinds with zero items stay hidden). */
export function SiteKindChips({
  total, counts, active, onChange
}: {
  total: number;
  counts: Record<string, number>;
  active: string;
  onChange: (k: string) => void;
}): JSX.Element {
  const shown = SITE_KIND_ORDER.filter(([k]) => (counts[k] ?? 0) > 0);
  if (shown.length <= 1) return <></>;
  return (
    <div className="chip-row" style={{ marginBottom: 10 }}>
      <button data-nav className={active === 'best' ? 'chipbtn on' : 'chipbtn'} onClick={() => onChange('best')}>
        Best ({total})
      </button>
      {shown.map(([k, label]) => (
        <button key={k} data-nav className={active === k ? 'chipbtn on' : 'chipbtn'} onClick={() => onChange(k)}>
          {label} ({counts[k] ?? 0})
        </button>
      ))}
    </div>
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
