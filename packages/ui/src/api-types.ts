import type {
  AppSettings, AutoPlayProfile, CatalogTitle, ContinueEntry, DebridProvider, EpgProgram, FavoriteEntry,
  HomeRowConfig, IptvChannel, IptvPlaylist, MdbBatchEntry, MyListItem, NavTabConfig, PlatformService, RaceStreamCandidate,
  ResumeEntry, SanitizedDebridAccount, SiteSource, SiteSubtitle, SourceIndex, SportEvent,
  StreamMetaTags, StreamType, UserProfile, WatchedEntry
} from '@easyplay/core';
import type { IosNativeBridge } from './tv-native';

export type { StreamType, MdbBatchEntry, NavTabConfig };

export type NativeIosBridge = IosNativeBridge;
export interface WarpStatus extends Pick<AppSettings, 'warpRegion' | 'warpRoutes' | 'proxyUrl' | 'warpBrowser'> {
  running: boolean; paired: boolean; socksUrl: string; httpUrl?: string; enabled?: boolean;
  routeState?: 'auto' | 'configured' | 'working' | 'failed' | 'unavailable';
}

export interface NativeAndroidBridge {
  isTv?: () => boolean;
  setKeepScreenOn?: (on: boolean) => void;
  setImmersive?: (active: boolean) => void;
  setScreenBrightness?: (level: number) => void;
  setOrientation?: (mode: 'landscape' | 'portrait' | 'auto') => void;
  enterPictureInPicture?: (aspectW?: number, aspectH?: number) => boolean;
  setPlaybackActive?: (active: boolean, autoPip?: boolean) => void;
  setSystemBarColor?: (hex: string, lightBars: boolean) => void;
  getProxyBaseUrl?: () => string;
  getStremioAddonUrl?: () => string;
  getStremioLanUrl?: () => string;
  isLanProxyEnabled?: () => boolean;
  setLanProxyEnabled?: (enabled: boolean) => boolean | void;
  hasSiteEngine?: () => boolean;
  raceSites?: (reqId: string, payloadJson: string) => void;
  probeHosts?: (reqId: string, hostsJson: string) => void;
  cancelRace?: (reqId: string) => void;
  openSite?: (url: string, title: string, metaJson: string) => void;
  closeSite?: () => void;
  discoverServers?: () => string;
  setNowPlaying?: (title: string, subtitle: string, playing: boolean) => void;
  openExternalPlayer?: (url: string, title: string, pkg: string) => boolean;
  hasExoPlayer?: () => boolean;
  exoPrewarm?: () => void;
  proxyPrewarm?: (url: string, headersJson: string) => void;
  warmSiteEngine?: () => void;
  exoLoad?: (url: string, headersJson: string, startSec: number, live: boolean) => boolean;
  exoLoadWithType?: (url: string, headersJson: string, startSec: number, live: boolean, streamType: string) => boolean;
  exoPlay?: () => void;
  exoPause?: () => void;
  exoSeek?: (sec: number) => void;
  exoSetSpeed?: (speed: number) => void;
  exoSetVolume?: (vol: number, boostPct: number) => void;
  exoSetZoom?: (mode: string) => void;
  exoSetPinch?: (scale: number, panX: number, panY: number) => void;
  exoSetViewportInsets?: (top: number, right: number, bottom: number, left: number) => void;
  exoSetQuality?: (maxHeight: number, trackIdx: number) => void;
  exoSetAudioTrack?: (trackIdx: number) => void;
  exoSetSubtitleTrack?: (trackIdx: number) => void;
  exoStop?: () => void;
  getAdblockDomains?: () => number;
  refreshAdblock?: () => boolean;
  checkForUpdate?: () => string;
  getUpdateStatus?: () => string;
  installUpdate?: () => boolean;
  castScan?: (reqId: string) => void;
  castTo?: (reqId: string, payloadJson: string) => void;
  getCastProxyBase?: () => string;
  hasNativeDownloader?: () => boolean;
  downloadList?: () => string;
  downloadAdd?: (payloadJson: string) => string;
  downloadPause?: (id: string) => boolean;
  downloadResume?: (id: string) => boolean;
  downloadRemove?: (id: string, keepFile: boolean) => boolean;
  downloadFileUrl?: (id: string) => string;
  getDisplayCapabilities?: () => string;
  exoSetAudioDsp?: (json: string) => void;
  exoSetVideoFilter?: (json: string) => void;
  exoSetFrameRateMatch?: (enabled: boolean) => void;
  setAvoidDolbyVision?: (avoid: boolean) => void;
  exoGetCacheStats?: () => string;
  exoSetVoiceChat?: (active: boolean) => void;
}
export type EasyPlayNative = NativeAndroidBridge;

export type PartyAmbiance = 'cinema' | 'living' | 'drivein' | 'neon';
export interface PartyQueueItem { id: string; title: string; url: string; type: StreamType; addedBy: string; addedAt: number; }
export interface PartyPollOption { id: string; text: string; votes: string[]; }
export interface PartyPoll { id: string; question: string; options: PartyPollOption[]; createdBy: string; createdAt: number; closed?: boolean; }
export interface PartyState { playing: boolean; time: number; rate: number; updatedAt: number; }
export interface PartyRosterPeer { peerId: string; name: string; audio: boolean; video: boolean; screen?: boolean; host?: boolean; }
export interface PartyMediaMeta {
  imdb?: string;
  tmdb?: string;
  season?: number;
  episode?: number;
  poster?: string;
  backdrop?: string;
  name?: string;
  anime?: boolean;
}
export interface PartyCreateResult {
  code: string; hostToken: string; createdAt: number; state: PartyState; members: number;
  allowGuestControl?: boolean; locked?: boolean; roster?: PartyRosterPeer[];
  roomName?: string; ambiance?: PartyAmbiance; queue?: PartyQueueItem[]; poll?: PartyPoll | null;
  media?: PartyMediaMeta; relay?: boolean;
}
export interface PartyRoomInfo {
  code: string; title: string; url: string; type?: StreamType; headers?: Record<string, string>;
  state: PartyState; members: number; serverTimeMs: number; allowGuestControl?: boolean;
  locked?: boolean; roster?: PartyRosterPeer[];
  roomName?: string; ambiance?: PartyAmbiance; queue?: PartyQueueItem[]; poll?: PartyPoll | null;
  media?: PartyMediaMeta; relay?: boolean;
}
export interface LocalMediaItem {
  id: string; name: string; title: string; year?: number; season?: number; episode?: number;
  ext: string; size: number; mtimeMs: number; folder: string; streamUrl: string;
  subtitles: Array<{ label: string; url: string }>;
}
export type DebridStatusMap = Record<DebridProvider, SanitizedDebridAccount>;
export interface DebridTestResult { ok: boolean; provider: DebridProvider; username?: string; premium?: boolean; expiresAt?: string; error?: string; }
export interface DebridUnrestrictResult { url: string; filename?: string; sizeBytes?: number; streamType: StreamType; }
export interface PerfDiagnostics {
  nativeLoaded: boolean; nativeOps: string[];
  proxy: { hits: number; misses: number; hitRate: number; segCacheBytes: number; rangeCacheBytes: number; rangeHits: number; rangeCoalesced?: number; prewarmHits?: number; };
  homeCache: { cachedKeys: number; compressedBytes: number; };
  epgPrograms: number; blocklistSize: number; memoryMB: { rss: number; heapUsed: number; }; prewarmHits?: number;
}
export interface DesktopHardwareCaps { gpuAccel: boolean; hevc: boolean; av1: boolean; hdr: boolean; platform: string; }
export interface DesktopLocalFile { path: string; name: string; ext: string; }
export interface HealthInfo {
  ok: boolean; app: string; version: string; platform?: string; siteEngine?: boolean;
  ips: string[]; port: number; adblock: boolean; ffmpeg?: boolean; hasApk?: boolean;
  pinRequired?: boolean; authenticated?: boolean;
}
export type SiteCatalogEntry = { name: string; url: string; group?: string; tags?: string[]; pick?: boolean; index?: boolean; mirrors?: string[] };
export type SiteRule = { adblock?: boolean; nativePlayer?: boolean; warp?: boolean; wins?: number; fails?: number };
export interface HomeBootstrap {
  health: HealthInfo; sourceCount: number; history: ResumeEntry[]; favorites: FavoriteEntry[];
  continueList: ContinueEntry[]; myList: MyListItem[]; watched?: WatchedEntry[]; profile?: UserProfile;
  profilesState?: ProfilesState; warp?: WarpStatus; debridStatus?: DebridStatusMap;
  homeRows?: HomeRowConfig[]; navTabs?: NavTabConfig[]; startTab?: string; autoPlayProfile?: AutoPlayProfile; platforms: PlatformService[];
  hero: CatalogTitle[]; catalogs: { movieNew: CatalogTitle[]; moviePopular: CatalogTitle[]; seriesNew: CatalogTitle[] };
  aioRows: Array<{ type: string; id: string; name: string; extra: string }>;
  sportEvents: SportEvent[]; sportChannels: IptvChannel[];
  studioBrands: Array<{ id: string; name: string; color?: string }>;
  kidsBrands: Array<{ id: string; name: string; color?: string }>;
  sites: { rows: Record<string, SiteCatalogEntry[]>; languages?: Record<string, SiteCatalogEntry[]> };
}
export interface StremioCatalogRef {
  addonUrl: string; addonName: string; type: 'movie' | 'series' | 'anime' | 'tv' | 'channel';
  id: string; name: string; defaultExtra?: string; supportsSearch?: boolean;
}
export interface ProfilesState { activeId: string; active: UserProfile; profiles: UserProfile[]; }
export interface DiscoverInfo {
  app: string; version: string; platform: string; hostname: string; port: number; urls: string[];
  stremioUrl: string | null; pinRequired: boolean;
  capabilities?: { siteEngine?: boolean; stremio?: boolean; sync?: boolean; cast?: boolean; downloads?: boolean };
}
export interface DiscoveredServer {
  url: string; name: string; host?: string; port?: number; version?: string; platform?: string;
  pinRequired?: boolean; stremioUrl?: string | null; source: 'native' | 'mdns' | 'recent' | 'probe';
}
export interface PairStartResult { code: string; expiresAt: number; pairUrl: string; qrSvg: string; }
export interface PairStatusResult { status: 'pending' | 'paired' | 'expired'; serverUrl?: string; pin?: string; deviceName?: string; }
export interface SyncSnapshot {
  exportedAt: number; version: number; resume: Record<string, ResumeEntry>;
  favorites: FavoriteEntry[]; myList: MyListItem[]; playlists: IptvPlaylist[]; sites: SiteSource[];
  watched?: WatchedEntry[];
}
export interface SyncMergeResult {
  ok: boolean; merged: { resume: number; favorites: number; myList: number; playlists: number; sites: number; watched?: number };
  snapshot: SyncSnapshot;
}
export interface PlatformInfo {
  id: string; label: string; isTv: boolean; isMobile: boolean; isIos: boolean;
  isAndroid: boolean; isSafari: boolean; isDesktop: boolean;
}
export interface PlayerRequest {
  url: string; title: string; type?: StreamType; headers?: Record<string, string>;
  site?: string; siteUrl?: string; pageUrl?: string; live?: boolean; fromStart?: boolean;
  seriesKey?: string; tmdb?: string; imdb?: string; poster?: string; backdrop?: string;
  season?: number; episode?: number; anime?: boolean; next?: { url: string; title: string };
  channels?: Array<{ id: string; playlistId: string; name: string; url: string; logo?: string; group?: string; headers?: Record<string, string> }>;
  channelId?: string; forceProxy?: boolean; siteSession?: string; subtitles?: SiteSubtitle[];
  name?: string; qualityHint?: string; ttfbMs?: number; via?: string; autoReRaced?: boolean;
  backups?: Array<{ url: string; type: StreamType; headers?: Record<string, string>; subtitles?: SiteSubtitle[]; host: string; pageUrl: string; qualityLabel?: string; ttfbMs?: number; label?: string; meta?: StreamMetaTags }>;
  raceContext?: {
    sites: RaceSiteInput[]; title: string; year?: string; cacheKey: string; titleKey?: string;
    imdb?: string; tmdb?: string; anime?: boolean; mediaType?: 'movie' | 'series'; season?: number; episode?: number; streamAddons?: string[];
    autoPlayProfile?: AutoPlayProfile;
  };
  startSec?: number; partyCode?: string; partyHostToken?: string;
  chapters?: Array<{ title: string; start: number; end?: number }>;
}
export interface SiteSnapshot {
  id: string; url: string; title: string; step: 'idle' | 'loading' | 'searching' | 'starting' | 'ready' | 'failed';
  message: string; streams: Array<{ url: string; type: string; label?: string; headers?: Record<string, string> }>;
  servers: Array<{ k: string; label: string; kind: string; on: boolean }>;
  subtitles?: SiteSubtitle[]; hasVideo: boolean; blocked: number; challenged?: boolean; error?: string;
}
export interface CastStream {
  url: string; title: string; type?: string; headers?: Record<string, string>; site?: string; startSec?: number;
  imdb?: string; tmdb?: string; mediaType?: 'movie' | 'series'; season?: number; episode?: number;
  poster?: string; backdrop?: string; live?: boolean; subtitles?: Array<{ url: string; lang?: string; label?: string }>;
}
export interface CastDeviceInfo { id: string; kind: 'chromecast' | 'dlna'; name: string; host: string; controlUrl?: string; }
export interface RaceSiteInput {
  url: string; host: string; search?: boolean; query?: string; has4k?: boolean; maxHeight?: number;
  stable?: boolean; directExtract?: boolean; feedScore?: number; avgMs?: number; catalogCoverage?: number; dead?: boolean;
}
export interface RaceRequestPayload {
  sites: RaceSiteInput[]; title?: string; year?: string; cacheKey?: string; titleKey?: string;
  imdb?: string; tmdb?: string; mediaType?: 'movie' | 'series'; season?: number; episode?: number;
  streamAddons?: string[]; preferredHost?: string; preferredUrl?: string; skipSticky?: boolean; manualFirst?: boolean;
  forceFresh?: boolean; maxQuality?: number; meta?: DesktopSiteMeta; autoPlayProfile?: AutoPlayProfile;
  enumerate?: boolean; maxResults?: number; enumerateBudgetMs?: number;
}
export interface RaceResult {
  ok: boolean; raceId: string; winner?: RaceStreamCandidate; backups: RaceStreamCandidate[];
  tried: number; elapsedMs: number; fromCache?: boolean; stickyHit?: boolean; error?: string;
}
export interface RaceProgressEvent {
  raceId: string; activeHosts: string[]; tried: number; total: number;
  bestQuality: string; bestHost: string; elapsedMs: number; streams?: RaceStreamCandidate[];
}
export interface RaceProgressResponse {
  raceId?: string; cacheKey?: string; active: boolean; activeHosts?: string[]; tried?: number;
  total?: number; bestQuality?: string; bestHost?: string; elapsedMs?: number; streams?: RaceStreamCandidate[];
}
export interface HostTelemetry {
  wins: number; fails: number; avgMs: number; avgHeight: number; cooldownUntil: number; challengedUntil: number;
  ewmaTtfbMs?: number; httpWins?: number; probeMs?: number; probeOk?: boolean; probeAt?: number;
}
export interface DesktopSiteMeta { imdb?: string; tmdb?: string; name?: string; poster?: string; backdrop?: string; season?: number; episode?: number; anime?: boolean; }
export interface DesktopBridge {
  openSite(url: string, title?: string, extra?: { search?: string; year?: string; manual?: boolean; meta?: DesktopSiteMeta }): void;
  openSiteChain(sites: Array<{ url: string; host: string; search?: boolean; query?: string }>, title: string, year?: string, meta?: DesktopSiteMeta): void;
  cancelChain(): void;
  onCapturedStreams(cb: (streams: Array<{ url: string; type: string; label?: string; headers?: Record<string, string> }>) => void): (() => void) | void;
  clearCaptured(): void;
  reportPlaying?(): void;
  reportPlayFailed?(): void;
  siteOnlyFallback?(host: string): void;
  scanServers(): void;
  chooseServer(choice: { k: string; label: string; kind: string }): void;
  onServers(cb: (list: Array<{ k: string; label: string; on: boolean; kind: string }>) => void): (() => void) | void;
  onSiteStream(cb: (stream: { url: string; type: string; headers?: Record<string, string>; subtitles?: SiteSubtitle[]; title: string; site?: string; siteUrl?: string; pageUrl?: string } & DesktopSiteMeta) => void): (() => void) | void;
  onSiteSubtitles?(cb: (subs: SiteSubtitle[]) => void): (() => void) | void;
  onChainProgress(cb: (p: { idx: number; total: number; host: string }) => void): (() => void) | void;
  onChainDone(cb: (d: { ok: boolean; host?: string; canceled?: boolean }) => void): (() => void) | void;
  raceSites?(payload: RaceRequestPayload): Promise<RaceResult>;
  warmRace?(payload: RaceRequestPayload): Promise<{ started: boolean; cached: boolean; raceId?: string }>;
  cancelWarmRace?(): void;
  cancelRace?(): void;
  onRaceProgress?(cb: (p: RaceProgressEvent) => void): (() => void) | void;
  onDeepLink?(cb: (url: string) => void): (() => void) | void;
  setPlaybackActive?(active: boolean): void;
  getLanInfo?(): Promise<{ lanUrls: string[]; stremioUrl: string | null; port: number }>;
  platform?: string;
  updateCheck(): Promise<{ ok: boolean; available?: boolean; version?: string; reason?: string }>;
  updateInstall(): Promise<{ ok: boolean; reason?: string }>;
  onUpdateAvailable?: (cb: (info: { version?: string; available?: boolean; downloaded?: boolean; downloadedVersion?: string; downloadPercent?: number; url?: string }) => void) => () => void;
  onUpdateProgress?(cb: (p: { percent: number; bytesPerSecond: number; transferred: number; total: number; version?: string }) => void): (() => void) | void;
  onUpdateDownloaded?(cb: (info: { version: string; available?: boolean; downloaded?: boolean; downloadedVersion?: string; downloadPercent?: number; url?: string }) => void): (() => void) | void;
  toggleFullscreen?(): Promise<boolean>;
  isFullscreen?(): Promise<boolean>;
  onFullscreenChange?: (cb: (fs: boolean) => void) => () => void;
  detectExternalPlayers?(): Promise<Array<{ id: string; name: string }>>;
  openExternalPlayer?(opts: {
    url: string;
    playerId?: string;
    title?: string;
    headers?: Record<string, string>;
    subtitles?: Array<{ url: string; label?: string; lang?: string }>;
    startSec?: number;
  }): Promise<{ ok: boolean; player?: string; error?: string }>;
  showSite?(): void;
  setDiscordPresence?(payload: { title: string; subtitle?: string; playing?: boolean; startMs?: number; endMs?: number } | null): Promise<boolean>;
  getHardwareCaps?(): Promise<DesktopHardwareCaps>;
  openLocalFiles?(): Promise<DesktopLocalFile[]>;
  onLocalDrop?(cb: (files: DesktopLocalFile[]) => void): () => void;
  isDesktop: true;
}

export interface UpdateCheckResult {
  current: string;
  latest?: string;
  url?: string;
  available: boolean;
  checkedAt?: string;
  error?: string;
  downloaded?: boolean;
  downloadedVersion?: string;
  downloadPercent?: number;
}
