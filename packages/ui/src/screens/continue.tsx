import { useEffect, useState } from 'react';
import type { ContinueEntry } from '@easyplay/core';
import { api } from '../api';
import { BackHeader } from './shared';
import { HomeContinueCard } from './home-sections';

export function ContinueScreen(): JSX.Element {
  const [items, setItems] = useState<ContinueEntry[] | null>(null);
  useEffect(() => {
    let alive = true;
    void api.continueWatching.list()
      .then((list) => { if (alive) setItems(list); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, []);
  return (
    <div className="screen">
      <BackHeader title="Continue Watching" count={items?.length ?? 0} />
      {items === null && <div className="poster-grid"><div className="skel skel-poster" /></div>}
      {items && items.length === 0 && <div className="empty-state"><p>Nothing to continue yet.</p></div>}
      {items && items.length > 0 && (
        <div className="continue-grid">
          {items.map((c, idx) => (
            <HomeContinueCard
              key={c.key}
              c={c}
              eager={idx < 6}
              onRemoved={(key) => setItems((prev) => (prev ?? []).filter((x) => x.key !== key))}
            />
          ))}
        </div>
      )}
    </div>
  );
}
