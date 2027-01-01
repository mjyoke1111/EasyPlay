import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { api, buildQuery, desktopBridge, isDesktop, type DesktopBridge, type PlayerRequest } from '../api';
import { t, tt } from '../i18n';
import { IconArrowUp } from '../icons';
import { navigate, toast, ui } from '../store';
import { getThemeState } from '../theme';
import { detectStreamType, isImageStreamUrl, type CatalogTitle, type IptvChannel } from '@easyplay/core';
import { lsDel, lsGet as storageGet, lsSet as storageSet, readJsonLs, writeJsonLs } from '../storage';

export const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';

export type SortKey = 'default' | 'rating' | 'year' | 'title';
export const SORT_OPTIONS: ReadonlyArray<readonly [SortKey, string]> = [
  ['default', 'Default'],
  ['rating', 'Top Rated'],
  ['year', 'Newest'],
  ['title', 'A–Z']
];

export function lsGet(key: string, fallback = ''): string {
  return storageGet(key) ?? fallback;
}

export function lsSet(key: string, value: string | null): void {
  if (value === null) lsDel(key);
  else storageSet(key, value);
}

export const lsJson = readJsonLs;
export const lsSetJson = writeJsonLs;

export function formatBytes(bytes?: number, empty = ''): string {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return empty;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  if (i === 0) return `${Math.round(n)} B`;
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}

export function parseSafeHttpUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

export function openSafeExternalUrl(raw?: string | null): boolean {
  const safe = parseSafeHttpUrl(raw);
  if (!safe) return false;
  window.open(safe, '_blank', 'noopener,noreferrer');
  return true;
}

export function goBack(): void {
  if (window.history.length > 1) window.history.back();
  else navigate('/home');
}

export function openSite(
  url: string,
  title: string,
  opts?: { manual?: boolean; scanServers?: boolean; desktop?: DesktopBridge | null; toastMsg?: string }
): void {
  const desktop = opts?.desktop !== undefined ? opts.desktop : (isDesktop() ? desktopBridge() : null);
  if (desktop) {
    desktop.openSite(url, title, opts?.manual ? { manual: true } : undefined);
    if (opts?.scanServers) {
      ui.set({ siteServers: [], pendingSiteSwitch: false });
      window.setTimeout(() => desktop.scanServers(), 4000);
      window.setTimeout(() => desktop.scanServers(), 12000);
    }
    if (opts?.toastMsg !== '') toast(opts?.toastMsg ?? `Opening ${title} in the site browser…`, 'info');
    return;
  }
  const q = buildQuery({ url });
  if (title) q.set('title', title);
  if (opts?.manual) q.set('manual', '1');
  navigate(`/browse?${q.toString()}`);
}

export function channelHeaders(c: { userAgent?: string; referrer?: string }): Record<string, string> | undefined {
  if (!c.userAgent && !c.referrer) return undefined;
  return {
    ...(c.userAgent ? { 'user-agent': c.userAgent } : {}),
    ...(c.referrer ? { referer: c.referrer } : {})
  };
}

export function channelToPlayerReq(
  ch: IptvChannel,
  opts?: { url?: string; list?: IptvChannel[]; maxList?: number; site?: string; forceProxy?: boolean }
): PlayerRequest {
  const url = opts?.url ?? ch.url;
  const imgStream = isImageStreamUrl(url);
  return {
    url,
    title: ch.name,
    site: opts?.site,
    type: imgStream ? 'ts' : detectStreamType(url),
    live: true,
    channelId: ch.id,
    forceProxy: opts?.forceProxy ?? (imgStream || undefined),
    headers: channelHeaders(ch),
    channels: (() => {
      const list = opts?.list ?? [];
      if (!list.length) return undefined;
      const trimmed = list.slice(0, opts?.maxList ?? 200);
      // A channel tapped from deep in a long list must stay in the player's
      // channel list even when it falls past the slice cap.
      if (!trimmed.some((x) => x.id === ch.id)) {
        const hit = list.find((x) => x.id === ch.id);
        if (hit) trimmed.push(hit);
      }
      return trimmed.map((x) => ({
        id: x.id,
        playlistId: x.playlistId,
        name: x.name,
        url: x.url,
        logo: x.logo,
        group: x.group,
        headers: channelHeaders(x)
      }));
    })()
  };
}

export function filterSortItems(items: CatalogTitle[], filterText: string, sortBy: SortKey): CatalogTitle[] {
  const q = filterText.trim().toLowerCase();
  const list = q
    ? items.filter((item) => item.name.toLowerCase().includes(q) || (item.genres ?? '').toLowerCase().includes(q))
    : [...items];
  if (sortBy === 'rating') {
    list.sort((a, b) => (parseFloat(b.rating || '0') || 0) - (parseFloat(a.rating || '0') || 0) || a.name.localeCompare(b.name));
  } else if (sortBy === 'year') {
    const dateKey = (x: CatalogTitle): string => (x.released || '').slice(0, 10) || (x.year ? `${x.year}-01-01` : '');
    list.sort((a, b) => dateKey(b).localeCompare(dateKey(a)) || a.name.localeCompare(b.name));
  } else if (sortBy === 'title') {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }
  return list;
}

export function gridPrefetchMargin(fallback = 1200): string {
  const h = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 0;
  // Look ~4 viewports ahead (at least 1200px) so the next page is in the
  // pipeline before the sentinel reaches the viewport. Cap it so huge TV/web
  // viewports cannot trigger an unbounded burst of page loads into memory.
  const px = Math.min(4800, Math.max(fallback, h * 4));
  return `${px}px`;
}

export function useScrollTop(threshold = 600): boolean {
  const [show, setShow] = useState(false);
  const showRef = useRef(false);
  useEffect(() => {
    const onScroll = (): void => {
      const next = window.scrollY > threshold;
      if (next === showRef.current) return;
      showRef.current = next;
      setShow(next);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [threshold]);
  return show;
}

export function useInfiniteSentinel(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onHit: () => void,
  rootMargin = '1200px',
  watch: unknown = 0
): void {
  const cbRef = useRef(onHit);
  cbRef.current = onHit;
  const rearmRef = useRef<(() => void) | null>(null);
  const lastRef = useRef<{ active: boolean; watch: unknown } | null>(null);
  useEffect(() => {
    const el = ref.current;
    rearmRef.current = null;
    if (!el || !active) return;
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && scroller !== document.body) {
      const ov = window.getComputedStyle(scroller).overflowX;
      if (ov === 'auto' || ov === 'scroll') break;
      scroller = scroller.parentElement;
    }
    const horizontal = Boolean(scroller && scroller !== document.body);
    const marginPx = Math.max(0, parseFloat(rootMargin) || 1200);
    const scrollerEl = scroller;

    // Vertical lists use IntersectionObserver when it exists. Horizontal
    // rails must NOT: a viewport-rooted observer fires the moment the rail is
    // in the document, even when it is off-screen and has a hidden tail. They
    // observe their own scroll container instead, in the throttled listener.
    if (!horizontal && typeof IntersectionObserver !== 'undefined') {
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) cbRef.current();
        },
        { rootMargin }
      );
      io.observe(el);
      const rearm = (): void => { io.unobserve(el); io.observe(el); };
      rearmRef.current = rearm;
      return () => {
        if (rearmRef.current === rearm) rearmRef.current = null;
        io.disconnect();
      };
    }

    const near = (): boolean => {
      const rect = el.getBoundingClientRect();
      const viewH = window.innerHeight || document.documentElement.clientHeight || 0;
      const verticalOk = rect.top <= viewH + marginPx && rect.bottom >= -marginPx;
      if (!verticalOk) return false;
      if (horizontal && scrollerEl) {
        // A row that does not fill its viewport yet still needs more items.
        if (scrollerEl.scrollWidth <= scrollerEl.clientWidth + 4) return true;
        // RTL reports a negative scrollLeft; distance-to-end is abs().
        const pos = Math.abs(scrollerEl.scrollLeft);
        return pos + scrollerEl.clientWidth >= scrollerEl.scrollWidth - marginPx;
      }
      return true;
    };

    let tick = 0;
    const check = (): void => { if (near()) cbRef.current(); };
    const schedule = (): void => {
      if (tick) return;
      tick = window.setTimeout(() => { tick = 0; check(); }, 120);
    };
    // Horizontal rails watch their scroller AND the page/vertical scroller,
    // so scrolling the rail into view re-evaluates near().
    window.addEventListener('scroll', schedule, { passive: true });
    if (horizontal && scrollerEl) scrollerEl.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    document.addEventListener('focusin', schedule, true);
    // Old TVs without IntersectionObserver and horizontal rails both need an
    // initial look, so an underfilled row gets another page immediately.
    schedule();
    rearmRef.current = schedule;
    return () => {
      rearmRef.current = null;
      if (tick) window.clearTimeout(tick);
      window.removeEventListener('scroll', schedule);
      if (horizontal && scrollerEl) scrollerEl.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('focusin', schedule, true);
    };
  }, [ref, active, rootMargin]);
  // `watch` re-arms the existing observer/listeners instead of tearing down and
  // rescanning styles/ancestors on every page or reveal.
  useEffect(() => {
    const prev = lastRef.current;
    lastRef.current = { active, watch };
    if (!active || !prev || !prev.active || prev.watch === watch) return;
    rearmRef.current?.();
  }, [active, watch]);
}

export function useBackClose(active: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent | globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape' || e.keyCode === 10009 || e.keyCode === 461 || e.keyCode === 462) {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      }
    };
    const onBack = (e: Event): void => {
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('easyplay:back', onBack);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('easyplay:back', onBack);
    };
  }, [active]);
}

export function ScrollTopButton({ show }: { show: boolean }): JSX.Element | null {
  if (!show) return null;
  const scrollUp = (): void => {
    try {
      window.scrollTo({ top: 0, behavior: getThemeState().reducedMotion ? 'auto' : 'smooth' });
    } catch {
      window.scrollTo(0, 0);
    }
  };
  return (
    <button type="button" data-nav className="scroll-top-btn" onClick={scrollUp}>
      <IconArrowUp size={16} />
      <span>Top</span>
    </button>
  );
}

export function BackHeader({
  title,
  count,
  onBack,
  brand,
  avatar
}: {
  title: string;
  count?: number;
  onBack?: () => void;
  brand?: ReactNode;
  avatar?: ReactNode;
}): JSX.Element {
  return (
    <div className="row-title" style={{ marginTop: 0 }}>
      <button className="back-btn" data-nav onClick={onBack ?? goBack}>← Back</button>
      {brand ? (
        <div className="brand-header-badge">
          {brand}
          <h1 className="sr-only">{title}</h1>
        </div>
      ) : (
        <div className="row-head-title">
          {avatar}
          <h1 style={{ margin: 0 }}>{title}</h1>
        </div>
      )}
      {count !== undefined && <span className="muted small">{count}</span>}
    </div>
  );
}

export function FilterSortBar({
  filter,
  onFilter,
  sortBy,
  onSort
}: {
  filter: string;
  onFilter: (v: string) => void;
  sortBy: SortKey;
  onSort: (k: SortKey) => void;
}): JSX.Element {
  return (
    <div className="catalog-controls">
      <input
        className="catalog-filter"
        data-nav="native"
        placeholder="Filter titles…"
        value={filter}
        onChange={(e) => onFilter(e.target.value)}
      />
      <div className="toolbar" style={{ margin: 0 }}>
        {SORT_OPTIONS.map(([k, lbl]) => (
          <button key={k} data-nav className={sortBy === k ? 'chipbtn on' : 'chipbtn'} onClick={() => onSort(k)}>
            {lbl}
          </button>
        ))}
      </div>
    </div>
  );
}

export async function activateDefaultIndex(onDone?: () => void, warnEmpty = false): Promise<void> {
  const index = await api.indexes.add(undefined, true);
  if (warnEmpty && !index.sources.length) {
    toast(`The index could not be read — check the connection (${index.error ?? 'no sources listed'})`, 'error');
    return;
  }
  toast(`${index.name}: ${index.enabledCount ?? index.sources.length} default sources activated`, 'ok');
  onDone?.();
}

export function AddIndexCard({
  text,
  onActivated,
  variant = 'empty',
  addLabel = import.meta.env.VITE_BYO_SOURCES === '1' ? '' : 'Add easyPLAY sources',
  showSettings = true
}: {
  text: string;
  onActivated?: () => void;
  variant?: 'firstrun' | 'empty' | 'inline' | 'iptv';
  addLabel?: string;
  showSettings?: boolean;
}): JSX.Element {
  const [adding, setAdding] = useState(false);
  const runAdd = (): void => {
    setAdding(true);
    void activateDefaultIndex(onActivated, variant === 'firstrun')
      .catch((err) => toast((err as Error).message, 'error'))
      .finally(() => setAdding(false));
  };
  const primaryBtn = IS_BYO_SOURCES ? (
    <button className="primary" data-nav onClick={() => navigate('/settings?open=connection')}>
      Connect to your easyPLAY server
    </button>
  ) : (
    <button className="primary" data-nav disabled={adding} onClick={runAdd}>
      {adding ? (variant === 'firstrun' ? '…' : 'Adding…') : addLabel}
    </button>
  );
  if (variant === 'iptv') {
    return IS_BYO_SOURCES ? (
      <span className="muted">{text}</span>
    ) : (
      <>
        <span className="muted">{text}</span>
        {primaryBtn}
      </>
    );
  }
  if (variant === 'inline') {
    return (
      <div className="toolbar">
        <span className="muted small">{text}</span>
        {primaryBtn}
        {showSettings && <button data-nav onClick={() => navigate('/settings')}>Open Settings → Sources</button>}
      </div>
    );
  }
  if (variant === 'firstrun') {
    return (
      <div className="firstrun">
        <h2>{IS_BYO_SOURCES ? 'Welcome to easyPLAY' : t('first.title')}</h2>
        <p>{text}</p>
        <div className="toolbar">
          {primaryBtn}
          {IS_BYO_SOURCES ? (
            <>
              <button data-nav onClick={() => navigate('/settings?open=sources')}>Add Stremio / Nuvio addon</button>
              <button data-nav onClick={() => navigate('/settings?open=aio')}>Set up AIOMetadata</button>
              <button data-nav onClick={() => navigate('/iptv')}>Add IPTV playlist</button>
            </>
          ) : (
            <>
              <button data-nav onClick={() => navigate('/settings')}>{t('first.sources')}</button>
              <button data-nav onClick={() => navigate('/iptv')}>{t('first.iptv')}</button>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <p className="muted">{text}</p>
      <div className="toolbar" style={{ justifyContent: 'center' }}>
        {primaryBtn}
        {showSettings && <button data-nav onClick={() => navigate('/settings')}>Open Settings → Sources</button>}
      </div>
    </div>
  );
}

/* ---- Settings row primitives ---- */

export function onSwitchKeyDown(e: KeyboardEvent<HTMLLabelElement>): void {
  const kc = (e as unknown as { keyCode?: number }).keyCode;
  if (e.key === 'Enter' || e.key === ' ' || kc === 13) {
    e.preventDefault();
    e.nativeEvent.stopPropagation();
    const label = e.currentTarget;
    label.querySelector('input')?.click();
    if (typeof label.focus === 'function') label.focus();
  }
}

export function ToggleRow({
  checked,
  onChange,
  label,
  style
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  style?: CSSProperties;
}): JSX.Element {
  const labelRef = useRef<HTMLLabelElement | null>(null);
  return (
    <label
      ref={labelRef}
      className="switch"
      role="switch"
      aria-checked={checked}
      tabIndex={0}
      data-nav
      onKeyDown={onSwitchKeyDown}
      style={style}
    >
      <input
        tabIndex={-1}
        type="checkbox"
        checked={checked}
        onChange={(e) => {
          onChange(e.target.checked);
          if (labelRef.current && typeof document !== 'undefined' && document.activeElement !== labelRef.current) {
            try { labelRef.current.focus(); } catch { /* ignore */ }
          }
        }}
      />
      {label}
    </label>
  );
}

export function InputRow({
  value,
  onChange,
  placeholder,
  onSave,
  saveLabel,
  disabled,
  type,
  primary,
  inputRef,
  extra
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  onSave?: () => void;
  saveLabel?: string;
  disabled?: boolean;
  type?: string;
  primary?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  extra?: ReactNode;
}): JSX.Element {
  return (
    <div className="toolbar">
      <input
        ref={inputRef}
        data-nav="native"
        type={type}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {onSave && (
        <button data-nav className={primary ? 'primary' : undefined} disabled={disabled} onClick={onSave}>
          {saveLabel ?? t('common.save')}
        </button>
      )}
      {extra}
    </div>
  );
}

export function SecretRow(props: Omit<Parameters<typeof InputRow>[0], 'type'>): JSX.Element {
  return <InputRow {...props} type="password" />;
}

export function SelectRow({
  label,
  ariaLabel,
  value,
  onChange,
  options
}: {
  label: string;
  ariaLabel: string;
  value: string;
  onChange: (v: string) => void;
  options: ReadonlyArray<readonly [string, string]>;
}): JSX.Element {
  return (
    <div className="toolbar">
      <span className="muted small">{label}</span>
      <select data-nav="native" aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, lbl]) => (
          <option key={v} value={v}>{lbl}</option>
        ))}
      </select>
    </div>
  );
}

export function ActionRow({
  label,
  wrap,
  style,
  children
}: {
  label?: string;
  wrap?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className={wrap ? 'toolbar wrap' : 'toolbar'} style={style}>
      {label && <span className="muted small">{label}</span>}
      {children}
    </div>
  );
}

export function ChipBar<T extends string | number>({
  label,
  items,
  active,
  onSelect,
  wrap,
  style
}: {
  label?: string;
  items: ReadonlyArray<readonly [T, string]>;
  active: T;
  onSelect: (v: T) => void;
  wrap?: boolean;
  style?: CSSProperties;
}): JSX.Element {
  return (
    <ActionRow label={label} wrap={wrap} style={style}>
      {items.map(([v, lbl]) => (
        <button key={String(v)} data-nav className={active === v ? 'chipbtn on' : 'chipbtn'} onClick={() => onSelect(v)}>
          {lbl}
        </button>
      ))}
    </ActionRow>
  );
}
