import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { isKidSafeTitle, type Brand as BrandInfo, type CatalogTitle } from '@easyplay/core';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ChipBar, useInfiniteSentinel } from './shared';
import { BrandLogo, brandHubStyle } from '../brand-logos';

const KIDS_PLATFORMS = new Set(['kids', 'kidseries']);
/** Brand feeds are published in fixed 100-item windows (`brand-<kind>-N.json`). */
const BRAND_PAGE = 100;
const KIND_OPTS: ReadonlyArray<readonly ['all' | 'movie' | 'series', string]> = [
  ['all', 'All'],
  ['movie', 'Movies'],
  ['series', 'TV Shows']
];

export function Brand({ platform, id }: { platform: string; id: string }): JSX.Element {
  const [brandInfo, setBrandInfo] = useState<BrandInfo | null>(null);
  const [kind, setKind] = useState<'all' | 'movie' | 'series'>('all');
  const [group, setGroup] = useState('');
  // Raw (unfiltered) brand pages; kind/group/kids filters apply once at render.
  const [rawMovies, setRawMovies] = useState<CatalogTitle[]>([]);
  const [rawSeries, setRawSeries] = useState<CatalogTitle[]>([]);
  const [skipM, setSkipM] = useState(0);
  const [skipS, setSkipS] = useState(0);
  const [doneM, setDoneM] = useState(false);
  const [doneS, setDoneS] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const genRef = useRef(0);
  const moreRef = useRef(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const gen = ++genRef.current;
    setLoading(true);
    setLoadError(false);
    setMoreError(false);
    setBrandInfo(null);
    setRawMovies([]);
    setRawSeries([]);
    setSkipM(0);
    setSkipS(0);
    setDoneM(false);
    setDoneS(false);
    void Promise.all([
      api.catalog.brands(platform).catch(() => [] as BrandInfo[]),
      api.catalog.list('movie', `brand=${id}/movie`, 0),
      api.catalog.list('series', `brand=${id}/series`, 0)
    ])
      .then(([rows, mPage, sPage]) => {
        if (gen !== genRef.current) return;
        setBrandInfo(rows.find((b) => b.id === id) ?? null);
        setRawMovies(mPage);
        setRawSeries(sPage);
        setSkipM(mPage.length >= BRAND_PAGE ? BRAND_PAGE : 0);
        setSkipS(sPage.length >= BRAND_PAGE ? BRAND_PAGE : 0);
        setDoneM(mPage.length < BRAND_PAGE);
        setDoneS(sPage.length < BRAND_PAGE);
      })
      .catch(() => { if (gen === genRef.current) setLoadError(true); })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [platform, id, reload]);

  const kidsSafe = KIDS_PLATFORMS.has(platform);
  const baseTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    for (const t of [...rawMovies, ...rawSeries, ...(brandInfo?.titles ?? [])]) {
      if (!t.id || seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
    return out;
  }, [rawMovies, rawSeries, brandInfo]);

  const visible = useMemo(
    () => baseTitles.filter((t) =>
      (kind === 'all' || t.type === kind) &&
      (!group || (t.tags ?? []).includes(group)) &&
      (!kidsSafe || isKidSafeTitle(t))
    ),
    [baseTitles, kind, group, kidsSafe]
  );

  const canLoadMore = ((kind !== 'series' && !doneM) || (kind !== 'movie' && !doneS));

  const loadMore = useCallback((): void => {
    if (loading || moreRef.current || !canLoadMore) return;
    moreRef.current = true;
    setMoreError(false);
    const gen = genRef.current;
    setLoadingMore(true);
    const jobs: Array<Promise<void>> = [];
    const fetchKind = (
      k: 'movie' | 'series',
      skipVal: number,
      setList: React.Dispatch<React.SetStateAction<CatalogTitle[]>>,
      setSkipVal: React.Dispatch<React.SetStateAction<number>>,
      setDoneVal: React.Dispatch<React.SetStateAction<boolean>>
    ): void => {
      jobs.push(
        api.catalog.list(k, `brand=${id}/${k}`, skipVal)
          .then((more) => {
            if (gen !== genRef.current) return;
            if (!more.length || more.length < BRAND_PAGE) setDoneVal(true);
            if (more.length) {
              setList((prev) => {
                const seen = new Set(prev.map((p) => `${p.type}:${p.id}`));
                const out = [...prev];
                for (const x of more) {
                  const key = `${x.type}:${x.id}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  out.push(x);
                }
                return out;
              });
            }
            // The source window is fixed-size; advance by the raw page size even
            // when every entry is later filtered out of view.
            setSkipVal(skipVal + BRAND_PAGE);
          })
          .catch(() => { if (gen === genRef.current) setMoreError(true); })
      );
    };
    if (kind !== 'series' && !doneM) fetchKind('movie', skipM, setRawMovies, setSkipM, setDoneM);
    if (kind !== 'movie' && !doneS) fetchKind('series', skipS, setRawSeries, setSkipS, setDoneS);
    void Promise.all(jobs).finally(() => {
      if (gen === genRef.current) {
        moreRef.current = false;
        setLoadingMore(false);
      }
    });
  }, [loading, canLoadMore, kind, doneM, doneS, skipM, skipS, id]);

  useInfiniteSentinel(sentinelRef, canLoadMore && !moreError, loadMore);

  const groups = brandInfo?.groups ?? [];
  return (
    <div className="screen">
      <div className="toolbar">
        <button data-nav className="chipbtn" onClick={() => navigate(`/platform/${platform}`)}>‹ {platform}</button>
        <span className="brand-header-pill" style={brandHubStyle(id, brandInfo?.color)}>
          <BrandLogo id={id} name={brandInfo?.name || id} color={brandInfo?.color} />
        </span>
        <h1 className="sr-only">{brandInfo?.name || 'Brand'}</h1>
        <span className="muted small">{visible.length}</span>
      </div>
      <ChipBar items={KIND_OPTS} active={kind} onSelect={setKind} />
      {groups.length > 0 && (
        <ChipBar items={[['', 'All groups'], ...groups.map((g) => [g.id, g.name] as const)]} active={group} onSelect={setGroup} />
      )}
      {loading && <div className="muted">Loading…</div>}
      {!loading && loadError && (
        <div className="empty-state">
          <p>Could not load this brand.</p>
          <button data-nav className="chipbtn" onClick={() => setReload((n) => n + 1)}>Retry</button>
        </div>
      )}
      {!loading && !loadError && visible.length === 0 && (
        <div className="empty-state"><p>{baseTitles.length > 0 ? 'No titles match this filter.' : 'Nothing in this brand right now.'}</p></div>
      )}
      {visible.length > 0 && (
        <div className="poster-grid">
          {visible.map((t) => <PosterCard key={`${t.type}:${t.id}`} t={t} />)}
        </div>
      )}
      {!loading && !loadError && canLoadMore && (
        <div ref={sentinelRef} className="loadmore">
          {loadingMore ? <span className="muted small">Loading more…</span> : moreError ? (
            <button
              data-nav
              className="chipbtn"
              onClick={() => { setMoreError(false); loadMore(); }}
            >
              Could not load more — retry
            </button>
          ) : (
            <button data-nav className="chipbtn" onClick={loadMore}>Load more</button>
          )}
        </div>
      )}
    </div>
  );
}
