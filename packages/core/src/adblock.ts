/** Ad / tracker blocking and stream URL filtering (hot path: zero-URL-alloc host check). */

export const BLOCKED_HOSTS: string[] = [
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'google-analytics.com',
  'googletagmanager.com', 'googletagservices.com', 'adservice.google.com', 'pagead2.googlesyndication.com',
  'tpc.googlesyndication.com', 'adnxs.com', 'adsrvr.org', 'rubiconproject.com', 'pubmatic.com',
  'openx.net', 'criteo.com', 'criteo.net', 'casalemedia.com', 'smartadserver.com', 'adform.net',
  'yieldmo.com', 'indexww.com', 'sharethrough.com', 'spotxchange.com', 'teads.tv', 'outbrain.com',
  'taboola.com', 'zedo.com', 'adroll.com', 'sitescout.com', 'contextweb.com', '33across.com',
  'bidswitch.net', 'media.net', 'amazon-adsystem.com', 'moatads.com', 'doubleverify.com',
  'adsafeprotected.com', 'scorecardresearch.com', 'quantserve.com', '2mdn.net', 'ads.yahoo.com',
  'adtechus.com', 'atwola.com', 'popads.net', 'popcash.net', 'popmyads.com', 'adcash.com',
  'propellerads.com', 'propellerclick.com', 'adskeeper.com', 'adskeeper.co.uk', 'hilltopads.net',
  'hilltopads.com', 'clickadu.com', 'onclickmega.com', 'onclickperformance.com', 'onclickalgo.com',
  'onclickpredictiv.com', 'onclasrv.com', 'mc.yandex.ru', 'yadro.ru', 'histats.com', 'revcontent.com',
  'adsco.re', 'adsterra.com', 'adsterratech.com', 'mixpanel.com', 'segment.io', 'segment.com',
  'amplitude.com', 'hotjar.com', 'mouseflow.com', 'fullstory.com', 'newrelic.com', 'nr-data.net',
  'bugsnag.com', 'sentry-cdn.com', 'crashlytics.com', 'clarity.ms', 'bat.bing.com', 'px.ads.linkedin.com',
  'connect.facebook.net', 'facebook.net', 'analytics.twitter.com', 'static.ads-twitter.com',
  'ads.pinterest.com', 'events.redditmedia.com', 'analytics.tiktok.com', 'onesignal.com',
  'pushcrew.com', 'pushwoosh.com', 'izooto.com', 'truepush.com', 'sendpulse.com', 'notix.co',
  'coinzilla.com', 'a-ads.com', 'bitmedia.io', 'zeropark.com', 'trafficjunky.net', 'trafficstars.com',
  'juicyads.com', 'exoclick.com', 'exosrv.com'
];

const BLOCKED_HOST_SET = new Set<string>(BLOCKED_HOSTS);
const BLOCKED_PATH_RE = /\/ads?\/|\/adserver\/|[?&]ad_type=|popunder|pop_ad/i;
const MANIFEST_EXT_RE = /\.(?:json|webmanifest)$/;
const MEDIA_EXT_RE = /\.(?:m3u8|mpd|mp4|webm|ts|m4s|mkv|avi|flv)$/;
const ENCODED_MEDIA_EXT_RE = /(?:\.|%2e)(?:m3u8|mpd|flv|mp4|mkv|webm)(?=[?&%#]|$)/i;
const MEDIA_HINT_A_RE = /m3u8|mpd|manifest|playlist/;
const MEDIA_HINT_B_RE = /video|stream|media|hls|dash|proxy|embed/;

/** True when the URL should be blocked as an ad or tracker (zero-URL-allocation fast path). */
export function isBlockedUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  const sep = url.indexOf('://');
  if (sep <= 0) return false;
  const c0 = url.charCodeAt(0) | 32;
  if (c0 < 97 || c0 > 122) return false;
  let start = sep + 3;
  const len = url.length;
  let authEnd = len;
  let at = -1;
  let colon = -1;
  let hasUpper = false;
  for (let i = start; i < len; i++) {
    const c = url.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) { authEnd = i; break; }
    if (c === 64) { at = i; colon = -1; hasUpper = false; }
    else if (c === 58 && colon === -1) colon = i;
    else if (c >= 65 && c <= 90) hasUpper = true;
    else if (c <= 32) return false;
  }
  if (at >= 0) start = at + 1;
  if (start >= authEnd) return false;
  let end = authEnd;
  if (url.charCodeAt(start) === 91) {
    const rb = url.indexOf(']', start);
    if (rb < 0 || rb >= authEnd) return false;
    if (rb + 1 < authEnd && url.charCodeAt(rb + 1) !== 58) return false;
    return authEnd + 4 <= len && BLOCKED_PATH_RE.test(url.slice(authEnd));
  }
  if (colon >= 0) end = colon;
  while (end > start && url.charCodeAt(end - 1) === 46) end--;
  if (end <= start) return false;

  const host = hasUpper ? url.slice(start, end).toLowerCase() : url.slice(start, end);
  if (BLOCKED_HOST_SET.has(host)) return true;
  const lastDot = host.lastIndexOf('.');
  if (lastDot > 0) {
    for (let dot = host.indexOf('.'); dot !== -1 && dot < lastDot; dot = host.indexOf('.', dot + 1)) {
      if (BLOCKED_HOST_SET.has(host.slice(dot + 1))) return true;
    }
  }
  if (host.charCodeAt(0) === 97 && host.charCodeAt(1) === 100) {
    const c2 = host.charCodeAt(2);
    if (c2 === 46 || (c2 === 115 && (host.charCodeAt(3) === 46 || host.startsWith('adserver.') || host.startsWith('adservers.')))) {
      return true;
    }
  }
  return authEnd + 4 <= len && BLOCKED_PATH_RE.test(url.slice(authEnd));
}

/** Heuristic: URL looks like an image-hosted file that might disguise a TS stream (Easy Play Unpng). */
export const IMAGE_STREAM_RE =
  /\.(png|jpe?g|webp|gif)(\?|#|$)|\/\/([^/]+\.)?(imgur\.com|catbox\.moe|imgbb\.|iili\.io|pixhost\.)/i;

export function isImageStreamUrl(url: string): boolean {
  return IMAGE_STREAM_RE.test(url);
}

function stripQueryHash(s: string): string {
  const q = s.indexOf('?');
  const h = s.indexOf('#');
  const cut = q === -1 ? h : h === -1 ? q : q < h ? q : h;
  return cut === -1 ? s : s.slice(0, cut);
}

/** True when the URL looks like a video stream (HLS/DASH/progressive media). */
export function isLikelyMediaUrl(url: string): boolean {
  const low = url.toLowerCase();
  const clean = stripQueryHash(low);
  if (MANIFEST_EXT_RE.test(clean)) return false;
  if (MEDIA_EXT_RE.test(clean) || ENCODED_MEDIA_EXT_RE.test(low)) return true;
  return MEDIA_HINT_A_RE.test(low) && MEDIA_HINT_B_RE.test(low);
}

/** Filter raw stream URLs: drop ads, dedupe, keep media types, sort HLS/DASH first in O(N). */
export function filterStreamUrls(urls: string[], adblock: boolean): string[] {
  const seen = new Set<string>();
  const hls: string[] = [];
  const dash: string[] = [];
  const prog: string[] = [];
  const other: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i].trim();
    if (!url || seen.has(url) || (adblock && isBlockedUrl(url))) continue;
    const low = url.toLowerCase();
    const clean = stripQueryHash(low);
    if (MANIFEST_EXT_RE.test(clean)) continue;
    const isMedia = MEDIA_EXT_RE.test(clean) || ENCODED_MEDIA_EXT_RE.test(low) || (MEDIA_HINT_A_RE.test(low) && MEDIA_HINT_B_RE.test(low));
    if (!isMedia) continue;
    seen.add(url);
    if (clean.indexOf('.m3u8') !== -1) hls.push(url);
    else if (clean.indexOf('.mpd') !== -1) dash.push(url);
    else if (clean.endsWith('.mp4') || clean.endsWith('.webm')) prog.push(url);
    else other.push(url);
  }
  return hls.concat(dash, prog, other);
}
