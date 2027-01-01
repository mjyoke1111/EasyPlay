import type { IptvChannel } from '@easyplay/core';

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


/** The subset of the channel-list response the Kids pager needs. */
export interface KidsChannelPage {
  channels: IptvChannel[];
  total?: number;
}

export interface KidsChannelScanOptions {
  /** Enabled playlist ids to scan, in order. */
  playlistIds: readonly string[];
  /** Fetch one bounded chunk of a playlist starting at `offset`. */
  fetchPage: (playlistId: string, offset: number, limit: number) => Promise<KidsChannelPage | null>;
  /** Classifier (name/group/EPG based). */
  isKids: (ch: IptvChannel) => boolean;
  /** Called with the full deduplicated list so far after every chunk. */
  onProgress?: (soFar: IptvChannel[]) => void;
  /** Chunk size (bounded per request, NOT an item cap). Default 1000. */
  chunk?: number;
  /** Stop early when this returns true (component unmounted). */
  isCancelled?: () => boolean;
}

export interface KidsChannelScanResult {
  channels: IptvChannel[];
  /** A request failed or a page budget was hit before the scan finished. */
  partial: boolean;
  /** True when the very first attempt failed and nothing was collected. */
  failed: boolean;
}

/**
 * Scan every enabled IPTV playlist end-to-end in bounded chunks and classify
 * channels on the client. No keyword whitelist and no item cap: a channel that
 * only matches on a later page (or only through its group/EPG label) is found.
 * A repeated chunk (server ignoring offset) ends that playlist; a failed
 * request ends the scan as `partial` so the UI can offer a retry.
 */
export async function collectKidsChannels(opts: KidsChannelScanOptions): Promise<KidsChannelScanResult> {
  const chunk = Math.max(1, opts.chunk ?? 1000);
  const collected = new Map<string, IptvChannel>();
  let partial = false;
  let failed = false;
  // (failed is derived at the end: an empty result after any failure)

  const remember = (batch: readonly IptvChannel[]): void => {
    let changed = false;
    for (let i = 0; i < batch.length; i++) {
      const ch = batch[i];
      if (!ch || !ch.id || collected.has(ch.id)) continue;
      if (!opts.isKids(ch)) continue;
      collected.set(ch.id, ch);
      changed = true;
    }
    if (changed && opts.onProgress) opts.onProgress([...collected.values()]);
  };

  for (let p = 0; p < opts.playlistIds.length; p++) {
    if (opts.isCancelled?.()) break;
    const pid = opts.playlistIds[p];
    let offset = 0;
    let total = Infinity;
    let lastSignature = '';
    while (!opts.isCancelled?.() && offset < total) {
      let res: KidsChannelPage | null = null;
      try {
        res = await opts.fetchPage(pid, offset, chunk);
      } catch {
        res = null;
      }
      if (opts.isCancelled?.()) break;
      if (!res) {
        // One playlist failing must not hide matches in the playlists after it.
        partial = true;
        break;
      }
      const batch = Array.isArray(res.channels) ? res.channels : [];
      if (batch.length === 0) break;
      const signature = batch.map((c) => c.id).join('\u0001');
      if (signature === lastSignature) break; // server ignored offset: stop this playlist
      lastSignature = signature;
      remember(batch);
      offset += batch.length;
      const knownTotal = typeof res.total === 'number' && res.total >= 0 ? res.total : null;
      if (knownTotal !== null) total = knownTotal;
      // A short chunk is only the end when the source did not report a larger
      // total; with a known total larger than what arrived, keep reading.
      if (batch.length < chunk && !(knownTotal !== null && offset < knownTotal)) break;
    }
  }

  failed = partial && collected.size === 0;
  return { channels: [...collected.values()], partial, failed };
}
