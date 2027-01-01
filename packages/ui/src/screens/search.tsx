import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, desktopBridge, isDesktop, peekCache, serverBase, type LocalMediaItem } from '../api';
import { toast, navigate, openPlayer } from '../store';
import { PosterCard } from './catalog-cards';
import { SiteCard, LanguageCard, hostOfSite, type SiteItem } from '../components/SiteCard';
import { BackHeader, ChipBar, channelToPlayerReq, lsJson, lsSet, lsSetJson, openSite, useInfiniteSentinel } from './shared';
import { t, tt } from '../i18n';
import { IconSearch, IconMic } from '../icons';
import {
  DEBRID_PROVIDERS, detectStreamType, episodeLabel, localMediaStreamType, parseStreamMetaTags,
  type Brand, type CatalogTitle, type ContinueEntry, type DebridCloudItem, type IptvChannel, type SiteSource
} from '@easyplay/core';
import { matchLibraryQuery } from '../ux-helpers';

const SEARCH_TV_CLASSIC = typeof __TV_CLASSIC__ !== 'undefined' && __TV_CLASSIC__;
const RECENTS_KEY = 'easyplay.recentSearches';
const POPULAR_TERMS = ['Marvel', 'Anime', 'Action', 'Comedy', 'Sci-Fi', 'Sports', 'News'];
type TabKey = 'all' | 'movies' | 'series' | 'cloud' | 'local' | 'channels' | 'sites';

interface VoiceRecognition {
  lang: string;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const loadRecents = (): string[] => lsJson<unknown[]>(RECENTS_KEY, []).map(String).slice(0, 8);
function saveRecent(q: string): string[] {
  const next = [q, ...loadRecents().filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, 8);
  lsSetJson(RECENTS_KEY, next);
  return next;
}

export function SearchScreen({ q: initial }: { q: string }): JSX.Element {
  const [q, setQ] = useState(initial ?? '');
  useEffect(() => { if (typeof initial === 'string') setQ(initial); }, [initial]);
  const [titles, setTitles] = useState<CatalogTitle[]>([]);
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [sites, setSites] = useState<SiteItem[]>([]);
  const [matchedLangs, setMatchedLangs] = useState<Array<{ name: string; count: number }>>([]);
  const [continueMatches, setContinueMatches] = useState<ContinueEntry[]>([]);
  const [seriesMatches, setSeriesMatches] = useState<Array<{ platform: 'filmseries' | 'kidseries'; brand: Brand }>>([]);
  const [cloudPool, setCloudPool] = useState<DebridCloudItem[]>([]);
  const [localPool, setLocalPool] = useState<LocalMediaItem[]>([]);
  const [playingCloudId, setPlayingCloudId] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<TabKey>('all');
  const [reveal, setReveal] = useState<Record<string, number>>({ movies: 24, series: 24, channels: 24, sites: 24 });
  const moviesEndRef = useRef<HTMLDivElement | null>(null);
  const seriesEndRef = useRef<HTMLDivElement | null>(null);
  const channelsEndRef = useRef<HTMLDivElement | null>(null);
  const sitesEndRef = useRef<HTMLDivElement | null>(null);
  // Raw-cursor paging for title search results (server slices the combined list at skip).
  const [moreTitles, setMoreTitles] = useState<{ active: boolean; busy: boolean; done: boolean }>({ active: false, busy: false, done: false });
  const titlesQRef = useRef('');
  useEffect(() => { titlesQRef.current = ''; setMoreTitles({ active: false, busy: false, done: false }); }, [initial]);
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const reqIdRef = useRef(0);
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);

  const allSourcesRef = useRef<SiteSource[]>([]);
  const siteDirRef = useRef<{ rows: Record<string, SiteItem[]>; languages?: Record<string, SiteItem[]> }>({ rows: {}, languages: {} });
  const contListRef = useRef<ContinueEntry[]>([]);
  const filmSeriesRef = useRef<Array<{ platform: 'filmseries' | 'kidseries'; brand: Brand }>>([]);
  const [staticTick, setStaticTick] = useState(0);

  useEffect(() => {
    let alive = true;
    void api.debridCloud().then((list) => { if (alive) setCloudPool(list); }).catch(() => undefined);
    void api.local.items().then((res) => { if (alive) setLocalPool(res.items ?? []); }).catch(() => undefined);
    // Sources, site index and continue-watching list do not change per keystroke: load once.
    void Promise.all([
      api.sources.list().catch(() => [] as SiteSource[]),
      api.typedSources.sites().catch(() => ({ rows: {} as Record<string, SiteItem[]>, languages: {} as Record<string, SiteItem[]> })) as Promise<{ rows: Record<string, SiteItem[]>; languages?: Record<string, SiteItem[]> }>,
      api.continueWatching.list().catch(() => [] as ContinueEntry[])
    ]).then(([src, dir, cont]) => {
      if (!alive) return;
      allSourcesRef.current = src;
      siteDirRef.current = dir;
      contListRef.current = cont;
      setStaticTick((n) => n + 1);
    });
    void Promise.all([
      api.catalog.brands('filmseries').catch(() => [] as Brand[]),
      api.catalog.brands('kidseries').catch(() => [] as Brand[])
    ]).then(([films, kids]) => {
      if (!alive) return;
      filmSeriesRef.current = [
        ...films.map((brand) => ({ platform: 'filmseries' as const, brand })),
        ...kids.map((brand) => ({ platform: 'kidseries' as const, brand }))
      ];
      setStaticTick((n) => n + 1);
    });
    return () => { alive = false; };
  }, []);

  const filterStatic = useCallback((term: string): void => {
    const needle = term.toLowerCase();
    const allSources = allSourcesRef.current;
    const siteDir = siteDirRef.current;
    const contList = contListRef.current;
    const byHost = new Map<string, SiteItem>();
    const consider = (item: SiteItem & { index?: boolean }): void => {
      if (item.index || !item.url) return;
      if (!`${item.name} ${item.url} ${(item.tags ?? []).join(' ')}`.toLowerCase().includes(needle)) return;
      const key = hostOfSite(item.url) || item.url.toLowerCase();
      const prev = byHost.get(key);
      byHost.set(key, prev ? {
        ...prev, ...item,
        tags: item.tags?.length ? item.tags : prev.tags,
        mirrors: item.mirrors?.length ? item.mirrors : prev.mirrors,
        pick: item.pick ?? prev.pick
      } : item);
    };
    for (const s of allSources) {
      const kind = (s as { type?: string }).type;
      if (s.enabled !== false && kind !== 'playlist' && kind !== 'events') consider({ name: s.name, url: s.url });
    }
    for (const list of [...Object.values(siteDir.rows ?? {}), ...Object.values(siteDir.languages ?? {})]) {
      for (const s of list ?? []) consider(s);
    }
    setSites([...byHost.values()]);
    setMatchedLangs(
      Object.entries(siteDir.languages ?? {})
        .filter(([name, list]) => name.toLowerCase().includes(needle) && list.length > 0)
        .map(([name, list]) => ({ name, count: list.length }))
    );
    setContinueMatches(contList.filter((c) => c.name.toLowerCase().includes(needle)));
    setSeriesMatches(
      filmSeriesRef.current.filter(({ brand }) =>
        brand.name.toLowerCase().includes(needle) ||
        (brand.titles ?? []).some((t) => t.name.toLowerCase().includes(needle))
      )
    );
  }, []);

  const run = useCallback((text: string): void => {
    const term = text.trim();
    const myReq = ++reqIdRef.current;
    setReveal({ movies: 24, series: 24, channels: 24, sites: 24 });
    if (term.length < 2) {
      setTitles([]);
      setChannels([]);
      setSites([]);
      setMatchedLangs([]);
      setContinueMatches([]);
      setSeriesMatches([]);
      setBusy(false);
      return;
    }
    const cachedTitles = peekCache<CatalogTitle[]>(`/api/catalog/search?q=${encodeURIComponent(term)}`, true);
    if (cachedTitles) setTitles(cachedTitles);
    setBusy(!cachedTitles);
    setMoreTitles({ active: true, busy: false, done: false });
    titlesQRef.current = term;
    let pending = 2;
    const done = (): void => { if (--pending <= 0 && myReq === reqIdRef.current) setBusy(false); };
    filterStatic(term);

    void api.iptv.channels('', { q: term })
      .then((r) => { if (myReq === reqIdRef.current) setChannels(r.channels); })
      .catch(() => { if (myReq === reqIdRef.current) setChannels([]); })
      .finally(done);

    void api.catalog.search(term)
      .then((found) => {
        if (myReq !== reqIdRef.current) return;
        setTitles(found);
        setMoreTitles({ active: true, busy: false, done: found.length < 24 });
      })
      .catch(() => { if (myReq === reqIdRef.current) setTitles([]); })
      .finally(done);
  }, [filterStatic]);

  // Fetch the next raw page of title results (skip = raw offset into the server's merged list).
  const loadMoreTitles = useCallback((): void => {
    const term = titlesQRef.current;
    if (!term || moreTitles.busy || moreTitles.done) return;
    const myReq = reqIdRef.current;
    setMoreTitles((m) => ({ ...m, busy: true }));
    api.catalog.search(term, titles.length)
      .then((more) => {
        if (myReq !== reqIdRef.current) return;
        setTitles((prev) => {
          const seen = new Set(prev.map((x) => `${x.type}:${x.id}`));
          const added = (more ?? []).filter((x) => !seen.has(`${x.type}:${x.id}`));
          return [...prev, ...added];
        });
        setMoreTitles({ active: true, busy: false, done: (more ?? []).length === 0 });
      })
      .catch(() => { if (myReq === reqIdRef.current) setMoreTitles((m) => ({ ...m, busy: false })); });
  }, [titles.length, moreTitles.busy, moreTitles.done]);

  useEffect(() => {
    const timer = window.setTimeout(() => run(q), 90);
    return () => window.clearTimeout(timer);
  }, [q, run]);

  // Re-filter the cached sources/continue lists once the static data arrives.
  const qRef = useRef(q);
  qRef.current = q;
  useEffect(() => {
    const term = qRef.current.trim();
    if (term.length >= 2) filterStatic(term);
  }, [staticTick, filterStatic]);

  const commit = (text: string): void => {
    const term = text.trim();
    if (!term) return;
    setRecents(saveRecent(term));
    setQ(term);
    navigate(`/search/${encodeURIComponent(term)}`);
  };

  const voice = (): void => {
    if (SEARCH_TV_CLASSIC) return;
    const w = window as unknown as { webkitSpeechRecognition?: new () => VoiceRecognition; SpeechRecognition?: new () => VoiceRecognition };
    const Ctor = w.webkitSpeechRecognition ?? w.SpeechRecognition;
    if (!Ctor) { toast(tt('No voice input on this device'), 'info'); return; }
    try {
      const rec = new Ctor();
      rec.lang = navigator.language || 'en-US';
      rec.interimResults = false;
      rec.onresult = (ev) => { const said = ev.results?.[0]?.[0]?.transcript ?? ''; if (said) commit(said); };
      rec.onerror = () => toast(tt('Voice input failed, try again'), 'error');
      rec.start();
      toast(tt('Listening…'), 'info');
    } catch {
      toast(tt('No voice input on this device'), 'info');
    }
  };

  const playChannel = async (c: IptvChannel): Promise<void> => {
    try {
      let url = c.url;
      if (url.startsWith('ffmpeg ') || c.playlistId) {
        const pl = (await api.iptv.playlists().catch(() => [])).find((p) => p.id === c.playlistId);
        if (pl?.kind === 'stalker' || url.startsWith('ffmpeg ')) url = (await api.iptv.stalkerLink(c.playlistId, c.id)).url;
      }
      void api.iptv.recordHistory({ channelId: c.id, playlistId: c.playlistId, name: c.name, logo: c.logo, group: c.group }).catch(() => undefined);
      openPlayer(channelToPlayerReq(c, { url, list: channels, maxList: 100 }));
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const playCloudItem = async (item: DebridCloudItem): Promise<void> => {
    if (playingCloudId) return;
    setPlayingCloudId(item.id);
    try {
      let url = typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '';
      let streamType = item.streamType || localMediaStreamType(item.name || '');
      let finalName = item.name;
      if (!url || !/^https?:\/\//i.test(url)) {
        const link = typeof item.link === 'string' ? item.link.trim() : '';
        if (!link) { toast('No stream link available for this cloud item', 'error'); return; }
        const unlocked = await api.debridUnrestrict(item.provider, link);
        url = unlocked.url;
        if (unlocked.filename) finalName = unlocked.filename;
        streamType = unlocked.streamType || localMediaStreamType(finalName) || detectStreamType(url);
      } else if (streamType === 'unknown') {
        streamType = detectStreamType(url);
      }
      const prov = DEBRID_PROVIDERS.find((p) => p.id === item.provider)?.name ?? item.provider;
      const displayTitle = finalName.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || finalName;
      openPlayer({ url, title: displayTitle, name: displayTitle, site: prov, type: streamType });
    } catch (err) {
      toast((err as Error).message || 'Could not start Debrid stream', 'error');
    } finally {
      setPlayingCloudId('');
    }
  };

  const playLocalItem = (it: LocalMediaItem): void => {
    const base = serverBase();
    const streamUrl = /^https?:\/\//i.test(it.streamUrl) || it.streamUrl.startsWith('blob:')
      ? it.streamUrl
      : (base ? `${base}${it.streamUrl.startsWith('/') ? '' : '/'}${it.streamUrl}` : it.streamUrl);
    openPlayer({
      url: streamUrl,
      title: it.title || it.name,
      name: it.title || it.name,
      site: 'Local Media',
      type: localMediaStreamType(it.ext || it.name),
      season: it.season,
      episode: it.episode
    });
  };

  const movies = useMemo(() => titles.filter((item) => item.type === 'movie'), [titles]);
  const series = useMemo(() => titles.filter((item) => item.type !== 'movie'), [titles]);
  const cloudMatches = useMemo(() => (q.trim().length >= 2 ? matchLibraryQuery(cloudPool, q, (it) => `${it.name} ${it.provider}`, 16) : []), [cloudPool, q]);
  const localMatches = useMemo(() => (q.trim().length >= 2 ? matchLibraryQuery(localPool, q, (it) => `${it.title || ''} ${it.name}`, 16) : []), [localPool, q]);
  const hasResults = movies.length > 0 || series.length > 0 || seriesMatches.length > 0 || cloudMatches.length > 0 || localMatches.length > 0 || channels.length > 0 || sites.length > 0;

  useEffect(() => {
    if ((tab === 'cloud' && cloudMatches.length === 0) || (tab === 'local' && localMatches.length === 0)) {
      setTab('all');
    }
  }, [tab, cloudMatches.length, localMatches.length]);
  const nothing = !busy && q.trim().length >= 2 && !hasResults && !matchedLangs.length && !continueMatches.length;

  // Title lists page from the server by raw cursor (skip = raw count fetched).
  // Each list gets its own sentinel so tab=all movie hits never block series.
  const titlesPagingActive = tab === 'all' || tab === 'movies' || tab === 'series';
  useInfiniteSentinel(
    moviesEndRef,
    titlesPagingActive && (tab !== 'series') && !moreTitles.busy && !moreTitles.done && titles.length > 0,
    loadMoreTitles,
    '400px',
    `${tab}|${titles.length}|${moreTitles.busy}|${moreTitles.done}`
  );
  useInfiniteSentinel(
    seriesEndRef,
    titlesPagingActive && (tab !== 'movies') && !moreTitles.busy && !moreTitles.done && titles.length > 0,
    loadMoreTitles,
    '400px',
    `${tab}|${titles.length}|${moreTitles.busy}|${moreTitles.done}`
  );
  useInfiniteSentinel(
    channelsEndRef,
    (tab === 'all' || tab === 'channels') && (reveal.channels ?? 24) < channels.length,
    () => setReveal((prev) => ({ ...prev, channels: Math.min(channels.length, (prev.channels ?? 24) + 24) })),
    '400px',
    `${tab}|${channels.length}|${reveal.channels}`
  );
  useInfiniteSentinel(
    sitesEndRef,
    (tab === 'all' || tab === 'sites') && (reveal.sites ?? 24) < sites.length,
    () => setReveal((prev) => ({ ...prev, sites: Math.min(sites.length, (prev.sites ?? 24) + 24) })),
    '400px',
    `${tab}|${sites.length}|${reveal.sites}`
  );

  return (
    <div className="screen">
      <BackHeader title={t('common.search')} />
      <div className="toolbar search-pill-row">
        <span className="search-box">
          <IconSearch size={19} />
          <input
            data-nav="native"
            autoFocus
            placeholder={t('search.placeholder')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); commit(q); } }}
          />
          {q && <button data-nav className="search-clear" onClick={() => setQ('')} title="Clear">✕</button>}
        </span>
        <button data-nav className="primary" onClick={() => commit(q)}>{t('common.search')}</button>
        {!SEARCH_TV_CLASSIC && (
          <button data-nav className="search-mic" onClick={voice} title="Voice search" aria-label="Voice search">
            <IconMic size={20} />
          </button>
        )}
      </div>

      {q.trim().length < 2 && (
        <>
          {recents.length > 0 && (
            <>
              <div className="row-title"><h2>{t('search.recent')}</h2></div>
              <div className="toolbar">
                {recents.map((r) => <button key={r} data-nav className="chipbtn" onClick={() => commit(r)}>{r}</button>)}
                <button data-nav className="chipbtn" onClick={() => { lsSet(RECENTS_KEY, null); setRecents([]); }}>Clear</button>
              </div>
            </>
          )}
          <div className="row-title"><h2>Popular searches</h2></div>
          <div className="toolbar">
            {POPULAR_TERMS.map((s) => <button key={s} data-nav className="chipbtn" onClick={() => commit(s)}>{s}</button>)}
          </div>
        </>
      )}

      {q.trim().length >= 2 && hasResults && (
        <div className="search-tabs">
          <ChipBar<TabKey>
            style={{ margin: 0 }}
            active={tab}
            onSelect={setTab}
            items={[
              ['all', `All (${titles.length + seriesMatches.length + cloudMatches.length + localMatches.length + channels.length + sites.length})`],
              ['movies', `Movies (${movies.length})`],
              ['series', `Series (${series.length})`],
              ...(cloudMatches.length > 0 ? [['cloud', `Debrid (${cloudMatches.length})`] as [TabKey, string]] : []),
              ...(localMatches.length > 0 ? [['local', `Local (${localMatches.length})`] as [TabKey, string]] : []),
              ['channels', `Channels (${channels.length})`],
              ['sites', `Sites (${sites.length})`]
            ]}
          />
        </div>
      )}

      {busy && !titles.length && (
        <>
          <div className="muted" style={{ marginTop: 10 }}>Searching…</div>
          <div className="poster-grid" style={{ marginTop: 14 }}>
            {Array.from({ length: 8 }, (_, i) => <div key={i} className="skel skel-poster" style={{ width: '100%' }} />)}
          </div>
        </>
      )}
      {nothing && <div className="muted">Nothing found for “{q}”.</div>}

      {tab === 'all' && continueMatches.length > 0 && (
        <>
          <div className="row-title"><h2>You watched</h2><span className="muted">{continueMatches.length}</span></div>
          <div className="row">
            {continueMatches.map((c) => {
              const pct = c.duration > 0 ? Math.min(100, (c.position / c.duration) * 100) : 0;
              const ep = c.type === 'series' ? episodeLabel(c.season, c.episode) : 'Movie';
              return (
                <button key={c.key} className="resume-card" data-nav onClick={() => navigate(`/title/${c.type}/${c.id}`)}>
                  <div className="rt">{c.name}</div>
                  <div className="rm">{ep}{c.done ? ' · Finished' : ''}</div>
                  <div className="progress"><div style={{ width: `${c.done ? 100 : pct}%` }} /></div>
                  <div style={{ height: 14 }} />
                </button>
              );
            })}
          </div>
        </>
      )}

      {tab === 'all' && seriesMatches.length > 0 && (
        <>
          <div className="row-title"><h2>Film series</h2><span className="muted">{seriesMatches.length}</span></div>
          <div className="row">
            {seriesMatches.map(({ platform, brand }) => (
              <button
                key={`${platform}:${brand.id}`}
                type="button"
                className="brand-hub-card film-series-card"
                style={{ minWidth: 196, width: 196, height: 86 }}
                data-nav
                title={brand.name}
                onClick={() => navigate(`/brand/${platform}/${encodeURIComponent(brand.id)}`)}
              >
                {brand.image && <img src={brand.image} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                <span className="film-series-name">{brand.name}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {([
        ['movies', 'Movies', movies],
        ['series', 'Series', series]
      ] as const).map(([key, heading, list]) =>
        (tab === 'all' || tab === key) && list.length > 0 ? (
          <div key={key}>
            <div className="row-title"><h2>{heading}</h2><span className="muted">{list.length}</span></div>
            <div className="poster-grid">
              {list.map((item) => <PosterCard key={item.id + item.type} t={item} />)}
            </div>
            {moreTitles.busy && <div className="loadmore"><span className="muted small">Loading more…</span></div>}
            {!moreTitles.done && !moreTitles.busy && (
              <div className="loadmore" ref={key === 'series' ? seriesEndRef : moviesEndRef}>
                <button data-nav className="chipbtn" onClick={loadMoreTitles}>Load more</button>
              </div>
            )}
          </div>
        ) : null
      )}

      {(tab === 'all' || tab === 'cloud') && cloudMatches.length > 0 && (
        <>
          <div className="row-title"><h2>Debrid Cloud</h2><span className="muted">{cloudMatches.length}</span></div>
          <div className="row">
            {cloudMatches.map((item) => {
              const m = item.meta || parseStreamMetaTags(item.name);
              const provName = DEBRID_PROVIDERS.find((p) => p.id === item.provider)?.name ?? item.provider;
              const displayTitle = item.name.replace(/\.(?:mkv|mp4|m4v|webm|ts|m2ts|avi|mov|m3u8|mpd)$/i, '').replace(/[._]+/g, ' ').trim() || item.name;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-nav
                  className="debrid-card"
                  disabled={Boolean(playingCloudId)}
                  style={{ minWidth: 240, maxWidth: 280, flexShrink: 0 }}
                  onClick={() => void playCloudItem(item)}
                >
                  <div>
                    <div className="debrid-card-head">
                      <span className="debrid-badge">{provName}</span>
                      <span className="stag stag-cached">{playingCloudId === item.id ? 'Starting…' : '▶ Play'}</span>
                    </div>
                    <div className="debrid-card-title">{displayTitle}</div>
                  </div>
                  {(m.hdr || m.codec || m.sizeLabel) && (
                    <span className="stream-tags" style={{ marginTop: 8 }}>
                      {m.hdr && <span className="stag stag-hdr">{m.hdr}</span>}
                      {m.codec && <span className="stag">{m.codec}</span>}
                      {m.sizeLabel && <span className="stag stag-size">{m.sizeLabel}</span>}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}

      {(tab === 'all' || tab === 'local') && localMatches.length > 0 && (
        <>
          <div className="row-title"><h2>Local Media</h2><span className="muted">{localMatches.length}</span></div>
          <div className="row">
            {localMatches.map((it) => (
              <button key={it.id} type="button" className="resume-card" data-nav onClick={() => playLocalItem(it)}>
                <div className="rt">{it.title || it.name}</div>
                <div className="rm">{[(it.ext || '').replace(/^\./, '').toUpperCase(), it.year ? String(it.year) : ''].filter(Boolean).join(' · ') || 'Local file'}</div>
              </button>
            ))}
          </div>
        </>
      )}

      {(tab === 'all' || tab === 'channels') && channels.length > 0 && (
        <>
          <div className="row-title"><h2>{t('search.channels')}</h2><span className="muted">{channels.length}</span></div>
          <div className="grid tight">
            {channels.slice(0, reveal.channels ?? 24).map((c) => (
              <button key={c.id} className="card channel" data-nav onClick={() => void playChannel(c)}>
                {c.logo && <img src={c.logo} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.display = 'none')} />}
                <div className="card-title">{c.name}</div>
                <div className="muted small">{[c.group, c.language].filter(Boolean).join(' · ')}</div>
              </button>
            ))}
          </div>
          {(reveal.channels ?? 24) < channels.length && (
            <div className="loadmore" ref={channelsEndRef}>
              <button data-nav className="chipbtn" onClick={() => setReveal((prev) => ({ ...prev, channels: (prev.channels ?? 24) + 24 }))}>
                Show more ({(channels.length - (reveal.channels ?? 24))} left)
              </button>
            </div>
          )}
        </>
      )}

      {(tab === 'all' || tab === 'sites') && sites.length > 0 && (
        <>
          <div className="row-title"><h2>{t('search.sites')}</h2><span className="muted">{sites.length}</span></div>
          <div className="row">
            {sites.slice(0, reveal.sites ?? 24).map((s) => (
              <SiteCard
                key={s.url}
                s={s}
                onOpen={() => openSite(s.url, s.name, { desktop })}
                onOpenMirror={(mUrl, mName) => openSite(mUrl, mName, { desktop })}
              />
            ))}
          </div>
          {(reveal.sites ?? 24) < sites.length && (
            <div className="loadmore" ref={sitesEndRef}>
              <button data-nav className="chipbtn" onClick={() => setReveal((prev) => ({ ...prev, sites: (prev.sites ?? 24) + 24 }))}>
                Show more ({(sites.length - (reveal.sites ?? 24))} left)
              </button>
            </div>
          )}
        </>
      )}

      {tab === 'all' && matchedLangs.length > 0 && (
        <>
          <div className="row-title"><h2>Languages</h2><span className="muted">{matchedLangs.length}</span></div>
          <div className="row">
            {matchedLangs.map((l) => (
              <LanguageCard key={l.name} name={l.name} count={l.count} onClick={() => navigate(`/sites?lang=${encodeURIComponent(l.name)}`)} />
            ))}
          </div>
        </>
      )}

      <p className="muted small">Try: anime, sports, live tv, a language, or a site's name.</p>
    </div>
  );
}
