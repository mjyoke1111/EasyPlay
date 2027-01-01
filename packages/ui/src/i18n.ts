import { useSyncExternalStore } from 'react';
import { lsGet, lsSet } from './storage';
import { buildExtraLocales, TV_LAZY_I18N, type ExtraLang } from './i18n-locales';
import { loadI18nLocales } from './tv-vendor';

export type Lang = 'en' | 'ar' | 'de' | 'es' | 'hi' | 'in' | 'pt';

export const LANGS: Array<{ id: Lang; label: string; rtl?: boolean }> = [
  { id: 'en', label: 'English' },
  { id: 'ar', label: 'العربية', rtl: true },
  { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
  { id: 'hi', label: 'हिन्दी' },
  { id: 'in', label: 'Bahasa Indonesia' },
  { id: 'pt', label: 'Português' }
];

type Dict = Record<string, string>;
const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';
const EXTRA_LANGS: readonly ExtraLang[] = ['de', 'es', 'pt', 'in', 'hi', 'ar'];

const EN_KEY_ROWS: Array<[string, string]> = [
  ["common.clear", "Clear"],
  ["dl.queued", "queued"],
  ["dl.paused", "paused"],
  ["dl.done", "done"],
  ["dl.error", "failed"],
  ["set.checkChannels", "Check channels now"],
  ["set.refreshIptv", "Refresh IPTV channels"],
  ["set.openIptv", "Open the IPTV tab"],
  ["set.openDownloads", "Open Downloads"],
  ["common.search", "Search"],
  ["common.pause", "Pause"],
  ["common.resume", "Resume"],
  ["pl.noEpisodes", "No episode list for this title"],
  ["pl.otherScreens", "Other easyPLAY screens"],
  ["pl.noServers", "The page listed no servers"],
  ["pl.singleQuality", "Single quality stream"],
  ["pl.noAudio", "No alternate audio tracks"],
  ["pl.osHint", "Search OpenSubtitles (needs an API key in Settings)"],
  ["pl.subHint", "Position: + moves them up. Timing: + shows them later. Saved for every video."],
  ["pl.color", "Color"],
  ["pl.tuning", "Picture and sound tuning - saved on this device"],
  ["pl.contrast", "Contrast"],
  ["pl.saturation", "Saturation"],
  ["pl.hue", "Hue"],
  ["pl.boost", "Volume boost"],
  ["pl.casting", "Casting to"],
  ["pl.castFail", "Cast failed"],
  ["pl.dlStarted", "Download started - see Downloads"],
  ["pl.noIntro", "No series context for intro markers"],
  ["pl.upNext", "Up next"],
  ["pl.resumed", "Resumed from"],
  ["pl.newServer", "New server - playing"],
  ["pl.introSkipped", "Intro skipped"],
  ["pl.marked", "Marked as watched"],
  ["pl.pickSub", "Pick a subtitle file first"],
  ["pl.syncFail", "Could not line the subtitles up - try Timing in Subtitle settings"],
  ["pl.synced", "Subtitles synced"],
  ["pl.brightness", "Brightness"],
  ["pl.waiting", "Waiting for"],
  ["pl.accept", "to accept…"],
  ["pl.subs", "Subtitles"],
  ["pl.switching", "Switching to"],
  ["pl.needBrowser", "Server switching needs the site browser"],
  ["title.episodes", "Episodes"],
  ["title.watchOn", "Watch on"],
  ["title.moreLikeThis", "More like this"],
  ["title.trailer", "Trailer"],
  ["player.speed", "Speed"],
  ["player.searchSubs", "Search subtitles"],
  ["iptv.intro", "M3U playlists, Xtream Codes and Stalker portals. Channels are checked in the background; offline ones stay out of the lists until you bring them back."],
  ["dl.intro", "HLS and DASH streams are saved as MP4. Files land in the server data folder (downloads/). Downloads keep going while you watch something else."],
  ["dl.noFfmpeg", "ffmpeg is not installed, so HLS keeps its .ts"],
  ["desc.sources", "Where sites, channels and title links come from"],
  ["desc.browser", "Smooth video, ad blocking and the sites you exempted"],
  ["desc.country", "Your country first on Home"],
  ["desc.connection", "Proxy, WARP and the server address"],
  ["desc.player", "Intro skipping, subtitles, quality and resume"],
  ["desc.iptv", "M3U, Xtream Codes and Stalker portals"],
  ["desc.downloads", "Where downloads go and how many parts at once"],
  ["desc.data", "Clear what easyPLAY kept for you"],
  ["desc.updates", "Ask GitHub for a newer release"],
  ["desc.lang", "The language of this app"],
  ["first.title", "Nothing to watch from yet"],
  ["first.body", "easyPLAY ships with no sites and no channels - you bring them."],
  ["first.sources", "Open Sources"],
  ["first.iptv", "Add an IPTV playlist"],
  ["browse.address", "Address or search"],
  ["browse.play", "Play the captured stream"],
  ["search.placeholder", "Movies, series, channels or sites…"],
  ["search.channels", "Channels"],
  ["search.sites", "Sites"],
  ["search.recent", "Recent"],
  ["nav.home", "Home"],
  ["nav.movies", "Movies"],
  ["nav.tv", "TV"],
  ["nav.sports", "Sports"],
  ["nav.anime", "Anime"],
  ["nav.iptv", "IPTV"],
  ["nav.kids", "Kids"],
  ["nav.downloads", "Downloads"],
  ["nav.settings", "Settings"],
  ["nav.search", "Search"],
  ["pl.reconnecting", "Reconnecting… {n} of {max}"],
  ["pl.channelOffline", "Channel is offline"],
  ["net.offlineTitle", "No connection"],
  ["net.offlineBody", "easyPLAY cannot reach its server. Check the connection and restart the app."],
  ["net.offlineRetry", "Try again"],
  ["home.continue", "Continue watching"],
  ["home.myList", "My list"],
  ["home.services", "Streaming services"],
  ["home.movies", "Movies"],
  ["home.tvShows", "TV Shows"],
  ["home.anime", "Anime"],
  ["home.favorites", "Favorites"],
  ["home.more", "More"],
  ["home.kids", "Kids"],
  ["common.play", "Play"],
  ["common.save", "Save"],
  ["player.settings", "Settings"],
  ["player.quality", "Quality"],
  ["player.audio", "Audio / Dub"],
  ["player.subtitles", "Subtitles"],
  ["player.servers", "Servers"],
  ["player.episodes", "Episodes"],
  ["player.previous", "Previous"],
  ["player.next", "Next"],
  ["player.pip", "Picture in picture"],
  ["player.fromStart", "From the start"],
  ["player.download", "Download this stream"],
  ["player.mute", "Mute"],
  ["player.unmute", "Unmute"],
  ["player.fullscreen", "Fullscreen"],
  ["player.subSettings", "Subtitle settings"],
  ["settings.sources", "Sources"],
  ["settings.country", "Region"],
  ["settings.connection", "Connection"],
  ["settings.player", "Player"],
  ["settings.iptv", "IPTV"],
  ["settings.tracking", "Tracking"],
  ["settings.downloads", "Downloads"],
  ["settings.data", "Your data"],
  ["settings.updates", "Updates"],
  ["settings.about", "About"],
  ["settings.language", "Language"],
  ["update.available", "easyPLAY v{v} is available"],
  ["update.ready", "easyPLAY v{v} is ready to install"],
  ["update.downloading", "Downloading easyPLAY v{v}…"],
  ["update.current", "You have v{v}"],
  ["update.now", "Update now"],
  ["update.install", "Install update"],
  ["update.restart", "Restart & update"],
  ["update.get", "Get update"],
  ["update.dismiss", "Dismiss"]
];

const EN_BYO_KEY_ROWS: Array<[string, string]> = IS_BYO_SOURCES
  ? [
  ["about.body", "easyPLAY - a Bring-Your-Own-Sources media player for Smart TVs. Free, no ads, no account. It ships with no content and no built-in sources: add your own IPTV playlists, direct streams, or Stremio addons, or connect to your local easyPLAY server."],
  ["sites.hint", "No sources added yet. Open Settings → Sources or connect your easyPLAY server."],
  ["first.addIndex", "Add a source index"]
    ]
  : [
  ["about.body", "easyPLAY - any streaming site, a real player. Free, no ads, no account. MIT licensed. It ships with no content and no sources: you bring both. The server is local: nothing is sent anywhere except to the sites you open."],
  ["sites.hint", "No site list imported yet. Settings, Sources adds the easyPLAY source index."],
  ["first.addIndex", "Add the easyPLAY index"]
    ];

const DICTS: Record<Lang, Dict> = { en: {}, ar: {}, de: {}, es: {}, hi: {}, in: {}, pt: {} };
for (let r = 0; r < EN_KEY_ROWS.length; r++) {
  DICTS.en[EN_KEY_ROWS[r][0]] = EN_KEY_ROWS[r][1];
}
for (let r = 0; r < EN_BYO_KEY_ROWS.length; r++) {
  DICTS.en[EN_BYO_KEY_ROWS[r][0]] = EN_BYO_KEY_ROWS[r][1];
}

const TEXT: Partial<Record<Lang, Dict>> = { de: {}, es: {}, pt: {}, in: {}, hi: {}, ar: {} };

export const I18N_KEYS: readonly string[] = [...EN_KEY_ROWS, ...EN_BYO_KEY_ROWS].map((row) => row[0]);
export let I18N_TEXT_KEYS: readonly string[] = [];

const STORAGE = 'easyplay.lang';
const listeners = new Set<() => void>();
let localeVersion = 0;
let extraLoaded = false;
let extraLoading: Promise<void> | null = null;

function emitLang(): void {
  localeVersion += 1;
  for (const fn of listeners) fn();
}

function applyExtraLocales(data: ReturnType<typeof buildExtraLocales>): void {
  for (let i = 0; i < EXTRA_LANGS.length; i++) {
    const lang = EXTRA_LANGS[i];
    if (data.dicts[lang]) Object.assign(DICTS[lang], data.dicts[lang]);
    if (data.text[lang] && TEXT[lang]) Object.assign(TEXT[lang]!, data.text[lang]);
  }
  if (Array.isArray(data.textKeys) && data.textKeys.length > 0) {
    I18N_TEXT_KEYS = data.textKeys;
  }
  extraLoaded = true;
}

if (!TV_LAZY_I18N) {
  applyExtraLocales(buildExtraLocales(IS_BYO_SOURCES));
}

function ensureExtraLocales(): Promise<void> {
  if (extraLoaded) return Promise.resolve();
  if (!TV_LAZY_I18N) {
    applyExtraLocales(buildExtraLocales(IS_BYO_SOURCES));
    return Promise.resolve();
  }
  if (!extraLoading) {
    extraLoading = loadI18nLocales()
      .then((m) => {
        applyExtraLocales(m.buildExtraLocales(IS_BYO_SOURCES));
        emitLang();
      })
      .catch(() => {
        extraLoading = null;
      });
  }
  return extraLoading;
}

function initialLang(): Lang {
  const saved = lsGet(STORAGE) as Lang | null;
  if (saved && DICTS[saved]) return saved;
  try {
    const nav = (navigator.language || 'en').slice(0, 2).toLowerCase();
    if (nav === 'id') return 'in';
    if (DICTS[nav as Lang]) return nav as Lang;
  } catch { /* navigator unavailable */ }
  return 'en';
}

let current: Lang = initialLang();

function apply(): void {
  try {
    document.documentElement.lang = current;
    document.documentElement.dir = current === 'ar' ? 'rtl' : 'ltr';
  } catch { /* no document */ }
}
apply();
if (TV_LAZY_I18N && current !== 'en') {
  void ensureExtraLocales();
}

export function setLang(lang: Lang): void {
  if (!DICTS[lang]) return;
  current = lang;
  lsSet(STORAGE, lang);
  apply();
  emitLang();
  if (TV_LAZY_I18N && lang !== 'en' && !extraLoaded) {
    void ensureExtraLocales();
  }
}

export function t(key: string): string {
  return DICTS[current][key] ?? DICTS.en[key] ?? key;
}

export function tt(english: string): string {
  return TEXT[current]?.[english] ?? english;
}

export function getDictForLang(lang: Lang): Readonly<Dict> {
  return DICTS[lang];
}

export function getTextDictForLang(lang: Lang): Readonly<Dict> {
  if (lang === 'en') {
    const out: Dict = {};
    for (let i = 0; i < I18N_TEXT_KEYS.length; i++) out[I18N_TEXT_KEYS[i]] = I18N_TEXT_KEYS[i];
    return out;
  }
  return TEXT[lang] ?? {};
}

export function useLang(): Lang {
  useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => localeVersion
  );
  return current;
}
