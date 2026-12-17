import { useEffect, useMemo, useState } from 'react';
import type { CalendarEpisode } from '@easyplay/core';
import { api } from '../api';
import { navigate, toast } from '../store';
import { IconCheck, IconTV } from '../icons';

const SECTIONS: Array<{ key: CalendarEpisode['bucket']; label: string; hint: string }> = [
  { key: 'today', label: 'Airing Today', hint: 'Drops today' },
  { key: 'week', label: 'This Week', hint: 'Next 7 days' },
  { key: 'upcoming', label: 'Upcoming', hint: 'Next 30 days' },
  { key: 'recent', label: 'Recently Aired', hint: 'Last 14 days' }
];

function formatAirDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  } catch {
    return iso.slice(0, 10);
  }
}

export function CalendarScreen(): JSX.Element {
  const [items, setItems] = useState<CalendarEpisode[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'unwatched'>('all');

  const load = (silent = false): void => {
    if (!silent) setLoading(true);
    void api.calendar.list()
      .then((list) => setItems(Array.isArray(list) ? list : []))
      .catch(() => { if (!silent) setItems([]); })
      .finally(() => { if (!silent) setLoading(false); });
  };

  useEffect(() => {
    load();
    const onRefresh = (): void => load(true);
    window.addEventListener('easyplay:watched', onRefresh);
    window.addEventListener('easyplay:mylist', onRefresh);
    window.addEventListener('easyplay:profiles', onRefresh);
    return () => {
      window.removeEventListener('easyplay:watched', onRefresh);
      window.removeEventListener('easyplay:mylist', onRefresh);
      window.removeEventListener('easyplay:profiles', onRefresh);
    };
  }, []);

  const visible = useMemo(
    () => (filter === 'unwatched' ? items.filter((e) => !e.watched) : items),
    [items, filter]
  );

  const grouped = useMemo(() => {
    const by: Record<CalendarEpisode['bucket'], CalendarEpisode[]> = { today: [], week: [], upcoming: [], recent: [] };
    for (const ep of visible) {
      if (by[ep.bucket]) by[ep.bucket].push(ep);
    }
    by.recent.reverse();
    return by;
  }, [visible]);

  const toggleWatched = async (ep: CalendarEpisode): Promise<void> => {
    const next = !ep.watched;
    setItems((cur) => cur.map((x) => (x.imdb === ep.imdb && x.season === ep.season && x.episode === ep.episode ? { ...x, watched: next } : x)));
    try {
      await api.watched.toggle({
        imdb: ep.imdb,
        type: 'series',
        season: ep.season,
        episode: ep.episode,
        title: `${ep.showName} S${ep.season}E${ep.episode}`,
        watched: next
      });
      toast(next ? `Marked S${ep.season}E${ep.episode} watched` : `Marked S${ep.season}E${ep.episode} unwatched`, 'ok');
    } catch (err) {
      load();
      toast((err as Error).message || 'Could not update watched state', 'error');
    }
  };

  return (
    <div className="screen cal-screen">
      <div className="row-head">
        <div>
          <h1 className="page-h">Episode Calendar</h1>
          <p className="muted small">Upcoming and recent episodes from shows in your My List and Continue Watching.</p>
        </div>
        <div className="toolbar">
          <button
            data-nav
            className={`chipbtn ${filter === 'all' ? 'on' : ''}`}
            onClick={() => setFilter('all')}
          >
            All ({items.length})
          </button>
          <button
            data-nav
            className={`chipbtn ${filter === 'unwatched' ? 'on' : ''}`}
            onClick={() => setFilter('unwatched')}
          >
            Unwatched ({items.filter((e) => !e.watched).length})
          </button>
          <button data-nav className="chipbtn" onClick={() => load()}>Refresh</button>
        </div>
      </div>

      {loading ? (
        <div className="cal-grid">
          {[1, 2, 3, 4].map((n) => <div key={n} className="cal-card skel-card" style={{ height: 112 }} />)}
        </div>
      ) : visible.length === 0 ? (
        <div className="empty-box" style={{ padding: '44px 24px', textAlign: 'center' }}>
          <div style={{ fontSize: 36, marginBottom: 10, opacity: 0.85 }}><IconTV size={38} /></div>
          <h2 style={{ margin: '0 0 8px' }}>No scheduled episodes yet</h2>
          <p className="muted" style={{ maxWidth: 460, margin: '0 auto 18px' }}>
            Add ongoing TV shows or anime to <b>My List</b> (or start watching them) and easyPLAY will automatically track airing dates here — no account required.
          </p>
          <button data-nav className="primary" onClick={() => navigate('/tvshows')}>Browse TV Shows</button>
        </div>
      ) : (
        SECTIONS.map((sec) => {
          const list = grouped[sec.key];
          if (!list.length) return null;
          return (
            <section key={sec.key} className="cal-section">
              <div className="row-head" style={{ marginBottom: 12 }}>
                <h2 className="row-title">{sec.label} <span className="muted small">({list.length})</span></h2>
                <span className="muted small">{sec.hint}</span>
              </div>
              <div className="cal-grid">
                {list.map((ep) => (
                  <div key={`${ep.imdb}-s${ep.season}-e${ep.episode}`} className={`cal-card ${ep.watched ? 'is-watched' : ''}`}>
                    <button
                      data-nav
                      className="cal-card-main"
                      onClick={() => navigate(`/title/series/${encodeURIComponent(ep.imdb)}`)}
                    >
                      <div className="cal-thumb">
                        {(ep.thumb || ep.poster) ? (
                          <img src={ep.thumb || ep.poster} alt="" loading="lazy" decoding="async" />
                        ) : (
                          <div className="cal-thumb-ph">S{ep.season}E{ep.episode}</div>
                        )}
                        <span className={`cal-date-pill ${sec.key === 'today' ? 'is-today' : ''}`}>
                          {sec.key === 'today' ? 'Today' : formatAirDate(ep.released)}
                        </span>
                      </div>
                      <div className="cal-info">
                        <div className="cal-show">{ep.showName}</div>
                        <div className="cal-ep">
                          <b>S{String(ep.season).padStart(2, '0')}E{String(ep.episode).padStart(2, '0')}</b>
                          {ep.episodeTitle ? ` · ${ep.episodeTitle}` : ''}
                        </div>
                        {ep.overview && <div className="cal-ov muted small">{ep.overview}</div>}
                      </div>
                    </button>
                    <button
                      data-nav
                      className={`cal-watch-btn ${ep.watched ? 'on' : ''}`}
                      title={ep.watched ? 'Mark unwatched' : 'Mark watched'}
                      aria-label={ep.watched ? 'Mark unwatched' : 'Mark watched'}
                      onClick={() => void toggleWatched(ep)}
                    >
                      <IconCheck size={15} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}
