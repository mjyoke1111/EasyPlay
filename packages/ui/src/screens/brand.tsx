import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { Brand as BrandInfo, CatalogTitle } from '@easyplay/core';
import { navigate } from '../store';
import { PosterCard } from './catalog-cards';
import { ChipBar, useInfiniteSentinel } from './shared';
import { BrandLogo, brandHubStyle } from '../brand-logos';

const MAX_BRAND_TITLES = 1000;
const KIND_OPTS: ReadonlyArray<readonly ['all' | 'movie' | 'series', string]> = [
  ['all', 'All'],
  ['movie', 'Movies'],
  ['series', 'TV Shows']
];

export function Brand({ platform, id }: { platform: string; id: string }): JSX.Element {
  const [brandInfo, setBrandInfo] = useState<BrandInfo | null>(null);
  const [kind, setKind] = useState<'all' | 'movie' | 'series'>('all');
  const [group, setGroup] = useState('');
  const [pagedMovies, setPagedMovies] = useState<CatalogTitle[]>([]);
  const [pagedSeries, setPagedSeries] = useState<CatalogTitle[]>([]);
  const [skipM, setSkipM] = useState(0);
  const [skipS, setSkipS] = useState(0);
  const [doneM, setDoneM] = useState(false);
  const [doneS, setDoneS] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const genRef = useRef(0);

  useEffect(() => {
    const gen = ++genRef.current;
    setLoading(true);
    setPagedMovies([]);
    setPagedSeries([]);
    setSkipM(0);
    setSkipS(0);
    setDoneM(false);
    setDoneS(false);
    setGroup('');
    void Promise.all([
      api.catalog.brands(platform).catch(() => []),
      api.catalog.list('movie', `brand=${id}/movie`, 0).catch(() => []),
      api.catalog.list('series', `brand=${id}/series`, 0).catch(() => [])
    ])
      .then(([rows, mPage, sPage]) => {
        if (gen !== genRef.current) return;
        setBrandInfo(rows.find((b) => b.id === id) ?? null);
        setPagedMovies(mPage);
        setPagedSeries(sPage);
        setSkipM(mPage.length >= 100 ? 100 : 0);
        setSkipS(sPage.length >= 100 ? 100 : 0);
        setDoneM(mPage.length < 100);
        setDoneS(sPage.length < 100);
      })
      .finally(() => { if (gen === genRef.current) setLoading(false); });
  }, [platform, id]);

  const baseTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: CatalogTitle[] = [];
    for (const t of [...pagedMovies, ...pagedSeries, ...(brandInfo?.titles ?? [])]) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
    return out;
  }, [pagedMovies, pagedSeries, brandInfo]);

  const visible = useMemo(
    () => baseTitles.filter((t) => (kind === 'all' || t.type === kind) && (!group || (t.tags ?? []).includes(group))).slice(0, MAX_BRAND_TITLES),
    [baseTitles, kind, group]
  );

  const canLoadMore = !group && baseTitles.length < MAX_BRAND_TITLES && ((kind !== 'series' && !doneM) || (kind !== 'movie' && !doneS));

  const loadMore = useCallback((): void => {
    if (loading || loadingMore || !canLoadMore) return;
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
            if (!more.length || more.length < 100) setDoneVal(true);
            if (more.length) {
              setList((prev) => {
                const seen = new Set(prev.map((p) => p.id));
                return [...prev, ...more.filter((x) => !seen.has(x.id))];
              });
              setSkipVal((s) => s + 100);
            }
          })
          .catch(() => { if (gen === genRef.current) setDoneVal(true); })
      );
    };
    if (kind !== 'series' && !doneM && skipM > 0 && skipM < MAX_BRAND_TITLES) fetchKind('movie', skipM, setPagedMovies, setSkipM, setDoneM);
    if (kind !== 'movie' && !doneS && skipS > 0 && skipS < MAX_BRAND_TITLES) fetchKind('series', skipS, setPagedSeries, setSkipS, setDoneS);
    void Promise.all(jobs).finally(() => { if (gen === genRef.current) setLoadingMore(false); });
  }, [loading, loadingMore, canLoadMore, kind, doneM, doneS, skipM, skipS, id]);

  useInfiniteSentinel(sentinelRef, canLoadMore, loadMore);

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
      {!loading && visible.length === 0 && (
        <div className="empty-state"><p>Nothing in this brand right now.</p></div>
      )}
      {visible.length > 0 && (
        <div className="poster-grid">
          {visible.map((t) => <PosterCard key={`${t.type}:${t.id}`} t={t} />)}
        </div>
      )}
      {canLoadMore && (
        <div ref={sentinelRef} className="muted small" style={{ textAlign: 'center', padding: '14px 0' }}>
          {loadingMore ? 'Loading more…' : ''}
        </div>
      )}
    </div>
  );
}
