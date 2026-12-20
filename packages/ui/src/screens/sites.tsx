import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, isDesktop, desktopBridge, peekCache, type DesktopBridge } from '../api';
import { openPlayer, toast, ui, useStoreSelector, navigate, openMenu, useRoute } from '../store';
import { t, tt } from '../i18n';
import { useLongPress } from '../menu';
import { SiteCard, LanguageCard, groupSites, hostOfSite, type SiteItem } from '../components/SiteCard';
import { AddIndexCard, IS_BYO_SOURCES, activateDefaultIndex, openSite } from './shared';
import { pickHighestResStream, sortStreamsByResDesc } from '../ux-helpers';
import type { SiteSource, StreamCandidate, ExtractionResult, FavoriteEntry } from '@easyplay/core';

const SITE_CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ['movies', 'Movies'],
  ['tv', 'TV'],
  ['sports', 'Sports'],
  ['anime', 'Anime'],
  ['live', 'Live TV'],
  ['more', 'More'],
  ['languages', 'Languages']
];
const FEED_KINDS = new Set(['sites', 'deeplinks', 'events', 'playlist']);

function parseSiteQuery(route: string): { cat: string; lang: string } {
  const p = new URLSearchParams(route.includes('?') ? route.slice(route.indexOf('?') + 1) : '');
  const lang = p.get('lang') ?? '';
  return { cat: lang ? 'languages' : (p.get('cat') ?? 'movies'), lang };
}

function siteMatches(s: SiteItem, needle: string): boolean {
  return !needle || s.name.toLowerCase().includes(needle) || s.url.toLowerCase().includes(needle)
    || (s.group ?? '').toLowerCase().includes(needle) || (s.tags ?? []).some((tag) => tag.toLowerCase().includes(needle));
}

function SiteSourceCard({
  s, busy, query, onQueryChange, onBrowse, onExtract, onReload
}: {
  s: SiteSource; busy: boolean; query: string; onQueryChange: (q: string) => void;
  onBrowse: () => void; onExtract: () => void; onReload: () => void;
}): JSX.Element {
  const addFav = (): void => {
    void api.favorites.add({ url: s.url, title: s.name, kind: 'source' })
      .then(() => toast(tt('Added to favorites'), 'ok'))
      .catch((err) => toast((err as Error).message, 'error'));
  };
  const removeSrc = (): void => { void api.sources.remove(s.id).then(onReload); };
  const showMenu = (at: { x: number; y: number }): void => openMenu([
    { label: 'Add to favorites', onSelect: addFav },
    { label: 'Open in the site browser', onSelect: onBrowse },
    { label: 'Remove this source', danger: true, onSelect: removeSrc }
  ], at);
  const long = useLongPress(showMenu);
  return (
    <div className="card source-card" {...long}>
      <div className="card-title">{s.name}</div>
      <div className="muted small">{s.url}</div>
      <div className="card-actions">
        <button data-nav onClick={onBrowse}>🌐 Site browser</button>
        <button data-nav onClick={onExtract} disabled={busy}>{busy ? '…' : '⚡ Extract'}</button>
        <button data-nav title="More" onClick={(e) => { e.stopPropagation(); showMenu({ x: e.clientX, y: e.clientY }); }}>⋯</button>
        <button data-nav onClick={addFav}>★</button>
        <button data-nav onClick={removeSrc}>✕</button>
      </div>
      <div className="card-search">
        <input
          data-nav="native"
          placeholder={`${tt('Search on')} ${s.name}…`}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); onExtract(); } }}
        />
        <button data-nav onClick={onExtract}>{t('common.search')}</button>
      </div>
    </div>
  );
}

export function Sites(): JSX.Element {
  const siteServers = useStoreSelector(ui, (s) => s.siteServers);
  const route = useRoute();
  const initial = useMemo(() => parseSiteQuery(route), [route]);
  const initSites = peekCache<{ rows?: Record<string, SiteItem[]>; languages?: Record<string, SiteItem[]> }>('/api/sources/sites', true);
  const [sources, setSources] = useState<SiteSource[]>([]);
  const [favorites, setFavorites] = useState<FavoriteEntry[]>(() => peekCache<FavoriteEntry[]>('/api/favorites', true) ?? []);
  const [siteRows, setSiteRows] = useState<Record<string, SiteItem[]>>(() => (initSites?.rows ?? {}));
  const [siteLangs, setSiteLangs] = useState<Record<string, SiteItem[]>>(() => (initSites?.languages ?? {}));
  const [filter, setFilter] = useState('');
  const [category, setCategory] = useState(initial.cat);
  const [selectedLang, setSelectedLang] = useState(initial.lang);
  const [selectedGroup, setSelectedGroup] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addingIndex, setAddingIndex] = useState(false);
  const [results, setResults] = useState<{ source: string; result: ExtractionResult } | null>(null);
  const [captured, setCaptured] = useState<Array<{ url: string; type: string; label?: string; headers?: Record<string, string> }>>([]);
  const [addForm, setAddForm] = useState({ name: '', url: '', category: 'movies' });
  const [searchQuery, setSearchQuery] = useState<Record<string, string>>({});
  const desktop: DesktopBridge | null = useMemo(() => (isDesktop() ? desktopBridge() : null), []);

  useEffect(() => {
    const parsed = parseSiteQuery(route);
    setCategory(parsed.cat);
    setSelectedLang(parsed.lang);
    setSelectedGroup('');
  }, [route]);

  const reload = useCallback((): void => {
    void api.sources.list().then(setSources).catch((err) => toast((err as Error).message, 'error'));
    void api.typedSources.sites()
      .then((d) => { setSiteRows((d.rows ?? {}) as Record<string, SiteItem[]>); setSiteLangs((d.languages ?? {}) as Record<string, SiteItem[]>); })
      .catch(() => { setSiteRows({}); setSiteLangs({}); });
    void api.favorites.list().then(setFavorites).catch(() => undefined);
  }, []);

  useEffect(() => {
    reload();
    if (!desktop) return;
    let lastUrl = '';
    desktop.onCapturedStreams((streams) => {
      const sorted = sortStreamsByResDesc(streams);
      setCaptured(sorted);
      const first = pickHighestResStream(sorted);
      if (first && first.url !== lastUrl) {
        lastUrl = first.url;
        if (ui.get().pendingSiteSwitch) {
          ui.set({ pendingSiteSwitch: false });
          openPlayer({ url: first.url, title: 'Site browser stream', type: first.type as StreamCandidate['type'], headers: first.headers, site: 'site-browser' });
        }
      }
    });
    return () => desktop.clearCaptured();
  }, [desktop, reload]);

  const favByUrl = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of favorites) {
      map.set(f.url, f.key);
      const h = hostOfSite(f.url);
      if (h) map.set(`host:${h}`, f.key);
    }
    return map;
  }, [favorites]);

  const needle = filter.trim().toLowerCase();
  const categorySites = useMemo(() => (category === 'languages' ? [] : (siteRows[category] ?? []).filter((s) => siteMatches(s, needle))), [siteRows, category, needle]);
  const groupedCategory = useMemo(() => groupSites(categorySites, false), [categorySites]);
  const visibleGroups = useMemo(() => (selectedGroup ? groupedCategory.filter((g) => g.title === selectedGroup) : groupedCategory), [groupedCategory, selectedGroup]);
  const sortedLanguages = useMemo(
    () => Object.entries(siteLangs)
      .map(([name, list]) => ({ name, items: list ?? [] }))
      .filter((l) => l.items.length > 0 && (!needle || l.name.toLowerCase().includes(needle) || l.items.some((s) => siteMatches(s, needle))))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [siteLangs, needle]
  );
  const selectedLangGroups = useMemo(
    () => (selectedLang ? groupSites((siteLangs[selectedLang] ?? []).filter((s) => siteMatches(s, needle)), true) : []),
    [siteLangs, selectedLang, needle]
  );
  const totalDirectoryCount = useMemo(
    () => [...Object.values(siteRows), ...Object.values(siteLangs)].reduce((sum, list) => sum + (list?.length ?? 0), 0),
    [siteRows, siteLangs]
  );
  const { customSites, connectedFeeds } = useMemo(() => {
    const custom: SiteSource[] = [];
    const feeds: SiteSource[] = [];
    for (const s of sources) {
      const kind = (s as unknown as { type?: string }).type ?? '';
      if (FEED_KINDS.has(kind)) feeds.push(s);
      else if (!needle || s.name.toLowerCase().includes(needle) || s.url.toLowerCase().includes(needle)) custom.push(s);
    }
    return { customSites: custom, connectedFeeds: feeds };
  }, [sources, needle]);

  const extract = async (source: SiteSource): Promise<void> => {
    setBusyId(source.id);
    setResults(null);
    try {
      const target = searchQuery[source.id] ? (await api.sources.searchUrl(source.id, searchQuery[source.id])).url : source.url;
      const result = await api.extract(target);
      const sortedResult = { ...result, streams: sortStreamsByResDesc(result.streams) };
      setResults({ source: source.name, result: sortedResult });
      if (!result.ok && result.needsBrowser) toast(tt('No stream found by fetch — opening in Site browser works best'), 'info');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const addSource = async (): Promise<void> => {
    if (!addForm.name || !addForm.url) { toast(tt('Name and URL are required'), 'error'); return; }
    try {
      await api.sources.add(addForm);
      setAddForm({ name: '', url: '', category: 'movies' });
      reload();
      toast(tt('Source added'), 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const browseSite = (url: string, title = ''): void => openSite(url, title, { manual: true, scanServers: true, desktop, toastMsg: '' });
  const renderGroup = (g: { title: string; items: SiteItem[] }): JSX.Element => (
    <div key={g.title}>
      <div className="site-group-head">
        <h3>{g.title === 'Picks' ? '★ Picks' : g.title}</h3>
        <span className="muted small">{g.items.length}</span>
      </div>
      <div className="site-grid">
        {g.items.map((s) => {
          const fk = favByUrl.get(s.url) ?? favByUrl.get(`host:${hostOfSite(s.url)}`);
          return (
            <SiteCard
              key={s.url + (s.group ?? '')}
              s={s}
              favorited={Boolean(fk)}
              favKey={fk}
              onFavoriteChange={reload}
              onOpen={() => browseSite(s.url, s.name)}
              onOpenMirror={(mUrl, mName) => browseSite(mUrl, mName)}
            />
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="screen">
      <h1>Sources</h1>
      <p className="muted">Sites you trust, organized by Picks, category groups, and languages.</p>

      <div className="toolbar">
        <input data-nav="native" placeholder={tt('Filter sources…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        {SITE_CATEGORIES.map(([key, label]) => (
          <button
            key={key}
            data-nav
            className={category === key ? 'chipbtn on' : 'chipbtn'}
            onClick={() => { setCategory(key); setSelectedGroup(''); if (key !== 'languages') setSelectedLang(''); }}
          >
            {label}
          </button>
        ))}
        <div className="spacer" />
        {!IS_BYO_SOURCES && (
          <button
            className="primary"
            data-nav
            disabled={addingIndex}
            onClick={() => {
              setAddingIndex(true);
              void activateDefaultIndex(reload).catch((err) => toast((err as Error).message, 'error')).finally(() => setAddingIndex(false));
            }}
          >
            {addingIndex ? 'Adding…' : 'Add easyPLAY sources'}
          </button>
        )}
      </div>

      {totalDirectoryCount === 0 ? (
        <AddIndexCard
          text={import.meta.env.VITE_BYO_SOURCES === '1'
            ? 'No sources added yet — connect to your easyPLAY server or add your own sources in Settings.'
            : t('sites.hint')}
          onActivated={reload}
        />
      ) : category === 'languages' ? (
        selectedLang ? (
          <section>
            <div className="row-title" style={{ marginTop: 6 }}>
              <button className="back-btn" data-nav onClick={() => setSelectedLang('')}>← All languages</button>
              <h2>{selectedLang}</h2>
              <span className="muted small">{(siteLangs[selectedLang] ?? []).length}</span>
            </div>
            {selectedLangGroups.map(renderGroup)}
            {!selectedLangGroups.length && <div className="muted">No sites match that filter.</div>}
          </section>
        ) : (
          <section>
            <div className="row-title" style={{ marginTop: 6 }}><h2>Other languages</h2><span className="muted small">{sortedLanguages.length}</span></div>
            <div className="lang-grid">
              {sortedLanguages.map((l) => <LanguageCard key={l.name} name={l.name} count={l.items.length} onClick={() => setSelectedLang(l.name)} />)}
            </div>
            {!sortedLanguages.length && <div className="muted">No languages match that filter.</div>}
          </section>
        )
      ) : (
        <section>
          {groupedCategory.length > 1 && (
            <div className="chip-row">
              <span className="chip-label">Sections</span>
              <button data-nav className={selectedGroup === '' ? 'chipbtn on' : 'chipbtn'} onClick={() => setSelectedGroup('')}>All ({categorySites.length})</button>
              {groupedCategory.map((g) => (
                <button key={g.title} data-nav className={selectedGroup === g.title ? 'chipbtn on' : 'chipbtn'} onClick={() => setSelectedGroup(g.title)}>
                  {g.title === 'Picks' ? '★ Picks' : g.title} ({g.items.length})
                </button>
              ))}
            </div>
          )}
          {visibleGroups.map(renderGroup)}
          {!visibleGroups.length && <div className="muted">No sites match that filter.</div>}
        </section>
      )}

      {customSites.length > 0 && (
        <section>
          <div className="row-title"><h2>Your custom sites</h2><span className="muted small">{customSites.length}</span></div>
          <div className="grid">
            {customSites.map((s) => (
              <SiteSourceCard
                key={s.id}
                s={s}
                busy={busyId === s.id}
                query={searchQuery[s.id] ?? ''}
                onQueryChange={(q) => setSearchQuery((cur) => ({ ...cur, [s.id]: q }))}
                onBrowse={() => browseSite(s.url, s.name)}
                onExtract={() => void extract(s)}
                onReload={reload}
              />
            ))}
          </div>
        </section>
      )}

      {connectedFeeds.length > 0 && (
        <section>
          <div className="row-title">
            <h2>Connected feeds</h2>
            <button data-nav onClick={() => navigate('/settings')}>Manage in Settings → Sources</button>
          </div>
          <div className="chip-row">
            {connectedFeeds.map((s) => (
              <span key={s.id} className="chip">
                <span>{s.name} <span className="muted small">· {(s as unknown as { type?: string }).type}</span></span>
              </span>
            ))}
          </div>
        </section>
      )}

      <section className="add-source">
        <h2>Add custom site</h2>
        <div className="toolbar wrap">
          <input data-nav="native" placeholder={tt('Name')} value={addForm.name} onChange={(e) => setAddForm((f) => ({ ...f, name: e.target.value }))} />
          <input data-nav="native" placeholder="https://example.com" value={addForm.url} onChange={(e) => setAddForm((f) => ({ ...f, url: e.target.value }))} />
          <div className="toolbar wrap" role="radiogroup" aria-label="Site category" style={{ margin: 0 }}>
            {['movies', 'tv', 'anime', 'other'].map((c) => (
              <button
                key={c}
                type="button"
                data-nav
                role="radio"
                aria-checked={addForm.category === c}
                className={addForm.category === c ? 'chipbtn on' : 'chipbtn'}
                onClick={() => setAddForm((f) => ({ ...f, category: c }))}
              >
                {c}
              </button>
            ))}
          </div>
          <button type="button" className="primary" data-nav onClick={() => void addSource()}>Add site</button>
        </div>
      </section>

      {siteServers.length > 0 && (
        <section>
          <h2>In the site browser — servers / quality / audio</h2>
          <p className="muted small">Press one; the page switches and the new stream starts playing.</p>
          <div className="toolbar">
            {siteServers.map((s) => (
              <button
                key={s.k + s.label}
                data-nav
                className={s.on ? 'chipbtn on' : 'chipbtn'}
                onClick={() => { ui.set({ pendingSiteSwitch: true }); desktop!.chooseServer(s); toast(`Switching to ${s.label}…`, 'info'); }}
              >
                {s.kind === 's' ? '🗄' : s.kind === 'q' ? '⚙' : '🌍'} {s.label}
              </button>
            ))}
          </div>
        </section>
      )}

      {captured.length > 0 && (
        <section>
          <h2>Streams captured from the site browser ({captured.length})</h2>
          <div className="list">
            {captured.map((s, i) => (
              <button key={i} className="list-item" data-nav onClick={() => openPlayer({ url: s.url, title: s.label ?? `Captured ${i + 1}`, type: s.type as StreamCandidate['type'], headers: s.headers })}>
                ▶ {s.type.toUpperCase()} · {s.url.slice(0, 80)}
              </button>
            ))}
          </div>
        </section>
      )}

      {results && (
        <section>
          <h2>Results · {results.source}</h2>
          {results.result.needsBrowser && !results.result.streams.length && (
            <p className="muted">No stream found by direct fetch — this site builds its player in JavaScript. Open it in the Site browser instead.</p>
          )}
          <div className="list">
            {results.result.streams.map((s, i) => (
              <button key={i} className="list-item" data-nav onClick={() => openPlayer({ url: s.url, title: `${results.source} · stream ${i + 1}`, type: s.type, headers: s.headers })}>
                ▶ {(s.type ?? '?').toUpperCase()} · {s.quality ?? ''} {s.url.slice(0, 90)}
              </button>
            ))}
            {results.result.blockedCount ? <div className="muted small">{results.result.blockedCount} ad URLs blocked during extraction</div> : null}
          </div>
        </section>
      )}
    </div>
  );
}
