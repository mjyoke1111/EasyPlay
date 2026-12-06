import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, desktopBridge, isDesktop } from '../api';
import { toast, navigate, openPlayer } from '../store';
import { PosterCard } from './catalog-cards';
import { SiteCard, LanguageCard, hostOfSite, type SiteItem } from '../components/SiteCard';
import { BackHeader, ChipBar, channelToPlayerReq, lsJson, lsSet, lsSetJson, openSite } from './shared';
import { t, tt } from '../i18n';
import { IconSearch, IconMic } from '../icons';
import { episodeLabel, type CatalogTitle, type ContinueEntry, type IptvChannel, type SiteSource } from '@easyplay/core';

const RECENTS_KEY = 'easyplay.recentSearches';
const POPULAR_TERMS = ['Marvel', 'Anime', 'Action', 'Comedy', 'Sci-Fi', 'Sports', 'News'];
type TabKey = 'all' | 'movies' | 'series' | 'channels' | 'sites';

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
  const [titles, setTitles] = useState<CatalogTitle[]>([]);
  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [sites, setSites] = useState<SiteItem[]>([]);
  const [matchedLangs, setMatchedLangs] = useState<Array<{ name: string; count: number }>>([]);
  const [continueMatches, setContinueMatches] = useState<ContinueEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<TabKey>('all');
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const reqIdRef = useRef(0);
  const desktop = useMemo(() => (isDesktop() ? desktopBridge() : null), []);

  const run = useCallback((text: string): void => {
    const term = text.trim();
    const myReq = ++reqIdRef.current;
    if (term.length < 2) {
      setTitles([]);
      setChannels([]);
      setSites([]);
      setMatchedLangs([]);
      setContinueMatches([]);
      setBusy(false);
      return;
    }
    setBusy(true);
    let pending = 2;
    const done = (): void => { if (--pending <= 0 && myReq === reqIdRef.current) setBusy(false); };

    void Promise.all([
      api.iptv.channels('', { q: term }).then((r) => r.channels).catch(() => [] as IptvChannel[]),
      api.sources.list().catch(() => [] as SiteSource[]),
      api.typedSources.sites().catch(() => ({ rows: {} as Record<string, SiteItem[]>, languages: {} as Record<string, SiteItem[]> })),
      api.continueWatching.list().catch(() => [] as ContinueEntry[])
    ])
      .then(([foundChannels, allSources, siteDir, contList]) => {
        if (myReq !== reqIdRef.current) return;
        setChannels(foundChannels.slice(0, 24));
        const needle = term.toLowerCase();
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
        setSites([...byHost.values()].slice(0, 24));
        setMatchedLangs(
          Object.entries(siteDir.languages ?? {})
            .filter(([name, list]) => name.toLowerCase().includes(needle) && list.length > 0)
            .map(([name, list]) => ({ name, count: list.length }))
        );
        setContinueMatches(contList.filter((c) => c.name.toLowerCase().includes(needle)).slice(0, 12));
      })
      .catch((err) => { if (myReq === reqIdRef.current) toast((err as Error).message, 'error'); })
      .finally(done);

    void api.catalog.search(term)
      .then((found) => { if (myReq === reqIdRef.current) setTitles(found); })
      .catch(() => { if (myReq === reqIdRef.current) setTitles([]); })
      .finally(done);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => run(q), 180);
    return () => window.clearTimeout(timer);
  }, [q, run]);

  const commit = (text: string): void => {
    const term = text.trim();
    if (!term) return;
    setRecents(saveRecent(term));
    setQ(term);
    navigate(`/search/${encodeURIComponent(term)}`);
  };

  const voice = (): void => {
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

  const movies = useMemo(() => titles.filter((item) => item.type === 'movie'), [titles]);
  const series = useMemo(() => titles.filter((item) => item.type !== 'movie'), [titles]);
  const hasResults = movies.length > 0 || series.length > 0 || channels.length > 0 || sites.length > 0;
  const nothing = !busy && q.trim().length >= 2 && !hasResults && !matchedLangs.length && !continueMatches.length;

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
        <button data-nav className="search-mic" onClick={voice} title="Voice search" aria-label="Voice search">
          <IconMic size={20} />
        </button>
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
              ['all', `All (${titles.length + channels.length + sites.length})`],
              ['movies', `Movies (${movies.length})`],
              ['series', `Series (${series.length})`],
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

      {([
        ['movies', 'Movies', movies],
        ['series', 'Series', series]
      ] as const).map(([key, heading, list]) =>
        (tab === 'all' || tab === key) && list.length > 0 ? (
          <div key={key}>
            <div className="row-title"><h2>{heading}</h2><span className="muted">{list.length}</span></div>
            <div className="poster-grid">
              {list.slice(0, 24).map((item) => <PosterCard key={item.id + item.type} t={item} />)}
            </div>
          </div>
        ) : null
      )}

      {(tab === 'all' || tab === 'channels') && channels.length > 0 && (
        <>
          <div className="row-title"><h2>{t('search.channels')}</h2><span className="muted">{channels.length}</span></div>
          <div className="grid tight">
            {channels.map((c) => (
              <button key={c.id} className="card channel" data-nav onClick={() => void playChannel(c)}>
                {c.logo && <img src={c.logo} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.display = 'none')} />}
                <div className="card-title">{c.name}</div>
                <div className="muted small">{[c.group, c.language].filter(Boolean).join(' · ')}</div>
              </button>
            ))}
          </div>
        </>
      )}

      {(tab === 'all' || tab === 'sites') && sites.length > 0 && (
        <>
          <div className="row-title"><h2>{t('search.sites')}</h2><span className="muted">{sites.length}</span></div>
          <div className="row">
            {sites.map((s) => (
              <SiteCard
                key={s.url}
                s={s}
                onOpen={() => openSite(s.url, s.name, { desktop })}
                onOpenMirror={(mUrl, mName) => openSite(mUrl, mName, { desktop })}
              />
            ))}
          </div>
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
