import { memo, useEffect, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type SetStateAction, type TouchEvent as ReactTouchEvent } from 'react';
import {
  api, copyText, desktopBridge, isDesktop, nativeAndroidBridge, peekCache, prefetchTitle,
  promptInstallPwa, serverBase, type HealthInfo, type UpdateCheckResult
} from '../api';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { AllSitesCard, LanguageCard, SiteCard, hostOfSite, type SiteItem } from '../components/SiteCard';
import { ScrollRow } from '../components/ScrollRow';
import { t, tt, useLang } from '../i18n';
import {
  IconAdd, IconCheck, IconChevronLeft, IconChevronRight, IconDownload, IconGlobe,
  IconInfo, IconPlay
} from '../icons';
import { useLongPress } from '../menu';
import { isLowMemoryTv } from '../nav';
import { navigate, openMenu, openPlayer, toast, ui } from '../store';
import { mergeUpdateNotices } from '../update-notice';
import { formatTimeLeft } from '../ux-helpers';
import {
  APP_VERSION, DEBRID_PROVIDERS, detectStreamType, episodeLabel, localMediaStreamType, parseStreamMetaTags, qrSvg,
  type CatalogTitle, type ContinueEntry, type DebridCloudItem, type FavoriteEntry,
  type HomeRowConfig, type IptvChannel, type LocalMediaItem, type MyListItem,
  type PlatformService, type ResumeEntry, type SportEvent
} from '@easyplay/core';
import { SportEventCard, openSportLink } from './catalog-cards';
import { KidsRail } from './kids-rail';
import { KidsCuratedRail, kidsBrandTitles, useKidsCuratedBrand } from './kids-curated';
import { Rail } from './rail';
import { channelToPlayerReq, openSafeExternalUrl, openSite } from './shared';

export const HERO_LEN = 6;
const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';

export type HomeShortcut =
  | { to: string; icon: typeof IconDownload; key: Parameters<typeof t>[0] }
  | { to: string; icon: typeof IconGlobe; label: string };

export const SHORTCUTS: ReadonlyArray<HomeShortcut> = [
  ...(IS_BYO_SOURCES ? [] : [{ to: '/sites', icon: IconGlobe, label: 'Sites' }]),
  { to: '/downloads', icon: IconDownload, key: 'nav.downloads' }
];

export const STANDARD_RAILS = [
  { key: 'home.movies', sub: 'New', type: 'movie', extra: 'new' },
  { key: 'home.movies', sub: 'Popular', type: 'movie', extra: '' },
  { key: 'home.tvShows', sub: 'New', type: 'series', extra: 'new' },
  { key: 'home.tvShows', sub: 'Popular', type: 'series', extra: '' },
  { key: 'home.anime', sub: 'New', type: 'anime', extra: 'new' },
  { key: 'home.anime', sub: 'Trending', type: 'anime', extra: '' }
] as const;

export const debridProviderName = (id: string): string => {
  for (let i = 0; i < DEBRID_PROVIDERS.length; i++) {
    if (DEBRID_PROVIDERS[i].id === id) return DEBRID_PROVIDERS[i].name;
  }
  return id;
};

export const cleanMediaDisplayTitle = (name: string): string =>
  name.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || name;

export const HomeContinueCard = memo(function HomeContinueCard({ c, eager, onRemoved }: { c: ContinueEntry; eager?: boolean; onRemoved: (key: string) => void }): JSX.Element {
  const pct = c.duration > 0 ? Math.min(100, (c.position / c.duration) * 100) : 0;
  const ep = c.type === 'series' ? episodeLabel(c.season, c.episode) : 'Movie';
  const host = hostOfSite(c.siteUrl || c.pageUrl || '') || c.site || '';
  const timeLeft = formatTimeLeft(c.position, c.duration, c.done);
  const poster = c.poster || (c.id.startsWith('tt') ? `https://images.metahub.space/poster/medium/${c.id}/img` : '');
  const openTitle = (): void => navigate(`/title/${c.type}/${c.id}`);
  const resumeNow = (): void => navigate(`/title/${c.type}/${c.id}?resume=1`);
  const long = useLongPress((at) => openMenu([
    { label: c.done && c.type === 'series' ? '▶ Play next episode' : '▶ Resume now', onSelect: resumeNow },
    { label: 'Open the title page', onSelect: openTitle },
    {
      label: 'Mark as watched',
      onSelect: () => void api.watched.toggle({
        imdb: c.id, type: c.type,
        season: c.type === 'series' ? c.season : undefined,
        episode: c.type === 'series' ? c.episode : undefined,
        title: c.name, watched: true
      }).then(() => toast(`Marked ${c.name} watched`, 'ok')).catch((err) => toast((err as Error).message, 'error'))
    },
    { label: 'Remove from Continue watching', danger: true, onSelect: () => void api.continueWatching.remove(c.key).then(() => onRemoved(c.key)).catch(() => undefined) }
  ], at));
  return (
    <div className="continue-card-wrap">
      <button
        className="resume-card continue-card"
        data-nav
        {...long}
        onMouseEnter={() => prefetchTitle(c.type, c.id)}
        onFocus={() => prefetchTitle(c.type, c.id)}
        onClick={() => { if (!long.wasLong()) resumeNow(); }}
      >
        {poster && <img src={poster} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={(e) => (e.currentTarget.style.display = 'none')} />}
        <div className="continue-shade" />
        <span className="continue-play-pill" aria-hidden>
          <IconPlay size={13} />
          <span>{c.done && c.type === 'series' ? 'Up Next' : 'Resume'}</span>
        </span>
        <div className="continue-body">
          <div className="continue-title">{c.name}</div>
          <div className="continue-sub">{[ep, timeLeft || (c.duration > 0 ? `${Math.round(pct)}%` : ''), host].filter(Boolean).join(' · ')}</div>
          <div className="progress"><div style={{ width: `${c.done ? 100 : pct}%` }} /></div>
        </div>
      </button>
      <button
        type="button"
        className="continue-info-btn"
        data-nav
        title={`Details for ${c.name}`}
        aria-label={`Details for ${c.name}`}
        onClick={openTitle}
      >
        <IconInfo size={14} />
      </button>
    </div>
  );
});

const HomeFavoriteCard = memo(function HomeFavoriteCard({ f, onRemoved }: { f: FavoriteEntry; onRemoved: (key: string) => void }): JSX.Element {
  if (f.kind === 'site' || f.kind === 'source') {
    return (
      <SiteCard
        s={{ name: f.title, url: f.url }}
        favorited
        favKey={f.key}
        onFavoriteChange={() => onRemoved(f.key)}
        onOpen={() => openSite(f.url, f.title, { manual: true })}
      />
    );
  }
  const open = (): void => openPlayer({ url: f.url, title: f.title, site: f.site, live: f.kind === 'channel', type: detectStreamType(f.url) });
  const long = useLongPress((at) => openMenu([
    { label: 'Open', onSelect: open },
    { label: 'Remove from favorites', danger: true, onSelect: () => void api.favorites.remove(f.key).then(() => onRemoved(f.key)).catch(() => undefined) }
  ], at));
  return (
    <button className="resume-card" data-nav {...long} onClick={() => { if (!long.wasLong()) open(); }}>
      <div className="rt">{f.title}</div>
      <div className="rm">{f.kind}</div>
    </button>
  );
});

const HomeMyListCard = memo(function HomeMyListCard({ m, onRemoved }: { m: MyListItem; onRemoved: (key: string) => void }): JSX.Element {
  const openTitle = (): void => navigate(`/title/${m.type}/${m.id}`);
  const long = useLongPress((at) => openMenu([
    { label: 'Open the title page', onSelect: openTitle },
    { label: 'Remove from My list', danger: true, onSelect: () => void api.mylist.remove(m.key).then(() => onRemoved(m.key)).catch(() => undefined) }
  ], at));
  return (
    <button className={`poster poster-in-rail ${m.poster ? 'has-img' : ''}`} data-nav {...long} onMouseEnter={() => prefetchTitle(m.type, m.id)} onFocus={() => prefetchTitle(m.type, m.id)} onClick={() => { if (!long.wasLong()) openTitle(); }}>
      {m.poster ? (
        <div className="poster-art">
          <img src={m.poster} alt="" loading="lazy" decoding="async" onError={(e) => (e.currentTarget.style.opacity = '0')} />
        </div>
      ) : (
        <div className="poster-ph">🎬</div>
      )}
      <div className="poster-name">{m.name}</div>
      <div className="poster-meta"><span>{(m.year || '').split('–')[0]}</span></div>
    </button>
  );
});

export const HeroCarousel = memo(function HeroCarousel({
  hero, myListIds, onToggleList
}: {
  hero: CatalogTitle[]; myListIds: Set<string>; onToggleList: (item: CatalogTitle) => void;
}): JSX.Element | null {
  const [heroIdx, setHeroIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const lowMem = isLowMemoryTv();
  const touchRef = useRef<{ x: number; y: number } | null>(null);
  const swipedRef = useRef(false);

  useEffect(() => { if (heroIdx >= hero.length && hero.length > 0) setHeroIdx(0); }, [hero.length, heroIdx]);
  useEffect(() => {
    if (lowMem || hero.length < 2 || paused) return;
    const tmr = window.setInterval(() => setHeroIdx((i) => (i + 1) % hero.length), 16000);
    return () => window.clearInterval(tmr);
  }, [hero.length, paused, lowMem]);
  useEffect(() => {
    if (lowMem) return;
    const next = hero.length >= 2 ? hero[(heroIdx + 1) % hero.length] : null;
    if (!next?.background) return;
    const tmr = window.setTimeout(() => { const img = new Image(); img.src = next.background; }, 2000);
    return () => window.clearTimeout(tmr);
  }, [hero, heroIdx, lowMem]);

  const featured = hero[heroIdx];
  if (!featured) return null;
  const inList = myListIds.has(featured.id);
  const genres = featured.genres.split(' · ').filter(Boolean).slice(0, 3);
  const openFeatured = (): void => navigate(`/title/${featured.type}/${featured.id}`);
  const watchFeaturedNow = (): void => navigate(`/title/${featured.type}/${featured.id}?autoplay=1`);
  const onHeroTouchStart = (e: ReactTouchEvent<HTMLDivElement>): void => {
    if (hero.length < 2 || e.touches.length !== 1) { touchRef.current = null; return; }
    touchRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    swipedRef.current = false;
  };
  const onHeroTouchEnd = (e: ReactTouchEvent<HTMLDivElement>): void => {
    const start = touchRef.current;
    touchRef.current = null;
    if (!start || hero.length < 2) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 56 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
    swipedRef.current = true;
    setHeroIdx((i) => (i + (dx < 0 ? 1 : -1) + hero.length) % hero.length);
    window.setTimeout(() => { swipedRef.current = false; }, 350);
  };
  const suppressHeroClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (!swipedRef.current) return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      className="hero"
      onTouchStart={onHeroTouchStart}
      onTouchEnd={onHeroTouchEnd}
      onTouchCancel={() => { touchRef.current = null; }}
      onClickCapture={suppressHeroClick}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <img className="hero-img-el" src={featured.background} alt="" decoding="async" {...({ fetchPriority: 'high' } as Record<string, string>)} />
      <div className="hero-shade" />
      <div className="hero-info">
        <span className="hero-kicker">Featured</span>
        <h1>{featured.name}</h1>
        <div className="hero-meta">
          {featured.year && <span>{featured.year}</span>}
          {featured.rating && <span className="star">★ {featured.rating}</span>}
          {genres.length > 0 && <span className="hero-genres">{genres.join(' · ')}</span>}
        </div>
        <p>{featured.overview}</p>
        <div className="hero-actions">
          <button className="hero-play" data-nav onMouseEnter={() => prefetchTitle(featured.type, featured.id)} onClick={watchFeaturedNow}>
            <IconPlay size={22} /><span>Watch now</span>
          </button>
          <button className="hero-btn" data-nav onClick={() => onToggleList(featured)}>
            {inList ? <IconCheck size={18} /> : <IconAdd size={18} />}
            <span>{inList ? 'In My list' : 'My list'}</span>
          </button>
          <button className="hero-btn" data-nav title="Details" aria-label="Details" onClick={openFeatured}>
            <IconInfo size={18} /><span>Details</span>
          </button>
        </div>
      </div>
      {hero.length > 1 && !lowMem && (
        <>
          <button type="button" className="hero-nav prev" aria-label="Previous slide" onClick={() => setHeroIdx((i) => (i - 1 + hero.length) % hero.length)}>
            <IconChevronLeft size={20} />
          </button>
          <button type="button" className="hero-nav next" aria-label="Next slide" onClick={() => setHeroIdx((i) => (i + 1) % hero.length)}>
            <IconChevronRight size={20} />
          </button>
        </>
      )}
      {!lowMem && (
        <div className="hero-dots">
          {hero.map((_, i) => (
            <button type="button" key={i} aria-label={`Slide ${i + 1}`} className={i === heroIdx ? 'on' : ''} onClick={() => setHeroIdx(i)} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Home's child-safe rows use the same weekly catalog as the Kids tab. */
function HomeKidsRails(): JSX.Element {
  const { brand } = useKidsCuratedBrand();
  if (brand) {
    return (
      <>
        <KidsCuratedRail title="Kids & Family · Movies" sub="All ages" items={kidsBrandTitles(brand, 'movie', 'new')} moreHref="/brand/kidstab/kidstitles" />
        <KidsCuratedRail title="Kids & Family · TV" sub="Children's shows" items={kidsBrandTitles(brand, 'series', 'new')} moreHref="/brand/kidstab/kidstitles" />
      </>
    );
  }
  return (
    <>
      <KidsRail title="Kids & Family · Movies" sub="All ages" type="movie" extra="genre=Family" allowAnimation />
      <KidsRail title="Kids & Family · TV" sub="Children's shows" type="series" extra="genre=Kids" allowAnimation />
    </>
  );
}

export function HomeRowRenderer({
  row,
  lowMem,
  country,
  continueList,
  setContinueList,
  history,
  myList,
  setMyList,
  favorites,
  setFavorites,
  debridItems,
  playingDebridId,
  quickPlayDebrid,
  platforms,
  studioBrands,
  bootCatalogs,
  bootSettled,
  moreSites,
  otherLangs,
  aioRows,
  customRows,
  sportEvents,
  sportChannels,
  setPickedEvent,
  cachedLocalItems,
  openAddSite
}: {
  row: HomeRowConfig;
  lowMem: boolean;
  country: string;
  continueList: ContinueEntry[];
  setContinueList: Dispatch<SetStateAction<ContinueEntry[]>>;
  history: ResumeEntry[];
  myList: MyListItem[];
  setMyList: Dispatch<SetStateAction<MyListItem[]>>;
  favorites: FavoriteEntry[];
  setFavorites: Dispatch<SetStateAction<FavoriteEntry[]>>;
  debridItems: DebridCloudItem[];
  playingDebridId: string;
  quickPlayDebrid: (item: DebridCloudItem) => Promise<void>;
  platforms: PlatformService[];
  studioBrands: Array<{ id: string; name: string; color?: string }>;
  bootCatalogs: { movieNew?: CatalogTitle[]; moviePopular?: CatalogTitle[]; seriesNew?: CatalogTitle[] };
  bootSettled: boolean;
  moreSites: SiteItem[];
  otherLangs: Array<{ name: string; count: number }>;
  aioRows: Array<{ type: string; id: string; name: string; extra: string }>;
  customRows: Array<{ key: string; title: string; badge: string; items: CatalogTitle[] }>;
  sportEvents: SportEvent[];
  sportChannels: IptvChannel[];
  setPickedEvent: (ev: SportEvent) => void;
  cachedLocalItems: LocalMediaItem[];
  openAddSite: () => void;
}): JSX.Element | null {
  if (!row.enabled) return null;
  if (row.id === 'continue') {
    if (continueList.length > 0) {
      return (
        <div key="row-continue">
          <div className="row-title">
            <h2>{t('home.continue')}</h2><span className="row-spacer" />
            {continueList.length > 10 && <button data-nav className="chipbtn row-more" onClick={() => navigate('/continue')}>More ›</button>}
          </div>
          <ScrollRow className="row">
            {continueList.slice(0, 10).map((c, idx) => (
              <HomeContinueCard key={c.key} c={c} eager={idx < 6} onRemoved={(k) => setContinueList((p) => p.filter((x) => x.key !== k))} />
            ))}
          </ScrollRow>
        </div>
      );
    }
    if (history.length > 0) {
      return (
        <div key="row-continue-history">
          <div className="row-title"><h2>{t('home.continue')}</h2></div>
          <ScrollRow className="row">
            {history.slice(0, 12).map((h) => {
              const pct = h.duration > 0 ? Math.min(100, (h.position / h.duration) * 100) : 0;
              const ts = Date.parse(h.updatedAt || '');
              const ago = Number.isFinite(ts) ? Math.max(0, Math.round((Date.now() - ts) / 60000)) : -1;
              const agoLabel = ago < 0 ? '' : ago < 60 ? `${ago} min ago` : `${Math.round(ago / 60)}h ago`;
              return (
                <button key={h.key} type="button" className="resume-card" data-nav onClick={() => openPlayer({ url: h.url, title: h.title, site: h.site })}>
                  <div className="rt">{h.title}</div>
                  <div className="rm">{[h.site ?? 'stream', agoLabel].filter(Boolean).join(' · ')}</div>
                  <div className="progress"><div style={{ width: `${pct}%` }} /></div>
                  <div style={{ height: 14 }} />
                </button>
              );
            })}
          </ScrollRow>
        </div>
      );
    }
    return null;
  }

  if (row.id === 'mylist') {
    if (!myList.length && !favorites.length) return null;
    return (
      <div key="row-mylist">
        {myList.length > 0 && (
          <>
            <div className="row-title"><h2>{t('home.myList')}</h2><span className="muted">{myList.length}</span></div>
            <ScrollRow className="poster-rail">
              {myList.slice(0, 20).map((m) => (
                <HomeMyListCard key={m.key} m={m} onRemoved={(k) => setMyList((p) => p.filter((x) => x.key !== k))} />
              ))}
            </ScrollRow>
          </>
        )}
        {favorites.length > 0 && (
          <>
            <div className="row-title">
              <h2>{t('home.favorites')}</h2>
              <span className="row-spacer" />
              <button data-nav className="chipbtn" onClick={openAddSite}>+ Add a site</button>
              <button
                data-nav
                className="chipbtn"
                onClick={() =>
                  void api.data.clear('favorites')
                    .then(() => { setFavorites([]); toast(tt('Favorites cleared'), 'ok'); })
                    .catch((err) => toast((err as Error).message, 'error'))
                }
              >
                Clear all
              </button>
            </div>
            <ScrollRow className="row">
              {favorites.slice(0, 12).map((f) => (
                <HomeFavoriteCard key={f.key} f={f} onRemoved={(k) => setFavorites((p) => p.filter((x) => x.key !== k))} />
              ))}
            </ScrollRow>
          </>
        )}
      </div>
    );
  }

  if (row.id === 'debrid') {
    if (!debridItems.length) return null;
    return (
      <div key="row-debrid">
        <div className="row-title">
          <h2>Debrid Cloud</h2>
          <span className="pill">{debridItems.length}</span>
          <span className="row-spacer" />
          <button data-nav className="chipbtn row-more" onClick={() => navigate('/debrid')}>Manage ›</button>
        </div>
        <ScrollRow className="row">
          {debridItems.map((item) => {
            const m = item.meta || parseStreamMetaTags(item.name);
            const provName = debridProviderName(item.provider);
            const displayTitle = cleanMediaDisplayTitle(item.name);
            const isBusy = playingDebridId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-nav
                className="debrid-card"
                disabled={Boolean(playingDebridId)}
                style={{ minWidth: 250, maxWidth: 290, flexShrink: 0 }}
                onClick={() => void quickPlayDebrid(item)}
              >
                <div>
                  <div className="debrid-card-head">
                    <span className="debrid-badge">{provName}</span>
                    <span className="stag stag-cached">{isBusy ? 'Starting…' : '▶ Play'}</span>
                  </div>
                  <div className="debrid-card-title">{displayTitle}</div>
                </div>
                {(m.hdr || m.codec || m.audio || m.sizeLabel) && (
                  <span className="stream-tags" style={{ marginTop: 8 }}>
                    {m.hdr && <span className="stag stag-hdr">{m.hdr}</span>}
                    {m.codec && <span className="stag">{m.codec}</span>}
                    {m.audio && <span className="stag stag-audio">{m.audio}</span>}
                    {m.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
                  </span>
                )}
              </button>
            );
          })}
        </ScrollRow>
      </div>
    );
  }

  if (row.id === 'hubs') {
    if (!platforms.length && !studioBrands.length) return null;
    return (
      <div key="row-hubs">
        {platforms.length > 0 && (
          <>
            <div className="row-title"><h2>{t('home.services')}</h2></div>
            <ScrollRow className="row">
              {(lowMem ? platforms.slice(0, 12) : platforms).map((p) => (
                <button
                  key={p.id}
                  className="brand-hub-card"
                  style={brandHubStyle(p.id, p.color)}
                  aria-label={p.name}
                  title={p.name}
                  data-nav
                  onClick={() => navigate(`/platform/${p.id}`)}
                >
                  <BrandLogo id={p.id} name={p.name} color={p.color} />
                  <span className="sr-only">{p.name}</span>
                </button>
              ))}
            </ScrollRow>
          </>
        )}
        {studioBrands.length > 0 && !lowMem && (
          <>
            <div className="row-title">
              <h2>Studios</h2><span className="row-spacer" />
              <button data-nav className="chipbtn row-more" onClick={() => navigate('/platform/studios')}>More ›</button>
            </div>
            <ScrollRow className="row">
              {studioBrands.map((b) => (
                <button
                  key={b.id}
                  className="brand-hub-card studio"
                  style={brandHubStyle(b.id, b.color)}
                  aria-label={b.name}
                  title={b.name}
                  data-nav
                  onClick={() => navigate(`/brand/studios/${b.id}`)}
                >
                  <BrandLogo id={b.id} name={b.name} color={b.color} />
                  <span className="sr-only">{b.name}</span>
                </button>
              ))}
            </ScrollRow>
          </>
        )}
      </div>
    );
  }

  if (row.id === 'trending') {
    return (
      <div key="row-trending">
        {country && <Rail title={t('home.movies')} type="movie" extra={`local=${country}`} sub={country} />}
        {country && <Rail title={t('home.tvShows')} type="series" extra={`local=${country}`} sub={country} />}
        {STANDARD_RAILS.map((r, rIdx) => {
          const bootItems =
            r.type === 'movie' && r.extra === 'new' ? bootCatalogs.movieNew
              : r.type === 'movie' && r.extra === '' ? bootCatalogs.moviePopular
                : r.type === 'series' && r.extra === 'new' ? bootCatalogs.seriesNew
                  : undefined;
          const isBootBacked = (r.type === 'movie' && (r.extra === 'new' || r.extra === '')) || (r.type === 'series' && r.extra === 'new');
          return (
            <Rail
              key={r.type + r.extra}
              title={t(r.key)}
              sub={r.sub}
              type={r.type}
              extra={r.extra}
              initialItems={bootItems}
              deferLoad={isBootBacked && !bootSettled}
              eagerFirst={rIdx === 0}
            />
          );
        })}
      </div>
    );
  }

  if (row.id === 'kids') {
    return (
      <div key="row-kids">
        <HomeKidsRails />
      </div>
    );
  }

  if (row.id === 'genres') {
    const showAllMore = moreSites.length > 16;
    return (
      <div key="row-genres">
        <KidsRail title={t('home.kids')} sub={t('home.movies')} type="movie" extra="genre=Family" allowAnimation />
        <KidsRail title={t('home.kids')} sub={t('home.tvShows')} type="series" extra="genre=Family" allowAnimation />
        {moreSites.length > 0 && (
          <>
            <div className="row-title">
              <h2>{t('home.more')}</h2>
              {favorites.length === 0 && (
                <><span className="row-spacer" /><button data-nav className="chipbtn" onClick={openAddSite}>+ Add a site</button></>
              )}
            </div>
            <ScrollRow className="row">
              {(showAllMore ? moreSites.slice(0, 14) : moreSites).map((s) => (
                <SiteCard
                  key={s.url}
                  s={s}
                  onOpen={() => openSite(s.url, s.name, { manual: true })}
                  onOpenMirror={(mUrl, mName) => openSite(mUrl, mName, { manual: true })}
                />
              ))}
              {showAllMore && <AllSitesCard count={moreSites.length} onClick={() => navigate('/sites?cat=more')} />}
            </ScrollRow>
          </>
        )}
        {otherLangs.length > 0 && (
          <>
            <div className="row-title"><h2>Other languages</h2></div>
            <ScrollRow className="row">
              {otherLangs.map((l) => (
                <LanguageCard key={l.name} name={l.name} count={l.count} onClick={() => navigate(`/sites?lang=${encodeURIComponent(l.name)}`)} />
              ))}
            </ScrollRow>
          </>
        )}
      </div>
    );
  }

  if (row.id === 'addons') {
    if (!aioRows.length && !customRows.length) return null;
    return (
      <div key="row-addons">
        {aioRows.map((r) => <Rail key={r.extra} title={r.name} type={r.type === 'series' ? 'series' : 'movie'} extra={r.extra} />)}
        {customRows.map((cRow) => (
          <section key={cRow.key} className="rail-section">
            <div className="row-title">
              <h2>{cRow.title}</h2>
              <span className="pill">{cRow.badge}</span>
            </div>
            <ScrollRow className="poster-rail">
              {cRow.items.slice(0, 20).map((it) => (
                <button
                  key={`${cRow.key}-${it.id}`}
                  type="button"
                  className={`poster poster-in-rail ${it.poster ? 'has-img' : ''}`}
                  data-nav
                  onMouseEnter={() => prefetchTitle(it.type, it.id)}
                  onFocus={() => prefetchTitle(it.type, it.id)}
                  onClick={() => navigate(`/title/${it.type}/${it.id}`)}
                >
                  {it.poster ? (
                    <div className="poster-art">
                      <img src={it.poster} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.opacity = '0'; }} />
                    </div>
                  ) : (
                    <div className="poster-ph">🎬</div>
                  )}
                  <div className="poster-name">{it.name}</div>
                  {it.year && <div className="poster-meta"><span>{(it.year || '').split('–')[0]}</span></div>}
                </button>
              ))}
            </ScrollRow>
          </section>
        ))}
      </div>
    );
  }

  if (row.id === 'iptv') {
    if (!sportEvents.length && !sportChannels.length) return null;
    return (
      <div key="row-iptv">
        {sportEvents.length > 0 && (
          <>
            <div className="row-title">
              <h2>Live now</h2><span className="row-spacer" />
              <button data-nav className="chipbtn row-more" onClick={() => navigate('/sports')}>More ›</button>
            </div>
            <ScrollRow className="row">
              {sportEvents.slice(0, 14).map((ev) => (
                <SportEventCard
                  key={ev.id}
                  ev={ev}
                  onPick={(picked) => {
                    const desktop = isDesktop() ? desktopBridge() : null;
                    if (picked.links.length === 1) openSportLink(picked, picked.links[0], desktop);
                    else setPickedEvent(picked);
                  }}
                />
              ))}
            </ScrollRow>
          </>
        )}
        {sportChannels.length > 0 && (
          <>
            <div className="row-title">
              <h2>Sports channels</h2><span className="row-spacer" />
              <button data-nav className="chipbtn row-more" onClick={() => navigate('/sports')}>More ›</button>
            </div>
            <ScrollRow className="row">
              {sportChannels.slice(0, 16).map((c) => (
                <button
                  key={c.id}
                  className="site-card"
                  data-nav
                  onClick={() => {
                    void api.iptv.recordHistory({ channelId: c.id, playlistId: c.playlistId, name: c.name, logo: c.logo, group: c.group }).catch(() => undefined);
                    openPlayer(channelToPlayerReq(c, { site: c.group ?? 'Sports' }));
                  }}
                >
                  {c.logo ? (
                    <img src={c.logo} alt="" loading="lazy" style={{ width: 42, height: 42, objectFit: 'contain', borderRadius: 8 }} onError={(e) => (e.currentTarget.style.display = 'none')} />
                  ) : (
                    <span className="site-avatar">📡</span>
                  )}
                  <span>
                    <span className="sn">{c.name}</span>
                    <span className="st">{[c.group, c.country].filter(Boolean).join(' · ') || 'Sports'}</span>
                  </span>
                </button>
              ))}
            </ScrollRow>
          </>
        )}
      </div>
    );
  }

  if (row.id === 'local') {
    if (!cachedLocalItems.length) return null;
    const base = serverBase();
    return (
      <div key="row-local">
        <div className="row-title">
          <h2>Local Media</h2>
          <span className="pill">{cachedLocalItems.length}</span>
          <span className="row-spacer" />
          <button data-nav className="chipbtn row-more" onClick={() => navigate('/local')}>Library ›</button>
        </div>
        <ScrollRow className="row">
          {cachedLocalItems.slice(0, 12).map((it) => {
            const streamUrl = /^https?:\/\//i.test(it.streamUrl) || it.streamUrl.startsWith('blob:')
              ? it.streamUrl
              : (base ? `${base}${it.streamUrl.startsWith('/') ? '' : '/'}${it.streamUrl}` : it.streamUrl);
            return (
              <button
                key={it.id}
                type="button"
                className="resume-card"
                data-nav
                onClick={() => openPlayer({
                  url: streamUrl,
                  title: it.title || it.name,
                  name: it.title || it.name,
                  site: 'Local Media',
                  type: localMediaStreamType(it.ext || it.name),
                  season: it.season,
                  episode: it.episode
                })}
              >
                <div className="rt">{it.title || it.name}</div>
                <div className="rm">{[(it.ext || '').replace(/^\./, '').toUpperCase(), it.year ? String(it.year) : ''].filter(Boolean).join(' · ') || 'Local file'}</div>
              </button>
            );
          })}
        </ScrollRow>
      </div>
    );
  }

  return null;
}

export function HomeConnectCard({
  health,
  connected,
  lanUrl,
  showQr,
  setShowQr,
  pwaInstallable
}: {
  health: HealthInfo;
  connected: boolean;
  lanUrl: string;
  showQr: boolean;
  setShowQr: Dispatch<SetStateAction<boolean>>;
  pwaInstallable: boolean;
}): JSX.Element {
  return (
    <div className="connect-card">
      <div className="connect-card-row">
        <div className="connect-card-title">
          <span className={`dot ${connected ? 'ok' : ''}`} />
          <span>easyPLAY v{health.version}</span>
          <span className="muted small">· {health.port ? 'Server active' : 'Built-in standalone'}</span>
        </div>
        <div className="row-spacer" />
        {lanUrl && (
          <>
            <code>{lanUrl}</code>
            <button data-nav className="chipbtn" onClick={() => void copyText(lanUrl).then((ok) => toast(ok ? 'Server address copied' : lanUrl, ok ? 'ok' : 'info'))}>
              Copy URL
            </button>
            <button data-nav className="chipbtn" onClick={() => setShowQr((s) => !s)}>{showQr ? 'Hide QR' : 'Show QR'}</button>
          </>
        )}
        {pwaInstallable && (
          <button data-nav className="chipbtn primary" onClick={() => void promptInstallPwa().then((ok) => ok && toast('easyPLAY installed', 'ok'))}>
            Install App
          </button>
        )}
        {health.hasApk && (
          <a className="chipbtn apk-link" data-nav href="./EasyPlay.apk" download="EasyPlay.apk">
            <IconDownload size={16} /><span>Android / TV APK</span>
          </a>
        )}
      </div>
      {showQr && lanUrl && (
        <div className="qr-card" style={{ marginTop: 4 }}>
          <img className="qr-box" src={`data:image/svg+xml;utf8,${encodeURIComponent(qrSvg(lanUrl, 148))}`} width={148} height={148} alt="easyPLAY server QR" />
          <div className="muted small">Scan to open <code>{lanUrl}</code> on a phone or TV on this network.</div>
        </div>
      )}
    </div>
  );
}

export function HomeAddSiteModal({
  open,
  siteName,
  setSiteName,
  siteUrl,
  setSiteUrl,
  savingSite,
  onSave,
  onClose
}: {
  open: boolean;
  siteName: string;
  setSiteName: (v: string) => void;
  siteUrl: string;
  setSiteUrl: (v: string) => void;
  savingSite: boolean;
  onSave: () => Promise<void>;
  onClose: () => void;
}): JSX.Element | null {
  if (!open) return null;
  return (
    <div className="menu-scrim" onClick={onClose}>
      <div className="cast-ask" onClick={(e) => e.stopPropagation()}>
        <h2>Add a site</h2>
        <p className="muted small">Save any streaming site directly to Favorites on Home.</p>
        <div className="toolbar" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
          <input data-nav="native" autoFocus placeholder={tt('Name (optional)')} value={siteName} onChange={(e) => setSiteName(e.target.value)} />
          <input
            data-nav="native"
            placeholder="https://example.com"
            value={siteUrl}
            onChange={(e) => setSiteUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void onSave(); } }}
          />
        </div>
        <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
          <button data-nav onClick={onClose}>Cancel</button>
          <button className="primary" data-nav disabled={savingSite} onClick={() => void onSave()}>
            {savingSite ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function HomeUpdateBanner({
  update,
  onDismiss
}: {
  update: UpdateCheckResult;
  onDismiss: (version: string) => void;
}): JSX.Element | null {
  useLang();
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  if (!update.available || !update.latest) return null;
  const latest = update.latest;
  const TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
  const desktop = !TV_CLASSIC && isDesktop() ? desktopBridge() : null;
  const desktopInstall = Boolean(desktop?.updateInstall);
  const androidNat = !TV_CLASSIC ? nativeAndroidBridge() : null;
  const androidInstall = Boolean(androidNat?.installUpdate && androidNat?.checkForUpdate);

  const headline = update.downloaded
    ? t('update.ready').replace('{v}', latest)
    : (typeof update.downloadPercent === 'number' && update.downloadPercent > 0 && update.downloadPercent < 100
      ? `${t('update.downloading').replace('{v}', latest)} (${update.downloadPercent}%)`
      : t('update.available').replace('{v}', latest));
  const subtitle = t('update.current').replace('{v}', update.current);

  const primaryLabel = desktopInstall
    ? (update.downloaded ? t('update.restart') : (busy ? 'Downloading…' : t('update.now')))
    : androidInstall
      ? (update.downloaded ? t('update.install') : (busy ? 'Downloading…' : t('update.now')))
      : TV_CLASSIC
        ? t('settings.updates')
        : t('update.get');

  const onPrimary = async (): Promise<void> => {
    if (desktopInstall && desktop) {
      setBusy(true);
      try {
        const r = await desktop.updateInstall();
        if (r.ok) {
          toast(tt('Downloading the update — easyPLAY restarts when it is ready'), 'ok');
        } else {
          const reason = r.reason ?? 'Could not install the update';
          toast(reason, 'error');
          if (/installed build/i.test(reason) && update.url) openSafeExternalUrl(update.url);
        }
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }
    if (androidInstall && androidNat) {
      if (update.downloaded) {
        const ok = androidNat.installUpdate?.() ?? false;
        if (!ok) toast('No downloaded update yet — tap Update now again', 'error');
        return;
      }
      setBusy(true);
      try {
        androidNat.checkForUpdate?.();
        toast(t('update.downloading').replace('{v}', latest), 'info');
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => window.setTimeout(r, 750));
          if (!mountedRef.current || !androidNat.getUpdateStatus) return;
          const st = JSON.parse(androidNat.getUpdateStatus()) as {
            current?: string; latest?: string; available?: boolean; error?: string;
            releaseUrl?: string; checking?: boolean; downloaded?: boolean; downloadedVersion?: string;
            downloadPercent?: number;
          };
          const norm = mergeUpdateNotices(ui.get().updateNotice, {
            current: st.current,
            latest: st.latest,
            available: Boolean(st.available),
            url: st.releaseUrl,
            error: st.error || undefined,
            downloaded: Boolean(st.downloaded),
            downloadedVersion: st.downloadedVersion,
            ...(typeof st.downloadPercent === 'number' ? { downloadPercent: st.downloadPercent } : {})
          }, APP_VERSION);
          if (norm && (norm.available || norm.downloaded)) ui.set({ updateNotice: norm });
          if (!st.checking) {
            if (st.error) toast(st.error, 'error');
            else if (norm?.downloaded) androidNat.installUpdate?.();
            return;
          }
        }
      } catch {
        /* ignore */
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }
    if (TV_CLASSIC) {
      navigate('/settings?open=updates');
      return;
    }
    if (!openSafeExternalUrl(update.url)) toast('Invalid release URL', 'error');
  };

  const downloading = typeof update.downloadPercent === 'number' && update.downloadPercent > 0 && update.downloadPercent < 100;

  return (
    <div className="update-banner" role="status" aria-live="polite">
      <div className="update-banner-body">
        <span className="update-banner-ic" aria-hidden="true">
          <IconDownload size={18} />
          <span className="update-banner-pulse" aria-hidden="true" />
        </span>
        <div className="update-banner-text">
          <div className="update-banner-head">
            <strong>{headline}</strong>
            <span className="update-banner-ver">v{update.current} → v{latest}</span>
          </div>
          <span className="update-banner-sub">{subtitle}</span>
          {downloading && (
            <div className="update-banner-progress" role="progressbar" aria-valuenow={update.downloadPercent} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${update.downloadPercent}%` }} />
            </div>
          )}
        </div>
      </div>
      <div className="update-banner-actions">
        <button type="button" data-nav className="primary" disabled={busy} onClick={() => void onPrimary()}>
          {primaryLabel}
        </button>
        {!TV_CLASSIC && update.url && (
          <button
            type="button"
            data-nav
            className="chipbtn"
            onClick={() => { if (!openSafeExternalUrl(update.url)) toast('Invalid release URL', 'error'); }}
          >
            Release
          </button>
        )}
        <button
          type="button"
          data-nav
          className="chipbtn update-banner-close"
          aria-label={t('update.dismiss')}
          title={t('update.dismiss')}
          onClick={() => onDismiss(latest)}
        >
          ✕
        </button>
      </div>
    </div>
  );
}

export { peekCache };
