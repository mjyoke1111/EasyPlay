/** easyPLAY shared core types — platform-neutral contracts for server, desktop, mobile, TV, and UI. */

export type StreamType = 'hls' | 'dash' | 'mp4' | 'webm' | 'ts' | 'unknown';

export interface SiteSource {
  id: string; name: string; url: string; category: string;
  language?: string; search?: string; enabled: boolean; addedAt?: string; type?: string; adult?: boolean;
}

export interface StreamCandidate {
  url: string; type: StreamType; quality?: string; label?: string; headers?: Record<string, string>;
}

export interface ExtractionResult {
  ok: boolean; pageUrl: string; streams: StreamCandidate[];
  needsBrowser?: boolean; error?: string; blockedCount?: number;
}

export interface IptvChannel {
  id: string; playlistId: string; name: string; url: string;
  logo?: string; group?: string; language?: string; country?: string;
  userAgent?: string; referrer?: string; epgId?: string; epgName?: string;
}

export interface IptvPin {
  id: string; name: string; playlistId?: string; group?: string; language?: string; country?: string; createdAt: string;
}

export interface IptvHistoryEntry {
  channelId: string; playlistId: string; name: string; logo?: string; group?: string; country?: string; url?: string; at: string;
}

export interface IptvPlaylist {
  id: string; name: string; kind: 'm3u' | 'xtream' | 'stalker' | 'stream';
  url?: string; epgUrl?: string; username?: string; password?: string; mac?: string;
  enabled: boolean; updatedAt?: string; channelCount?: number;
}

export interface EpgProgram {
  channelId: string; start: string; stop: string; title: string; desc?: string;
}

export interface ResumeEntry {
  key: string; url: string; title: string; site?: string; position: number; duration: number; updatedAt: string;
}

export interface FavoriteEntry {
  key: string; url: string; title: string; kind: 'site' | 'stream' | 'channel' | 'source'; site?: string; addedAt: string;
}

export interface DownloadJob {
  id: string; url: string; title: string; type: 'hls' | 'dash' | 'file';
  state: 'queued' | 'running' | 'paused' | 'done' | 'error';
  progress: number; totalBytes: number; receivedBytes: number; filePath?: string; error?: string; createdAt: string;
}

export interface TitleSourcePref {
  host: string; siteUrl?: string; pageUrl?: string; qualityHeight?: number; qualityLabel?: string; updatedAt: string;
}

export const WARP_REGIONS = ['europe', 'americas', 'asia'] as const;
export type WarpRegion = typeof WARP_REGIONS[number];

export interface AppSettings {
  port: number;
  adblock: boolean;
  proxyUrl?: string;
  warpCli: boolean;
  opensubtitlesKey?: string;
  subdlKey?: string;
  subsourceKey?: string;
  subtitleAddon?: string;
  subtitleAddons?: string[];
  streamAddons?: string[];
  nuvioPlugins?: NuvioPluginConfig[];
  omdbKey?: string;
  aioUrl?: string;
  preferredLanguage?: string;
  introAutoskip: boolean;
  introWindowStart: number;
  introWindowEnd: number;
  autoplayNextEpisode?: boolean;
  showAdult?: boolean;
  hideOffline?: boolean;
  downloadConnections?: number;
  downloadsFolder?: string;
  autoSubs?: boolean;
  autoSubsLang?: string;
  smoothVideo?: boolean;
  warpBrowser?: boolean;
  maxQuality?: number;
  siteRules?: Record<string, { adblock?: boolean; nativePlayer?: boolean; warp?: boolean; challenged?: boolean; wins?: number; fails?: number; lastOutcomeAt?: number }>;
  sitePlayerMode?: 'auto' | 'manual' | 'off';
  traktClientId?: string;
  traktClientSecret?: string;
  traktToken?: string;
  traktRefresh?: string;
  traktUntil?: number;
  traktDevice?: string;
  aniListToken?: string;
  anilistClientId?: string;
  malToken?: string;
  malClientId?: string;
  malRefresh?: string;
  malUntil?: number;
  ppToken?: string;
  ppRefresh?: string;
  ppUntil?: number;
  ppDevice?: string;
  simklClientId?: string;
  simklToken?: string;
  mdblistKey?: string;
  mdblistLists?: Array<{ id: string; name: string; url?: string }>;
  catalogAddons?: Array<{ url: string; name: string; enabled: boolean }>;
  profiles?: UserProfile[];
  activeProfileId?: string;
  warpDns?: string;
  /** Regional proxies replace the server dispatcher, not Cloudflare's anycast peer. */
  warpRegion?: 'auto' | WarpRegion;
  warpRoutes?: Partial<Record<WarpRegion, string>>;
  eventsOffered?: boolean;
  accessPin?: string;
  loadingStyle?: 'spinner' | 'cats';
  showAddressBar?: boolean;
  cursorMode?: 'pointer' | 'focus';
  cursorLook?: number;
  cursorSize?: number;
  swipeControls?: boolean;
  autoPip?: boolean;
  audioLanguage?: string;
  defaultVolumeBoost?: number;
  defaultDialogBoost?: boolean;
  defaultNightMode?: boolean;
  defaultMonoAudio?: boolean;
  defaultEqPreset?: 'flat' | 'cinema' | 'dialogue' | 'night' | 'bass' | 'anime' | 'custom';
  defaultVideoPreset?: 'off' | 'cinema' | 'vivid' | 'anime' | 'night' | 'hdrPop';
  sitePlays?: Record<string, string[]>;
  siteOrder?: Record<string, string[]>;
  smartAutoPlay?: boolean;
  raceConcurrency?: number;
  titleSources?: Record<string, TitleSourcePref>;
  theme?: 'midnight' | 'amoled' | 'cinema' | 'aurora' | 'ember' | 'daylight';
  accent?: 'rose' | 'violet' | 'cyan' | 'emerald' | 'amber' | 'cobalt';
  uiDensity?: 'comfortable' | 'compact';
  reducedMotion?: boolean;
  debrid?: DebridSettings;
  autoPlayProfile?: AutoPlayProfile;
  homeRows?: HomeRowConfig[];
  navTabs?: NavTabConfig[];
  startTab?: string;
  playerBarPins?: PlayerBarControlId[];
}

export type PlayerBarControlId =
  | 'episodes'
  | 'servers'
  | 'subtitles'
  | 'audio'
  | 'quality'
  | 'cast'
  | 'enhance'
  | 'speed'
  | 'zoom'
  | 'tools'
  | 'pip'
  | 'fullscreen';

export interface HostSpeedTelemetry {
  wins?: number;
  fails?: number;
  avgMs?: number;
  ewmaTtfbMs?: number;
  avgHeight?: number;
  maxHeight?: number;
  maxSeenHeight?: number;
  httpWins?: number;
  httpMisses?: number;
  probeMs?: number;
  probeOk?: boolean;
  probeAt?: number;
  cooldownUntil?: number;
  challengedUntil?: number;
  lastSeenAt?: number;
  directPlay?: boolean;
}

export interface StreamMetaTags {
  hdr?: 'DV' | 'HDR10+' | 'HDR';
  codec?: 'HEVC' | 'AV1' | 'AVC';
  audio?: 'Atmos' | 'TrueHD' | 'DTS-HD' | 'DTS' | 'EAC3' | 'AC3' | 'AAC';
  channels?: '7.1' | '5.1' | '2.0';
  source?: 'REMUX' | 'BluRay' | 'WEB-DL' | 'WEBRip' | 'HDTV';
  sizeBytes?: number;
  sizeLabel?: string;
  cached?: boolean;
  languages?: string[];
}

export type DebridProvider = 'realdebrid' | 'torbox' | 'alldebrid' | 'premiumize';

export interface NuvioScraperEntry {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  supportedTypes?: string[];
  description?: string;
  logo?: string;
  version?: string;
}

export interface NuvioPluginConfig {
  id: string;
  name: string;
  url: string;
  kind: 'repo' | 'script';
  enabled: boolean;
  scrapers: NuvioScraperEntry[];
  updatedAt?: string;
}

export interface DebridAccountConfig {
  enabled: boolean;
  apiKey?: string;
  label?: string;
}

export interface DebridSettings {
  realdebrid?: DebridAccountConfig;
  torbox?: DebridAccountConfig;
  alldebrid?: DebridAccountConfig;
  premiumize?: DebridAccountConfig;
}

export interface DebridCloudItem {
  id: string;
  provider: DebridProvider;
  name: string;
  sizeBytes?: number;
  status: 'ready' | 'downloading' | 'error';
  streamUrl?: string;
  link?: string;
  addedAt?: string;
  streamType?: StreamType;
  meta?: StreamMetaTags;
}

export interface AutoPlayProfile {
  enabled?: boolean;
  maxResolution?: 2160 | 1080 | 720 | 480;
  preferHdr?: boolean;
  avoidDolbyVision?: boolean;
  preferCached?: boolean;
  maxSizeGb?: number;
  preferredAudio?: string;
  preferDebrid?: boolean;
}

export interface NavTabConfig {
  id: string;
  label: string;
  hash: string;
  enabled: boolean;
}

export interface HomeRowConfig {
  id: string;
  label: string;
  enabled: boolean;
}

export interface UserProfile {
  id: string;
  name: string;
  avatar: string;
  color: string;
  kids?: boolean;
  createdAt: string;
}

export interface WatchedEntry {
  key: string;
  imdb: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  title?: string;
  watchedAt: string;
  source?: 'local' | 'trakt' | 'simkl';
}

export interface MdbRatingItem {
  source: string;
  score: number;
  value?: string;
}

export interface MdbRatings {
  imdb?: string;
  tmdb?: string;
  rt?: string;
  rtUrl?: string;
  imdbUrl?: string;
  popcorn?: string;
  metacritic?: string;
  trakt?: string;
  letterboxd?: string;
  mal?: string;
  items: MdbRatingItem[];
}

export interface MdbBatchEntry {
  imdb?: string;
  rt?: string;
  rtUrl?: string;
}

export interface CalendarEpisode {
  imdb: string;
  tmdb?: string;
  showName: string;
  poster?: string;
  season: number;
  episode: number;
  episodeTitle: string;
  overview?: string;
  thumb?: string;
  released: string;
  bucket: 'today' | 'week' | 'upcoming' | 'recent';
  watched?: boolean;
}

export interface RaceStreamCandidate {
  url: string; type: StreamType; headers?: Record<string, string>; subtitles?: SiteSubtitle[];
  host: string; siteUrl: string; pageUrl: string; siteSession?: string;
  qualityHeight: number; qualityLabel: string; bandwidth: number; ttfbMs: number; elapsedMs: number;
  score: number; via: 'http' | 'browser' | 'cache' | 'sticky' | 'addon';
  label?: string;
  meta?: StreamMetaTags;
}

export const DEFAULT_SETTINGS: AppSettings = {
  port: 8085, adblock: true, warpCli: false, warpRegion: 'auto', warpRoutes: {}, introAutoskip: false,
  introWindowStart: 20, introWindowEnd: 95, hideOffline: true, downloadConnections: 4
};

export interface SubtitleCandidate {
  id: string; title: string; language: string; url?: string; format?: string;
  provider: string; ai?: boolean; hearingImpaired?: boolean;
}

export interface SiteSubtitle { url: string; label: string; lang?: string; }

export interface CatalogEpisode { season: number; number: number; title: string; overview?: string; thumb?: string; released?: string; }

export interface CatalogTitle {
  id: string; tmdb: string; type: 'movie' | 'series'; name: string; year: string; released: string;
  rating: string; poster: string; background: string; overview: string; runtime: string; genres: string;
  trailer: string; anime: boolean; episodes: CatalogEpisode[];
  ageRating?: string; logo?: string; director?: string; writer?: string; country?: string; awards?: string;
  cast?: string[]; people?: Array<{ name: string; character?: string; photo?: string }>;
  tags?: string[]; rt?: string; metascore?: string;
  votes?: number; popularity?: number;
}

export interface SkipPart { kind: 'intro' | 'recap' | 'credits' | 'preview'; start: number; end: number; }

export interface DeeplinkSite {
  host: string; url: string; stable?: boolean; has4k?: boolean; maxHeight?: number; support?: number; challenged?: boolean;
  directExtract?: boolean; score?: number; avgMs?: number; catalogCoverage?: number; dead?: boolean;
  working?: 1 | 0 | -1;
}

export interface PlatformService { id: string; name: string; color: string; }

export interface Brand { id: string; name: string; color: string; genre?: string; image?: string; groups: Array<{ id: string; name: string }>; titles: CatalogTitle[]; }

export interface CatalogSourceEntry {
  id: string; name: string; description?: string; type: string; url: string;
  languages?: string; adult?: boolean; isDefault?: boolean; default?: boolean;
}

export interface SportLink { name: string; url: string; }

export interface SportEvent {
  id: string; title: string; league: string; sport: string; start: number; end: number;
  popularity: number; countries: string[]; logos: string[]; links: SportLink[]; live: boolean;
}

export interface MyListItem {
  key: string; id: string; type: 'movie' | 'series'; name: string; poster?: string; year?: string; addedAt: string;
}

export interface ContinueEntry {
  key: string; id: string; type: 'movie' | 'series'; name: string; poster?: string;
  season?: number; episode?: number; position: number; duration: number; updatedAt: string;
  live?: boolean; site?: string; siteUrl?: string; pageUrl?: string; tmdb?: string; anime?: boolean; done?: boolean;
}

export interface SourceIndex {
  id: string; name: string; url: string; addedAt: string;
  fetchedAt?: string; lastTriedAt?: string; error?: string; sources: CatalogSourceEntry[];
  workingUrl?: string;
}

export interface LocalMediaSubtitle {
  label: string;
  url: string;
}

export interface LocalMediaItem {
  id: string;
  name: string;
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  ext: string;
  size: number;
  mtimeMs: number;
  folder: string;
  streamUrl: string;
  subtitles: LocalMediaSubtitle[];
}

export interface PartyState {
  playing: boolean;
  time: number;
  rate: number;
  updatedAt?: number;
}

export interface StreamMetaNative {
  resolution?: string;
  height: number;
  hdr?: string;
  audio?: string;
  codec?: string;
  source?: string;
  cached: boolean;
  sizeBytes?: number;
  seeders?: number;
  languages: string[];
  score: number;
}
