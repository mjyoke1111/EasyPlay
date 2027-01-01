import { useCallback, useEffect, useRef, useState } from 'react';
import { api, peekCache } from '../api';
import { isKidSafeTitle, type Brand, type CatalogTitle, type IptvChannel, type IptvPlaylist, type UserProfile } from '@easyplay/core';
import { BrandLogo, brandHubStyle } from '../brand-logos';
import { ScrollRow } from '../components/ScrollRow';
import { IconKids } from '../icons';
import { navigate, openPlayer } from '../store';
import { channelToPlayerReq, useInfiniteSentinel } from './shared';
import { loadCatalogPage, mergeCatalogItems } from './catalog-paging';
import { PosterCard } from './catalog-cards';
import { KidsRail } from './kids-rail';
import { SeriesRail } from './series-rail';

// Kids channel classification runs on the channel's own name + group/EPG labels.
const KIDS_CHANNEL_RE = /\b(?:kids?|children|child|cartoon|cartoons|animation|animated|family|preschool|toddlers?|baby|junior|jr|disney|nickelodeon|nick\b|pogo|chutti|cartoonito|boomerang|babyfirst|babytv|teletubbies|peppa|paw patrol|bluey|cocomelon|sesame|nicktoons|ktv|kidsco|minimax|ducktv|hop)\b/i;
// Hard exclusions: adult / 18+ / late-night groups and channels never belong here.
const ADULT_CHANNEL_RE = /\b(?:adult|xxx|18\+|18\b|porn|erotic|babes|hustler|playboy|brazzers|banga?bros|vivid|redlight|hot\s*\d*|midnight|after\s*dark|night|uncut|mature|explicit)\b/i;
/** True when a channel is plausibly child-appropriate: a kids signal and no adult signal. */
export function isKidsChannel(ch: Pick<IptvChannel, 'name' | 'group'> & { epgName?: string }): boolean {
  const label = `${ch.name ?? ''} ${ch.group ?? ''} ${ch.epgName ?? ''}`;
  if (ADULT_CHANNEL_RE.test(label)) return false;
  return KIDS_CHANNEL_RE.test(label);
}

function isEnabledPlaylist(p: IptvPlaylist): boolean {
  return p.enabled !== false;
}

function channelSubtitle(ch: IptvChannel): string {
  return [ch.country, ch.group].filter(Boolean).join(' · ') || 'Live TV';
}

/** Inline family-safe movie grid with raw-cursor pagination (no fixed cap). */
function KidsMovieGrid(): JSX.Element {
  const [items, setItems] = useState<CatalogTitle[]>([]);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const cursorRef = useRef(0);
  const genRef = useRef(0);
  const loadingRef = useRef(false);
  const itemsRef = useRef<CatalogTitle[]>([]);
  itemsRef.current = items;
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadMore = useCallback(() => {
    if (loadingRef.current || genRef.current < 0) return;
    const gen = genRef.current;
    loadingRef.current = true;
    setLoading(true);
    void loadCatalogPage<CatalogTitle>({
      cursor: cursorRef.current,
      existing: itemsRef.current,
      keyOf: (x) => `${x.type}:${x.id}`,
      want: 24,
      accept: (t) => isKidSafeTitle(t),
      fetchPage: (from) => api.catalog.list('movie', '', from, { compact: true }),
      isCancelled: () => gen !== genRef.current
    })
      .then((res) => {
        if (gen !== genRef.current) return;
        cursorRef.current = res.cursor;
        if (res.items.length) setItems((prev) => mergeCatalogItems(prev, res.items, (x) => `${x.type}:${x.id}`));
        if (res.done || res.cursor === 0) setDone(true);
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === genRef.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    genRef.current += 1;
    const gen = genRef.current;
    cursorRef.current = 0;
    loadingRef.current = false;
    setItems([]);
    setDone(false);
    setLoading(false);
    loadMore();
    return () => { if (gen === genRef.current) genRef.current += 1; };
  }, [loadMore]);

  useInfiniteSentinel(endRef, !done && items.length > 0, loadMore, '600px', items.length);

  return (
    <>
      <div className="kids-grid-title">
        <h2>All Movies</h2>
        <span className="muted small">{items.length ? `${items.length} family-safe` : ''}</span>
      </div>
      <div className="kids-grid poster-grid">
        {items.map((t, idx) => <PosterCard key={`${t.type}:${t.id}`} t={t} eager={idx < 6} />)}
        {loading && items.length === 0 && Array.from({ length: 6 }, (_, i) => <div key={`ks-${i}`} className="skel skel-poster" style={{ width: '100%' }} />)}
      </div>
      {!done && <div ref={endRef} style={{ height: 1 }} />}
      {done && items.length === 0 && <p className="muted small">No family-rated movies in the catalog right now.</p>}
    </>
  );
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
      .then((list) => { if (alive) setBrands(Array.isArray(list) ? list : []); })
      .catch(() => undefined);

    const loadChannels = async (): Promise<void> => {
      const collected = new Map<string, IptvChannel>();
      const remember = (list: IptvChannel[] | undefined): void => {
        if (!Array.isArray(list) || !alive) return;
        for (let i = 0; i < list.length; i++) {
          const ch = list[i];
          if (!ch?.id || collected.has(ch.id)) continue;
          if (!isKidsChannel(ch)) continue;
          collected.set(ch.id, ch);
          if (collected.size >= 400) break;
        }
        setChannels([...collected.values()]);
      };
      try {
        const playlists = (await api.iptv.playlists()).filter(isEnabledPlaylist);
        if (!playlists.length) return;
        for (let p = 0; p < playlists.length; p++) {
          if (!alive || collected.size >= 240) break;
          const pid = playlists[p].id;
          // One cheap metadata call yields the playlist's group names. Kids
          // channels often live in a group like "Kids" while their own name is
          // just "Nick HD", so group matching catches what a name query misses.
          let groups: string[] = [];
          try {
            const meta = await api.iptv.channels(pid, { limit: 1 });
            groups = Array.isArray(meta.groups) ? meta.groups : [];
          } catch { /* fall through to keyword queries */ }
          const kidGroups = groups.filter((g) => isKidsChannel({ name: '', group: g }));
          // Also search well-known kid names directly (covers flat playlists
          // where every channel sits in a single generic group).
          const terms = ['kids', 'cartoon', 'disney', 'nick', 'children', 'family', 'baby'];
          const queries: Array<{ q?: string; group?: string }> = [
            ...kidGroups.slice(0, 10).map((g) => ({ group: g })),
            ...terms.map((q) => ({ q }))
          ];
          for (let qi = 0; qi < queries.length; qi++) {
            if (!alive || collected.size >= 280) break;
            const spec = queries[qi];
            let offset = 0;
            for (let page = 0; page < 6; page++) {
              const res = await api.iptv.channels(pid, {
                ...spec,
                limit: 500,
                offset,
                show: 'all'
              }).catch(() => null);
              if (!res) break;
              remember(res.channels);
              offset += 500;
              if (!res.channels?.length || res.channels.length < 500 || offset >= (res.total ?? 0)) break;
            }
          }
        }
      } catch {
        if (alive && collected.size === 0) setChannels([]);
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

      <KidsRail title="New Movies" sub="Family-safe" type="movie" extra="new" />
      <KidsRail title="New TV" sub="Family-safe" type="series" extra="new" />
      <KidsRail title="Popular Movies" sub="Family-safe" type="movie" extra="" />
      <KidsRail title="Popular TV" sub="Family-safe" type="series" extra="" />

      <section className="kids-section" id="kids-channels">
        <div className="row-title">
          <h2>Channels</h2>
          {!channelsLoading && <span className="muted small">{channels.length} channel{channels.length === 1 ? '' : 's'}</span>}
        </div>
        {channelsLoading && (
          <div className="row">
            {Array.from({ length: 6 }, (_, i) => <div key={i} className="skel" style={{ width: 150, height: 76, borderRadius: 14 }} />)}
          </div>
        )}
        {!channelsLoading && visibleChannels.length > 0 && (
          <ScrollRow className="row kids-channel-row">
            {visibleChannels.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className="kids-channel"
                data-nav
                title={`${ch.name}${ch.country || ch.group ? ` · ${channelSubtitle(ch)}` : ''}`}
                onClick={() => openPlayer(channelToPlayerReq(ch, { list: visibleChannels, maxList: 120 }))}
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
          <p className="muted small">No kids channels found in your IPTV playlists yet.</p>
        )}
      </section>

      {brands.length > 0 && (
        <section className="kids-section">
          <div className="row-title"><h2>Studios</h2></div>
          <ScrollRow className="row kids-studio-row">
            {brands.map((b) => (
              <button
                key={b.id}
                type="button"
                className="brand-hub-card kids-studio-card"
                style={brandHubStyle(b.id, b.color)}
                aria-label={b.name}
                title={b.name}
                data-nav
                onClick={() => openBrand(b)}
              >
                <span className="kids-studio-logo"><BrandLogo id={b.id} name={b.name} color={b.color} /></span>
                <span className="kids-studio-name">{b.name}</span>
              </button>
            ))}
          </ScrollRow>
        </section>
      )}

      <SeriesRail platform="kidseries" title="Film series" limit={0} />

      <KidsRail title="Top rated Movies" sub="Family-safe" type="movie" extra="rated" />
      <KidsRail title="Top rated TV" sub="Family-safe" type="series" extra="rated" />

      <section className="kids-section kids-all-movies">
        <KidsMovieGrid />
      </section>
    </div>
  );
}

function openBrand(b: Brand): void {
  navigate(`/brand/kids/${encodeURIComponent(b.id)}`);
}
