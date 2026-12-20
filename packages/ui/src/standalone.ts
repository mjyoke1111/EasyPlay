import { loadPartyEngine } from './tv-vendor';
import { ensureBootstrapped, handleCatalogRoutes } from './standalone/catalog';
import { getChannels, getSportsChannelsList, handleIptvRoutes } from './standalone/iptv';
import { handlePersonalRoutes } from './standalone/personal';
import { handleRaceRoutes } from './standalone/racer';
import { SA_UNHANDLED, memTextCache } from './standalone/store';

export async function handleStandaloneRequest<T>(method: string, rawPath: string, body?: unknown): Promise<T> {
  const qIdx = rawPath.indexOf('?');
  const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const query = new URLSearchParams(qIdx >= 0 ? rawPath.slice(qIdx + 1) : '');
  const m = method.toUpperCase();
  const b = (body ?? {}) as Record<string, unknown>;
  const asT = <V>(v: V): T => v as unknown as T;

  if (pathname === '/api/party/create' && m === 'POST') {
    const { relayCreate } = await loadPartyEngine();
    return asT(await relayCreate({
      title: b.title ? String(b.title) : undefined,
      url: String(b.url ?? ''),
      type: b.type ? String(b.type) : undefined,
      headers: b.headers && typeof b.headers === 'object' ? (b.headers as Record<string, string>) : undefined,
      allowGuestControl: b.allowGuestControl === true,
      roomName: b.roomName !== undefined ? String(b.roomName) : undefined,
      ambiance: b.ambiance !== undefined ? String(b.ambiance) : undefined,
      media: b.media && typeof b.media === 'object' ? (b.media as Record<string, unknown>) : undefined
    }));
  }
  const partyStateM = /^\/api\/party\/([A-Za-z0-9]{4,12})\/state$/.exec(pathname);
  if (partyStateM && m === 'POST') {
    const { relaySetState } = await loadPartyEngine();
    return asT(await relaySetState(partyStateM[1], {
      hostToken: b.hostToken ? String(b.hostToken) : undefined,
      playing: Boolean(b.playing),
      time: Number(b.time ?? 0),
      rate: b.rate !== undefined ? Number(b.rate) : undefined
    }));
  }
  const partyGetM = /^\/api\/party\/([A-Za-z0-9]{4,12})$/.exec(pathname);
  if (partyGetM && m === 'GET') {
    const { relayGet } = await loadPartyEngine();
    return asT(await relayGet(partyGetM[1]));
  }
  if (pathname.startsWith('/api/party/')) {
    if (pathname.endsWith('/state') && m === 'POST') {
      return asT({
        ok: false,
        standalone: true,
        state: { playing: Boolean(b.playing), time: Number(b.time ?? 0) || 0, rate: Number(b.rate ?? 1) || 1, updatedAt: Date.now() },
        serverTimeMs: Date.now()
      });
    }
    throw new Error('Watch Party requires a connected easyPLAY host server — pair one in Settings → Connection.');
  }

  const iptvRes = await handleIptvRoutes(pathname, m, query, b, ensureBootstrapped);
  if (iptvRes !== SA_UNHANDLED) return asT(iptvRes);
  const raceRes = await handleRaceRoutes(pathname, m, b, query);
  if (raceRes !== SA_UNHANDLED) return asT(raceRes);
  const catalogRes = await handleCatalogRoutes(pathname, m, query, b, { getSportsChannelsList });
  if (catalogRes !== SA_UNHANDLED) return asT(catalogRes);
  const personalRes = await handlePersonalRoutes(pathname, m, query, b, {
    getChannelCount: () => getChannels().length,
    memTextCacheSize: () => memTextCache.size
  });
  if (personalRes !== SA_UNHANDLED) return asT(personalRes);
  return asT({});
}
