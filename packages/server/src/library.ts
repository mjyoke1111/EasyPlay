import type { ContinueEntry, MyListItem } from '@easyplay/core';
import { titleKey, episodeLabel, continueTitle } from '@easyplay/core';
import type { JsonStore } from './storage';

/** Server-backed My List and Continue Watching rows shared across screens. */
export class LibraryService {
  constructor(
    private readonly mylist: JsonStore<MyListItem[]>,
    private readonly cont: JsonStore<ContinueEntry[]>,
    private readonly isLiveHost: (siteOrHost: string) => boolean = () => false
  ) {}

  listMyList(): MyListItem[] {
    return [...this.mylist.get()].sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  }

  hasMyList(key: string): boolean {
    return this.mylist.get().some((m) => m.key === key);
  }

  toggleMyList(item: Omit<MyListItem, 'addedAt'>): { added: boolean; list: MyListItem[] } {
    const key = item.key || item.id;
    const exists = this.hasMyList(key);
    this.mylist.update((list) => {
      if (exists) {
        const at = list.findIndex((m) => m.key === key);
        if (at >= 0) list.splice(at, 1);
      } else {
        list.unshift({ ...item, key, addedAt: new Date().toISOString() });
      }
    });
    return { added: !exists, list: this.listMyList() };
  }

  removeMyList(key: string): boolean {
    return removeByKey(this.mylist, key);
  }

  clearMyList(): void {
    this.mylist.set([]);
  }

  private isSkippedContinue(c: Partial<ContinueEntry>): boolean {
    if (c.live || (c.site && this.isLiveHost(c.site))) return true;
    const raw = (c.name ?? '').trim();
    return !raw || /^webpage not available$/i.test(raw) || continueTitle(raw, c.site) === '';
  }

  listContinue(): ContinueEntry[] {
    const sorted = [...this.cont.get()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const out: ContinueEntry[] = [];
    const seen = new Set<string>();
    for (const entry of sorted) {
      if (this.isSkippedContinue(entry)) continue;
      const cleanName = continueTitle(entry.name, entry.site) || entry.name.trim();
      const tk = titleKey(cleanName) || entry.key;
      if (seen.has(tk)) continue;
      seen.add(tk);
      out.push(cleanName === entry.name ? entry : { ...entry, name: cleanName });
      if (out.length >= 60) break;
    }
    return out;
  }

  /** One card per title: merges copies across sites, keeps same-episode progress, drops finished movies. */
  putContinue(entry: Omit<ContinueEntry, 'updatedAt'>): ContinueEntry | null {
    if (this.isSkippedContinue(entry)) return null;
    const key = entry.key || entry.id;
    const cleanName = continueTitle(entry.name ?? '', entry.site) || (entry.name ?? '').trim();
    const incoming: ContinueEntry = { ...entry, key, name: cleanName, updatedAt: new Date().toISOString() };
    const tk = titleKey(cleanName);
    const episode = episodeLabel(incoming.season, incoming.episode);
    const isSameTitle = (c: ContinueEntry): boolean =>
      Boolean((tk && titleKey(c.name) === tk) || c.key === key || (c.id && c.id === incoming.id));

    this.cont.update((list) => {
      const newest = list.filter(isSameTitle).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (newest) {
        incoming.poster ||= newest.poster;
        incoming.name ||= newest.name;
        incoming.id ||= newest.id;
        incoming.siteUrl ||= newest.siteUrl;
        incoming.pageUrl ||= newest.pageUrl;
        incoming.tmdb ||= newest.tmdb;
        if (incoming.anime === undefined && newest.anime !== undefined) incoming.anime = newest.anime;
        if (episodeLabel(newest.season, newest.episode) === episode && (!incoming.position || incoming.position < 10)) {
          incoming.position = newest.position;
          incoming.duration = newest.duration || incoming.duration;
          incoming.season = newest.season ?? incoming.season;
          incoming.episode = newest.episode ?? incoming.episode;
          if (incoming.done === undefined && newest.done !== undefined) incoming.done = newest.done;
        }
      }
      for (let i = list.length - 1; i >= 0; i--) {
        if (isSameTitle(list[i])) list.splice(i, 1);
      }
      const finished = incoming.duration > 0 && incoming.position / incoming.duration > 0.95;
      if (finished && incoming.type !== 'series') return;
      if (finished) {
        incoming.done = true;
        incoming.position = 0;
      }
      list.unshift(incoming);
    });
    return incoming;
  }

  removeContinue(key: string): boolean {
    return removeByKey(this.cont, key);
  }

  clearContinue(): void {
    this.cont.set([]);
  }
}

function removeByKey<T extends { key: string }>(store: JsonStore<T[]>, key: string): boolean {
  let found = false;
  store.update((list) => {
    const at = list.findIndex((item) => item.key === key);
    if (at >= 0) {
      list.splice(at, 1);
      found = true;
    }
  });
  return found;
}
