/** Self-reliant feed URLs, multi-mirror fallback chains, and bundled offline snapshots. */

const EP = 'https://raw.githubusercontent.com/mjyoke1111/EasyPlay-Feeds/main/feeds';

export const EASYPLAY_INDEX_URL = `${EP}/index.json`;
export const EASYPLAY_SITES_URL = `${EP}/sites.json`;
export const EASYPLAY_EVENTS_URL = `${EP}/events.json`;
export const EASYPLAY_DEEPLINKS_URL = `${EP}/deeplinks.json`;
export const EASYPLAY_COLLECTIONS_URL = `${EP}/collections.json`;
export const EASYPLAY_FILM_SERIES_URL = `${EP}/film-series.json`;
export const EASYPLAY_LANGUAGES_BASE = `${EP}/languages/`;
export const EASYPLAY_BRANDS_BASE = `${EP}/brands/`;

export const INDEX_MIRRORS: readonly string[] = [
  EASYPLAY_INDEX_URL,
  'https://raw.githubusercontent.com/mjyoke1111/EasyPlay-Feeds/main/index.json'
];
export const DEEPLINK_MIRRORS: readonly string[] = [EASYPLAY_DEEPLINKS_URL];
export const COLLECTION_MIRRORS: readonly string[] = [EASYPLAY_COLLECTIONS_URL];
export const FILM_SERIES_MIRRORS: readonly string[] = [EASYPLAY_FILM_SERIES_URL];
export const LANGUAGE_BASE_MIRRORS: readonly string[] = [EASYPLAY_LANGUAGES_BASE];
export const BRAND_BASE_MIRRORS: readonly string[] = [EASYPLAY_BRANDS_BASE];

export const BUNDLED_FALLBACK_INDEX = {
  name: 'easyPLAY index',
  sources: [
    {
      id: 'sites', name: 'Streaming sites', type: 'sites', url: EASYPLAY_SITES_URL, default: true,
      description: 'Streaming sites by category and language, built directly from FMHY with live liveness checks every 12 hours'
    },
    {
      id: 'iptv-org', name: 'Free TV channels', type: 'playlist', default: true,
      url: 'https://iptv-org.github.io/iptv/index.m3u',
      languages: 'https://iptv-org.github.io/iptv/index.language.m3u',
      description: 'Public channels from iptv-org, by category, country and language'
    },
    {
      id: 'events', name: 'Sports events', type: 'events', url: EASYPLAY_EVENTS_URL, default: true,
      description: 'Live and upcoming sports events built from Matchora and CricHD every 30 minutes'
    },
    {
      id: 'title-links', name: 'Title links', type: 'deeplinks', url: EASYPLAY_DEEPLINKS_URL, default: true,
      description: 'Opens a movie, series or episode directly on supported sites'
    }
  ]
} as const;

export const BUNDLED_FALLBACK_DEEPLINKS: Record<string, unknown> = {};
