import { useEffect, useMemo, useState } from 'react';
import type { Brand } from '@easyplay/core';
import { api } from '../api';
import { ScrollRow } from '../components/ScrollRow';
import { brandHubStyle } from '../brand-logos';
import { navigate } from '../store';

/**
 * Horizontal film-series rail backed by the film-series catalog feed.
 * `genre` narrows the list to one labelled section (e.g. Dark & Twisted).
 */
export function SeriesRail({
  platform,
  title,
  genre = '',
  limit = 18
}: {
  platform: 'filmseries' | 'kidseries' | 'matureseries';
  title: string;
  genre?: string;
  limit?: number;
}): JSX.Element | null {
  const [items, setItems] = useState<Brand[] | null>(null);
  useEffect(() => {
    let alive = true;
    setItems(null);
    void api.catalog.brands(platform)
      .then((list) => { if (alive) setItems(list); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [platform]);
  // `limit` is the initial batch size; Load more always appends beyond it.
  const initialCount = limit > 0 ? limit : 24;
  const [visibleCount, setVisibleCount] = useState(initialCount);
  useEffect(() => { setVisibleCount(initialCount); }, [platform, genre, initialCount]);
  const matching = useMemo(
    () => (items ?? []).filter((b) => !genre || b.genre === genre),
    [items, genre]
  );
  const visible = useMemo(
    () => matching.slice(0, visibleCount),
    [matching, visibleCount]
  );
  const hasMore = visible.length < matching.length;
  if (items && visible.length === 0) return null;
  return (
    <section className="film-series-section">
      <div className="row-title">
        <h2>{title}</h2>
        {genre && <span className="muted">Film series</span>}
        <span className="row-spacer" />
        <button type="button" data-nav className="chipbtn row-more" onClick={() => navigate(`/platform/${platform}`)}>More ›</button>
      </div>
      <ScrollRow className="row">
        {items === null && Array.from({ length: 6 }, (_, i) => <div key={i} className="skel skel-poster" style={{ minWidth: 196, width: 196, height: 86, borderRadius: 15 }} />)}
        {visible.map((b) => (
          <button
            key={b.id}
            type="button"
            className="brand-hub-card film-series-card"
            style={brandHubStyle(b.id, b.color)}
            aria-label={b.name}
            title={b.name}
            data-nav
            onClick={() => navigate(`/brand/${platform}/${encodeURIComponent(b.id)}`)}
          >
            {b.image
              ? <img src={b.image} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              : <span className="film-series-fallback">{b.name.slice(0, 1).toUpperCase()}</span>}
            <span className="film-series-name">{b.name}</span>
          </button>
        ))}
        {hasMore && (
          <button type="button" data-nav className="chipbtn" onClick={() => setVisibleCount((n) => n + 24)}>
            Load more
          </button>
        )}
      </ScrollRow>
    </section>
  );
}
