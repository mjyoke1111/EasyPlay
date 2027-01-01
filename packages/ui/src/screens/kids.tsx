import { useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import { isKidSafeTitle, type Brand, type CatalogTitle, type IptvChannel, type IptvPlaylist, type UserProfile } from '@easyplay/core';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { ScrollRow } from '../components/ScrollRow';
import { IconKids } from '../icons';
import { navigate, openPlayer } from '../store';
import { IS_BYO_SOURCES, channelToPlayerReq, gridPrefetchMargin, useInfiniteSentinel } from './shared';
import { useCatalogFeed } from './catalog-feed';
import { collectKidsChannels, isKidsChannel } from './kids-channels';
export { isKidsChannel } from './kids-channels';
import { PosterCard } from './catalog-cards';
import { KidsRail } from './kids-rail';
import { KidsCuratedRail, kidsBrandTitles, resolveKidsStudios, useKidsCuratedBrand } from './kids-curated';
import { SeriesRail } from './series-rail';

function isEnabledPlaylist(p: IptvPlaylist): boolean {
  return p.enabled !== false;
}

function channelSubtitle(ch: IptvChannel): string {
  return [ch.country, ch.group].filter(Boolean).join(' · ') || 'Live TV';
}

/** Inline family-safe movie grid with raw-cursor pagination (no fixed cap). */
function KidsMovieGrid(): JSX.Element {
  // Prefer the dense curated brand feed. If its very first page is missing,
  // restart on the equally dense Family genre source instead of reusing a
  // brand cursor against a different list. Never switch sources mid-stream.
  const [source, setSource] = useState<'brand' | 'family'>(() => (IS_BYO_SOURCES ? 'family' : 'brand'));
  const feed = useCatalogFeed<CatalogTitle>({
    scope: `kids|movies|${source}`,
    autoStart: true,
    want: 48,
    keyOf: (x) => `${x.type}:${x.id}`,
    accept: (t) => t.type === 'movie' && (source === 'brand' || isKidSafeTitle(t)),
    fetchPage: async (from) => {
      if (source === 'brand') {
        try {
          const rows = await api.catalog.list('movie', 'brand=kidstitles/movie', from, { compact: true });
          if (rows.length > 0 || from > 0) return rows;
        } catch (err) {
          // A transient fetch error must retry the same source/cursor. Only a
          // successful empty first page confirms the brand feed is absent.
          throw err;
        }
        setSource('family');
        return [];
      }
      return api.catalog.list('movie', 'genre=Family', from, { compact: true });
    }
  });
  const { items, loading, done, stalled, loadMore, retry } = feed;
  const endRef = useRef<HTMLDivElement | null>(null);
  useInfiniteSentinel(endRef, !done && !stalled && !loading, loadMore, gridPrefetchMargin(), items.length);

  return (
    <>
      <div className="kids-grid-title">
        <h2>All Movies</h2>
        <span className="muted small">{items.length ? `${items.length} family-safe` : ''}</span>
      </div>
      <div className="kids-grid poster-grid poster-grid-full">
        {items.map((t, idx) => <PosterCard key={`${t.type}:${t.id}`} t={t} eager={idx < 6} />)}
        {loading && items.length === 0 && Array.from({ length: 6 }, (_, i) => <div key={`ks-${i}`} className="skel skel-poster" style={{ width: '100%' }} />)}
      </div>
      {stalled && (
        <div ref={endRef}>
          <button type="button" data-nav className="chipbtn" onClick={retry}>
            {items.length ? 'Could not load more — retry' : 'Could not load family movies — retry'}
          </button>
        </div>
      )}
      {!done && !stalled && !loading && <div ref={endRef} style={{ height: 1 }} />}
      {done && items.length === 0 && <p className="muted small">No family-rated movies in the catalog right now.</p>}
    </>
  );
}

export function Kids(): JSX.Element {
  const curated = useKidsCuratedBrand();
  const curatedBrand = curated.brand;
  const [studioTiles, setStudioTiles] = useState(() => {
    const cached = (platform: string): Brand[] => peekCache<Brand[]>(`/api/catalog/brands/${platform}`, true) ?? [];
    return resolveKidsStudios({ dnp: cached('dnp'), studios: cached('studios'), kids: cached('kids') });
  });
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [channelsPartial, setChannelsPartial] = useState(false);
  const [channelsFailed, setChannelsFailed] = useState(false);
  const [channelsTick, setChannelsTick] = useState(0);
  const [kidsProfile, setKidsProfile] = useState<boolean>(() => {
    const home = peekCache<{ profile?: UserProfile }>('/api/home', true);
    return Boolean(home?.profile?.kids);
  });

  useEffect(() => {
    let alive = true;
    void Promise.all([
      api.catalog.brands('dnp').catch(() => [] as Brand[]),
      api.catalog.brands('studios').catch(() => [] as Brand[]),
      api.catalog.brands('kids').catch(() => [] as Brand[])
    ])
      .then(([dnp, studios, kids]) => {
        if (!alive) return;
        setStudioTiles(resolveKidsStudios({
          dnp: Array.isArray(dnp) ? dnp : [],
          studios: Array.isArray(studios) ? studios : [],
          kids: Array.isArray(kids) ? kids : []
        }));
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    setChannelsLoading(true);
    setChannelsPartial(false);
    setChannelsFailed(false);
    setChannels([]);

    const loadChannels = async (): Promise<void> => {
      try {
        let playlists: IptvPlaylist[] = [];
        try {
          playlists = (await api.iptv.playlists()).filter(isEnabledPlaylist);
        } catch {
          if (alive) { setChannels([]); setChannelsFailed(true); setChannelsPartial(false); }
          return;
        }
        if (!alive) return;
        if (!playlists.length) { setChannels([]); return; }
        const result = await collectKidsChannels({
          playlistIds: playlists.map((p) => p.id),
          isKids: isKidsChannel,
          fetchPage: (pid, offset, limit) =>
            api.iptv.channels(pid, { limit, offset, show: 'all' }).catch(() => null),
          onProgress: (soFar) => { if (alive) setChannels(soFar); },
          isCancelled: () => !alive
        });
        if (alive) {
          setChannels(result.channels);
          setChannelsPartial(result.partial);
          setChannelsFailed(result.failed);
        }
      } finally {
        if (alive) setChannelsLoading(false);
      }
    };
    void loadChannels();

    const onProfiles = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ active?: UserProfile }>).detail;
      if (detail?.active) setKidsProfile(Boolean(detail.active.kids));
    };
    window.addEventListener('easyplay:profiles', onProfiles);
    return () => {
      alive = false;
      window.removeEventListener('easyplay:profiles', onProfiles);
    };
  }, [channelsTick]);

  const visibleChannels = channels;

  return (
    <div className="screen kids-screen">
      <header className="kids-topline">
        <div className="kids-topline-title">
          <IconKids size={18} />
          <h1>Kids</h1>
        </div>
        <div className="kids-topline-actions">
          <button
            type="button"
            className="chipbtn kids-profile-btn"
            data-nav
            aria-label={kidsProfile ? 'Kids profile active — switch or manage profiles' : 'Open profiles'}
            onClick={() => window.dispatchEvent(new CustomEvent('easyplay:open-profiles'))}
          >
            {kidsProfile ? 'Kids profile · Switch' : 'Profiles'}
          </button>
        </div>
      </header>

      {curatedBrand ? (
        <>
          <KidsCuratedRail title="New Movies" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'movie', 'new')} moreHref="/brand/kidstab/kidstitles" />
          <KidsCuratedRail title="New TV" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'series', 'new')} moreHref="/brand/kidstab/kidstitles" />
          <KidsCuratedRail title="Popular Movies" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'movie', 'popular')} moreHref="/brand/kidstab/kidstitles" />
          <KidsCuratedRail title="Popular TV" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'series', 'popular')} moreHref="/brand/kidstab/kidstitles" />
        </>
      ) : (
        <>
          <KidsRail title="New Movies" sub="Family-safe" type="movie" extra="new" allowAnimation />
          <KidsRail title="New TV" sub="Family-safe" type="series" extra="new" allowAnimation />
          <KidsRail title="Popular Movies" sub="Family-safe" type="movie" extra="" allowAnimation />
          <KidsRail title="Popular TV" sub="Family-safe" type="series" extra="" allowAnimation />
        </>
      )}

      <section className="kids-section" id="kids-channels">
        <div className="row-title">
          <h2>Channels</h2>
          {!channelsLoading && (
            <span className="muted small">
              {channels.length} channel{channels.length === 1 ? '' : 's'}{channelsPartial ? '+' : ''}
            </span>
          )}
          {(channelsPartial || channelsFailed) && (
            <button type="button" data-nav className="chipbtn" onClick={() => setChannelsTick((n) => n + 1)}>
              Retry
            </button>
          )}
        </div>
        {channelsLoading && (
          <div className="row">
            {Array.from({ length: 6 }, (_, i) => <div key={i} className="skel" style={{ width: 150, height: 76, borderRadius: 14 }} />)}
          </div>
        )}
        {visibleChannels.length > 0 && (
          <ScrollRow className="row kids-channel-row">
            {visibleChannels.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className="kids-channel"
                data-nav
                title={`${ch.name}${ch.country || ch.group ? ` · ${channelSubtitle(ch)}` : ''}`}
                onClick={() => openPlayer(channelToPlayerReq(ch, { list: visibleChannels }))}
              >
                <span className="kids-channel-logo">
                  {ch.logo ? (
                    <img src={ch.logo} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  ) : (
                    <span className="kids-channel-fallback">{ch.name.slice(0, 1).toUpperCase()}</span>
                  )}
                </span>
                <span className="kids-channel-info">
                  <span className="kids-channel-name">{ch.name}</span>
                  <span className="kids-channel-meta">{channelSubtitle(ch)}</span>
                </span>
              </button>
            ))}
          </ScrollRow>
        )}
        {!channelsLoading && visibleChannels.length === 0 && (
          <p className="muted small">
            {channelsFailed
              ? 'Could not read your IPTV channels — playback has not been modified.'
              : 'No kids channels found in your IPTV playlists yet.'}
          </p>
        )}
      </section>

      {studioTiles.length > 0 && (
        <section className="kids-section">
          <div className="row-title"><h2>Studios</h2></div>
          <ScrollRow className="row kids-studio-row">
            {studioTiles.map(({ platform, brand: b }) => (
              <button
                key={`${platform}:${b.id}`}
                type="button"
                className="brand-hub-card kids-studio-card"
                style={brandHubStyle(b.id, b.color)}
                aria-label={b.name}
                title={b.name}
                data-nav
                onClick={() => openBrand(platform, b)}
              >
                <span className="kids-studio-logo"><BrandLogo id={b.id} name={b.name} color={b.color} /></span>
                <span className="kids-studio-name">{b.name}</span>
              </button>
            ))}
          </ScrollRow>
        </section>
      )}

      <SeriesRail platform="kidseries" title="Film series" limit={0} />

      {curatedBrand ? (
        <>
          <KidsCuratedRail title="Top rated Movies" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'movie', 'rated')} moreHref="/brand/kidstab/kidstitles" />
          <KidsCuratedRail title="Top rated TV" sub="Family-safe" items={kidsBrandTitles(curatedBrand, 'series', 'rated')} moreHref="/brand/kidstab/kidstitles" />
        </>
      ) : (
        <>
          <KidsRail title="Top rated Movies" sub="Family-safe" type="movie" extra="rated" allowAnimation />
          <KidsRail title="Top rated TV" sub="Family-safe" type="series" extra="rated" allowAnimation />
        </>
      )}

      <section className="kids-section kids-all-movies">
        <KidsMovieGrid />
      </section>
    </div>
  );
}

function openBrand(platform: string, b: Brand): void {
  navigate(`/brand/${platform}/${encodeURIComponent(b.id)}`);
}
