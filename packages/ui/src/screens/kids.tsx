import { useEffect, useMemo, useState } from 'react';
import { api, peekCache } from '../api';
import type { Brand, IptvChannel, IptvPlaylist, UserProfile } from '@easyplay/core';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { ScrollRow } from '../components/ScrollRow';
import { IconKids } from '../icons';
import { navigate, openPlayer } from '../store';
import { channelToPlayerReq } from './shared';
import { KidsRail } from './kids-rail';
import { SeriesRail } from './series-rail';

const KIDS_QUERY_TERMS = ['kids', 'children', 'cartoon'];
const KIDS_CHANNEL_RE = /kid|child|cartoon|family|animation|disney|nick|pogo|cartoonito/i;

function isEnabledPlaylist(p: IptvPlaylist): boolean {
  return p.enabled !== false;
}

export function Kids(): JSX.Element {
  const [brands, setBrands] = useState<Brand[]>(() =>
    peekCache<Brand[]>('/api/catalog/brands/kids', true) ?? []
  );
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [kidsProfile, setKidsProfile] = useState<boolean>(() => {
    const home = peekCache<{ profile?: UserProfile }>('/api/home', true);
    return Boolean(home?.profile?.kids);
  });

  useEffect(() => {
    let alive = true;
    void api.catalog.brands('kids')
      .then((list) => { if (alive) setBrands(list); })
      .catch(() => undefined);

    const loadChannels = async (): Promise<void> => {
      try {
        const playlists = (await api.iptv.playlists()).filter(isEnabledPlaylist).slice(0, 4);
        if (!playlists.length) return;
        const requests: Array<Promise<{ channels: IptvChannel[] }>> = [];
        for (let p = 0; p < playlists.length; p++) {
          for (let q = 0; q < KIDS_QUERY_TERMS.length; q++) {
            requests.push(
              api.iptv.channels(playlists[p].id, { q: KIDS_QUERY_TERMS[q], limit: 24 })
                .catch(() => ({ channels: [] as IptvChannel[] }))
            );
          }
        }
        const pages = await Promise.all(requests);
        if (!alive) return;
        const seen = new Set<string>();
        const found: IptvChannel[] = [];
        for (let i = 0; i < pages.length; i++) {
          const list = Array.isArray(pages[i]?.channels) ? pages[i].channels : [];
          for (let j = 0; j < list.length; j++) {
            const ch = list[j];
            if (!ch || !ch.id || seen.has(ch.id)) continue;
            if (!KIDS_CHANNEL_RE.test(`${ch.group ?? ''} ${ch.name ?? ''}`)) continue;
            seen.add(ch.id);
            found.push(ch);
            if (found.length >= 24) break;
          }
          if (found.length >= 24) break;
        }
        setChannels(found);
      } catch {
        if (alive) setChannels([]);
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
  }, []);

  const visibleChannels = useMemo(() => channels.slice(0, 24), [channels]);

  return (
    <div className="screen kids-screen">
      <header className="kids-head">
        <div className="kids-head-kicker"><IconKids size={18} /> Kids &amp; Family</div>
        <h1>Kids</h1>
        <p>
          Only family-rated movies, shows and animation from your catalog, plus live kids channels from your own playlists.
          {kidsProfile ? ' Kids profile is active.' : ' Use a Kids profile for isolated lists and history.'}
        </p>
        <div className="kids-head-actions">
          <button
            type="button"
            className="primary"
            data-nav
            onClick={() => window.dispatchEvent(new CustomEvent('easyplay:open-profiles'))}
          >
            {kidsProfile ? 'Switch or manage profiles' : 'Open Kids profiles'}
          </button>
          <button type="button" data-nav onClick={() => navigate('/iptv')}>
            Kids channels in IPTV
          </button>
          <button type="button" data-nav onClick={() => navigate('/list?type=movie&extra=genre%3DFamily&label=Family%20Movies&kids=1')}>
            All family movies
          </button>
        </div>
      </header>

      <SeriesRail platform="kidseries" title="Kids film series" limit={18} />
      <KidsRail title="Family movie night" sub="All ages" type="movie" extra="genre=Family" />
      <KidsRail title="Animated adventures" sub="Family-rated animation" type="movie" extra="genre=Animation" allowAnimation />
      <KidsRail title="Kids TV" sub="Children's shows" type="series" extra="genre=Kids" />
      <KidsRail title="Family shows" sub="All ages" type="series" extra="genre=Family" />

      {brands.length > 0 && (
        <section className="kids-section">
          <div className="row-title"><h2>Kids studios &amp; characters</h2></div>
          <ScrollRow className="row">
            {brands.slice(0, 18).map((b) => (
              <button
                key={b.id}
                type="button"
                className="brand-hub-card"
                style={brandHubStyle(b.id, b.color)}
                aria-label={b.name}
                title={b.name}
                data-nav
                onClick={() => navigate(`/brand/kids/${encodeURIComponent(b.id)}`)}
              >
                <BrandLogo id={b.id} name={b.name} color={b.color} />
                <span className="sr-only">{b.name}</span>
              </button>
            ))}
          </ScrollRow>
        </section>
      )}

      {!channelsLoading && visibleChannels.length > 0 && (
        <section className="kids-section">
          <div className="row-title">
            <h2>Live kids channels</h2>
            <span className="muted">From your IPTV playlists</span>
          </div>
          <ScrollRow className="row">
            {visibleChannels.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className="kids-channel"
                data-nav
                title={ch.name}
                onClick={() => openPlayer(channelToPlayerReq(ch, { list: visibleChannels, maxList: 120 }))}
              >
                {ch.logo ? (
                  <img src={ch.logo} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                ) : (
                  <span className="kids-channel-fallback">{ch.name.slice(0, 1).toUpperCase()}</span>
                )}
                <span className="kids-channel-name">{ch.name}</span>
              </button>
            ))}
          </ScrollRow>
        </section>
      )}
    </div>
  );
}
