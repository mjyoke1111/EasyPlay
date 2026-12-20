/** Shared lightweight adblock, media/manifest detection, and challenge constants for Server & Desktop. */

export const HTTP_RE = /^https?:\/\//i;
export const HTTP_SCHEME_RE = /^https?:/i;
export const ROUTE_SCHEME_RE = /^(?:https?|wss?):/i;
export const SAFE_LOCAL_SCHEME_RE = /^(?:data|blob|about):/i;

export const LIGHT_ASSET_RE = /\.(woff2?|ttf|otf|eot|ico|svg|map)(\?|$)/i;
export const LIGHT_TRACKER_RE =
  /(?:cloudflareinsights\.com|hotjar\.com|clarity\.ms|intercom\.io|disqus\.com|sentry\.io|crisp\.chat|facebook\.net|google-analytics\.com|googletagmanager\.com|doubleclick\.net|segment\.io|mixpanel\.com|amplitude\.com|bugsnag\.com|datadoghq\.com|tawk\.to|zendesk\.com)/i;
export const LIGHT_SEG_RE = /\.(ts|m4s|m4a|aac)(\?|#|$)/i;
export const LIGHT_KEEP_RE = /\.(m3u8|mpd|mp4|png)(\?|#|$)/i;
export const LIGHT_BLOCK_RT = new Set(['font', 'stylesheet', 'ping', 'cspviolationreport']);

export const MANIFEST_CT_RE = /mpegurl|application\/dash\+xml/i;
export const DASH_CT_RE = /dash\+xml/i;
export const STATIC_ASSET_RE = /\.(css|js|woff2?|ttf|otf|svg|ico)(\?|$)/i;
export const CAND_MIME_RE = /^(text\/plain|application\/octet-stream|image\/|$)/i;
export const CAND_URL_RE = /m3u8|mpd|playlist|master|hls|dash|manifest|stream|proxy|embed|chunk|index/i;
export const MEDIA_EXT_RE = /\.(mp4|mkv|webm)$/;
export const VIDEO_CT_RE = /^video\/(mp4|webm|x-matroska)/;
export const HLS_URL_RE = /\.m3u8(\?|#|$)/i;
export const DASH_URL_RE = /\.mpd(\?|#|$)/i;
export const HLS_HEAD_RE = /^\s*#EXTM3U/;
export const MPD_HEAD_RE = /^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/i;
export const MPD_TAG_RE = /<MPD\b/i;
export const HLS_RES_RE = /^\d+x(\d+)$/;
export const MPD_REP_RE = /<Representation\b([^>]+)>/gi;
export const H_ATTR_RE = /\bheight="(\d+)"/i;
export const BW_ATTR_RE = /\bbandwidth="(\d+)"/i;
export const JUNK_QUAL_RE = /^(\d+s|\d+(?:\.\d+)?x|normal)$/i;
export const FATAL_NAV_RE =
  /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_CLOSED|ERR_SSL_|ERR_CERT_|ERR_TUNNEL_CONNECTION_FAILED/i;

export const CHALLENGE_RE = /just a moment|attention required|verify you are human|checking your browser|cf-challenge/i;
export const CHALLENGE_TEXT_RE = /verify you are human|checking your browser before|enable javascript and cookies to continue|ray id/i;
export const CHALLENGE_PROBE_SCRIPT = `(() => {
  const title = (document.title || '').toLowerCase();
  const text = ((document.body && document.body.innerText) || '').slice(0, 4000).toLowerCase();
  if (/just a moment|attention required|verify you are human|checking your browser|cf-challenge/.test(title)) return true;
  if (/verify you are human|checking your browser before|enable javascript and cookies to continue|ray id/.test(text)) return true;
  return Boolean(document.querySelector('#challenge-form,#cf-challenge-running,.cf-browser-verification,[data-translate="checking_browser"]'));
})()`;

export const CHALLENGE_PROBE_JS =
  "(() => { try { return { title: document.title || '', text: (document.body?.innerText || '').slice(0, 1200), form: !!document.querySelector('#challenge-form') }; } catch { return null; } })()";
export const DEAD_PAGE_PROBE_JS =
  "(() => { try { return { text: (document.body?.innerText || '').slice(0, 3000), video: !!document.querySelector('video') }; } catch { return { text: '', video: false }; } })()";
export const DEAD_PAGE_RE = /title (is )?not available|not available|no results|nothing (was )?found|couldn'?t find|could not find/i;

export const MAX_TRIAL_COUNT = 1_000_000;
export const MAX_LATENCY_MS = 120_000;
export const MAX_HEIGHT = 8640;

export function safeFiniteNonNeg(v: unknown, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > max ? max : n;
}
