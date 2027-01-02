package app.easyplay.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.regex.*;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * On-device Android stream sniffer, parallel site racer, and interactive ad-blocked
 * site browser overlay. Eliminates any dependency on an external PC server.
 */
public final class NativeSiteEngine {
  private static final String DESKTOP_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  private static final Pattern HTTP_STREAM_RE =
      Pattern.compile("https?://[^\"'\\s<>\\\\)]+\\.(?:m3u8|mpd|mp4|webm)(?:\\?[^\"'\\s<>\\\\)]*)?", Pattern.CASE_INSENSITIVE);
  private static final Pattern ENCODED_STREAM_RE =
      Pattern.compile("https?%3A%2F%2F[^\"'\\s<>\\\\)]+\\.(?:m3u8|mpd|mp4|webm)(?:%3F[^\"'\\s<>\\\\)]*)?", Pattern.CASE_INSENSITIVE);
  private static final Pattern PACKER_HEAD_RE = Pattern.compile(
      "eval\\(\\s*function\\s*\\(\\s*p\\s*,\\s*a\\s*,\\s*c\\s*,\\s*k\\s*,\\s*e\\s*,\\s*[dr]\\s*\\)\\s*\\{");
  private static final int MAX_PACKER_BODY_LEN = 600;
  private static final int MAX_PACKER_STR_LEN = 180_000;
  private static final int MAX_PACKER_BLOCKS = 3;
  private static final Pattern PACKER_TOK_RE = Pattern.compile("\\b[0-9a-zA-Z]+\\b");
  private static final Pattern PIPE_SPLIT_RE = Pattern.compile("\\|");
  private static final Pattern IFRAME_SRC_RE =
      Pattern.compile("<iframe\\b[^>]*\\b(?:src|data-src|data-lazy-src)\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern SKIP_IFRAME_RE = Pattern.compile(
      "(?:googletagmanager|doubleclick|googlesyndication|facebook\\.com|twitter\\.com|youtube(?:-nocookie)?\\.com/embed|youtu\\.be|vimeo\\.com|dailymotion\\.com|imdb\\.com/video|disqus\\.com|challenges\\.cloudflare\\.com|hcaptcha\\.com|recaptcha\\.net|about:blank|javascript:)",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern TRAILER_EMBED_URL_RE = Pattern.compile(
      "(?:^|[./])(?:googlevideo\\.com|youtube\\.com/embed|youtube-nocookie\\.com/embed|youtu\\.be|imdb\\.com/video)(?:$|[/?#&:])",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern TRAILER_KEYWORD_URL_RE = Pattern.compile(
      "(?:^|[/._\\-?&\\s=+]|%2[fFeEdD]|%5[fF]|%20)(trailer|trailers|teaser|teasers|promo|promos|preroll|pre-roll|bumper|bumpers|preview|previews|sample|samples|featurette|behind[._ -]?the[._ -]?scenes|sizzle[._ -]?reel|tv[._ -]?spot)(?:$|[/._\\-?&\\s=+]|%2[fFeEdD]|%5[fF]|%20)",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern SEARCH_PARAM_RE =
      Pattern.compile("[?&](?:q|s|query|search|keyword)=", Pattern.CASE_INSENSITIVE);

  private static Set<String> setOf(String... items) { return new HashSet<>(Arrays.asList(items)); }

  private static final Set<String> FAST_SKIP_HOSTS = setOf(
      "cloudflareinsights.com", "hotjar.com", "clarity.ms", "intercom.io", "disqus.com",
      "sentry.io", "crisp.chat", "facebook.net", "google-analytics.com", "googletagmanager.com",
      "doubleclick.net", "segment.io", "mixpanel.com", "tawk.to", "zendesk.com");
  private static final Set<String> STATIC_CDN_HOSTS = setOf(
      "cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "fonts.googleapis.com",
      "fonts.gstatic.com", "static.cloudflareinsights.com", "www.googletagmanager.com",
      "www.google-analytics.com", "media.tenor.com", "giphy.com", "avatars.githubusercontent.com");
  private static final Set<String> FAST_SKIP_EXTS = setOf(
      "woff", "woff2", "ttf", "otf", "eot", "svg", "ico", "jpg", "jpeg", "webp", "gif",
      "avif", "bmp", "map", "mp3", "ogg", "wav", "opus", "webmanifest");
  private static final Set<String> SEGMENT_EXTS = setOf("ts", "m4s", "m4a", "aac");
  private static final Set<String> NON_MEDIA_EXTS = setOf("css", "woff", "woff2", "svg", "png", "jpg", "jpeg", "webp", "gif", "ico", "ts", "m4s", "key");
  private static final Set<String> MEDIA_EXTS = setOf("m3u8", "mpd", "mp4", "webm");

  static final String AUTO_PLAY_JS =
      "(function(){"
          + "if(!window.__epHookInstalled){window.__epHookInstalled=true;"
          + "var promoRe=/(?:^|[\\/.\\-_?&\\s=+])(promo|promos|preroll|pre-roll|bumper|bumpers|trailer|trailers|teaser|teasers|preview|previews|sample|samples|featurette|clip|behind[._ -]?the[._ -]?scenes|sizzle[._ -]?reel|tv[._ -]?spot)(?:$|[\\/.\\-_?&\\s=+])|(?:googlevideo\\.com|youtube\\.com\\/embed|youtube-nocookie\\.com\\/embed|youtu\\.be|imdb\\.com\\/video)/i;"
          + "var mediaRe=/(\\.(m3u8|mpd|mp4|webm|m4v)(\\?|#|$)|mpegurl|dash\\+xml|\\/master\\.txt|\\/playlist\\.txt|\\/index\\.txt|m3u8-proxy|hls-proxy|\\/hls\\/|%2em3u8|%2empd|format=m3u8|type=hls|mime=video)/i;"
          + "var skipRe=/\\.(css|woff2?|ttf|otf|eot|svg|ico|png|jpe?g|gif|webp|ts|m4s|vtt|srt)(\\?|#|$)/i;"
          + "var seen=window.__epSeenStreams||(window.__epSeenStreams={});"
          + "var origAtob=typeof window.atob==='function'?window.atob:null;"
          + "function absUrl(u){try{return new URL(String(u),location.href).href;}catch(e){return '';}}"
          + "function repMedia(u,man){"
          + "var f=absUrl(u);if(!f||f.indexOf('http')!==0||promoRe.test(f)||skipRe.test(f))return;"
          + "var k=f+(man?'|M':'');if(seen[k])return;seen[k]=1;"
          + "try{if(man&&window.EPPageSniff&&window.EPPageSniff.onManifest){window.EPPageSniff.onManifest(f,location.href,man);return;}"
          + "if(window.EPPageSniff&&window.EPPageSniff.onMedia)window.EPPageSniff.onMedia(f,location.href);}catch(e){}}"
          + "function sniffTxt(u,txt){"
          + "if(!txt||typeof txt!=='string')return;"
          + "var head=txt.slice(0,256).replace(/^\\uFEFF/,'').trim();"
          + "if(/^#EXTM3U/i.test(head)||/^(<\\?xml[^>]*>\\s*)?<MPD[\\s>]/i.test(head)){repMedia(u,txt.length<=524288?txt:'');return;}"
          + "var s=txt.slice(0,131072);"
          + "if(s.indexOf('.m3u8')!==-1||s.indexOf('.mpd')!==-1||s.indexOf('.mp4')!==-1||s.indexOf('.webm')!==-1||s.indexOf('aHR0c')!==-1){"
          + "var un=s.replace(/\\\\\\//g,'/').replace(/\\\\u002[fF]/g,'/');"
          + "var ms=un.match(/https?:\\/\\/[^\"'\\s<>\\\\)]+\\.(?:m3u8|mpd|mp4|webm)(?:\\?[^\"'\\s<>\\\\)]*)?/gi);"
          + "if(ms){for(var i=0;i<Math.min(ms.length,10);i++)repMedia(ms[i]);}"
          + "if(origAtob&&s.indexOf('aHR0c')!==-1){"
          + "var bs=s.match(/aHR0c[A-Za-z0-9+\\/_=-]{16,512}/g);"
          + "if(bs){for(var j=0;j<Math.min(bs.length,6);j++){try{var dec=origAtob.call(window,bs[j].replace(/-/g,'+').replace(/_/g,'/'));"
          + "if(dec&&/^https?:\\/\\//i.test(dec)&&mediaRe.test(dec))repMedia(dec);}catch(e){}}}}}}"
          + "function sniffPerf(){try{var rs=performance.getEntriesByType('resource');"
          + "for(var i=Math.max(0,rs.length-32);i<rs.length;i++){var ru=String(rs[i].name||'');"
          + "if(ru&&mediaRe.test(ru)&&!skipRe.test(ru)&&!promoRe.test(ru))repMedia(ru);}}catch(e){}}"
          + "window.__epSniffPerf=sniffPerf;"
          + "if(origAtob){try{window.atob=function(str){var out=origAtob.call(this,str);"
          + "try{if(typeof out==='string'&&out.length>10&&out.length<16384&&(out.indexOf('http')!==-1||out.indexOf('#EXTM3U')!==-1))sniffTxt(location.href,out);}catch(e){}"
          + "return out;};}catch(e){}}"
          + "try{var xo=XMLHttpRequest.prototype.open,xs=XMLHttpRequest.prototype.send;"
          + "XMLHttpRequest.prototype.open=function(m,u){this.__epUrl=u?String(u):'';return xo.apply(this,arguments);};"
          + "XMLHttpRequest.prototype.send=function(){if(!this.__epHooked){this.__epHooked=true;"
          + "this.addEventListener('load',function(){try{var u=this.responseURL||this.__epUrl||'';"
          + "if(u&&mediaRe.test(u)&&!skipRe.test(u))repMedia(u);"
          + "var rt=this.responseType;if(rt===''||rt==='text')sniffTxt(u,String(this.responseText||'').slice(0,524288));"
          + "else if(rt==='arraybuffer'&&this.response&&this.response.byteLength>0&&this.response.byteLength<524288){"
          + "sniffTxt(u,new TextDecoder().decode(new Uint8Array(this.response)));}}catch(e){}});}return xs.apply(this,arguments);};}catch(e){}"
          + "try{if(typeof window.fetch==='function'){var fo=window.fetch;"
          + "window.fetch=function(inp){var reqU=typeof inp==='string'?inp:(inp&&inp.url?String(inp.url):'');"
          + "var p=fo.apply(this,arguments);p.then(function(r){try{var ru=(r&&r.url)||reqU||'';"
          + "if(ru&&mediaRe.test(ru)&&!skipRe.test(ru)&&r.ok)repMedia(ru);"
          + "var ct=(r&&r.headers&&r.headers.get('content-type'))||'';var len=+(r&&r.headers&&r.headers.get('content-length')||0);"
          + "if(!r||!r.clone||/font|css|audio|video\\/mp2t|image/i.test(ct)||skipRe.test(ru)||len>524288)return;"
          + "r.clone().text().then(function(t){sniffTxt(ru,t);}).catch(function(){});}catch(e){}}).catch(function(){});return p;};}}catch(e){}"
          + "try{var md=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');"
          + "if(md&&md.configurable&&md.set){Object.defineProperty(HTMLMediaElement.prototype,'src',{configurable:true,enumerable:md.enumerable,get:md.get,"
          + "set:function(v){try{var s=String(v||'');if(/^https?:/i.test(s))repMedia(s);else if(/^blob:/i.test(s))setTimeout(sniffPerf,150);}catch(e){}return md.set.call(this,v);}});}"
          + "var ma=HTMLMediaElement.prototype.setAttribute;HTMLMediaElement.prototype.setAttribute=function(n,v){"
          + "try{if(String(n).toLowerCase()==='src'){var s=String(v||'');if(/^https?:/i.test(s))repMedia(s);else if(/^blob:/i.test(s))setTimeout(sniffPerf,150);}}catch(e){}"
          + "return ma.apply(this,arguments);};"
          + "var sd=Object.getOwnPropertyDescriptor(HTMLSourceElement.prototype,'src');"
          + "if(sd&&sd.configurable&&sd.set){Object.defineProperty(HTMLSourceElement.prototype,'src',{configurable:true,enumerable:sd.enumerable,get:sd.get,"
          + "set:function(v){try{var s=String(v||'');if(/^https?:/i.test(s))repMedia(s);}catch(e){}return sd.set.call(this,v);}});}}catch(e){}}"
          + "if(window.__epInjected)return;window.__epInjected=true;"
          + "try{window.open=function(){return null;};}catch(e){}"
          + "window.__epPlayClicks=0;window.__epLastPlayAt=0;window.__epDismissClicks=0;window.__epLastDismissAt=0;window.__epEpPickAttempts=0;window.__epLastEpPickAt=0;"
          + "function isVis(e){if(!e||!e.getBoundingClientRect)return false;var r=e.getBoundingClientRect();if(r.width<14||r.height<14)return false;"
          + "var s=getComputedStyle(e);return s.display!=='none'&&s.visibility!=='hidden'&&+s.opacity>0.05;}"
          + "function onTop(e){var r=e.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2;"
          + "if(cy<0||cy>window.innerHeight||cx<0||cx>window.innerWidth)return false;var t=document.elementFromPoint(cx,cy);return !t||t===e||e.contains(t)||t.contains(e);}"
          + "function safeClick(e){try{for(var i=0,ts=['pointerdown','mousedown','pointerup','mouseup'];i<ts.length;i++){"
          + "e.dispatchEvent(new MouseEvent(ts[i],{bubbles:true,cancelable:true,view:window}));}e.click();}catch(ex){}}"
          + "function dismissPopups(){var now=Date.now();if(window.__epDismissClicks>=8||now-window.__epLastDismissAt<350)return false;"
          + "var dw=/^(skip|skip tour|skip guide|skip tutorial|skip all|close|got it!?|dismiss|no,? thanks|not now|maybe later|ok(ay)?|i understand|understood|accept( all)?|agree|continue( to site)?|x|×|✕|✖)$/i;"
          + "var bw=/intro|recap|opening|ending|credits|discord|telegram|reddit|patreon|ko-?fi|subscribe|download|login|sign/i;"
          + "var btns=document.querySelectorAll('button,[role=button],a,.modal-close,.skip-btn,[aria-label*=\"close\" i]');"
          + "for(var i=0;i<Math.min(btns.length,160);i++){var b=btns[i];if(b.__epDismissed||!isVis(b))continue;"
          + "if(b.tagName==='A'&&b.hostname&&b.hostname!==location.hostname)continue;if(b.getAttribute('target')==='_blank')continue;"
          + "var own=(b.innerText||b.textContent||'').trim().replace(/\\s+/g,' ');var aria=(b.getAttribute('aria-label')||b.title||'').trim();"
          + "if(bw.test(own)||bw.test(aria)||bw.test(b.href||''))continue;"
          + "var inMod=!!b.closest('[role=dialog],[role=alertdialog],[aria-modal=true],[class*=\"modal\" i],[class*=\"popup\" i],[class*=\"tour\" i],[class*=\"onboard\" i],[class*=\"tutorial\" i],[class*=\"cookie\" i],[class*=\"consent\" i],[class*=\"banner\" i]');"
          + "var isSel=b.matches('.modal-close,.skip-btn,[aria-label*=\"close\" i]');"
          + "if((dw.test(own)||dw.test(aria)||(inMod&&isSel&&own.length<=24))&&onTop(b)){"
          + "b.__epDismissed=true;window.__epDismissClicks++;window.__epLastDismissAt=now;safeClick(b);return true;}}"
          + "var ovs=document.querySelectorAll('div,section,aside,[role=dialog],[aria-modal=true]');"
          + "for(var d=0;d<Math.min(ovs.length,80);d++){var n=ovs[d];if(n===document.body||n===document.documentElement||n.querySelector('video'))continue;"
          + "var st=getComputedStyle(n);if((st.position==='fixed'||st.position==='absolute')&&Number(st.zIndex||0)>=999&&n.offsetWidth>window.innerWidth*0.6&&n.offsetHeight>window.innerHeight*0.5&&n.querySelectorAll('*').length<=350){"
          + "n.style.setProperty('display','none','important');}}return false;}"
          + "function selectSeriesEp(){var s=Number(window.__epTargetSeason||0),e=Number(window.__epTargetEpisode||0);if(!(s>0&&e>0))return false;"
          + "if(/[?&](?:season|s)=0*\\d+.*[?&](?:episode|ep|e)=0*\\d+|[?&](?:episode|ep|e)=0*\\d+.*[?&](?:season|s)=0*\\d+|\\/tv\\/\\d+\\/\\d+\\/\\d+|\\/series\\/\\d+\\/\\d+\\/\\d+|\\/s\\d+[\\/_-]?e\\d+/i.test(location.href))return false;"
          + "var vids=document.querySelectorAll('video');for(var vi=0;vi<vids.length;vi++){if(!vids[vi].paused&&(vids[vi].currentSrc||vids[vi].src))return false;}"
          + "var epKey=s+':'+e;if(window.__epPickedEpKey===epKey)return false;var now=Date.now();"
          + "if(window.__epEpPickAttempts>=12||now-window.__epLastEpPickAt<600)return false;"
          + "window.__epEpPickAttempts++;window.__epLastEpPickAt=now;"
          + "var sRe=new RegExp('^(season|s)\\\\s*0*'+s+'(?![0-9])','i');"
          + "var sels=document.querySelectorAll('select');for(var si=0;si<sels.length;si++){var sel=sels[si];for(var oi=0;oi<sel.options.length;oi++){"
          + "if(sRe.test((sel.options[oi].text||'').trim())){if(sel.selectedIndex!==oi){try{var setV=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;"
          + "setV.call(sel,sel.options[oi].value);sel.dispatchEvent(new Event('input',{bubbles:true}));sel.dispatchEvent(new Event('change',{bubbles:true}));return true;}catch(ex){}}break;}}}"
          + "var pills=document.querySelectorAll('button,a,li,[role=tab],[role=option],[role=button]');for(var pi=0;pi<Math.min(pills.length,150);pi++){"
          + "var p=pills[pi];if(p.closest('nav,header,footer')||!isVis(p))continue;var pt=(p.innerText||p.textContent||'').trim().replace(/\\s+/g,' ');"
          + "if(pt.length>0&&pt.length<28&&sRe.test(pt)){var on=p.getAttribute('aria-selected')==='true'||p.getAttribute('aria-pressed')==='true'||/\\b(active|selected|current)\\b/i.test(String(p.className||''));"
          + "if(!on&&!p.__epSeasonPicked){p.__epSeasonPicked=true;safeClick(p);return true;}}}"
          + "var epRe=new RegExp('^((play|watch|reveal)\\\\s+)?(s\\\\d+\\\\s*[·•|,:-]?\\\\s*)?(e|ep|eps|episode)\\\\.?\\\\s*0*'+e+'(?![0-9])(?!\\\\s*(min|mins|h|sec|views?|st|nd|rd|th)\\\\b)','i');"
          + "var epUrlRe=new RegExp('(/[st]?'+s+'[/x_-]'+e+'(?:$|\\\\?|#)|[?&](?:ep|episode)=0*'+e+'(?:$|&))','i');"
          + "var cands=document.querySelectorAll('[data-episode],[data-ep],[data-number],a,button,li,[role=button],[role=option]');"
          + "for(var ci=0;ci<Math.min(cands.length,240);ci++){var c=cands[ci];if(c.closest('nav,header,footer')||c.hasAttribute('data-season')||!isVis(c))continue;"
          + "var de=c.getAttribute('data-episode')||c.getAttribute('data-ep')||c.getAttribute('data-number')||'';"
          + "var ct=(c.innerText||c.textContent||'').trim().replace(/\\s+/g,' ');var ca=(c.getAttribute('aria-label')||'').trim();var href=c.getAttribute('href')||'';"
          + "if(/\\bseason\\b/i.test(ct)&&!/\\b(ep|episode)\\b|\\be\\d/i.test(ct))continue;"
          + "if((de&&Number(de)===e)||(ct.length<120&&epRe.test(ct))||(ca.length<120&&epRe.test(ca))||(href&&epUrlRe.test(href))){"
          + "var act=c.getAttribute('aria-selected')==='true'||c.getAttribute('aria-current')==='page'||/\\b(active|selected|current|playing)\\b/i.test(String(c.className||''));"
          + "if(act&&document.querySelector('video')){window.__epPickedEpKey=epKey;return false;}"
          + "window.__epPickedEpKey=epKey;try{c.scrollIntoView({block:'center'});}catch(ex){}"
          + "var lnk=c.matches('a,button,[role=button],[role=option]')?c:(c.querySelector('a[href],button,[role=button]')||c);safeClick(lnk);return true;}}return false;}"
          + "function inTrailerBox(el){try{if(el&&el.closest&&el.closest('[class*=\"trailer\" i],[id*=\"trailer\" i]'))return true;"
          + "for(var cur=el;cur&&cur.nodeType===1;cur=cur.parentElement){var id=String(cur.id||'');var cn=cur.className&&cur.className.baseVal!==undefined?String(cur.className.baseVal):String(cur.className||'');"
          + "if(/trailer|teaser|preview/i.test(id)||/trailer|teaser|preview/i.test(cn))return true;}}catch(ex){}return false;}"
          + "function isSkipVideoEl(v){try{if((v.muted&&v.loop)||inTrailerBox(v))return true;var d=Number(v.duration||0);if(Number.isFinite(d)&&d>0&&d<300)return true;}catch(ex){}return false;}"
          + "function clickPlay(){var now=Date.now();if(window.__epPlayClicks>=8||now-window.__epLastPlayAt<750)return;"
          + "var vids=document.querySelectorAll('video');for(var vi=0;vi<vids.length;vi++){if(!vids[vi].paused&&!isSkipVideoEl(vids[vi])&&(vids[vi].currentSrc||vids[vi].src))return;}"
          + "try{if(window.jwplayer&&jwplayer().getState&&jwplayer().getState()!=='playing'){jwplayer().play();window.__epPlayClicks++;window.__epLastPlayAt=now;return;}}catch(e){}"
          + "var playCls=/\\b(vjs-big-play-button|jw-icon-display|plyr__control--overlaid|play-?(btn|button)|big-?play|art-state|dplayer-play-icon)\\b/i;"
          + "var playWord=/^(\\u25B6|\\u25BA|\\u25B7)?\\s*(play( now| movie| episode| video)?|watch( now| movie| episode)?|stream( now)?|start watching|resume)$/i;"
          + "var skipW=/trailer|teaser|download|signup|sign in|log in|login|register|share|subscribe|search/i;"
          + "var els=document.querySelectorAll('button,[role=button],a,.jw-icon-display,.plyr__control--overlaid,.vjs-big-play-button,.art-state,.dplayer-play-icon,div[class*=\"play\" i],span[class*=\"play\" i]');"
          + "var best=null,bestScore=-1;for(var i=0;i<Math.min(els.length,160);i++){var el=els[i];if(el.closest('nav,header,footer')||inTrailerBox(el)||!isVis(el))continue;"
          + "if(el.tagName==='A'&&el.hostname&&el.hostname!==location.hostname)continue;if(el.getAttribute('target')==='_blank')continue;"
          + "var txt=(el.innerText||el.textContent||'').trim().replace(/\\s+/g,' ');var aria=(el.getAttribute('aria-label')||el.title||'').trim();"
          + "var cls=String(el.className&&el.className.baseVal===undefined?el.className:'');if(skipW.test(txt)||skipW.test(aria)||skipW.test(el.href||''))continue;"
          + "if(txt.length>40)continue;var r=el.getBoundingClientRect();if(r.bottom<0||r.top>window.innerHeight*1.3||!onTop(el))continue;"
          + "var sc=0;if(playCls.test(cls))sc=300;else if(playWord.test(txt)||playWord.test(aria))sc=250;"
          + "else if(el.matches('button,[role=button]')&&el.querySelector('svg polygon,svg path')&&(!txt||playWord.test(txt))&&r.width>=32&&r.height>=32){"
          + "var cx=r.left+r.width/2,cy=r.top+r.height/2;if(cx>window.innerWidth*0.15&&cx<window.innerWidth*0.85&&cy>window.innerHeight*0.1&&cy<window.innerHeight*0.85)sc=150;}"
          + "if(sc>0){sc+=Math.min(90,Math.round((r.width*r.height)/200));if(sc>bestScore){bestScore=sc;best=el;}}}"
          + "if(best){window.__epPlayClicks++;window.__epLastPlayAt=now;safeClick(best);}}"
          + "function report(){try{"
          + "if(window.jwplayer){try{var jw=window.jwplayer(),item=jw&&jw.getPlaylistItem&&jw.getPlaylistItem();"
          + "if(item){if(item.file)repMedia(item.file);"
          + "if(Array.isArray(item.sources))for(var ji=0;ji<item.sources.length;ji++)if(item.sources[ji]&&item.sources[ji].file)repMedia(item.sources[ji].file);}}catch(e){}}"
          + "try{if(window.videojs&&typeof window.videojs.getAllPlayers==='function'){var vps=window.videojs.getAllPlayers();"
          + "for(var vi2=0;vi2<vps.length;vi2++){var cu=vps[vi2]&&vps[vi2].currentSrc&&vps[vi2].currentSrc();if(cu)repMedia(cu);}}"
          + "var insts=[window.player,window.art,window.dp,window.clappr];for(var ii=0;ii<insts.length;ii++){var inst=insts[ii];if(!inst||typeof inst!=='object')continue;"
          + "var iu=(typeof inst.currentSrc==='function'?inst.currentSrc():'')||(typeof inst.url==='string'?inst.url:'')||(inst.options&&typeof inst.options.url==='string'?inst.options.url:'')||(inst.video&&typeof inst.video.src==='string'?inst.video.src:'');"
          + "if(iu)repMedia(iu);}}catch(e){}"
          + "var vids=document.querySelectorAll('video');for(var i=0;i<vids.length;i++){var v=vids[i];if(!window.__epInteractive)v.muted=true;v.playsInline=true;"
          + "if(isSkipVideoEl(v))continue;"
          + "var s=v.currentSrc||v.src||'';if(s&&s.indexOf('http')===0)repMedia(s);"
          + "else if(s&&s.indexOf('blob:')===0&&window.__epSniffPerf)window.__epSniffPerf();"
          + "var srcs=v.querySelectorAll('source');for(var j=0;j<srcs.length;j++){if(srcs[j].src&&srcs[j].src.indexOf('http')===0)repMedia(srcs[j].src);}"
          + "try{if(v.paused&&typeof v.play==='function')v.play().catch(function(){});}catch(e){}}"
          + "var trks=document.querySelectorAll('track[src]');for(var k=0;k<trks.length;k++){var tk=trks[k];if(tk.src&&tk.src.indexOf('http')===0&&window.EPPageSniff)window.EPPageSniff.onSub(tk.src,tk.label||tk.srclang||'Subtitles',tk.srclang||'');}"
          + "if(vids.length===0&&!window.__epChallengedSent&&window.EPPageSniff&&window.EPPageSniff.onChallenged){"
          + "var txt=((document.title||'')+' '+((document.body&&document.body.innerText)||'').slice(0,2000)).toLowerCase();"
          + "if(txt.indexOf('just a moment')!==-1||txt.indexOf('verify you are human')!==-1||txt.indexOf('checking your browser')!==-1||txt.indexOf('attention required')!==-1||txt.indexOf('cf-challenge')!==-1){"
          + "window.__epChallengedSent=true;window.EPPageSniff.onChallenged(location.href);}}"
          + "function prefer4kChoice(){if(window.__ep4kTried)return false;var now=Date.now();if(now-(window.__epLast4kAt||0)<900)return false;"
          + "var qRe=/\\b(2160p?|4k|uhd|ultra\\s*hd)\\b/i;"
          + "var els=document.querySelectorAll('button,a,[role=button],[role=menuitem],[role=option],[data-server],[data-quality],li');"
          + "for(var i=0;i<Math.min(els.length,180);i++){var el=els[i];if(el.closest('nav,header,footer')||!isVis(el)||el.__ep4kClicked)continue;"
          + "var txt=(el.innerText||el.textContent||'').trim().replace(/\\s+/g,' ');var aria=(el.getAttribute('aria-label')||el.title||'').trim();"
          + "if((txt.length>0&&txt.length<36&&qRe.test(txt))||(aria.length>0&&aria.length<48&&qRe.test(aria))){"
          + "var on=el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-pressed')==='true'||/\\b(active|selected|current)\\b/i.test(String(el.className||''));"
          + "if(!on){el.__ep4kClicked=true;window.__ep4kTried=true;window.__epLast4kAt=now;safeClick(el);return true;}}}return false;}"
          + "if(!dismissPopups()){if(!prefer4kChoice()){if(!selectSeriesEp())clickPlay();}}}catch(e){}}"
          + "try{var evs=['loadedmetadata','canplay','playing'];for(var ei=0;ei<evs.length;ei++)document.addEventListener(evs[ei],function(ev){if(ev&&ev.target&&ev.target.tagName==='VIDEO')report();},true);}catch(e){}"
          + "report();if(!window.__epPollTimer)window.__epPollTimer=setInterval(report,250);})();";

  static String buildAutoPlayJs(int season, int episode) {
    return buildAutoPlayJs(season, episode, false);
  }

  static String buildAutoPlayJs(int season, int episode, boolean interactive) {
    String prefix = "";
    if (interactive) prefix += "window.__epInteractive=true;";
    if (season > 0 || episode > 0) {
      prefix += "window.__epTargetSeason=" + Math.max(0, season)
          + ";window.__epTargetEpisode=" + Math.max(0, episode) + ";";
    }
    return prefix.isEmpty() ? AUTO_PLAY_JS : "(function(){" + prefix + "})();\n" + AUTO_PLAY_JS;
  }

  private interface MediaHitHandler { void onHit(String mediaUrl, String pageUrl, Map<String, String> reqHeaders, boolean manifestHint); }
  private interface ReadyCheck { boolean shouldRun(); }
  private interface WinCallback { void onWin(int height); }
  private static final class SniffCallbacks {
    final Runnable onPageCommit;
    final Runnable onPageFinishedUi;
    final Runnable onNetFail;
    final Runnable onChallenged;
    SniffCallbacks(Runnable onPageCommit, Runnable onPageFinishedUi, Runnable onNetFail, Runnable onChallenged) {
      this.onPageCommit = onPageCommit;
      this.onPageFinishedUi = onPageFinishedUi;
      this.onNetFail = onNetFail;
      this.onChallenged = onChallenged;
    }
  }
  private static void runQuietly(Runnable r) { try { r.run(); } catch (Exception ignored) {} }

  interface PlaybackActiveCheck { boolean isActive(); }

  private final Activity activity;
  private final WebView mainWebView;
  private volatile LocalProxyServer proxyServer;
  private volatile NativeAdBlocker adBlocker;
  private volatile PlaybackActiveCheck playbackActiveCheck;
  private final AtomicBoolean destroyed = new AtomicBoolean(false);
  private final Handler mainHandler = new Handler(Looper.getMainLooper());
  private final ExecutorService httpPool;
  private final ExecutorService probePool;
  private final ScheduledThreadPoolExecutor scheduler;
  private final Map<String, ActiveRace> activeRaces = new ConcurrentHashMap<>();
  private final Map<String, BlockingRace> blockingRaces = new ConcurrentHashMap<>();
  private final AtomicLong blockingRaceSeq = new AtomicLong(1L);
  private static final int MAX_ACTIVE_RACES = 4;
  private static final int MAX_SEEN_URLS = 128;
  private static final int MAX_WINNERS_PER_RACE = 64;
  private static final int MAX_VISITED_FRAMES = 32;
  private static final int WARM_POOL_MAX = 2;

  private FrameLayout hiddenRaceHost;
  private final ArrayDeque<WebView> warmWebViews = new ArrayDeque<>(WARM_POOL_MAX);
  private volatile List<SiteSpec> lastRaceSites = Collections.emptyList();
  private volatile LinearLayout browseOverlay;
  private WebView browseWebView;
  private TextView browseTitleView;
  private TextView browseStatusView;
  private final AtomicBoolean browseCaptured = new AtomicBoolean(false);
  private final AtomicLong browseSessionGen = new AtomicLong(0L);
  private volatile Runnable onSiteOverlayChanged;
  private volatile JSONObject browseMeta = new JSONObject();
  private volatile String browseSiteUrl = "";
  private volatile String browseTitle = "";

  private static final class BlockingRace {
    final CountDownLatch latch = new CountDownLatch(1);
    volatile String json = "";
  }

  public NativeSiteEngine(Activity activity, WebView mainWebView) {
    this.activity = activity;
    this.mainWebView = mainWebView;
    this.httpPool = LocalProxyServer.createDaemonPool(12, 16, 96, "EasyPlaySiteHttp", new ThreadPoolExecutor.AbortPolicy());
    this.probePool = LocalProxyServer.createDaemonPool(10, 14, 64, "EasyPlaySiteProbe", new ThreadPoolExecutor.AbortPolicy());
    final AtomicInteger schedSeq = new AtomicInteger(1);
    ScheduledThreadPoolExecutor sched = new ScheduledThreadPoolExecutor(3, r -> {
      Thread t = new Thread(r, "EasyPlaySiteSched-" + schedSeq.getAndIncrement());
      t.setDaemon(true);
      return t;
    });
    sched.setRemoveOnCancelPolicy(true);
    this.scheduler = sched;
    // Defer WebView pre-warming until a title race/scrape flow runs to save ~30-80 MB idle RAM.
  }

  /** Pre-warms a hidden headless WebView on UI idle so browser extraction avoids cold inflation latency. */
  public void warmWebView() {
    runOnMain(() -> {
      PlaybackActiveCheck check = playbackActiveCheck;
      if (!isActivityAlive() || (check != null && check.isActive()) || warmWebViews.size() >= warmPoolLimit()) return;
      try {
        ensureHiddenRaceHost();
        WebView wv = createEngineWebView();
        wv.getSettings().setLoadsImagesAutomatically(false);
        wv.getSettings().setBlockNetworkImage(true);
        wv.onPause();
        if (hiddenRaceHost != null) hiddenRaceHost.addView(wv, new FrameLayout.LayoutParams(1280, 720));
        warmWebViews.addLast(wv);
        if (warmWebViews.size() < warmPoolLimit()) {
          scheduleTask(this::warmWebView, 350L);
        }
      } catch (Throwable ignored) {}
    });
  }

  public void setPlaybackActiveCheck(PlaybackActiveCheck check) {
    this.playbackActiveCheck = check;
  }

  public void trimMemoryForPlayback() {
    runOnMain(() -> {
      while (!warmWebViews.isEmpty()) {
        destroyWebView(warmWebViews.pollFirst());
      }
    });
  }

  private int warmPoolLimit() {
    return maxConcurrentWebViews() <= 2 ? 1 : WARM_POOL_MAX;
  }

  public void setProxyServer(LocalProxyServer proxy) { this.proxyServer = proxy; }
  public void setAdBlocker(NativeAdBlocker blocker) { this.adBlocker = blocker; }
  public boolean isSiteOpen() { return browseOverlay != null; }

  void setOnSiteOverlayChangedListener(Runnable listener) {
    this.onSiteOverlayChanged = listener;
  }

  void pauseSiteMedia() {
    runOnMain(() -> {
      WebView wv = browseWebView;
      if (wv != null) {
        runQuietly(() -> wv.evaluateJavascript(
            "try{document.querySelectorAll('video,audio').forEach(function(m){try{m.pause();}catch(e){}});}catch(e){}",
            null));
        runQuietly(wv::onPause);
      }
    });
  }

  private boolean execOn(ExecutorService pool, Runnable task) {
    if (destroyed.get() || task == null) return false;
    try { pool.execute(task); return true; } catch (RejectedExecutionException ignored) { return false; }
  }

  private ScheduledFuture<?> scheduleTask(Runnable task, long delayMs) {
    if (destroyed.get() || task == null) return null;
    try { return scheduler.schedule(task, delayMs, TimeUnit.MILLISECONDS); }
    catch (RejectedExecutionException ignored) { return null; }
  }

  private boolean isActivityAlive() {
    return !destroyed.get() && activity != null && !activity.isFinishing() && !activity.isDestroyed();
  }

  private void runOnMain(Runnable task) {
    if (Looper.myLooper() == Looper.getMainLooper()) task.run();
    else mainHandler.post(task);
  }

  private void evalMainJs(final String js) {
    if (destroyed.get()) return;
    mainHandler.post(() -> {
      if (isActivityAlive() && mainWebView != null) mainWebView.evaluateJavascript(js, null);
    });
  }

  private int maxConcurrentWebViews() {
    try {
      ActivityManager am = (ActivityManager) activity.getSystemService(Context.ACTIVITY_SERVICE);
      if (am != null) {
        if (am.isLowRamDevice()) return 2;
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(mi);
        if (mi.totalMem > 0L) {
          if (mi.totalMem <= 2_300_000_000L) return 2;
          if (mi.totalMem <= 3_600_000_000L) return 3;
          if (mi.totalMem <= 5_500_000_000L) return 4;
          return 5;
        }
      }
    } catch (Exception ignored) {}
    return 4;
  }

  static boolean shouldFastFailHttpStatus(int status) {
    return status >= 400;
  }

  static JSONObject classifyHostProbe(int status, long ms, String html) {
    boolean challenged = (status == 403 || status == 429 || status == 503) || isChallengeHtml(html);
    boolean ok = !challenged && status >= 200 && status < 400;
    JSONObject entry = new JSONObject();
    try {
      entry.put("ok", ok)
          .put("ms", Math.max(1L, ms))
          .put("status", status)
          .put("challenged", challenged);
    } catch (Exception ignored) {}
    return entry;
  }

  /** Probes candidate source hosts in parallel on httpPool for fast background RTT/liveness scoring. */
  public void probeHosts(final String reqId, final String hostsJson) {
    if (destroyed.get() || reqId == null || reqId.isEmpty()) return;
    if (hostsJson == null || hostsJson.isEmpty()) {
      sendHostProbeResult(reqId, "{\"ok\":true,\"results\":{}}");
      return;
    }
    final List<SiteSpec> targets = new ArrayList<>();
    try {
      JSONArray arr = new JSONArray(hostsJson);
      int cap = Math.min(arr.length(), 24);
      Set<String> seenHosts = new HashSet<>();
      for (int i = 0; i < cap; i++) {
        Object item = arr.opt(i);
        String url = "";
        String host = "";
        if (item instanceof JSONObject) {
          JSONObject obj = (JSONObject) item;
          url = obj.optString("url", "").trim();
          host = obj.optString("host", "").trim();
        } else if (item instanceof String) {
          String s = ((String) item).trim();
          if (s.startsWith("http")) url = s;
          else if (!s.isEmpty()) { host = s; url = "https://" + s + "/"; }
        }
        if (url.isEmpty() && !host.isEmpty()) url = "https://" + host + "/";
        if (!url.startsWith("http")) continue;
        if (host.isEmpty()) host = LocalProxyServer.hostOf(url);
        if (host.isEmpty() || LocalProxyServer.isBlockedHostname(host)) continue;
        String clean = host.toLowerCase(Locale.US);
        if (clean.startsWith("www.")) clean = clean.substring(4);
        if (!seenHosts.add(clean)) continue;
        targets.add(new SiteSpec(url, clean, false, false, false));
      }
    } catch (Exception ignored) {
      sendHostProbeResult(reqId, "{\"ok\":false,\"results\":{}}");
      return;
    }
    if (targets.isEmpty()) {
      sendHostProbeResult(reqId, "{\"ok\":true,\"results\":{}}");
      return;
    }
    Thread coord = new Thread(() -> {
      final Map<String, JSONObject> results = Collections.synchronizedMap(new LinkedHashMap<>());
      final CountDownLatch latch = new CountDownLatch(targets.size());
      for (final SiteSpec spec : targets) {
        Runnable task = () -> {
          long t0 = System.currentTimeMillis();
          try {
            Map<String, String> hdrs = new LinkedHashMap<>(2);
            hdrs.put("User-Agent", DESKTOP_UA);
            hdrs.put("Accept", "text/html,*/*");
            LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(spec.url, hdrs, 12 * 1024, 2_000, true);
            long ms = Math.max(1L, res.ttfbMs > 0 ? res.ttfbMs : (System.currentTimeMillis() - t0));
            String html = res.body != null ? new String(res.body, StandardCharsets.UTF_8) : "";
            results.put(spec.host, classifyHostProbe(res.status, ms, html));
          } catch (Exception e) {
            results.put(spec.host, classifyHostProbe(0, Math.max(1L, System.currentTimeMillis() - t0), ""));
          } finally {
            latch.countDown();
          }
        };
        if (!execOn(httpPool, task)) {
          results.put(spec.host, classifyHostProbe(0, 1L, ""));
          latch.countDown();
        }
      }
      try {
        latch.await(2_050L, TimeUnit.MILLISECONDS);
      } catch (InterruptedException ie) {
        Thread.currentThread().interrupt();
      }
      for (SiteSpec spec : targets) {
        if (!results.containsKey(spec.host)) {
          results.put(spec.host, classifyHostProbe(0, 2_000L, ""));
        }
      }
      try {
        JSONObject map = new JSONObject();
        synchronized (results) {
          for (Map.Entry<String, JSONObject> e : results.entrySet()) {
            map.put(e.getKey(), e.getValue());
          }
        }
        sendHostProbeResult(reqId, new JSONObject().put("ok", true).put("results", map).toString());
      } catch (Exception e) {
        sendHostProbeResult(reqId, "{\"ok\":false,\"results\":{}}");
      }
    }, "EasyPlayHostProbeCoord");
    coord.setDaemon(true);
    coord.start();
  }

  private void sendHostProbeResult(final String reqId, final String json) {
    evalMainJs("window.__epHostProbeDone && window.__epHostProbeDone(" + JSONObject.quote(reqId) + "," + json + ")");
  }

  /** Runs a full race synchronously for on-device StremioHost streams. */
  public String raceBlocking(String type, String imdb, String tmdb, int season, int episode, JSONArray sites, long budgetMs) {
    return raceBlocking(type, imdb, tmdb, season, episode, sites, budgetMs, 0);
  }

  public String raceBlocking(String type, String imdb, String tmdb, int season, int episode, JSONArray sites, long budgetMs, int maxQuality) {
    if (destroyed.get()) return "{\"ok\":false,\"backups\":[],\"error\":\"engine stopped\"}";
    String reqId = "stremio-" + System.currentTimeMillis() + "-" + blockingRaceSeq.getAndIncrement();
    BlockingRace slot = new BlockingRace();
    blockingRaces.put(reqId, slot);
    try {
      JSONObject payload = new JSONObject().put("sites", sites).put("mediaType", type);
      if (maxQuality > 0) payload.put("maxQuality", maxQuality);
      if (imdb != null && !imdb.isEmpty()) payload.put("imdb", imdb);
      if (tmdb != null && !tmdb.isEmpty()) payload.put("tmdb", tmdb);
      if ("series".equals(type)) payload.put("season", season).put("episode", episode);
      long budget = Math.max(6000L, Math.min(30_000L, budgetMs));
      payload.put("perSiteTimeoutMs", Math.min(9_000L, budget - 2000L)).put("graceMs", 1_200L).put("hdSettleMs", 2_200L);
      raceSites(reqId, payload.toString());
      slot.latch.await(budget, TimeUnit.MILLISECONDS);
      String json = slot.json;
      return (json == null || json.isEmpty()) ? "{\"ok\":false,\"backups\":[],\"error\":\"race timed out\"}" : json;
    } catch (InterruptedException ie) {
      Thread.currentThread().interrupt();
      return "{\"ok\":false,\"backups\":[],\"error\":\"race interrupted\"}";
    } catch (Exception e) {
      return "{\"ok\":false,\"backups\":[],\"error\":\"race failed\"}";
    } finally {
      blockingRaces.remove(reqId);
      cancelRace(reqId);
    }
  }

  public void destroy() {
    if (!destroyed.compareAndSet(false, true)) return;
    for (String key : new ArrayList<>(activeRaces.keySet())) cancelRace(key);
    for (BlockingRace slot : blockingRaces.values()) slot.latch.countDown();
    blockingRaces.clear();
    httpPool.shutdownNow();
    probePool.shutdownNow();
    scheduler.shutdownNow();
    mainHandler.removeCallbacksAndMessages(null);
    runOnMain(() -> {
      closeSiteImmediate();
      while (!warmWebViews.isEmpty()) destroyWebView(warmWebViews.pollFirst());
      destroyHiddenRaceHost();
    });
  }

  private void destroyHiddenRaceHost() {
    FrameLayout host = hiddenRaceHost;
    hiddenRaceHost = null;
    if (host == null) return;
    try {
      for (int i = host.getChildCount() - 1; i >= 0; i--) {
        View child = host.getChildAt(i);
        if (child instanceof WebView) destroyWebView((WebView) child);
      }
      host.removeAllViews();
      ViewGroup p = (ViewGroup) host.getParent();
      if (p != null) p.removeView(host);
    } catch (Exception ignored) {}
  }

  public void raceSites(String reqId, String payloadJson) {
    if (destroyed.get() || reqId == null || reqId.isEmpty() || payloadJson == null) return;
    cancelRace(reqId);
    try {
      JSONObject payload = new JSONObject(payloadJson);
      JSONArray sitesArr = payload.optJSONArray("sites");
      if (sitesArr == null || sitesArr.length() == 0) {
        sendRaceResult(reqId, raceErrorJson(reqId, 0L, "No sites"));
        return;
      }
      int maxQuality = payload.optInt("maxQuality", 0);
      boolean enumerate = payload.optBoolean("enumerate", false);
      int maxResults = Math.max(1, Math.min(30, payload.optInt("maxResults", enumerate ? 16 : 4)));
      long enumerateBudgetMs = Math.max(4000L, Math.min(30_000L, payload.optLong("enumerateBudgetMs", 12_000L)));
      long graceMs = Math.max(120L, payload.optLong("graceMs", 900L));
      long hdSettleMs = Math.max(80L, payload.optLong("hdSettleMs", 1_800L));
      long perSiteTimeoutMs = Math.max(2000L, Math.min(20_000L, payload.optLong("perSiteTimeoutMs", 4_200L)));
      boolean manualFirst = payload.optBoolean("manualFirst", false);
      String cacheKey = payload.optString("cacheKey", "");
      String mediaType = payload.optString("mediaType", "").trim().toLowerCase(Locale.US);
      int season = payload.optInt("season", 0);
      int episode = payload.optInt("episode", 0);
      JSONObject metaObj = payload.optJSONObject("meta");
      if (season <= 0 && metaObj != null) season = metaObj.optInt("season", 0);
      if (episode <= 0 && metaObj != null) episode = metaObj.optInt("episode", 0);
      if (mediaType.isEmpty()) mediaType = (season > 0 || episode > 0) ? "series" : "movie";

      List<SiteSpec> sites = new ArrayList<>();
      int cap = Math.min(sitesArr.length(), 16);
      for (int i = 0; i < cap; i++) {
        JSONObject obj = sitesArr.optJSONObject(i);
        if (obj == null) continue;
        String url = obj.optString("url", "").trim();
        if (!url.startsWith("http")) continue;
        String host = obj.optString("host", "").trim();
        if (host.isEmpty()) host = LocalProxyServer.hostOf(url);
        int maxHeight = obj.optInt("maxHeight", 0);
        boolean has4k = maxHeight >= 2100 || (obj.optBoolean("has4k", false) && (maxHeight <= 0 || maxHeight >= 1600));
        sites.add(new SiteSpec(url, host, obj.optBoolean("search", false), has4k, obj.optBoolean("httpFast", false)));
      }
      if (sites.isEmpty()) {
        sendRaceResult(reqId, raceErrorJson(reqId, 0L, "No valid sites"));
        return;
      }
      lastRaceSites = Collections.unmodifiableList(new ArrayList<>(sites));
      if (activeRaces.size() >= MAX_ACTIVE_RACES) {
        String oldestKey = null;
        long oldestStart = Long.MAX_VALUE;
        for (Map.Entry<String, ActiveRace> entry : activeRaces.entrySet()) {
          if (entry.getValue().startedAt < oldestStart) {
            oldestStart = entry.getValue().startedAt;
            oldestKey = entry.getKey();
          }
        }
        if (oldestKey != null) cancelRace(oldestKey);
      }
      ActiveRace race = new ActiveRace(reqId, cacheKey, sites, maxQuality, mediaType, season, episode, graceMs, hdSettleMs, perSiteTimeoutMs, enumerate, maxResults, enumerateBudgetMs, manualFirst);
      activeRaces.put(reqId, race);
      race.start();
    } catch (Exception e) {
      sendRaceResult(reqId, raceErrorJson(reqId, 0L, String.valueOf(e.getMessage())));
    }
  }

  public void cancelRace(String reqId) {
    ActiveRace prev = activeRaces.remove(reqId);
    if (prev != null) prev.cancel();
  }

  public boolean handleBack() {
    if (browseOverlay == null) return false;
    mainHandler.post(() -> {
      if (browseWebView != null && browseWebView.canGoBack()) browseWebView.goBack();
      else closeSite();
    });
    return true;
  }

  @SuppressLint("SetJavaScriptEnabled")
  @SuppressWarnings("deprecation")
  public void openSite(final String url, final String title, final String metaJson) {
    if (destroyed.get() || url == null) return;
    final String cleanUrl = url.trim();
    if ((!cleanUrl.regionMatches(true, 0, "http://", 0, 7)
        && !cleanUrl.regionMatches(true, 0, "https://", 0, 8))
        || isDisallowedWebViewTarget(cleanUrl, LocalProxyServer.hostOf(cleanUrl))) {
      return;
    }
    mainHandler.post(() -> {
      if (!isActivityAlive()) return;
      closeSiteImmediate();
      browseSessionGen.incrementAndGet();
      browseCaptured.set(false);
      browseSiteUrl = cleanUrl;
      browseTitle = (title != null && !title.trim().isEmpty()) ? title : LocalProxyServer.hostOf(cleanUrl);
      try { browseMeta = (metaJson != null && !metaJson.isEmpty()) ? new JSONObject(metaJson) : new JSONObject(); }
      catch (Exception ignored) { browseMeta = new JSONObject(); }

      final List<SiteSpec> siteQueue = buildBrowseSiteQueue(browseMeta, lastRaceSites);
      final List<String> queueUrls = new ArrayList<>(siteQueue.size());
      for (SiteSpec sp : siteQueue) queueUrls.add(sp.url);
      final int[] queueIdx = { selectInitialSiteIndex(queueUrls, cleanUrl) };
      final int browseSeason = browseMeta != null ? browseMeta.optInt("season", 0) : 0;
      final int browseEpisode = browseMeta != null ? browseMeta.optInt("episode", 0) : 0;

      FrameLayout root = activity.findViewById(android.R.id.content);
      if (root == null) return;

      LinearLayout overlay = new LinearLayout(activity);
      overlay.setOrientation(LinearLayout.VERTICAL);
      overlay.setBackgroundColor(0xFF0E0C13);
      overlay.setClickable(true);
      overlay.setFocusable(true);
      overlay.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);

      LinearLayout bar = new LinearLayout(activity);
      bar.setOrientation(LinearLayout.HORIZONTAL);
      bar.setGravity(Gravity.CENTER_VERTICAL);
      bar.setBackgroundColor(0xFF171320);
      int padH = dp(10), padV = dp(8);
      bar.setPadding(padH, padV, padH, padV);
      if (Build.VERSION.SDK_INT >= 30) {
        overlay.setOnApplyWindowInsetsListener((v, insets) -> {
          Insets sys = insets.getInsets(WindowInsets.Type.systemBars());
          bar.setPadding(padH + sys.left, padV + sys.top, padH + sys.right, padV);
          overlay.setPadding(0, 0, 0, sys.bottom);
          return insets;
        });
      } else if (Build.VERSION.SDK_INT >= 20) {
        overlay.setOnApplyWindowInsetsListener((v, insets) -> {
          bar.setPadding(padH + insets.getSystemWindowInsetLeft(), padV + insets.getSystemWindowInsetTop(),
              padH + insets.getSystemWindowInsetRight(), padV);
          overlay.setPadding(0, 0, 0, insets.getSystemWindowInsetBottom());
          return insets;
        });
      }

      bar.addView(makeBarButton("← Back", 0xFF282235, 0xFF3E3552, v -> {
        if (browseWebView != null && browseWebView.canGoBack()) browseWebView.goBack();
        else closeSite();
      }), new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)));

      LinearLayout titleCol = new LinearLayout(activity);
      titleCol.setOrientation(LinearLayout.VERTICAL);
      titleCol.setPadding(dp(10), 0, dp(10), 0);
      TextView tvTitle = makeBarText(browseTitle, Color.WHITE, 14);
      browseTitleView = tvTitle;
      titleCol.addView(tvTitle);
      TextView tvStatus = makeBarText("Loading site (ad blocker on)…", 0xFFA8A3B8, 11);
      browseStatusView = tvStatus;
      titleCol.addView(tvStatus);
      bar.addView(titleCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

      final List<JSONObject> capturedSubs = Collections.synchronizedList(new ArrayList<>());
      final Set<String> seenStreams = Collections.synchronizedSet(new HashSet<>());
      final Set<String> triedStems = Collections.synchronizedSet(new HashSet<>());
      String initStem = hostStem(LocalProxyServer.hostOf(cleanUrl));
      if (!initStem.isEmpty()) triedStems.add(initStem);

      LinearLayout.LayoutParams nextLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36));
      nextLp.setMargins(0, 0, dp(6), 0);
      bar.addView(makeBarButton("Next ⏭", 0xFF282235, 0xFF3E3552, v -> {
        WebView curWv = browseWebView;
        if (curWv == null) return;
        int nextIdx = selectNextSiteIndex(queueUrls, browseSiteUrl, queueIdx[0]);
        int attempts = 0;
        while (nextIdx >= 0 && nextIdx < siteQueue.size() && attempts < siteQueue.size()) {
          SiteSpec cand = siteQueue.get(nextIdx);
          String candStem = hostStem(cand.host != null && !cand.host.isEmpty() ? cand.host : LocalProxyServer.hostOf(cand.url));
          if (candStem.isEmpty() || !triedStems.contains(candStem)) break;
          attempts++;
          nextIdx = selectNextSiteIndex(queueUrls, cand.url, nextIdx);
          if (attempts >= siteQueue.size()) { nextIdx = -1; break; }
        }
        if (nextIdx >= 0 && nextIdx < siteQueue.size()) {
          SiteSpec next = siteQueue.get(nextIdx);
          queueIdx[0] = nextIdx;
          String nextHost = (next.host != null && !next.host.isEmpty()) ? next.host : LocalProxyServer.hostOf(next.url);
          String nextStem = hostStem(nextHost);
          if (!nextStem.isEmpty()) triedStems.add(nextStem);
          browseSessionGen.incrementAndGet();
          browseCaptured.set(false);
          seenStreams.clear();
          capturedSubs.clear();
          browseSiteUrl = next.url;
          browseTitle = nextHost;
          if (browseTitleView != null) browseTitleView.setText(nextHost);
          if (browseStatusView != null) browseStatusView.setText("Switching to " + nextHost + "…");
          curWv.stopLoading();
          curWv.evaluateJavascript("try{window.__epSeenStreams={};window.__epPlayClicks=0;window.__epDismissClicks=0;window.__epPickedEpKey='';}catch(e){}", null);
          curWv.loadUrl(next.url);
          evalMainJs("window.dispatchEvent(new CustomEvent('easyplay:site-next',{detail:{url:" + JSONObject.quote(next.url) + ",host:" + JSONObject.quote(nextHost) + "}}))");
        } else {
          if (browseStatusView != null) browseStatusView.setText("Trying next server on page…");
          curWv.evaluateJavascript(
              "(function(){try{var els=document.querySelectorAll('button,[role=button],a,li');"
                  + "for(var i=0;i<els.length;i++){var e=els[i],t=(e.innerText||'').trim();"
                  + "if(/^(server|source|mirror|player)\\s*#?\\d+/i.test(t)&&!/active|selected/i.test(String(e.className))&&e.getAttribute('aria-selected')!=='true'){e.click();return true;}}"
                  + "}catch(ex){}return false;})()",
              null);
          evalMainJs("window.dispatchEvent(new CustomEvent('easyplay:site-next',{detail:{url:" + JSONObject.quote(browseSiteUrl) + ",host:" + JSONObject.quote(LocalProxyServer.hostOf(browseSiteUrl)) + "}}))");
        }
      }), nextLp);

      bar.addView(makeBarButton("✕ Close", 0xFFE50914, 0xFFFF3B5C, v -> closeSite()),
          new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)));
      overlay.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

      WebView wv = acquireEngineWebView(false);
      wv.setFocusable(true);
      wv.setFocusableInTouchMode(true);
      browseWebView = wv;
      attachSniffer(wv, cleanUrl, false, browseSeason, browseEpisode, capturedSubs,
          (mediaUrl, pageUrl, reqHeaders, manifestHint) ->
              maybeCaptureBrowseStream(mediaUrl, pageUrl, reqHeaders, manifestHint, seenStreams, capturedSubs),
          () -> !destroyed.get() && browseWebView == wv && browseOverlay != null,
          new SniffCallbacks(null, () -> {
            if (browseStatusView != null && !browseCaptured.get()) {
              browseStatusView.setText("Tap Play if needed — stream opens automatically");
            }
          }, null, null));

      overlay.addView(wv, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
      root.addView(overlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
      browseOverlay = overlay;
      Runnable cb = onSiteOverlayChanged;
      if (cb != null) runQuietly(cb);
      overlay.requestFocus();
      wv.requestFocus();
      wv.loadUrl(cleanUrl);
    });
  }

  public void closeSite() { mainHandler.post(this::closeSiteImmediate); }

  private void closeSiteImmediate() {
    browseSessionGen.incrementAndGet();
    browseCaptured.set(false);
    browseTitleView = null;
    browseStatusView = null;
    boolean hadOverlay = browseOverlay != null || browseWebView != null;
    WebView wv = browseWebView; browseWebView = null;
    if (wv != null) recycleOrDestroyWebView(wv);
    LinearLayout overlay = browseOverlay; browseOverlay = null;
    if (overlay != null) runQuietly(() -> { ViewGroup p = (ViewGroup) overlay.getParent(); if (p != null) p.removeView(overlay); });
    if (hadOverlay) {
      Runnable cb = onSiteOverlayChanged;
      if (cb != null) runQuietly(cb);
    }
    if (isActivityAlive() && mainWebView != null) runQuietly(mainWebView::requestFocus);
  }

  private void maybeCaptureBrowseStream(final String streamUrl, final String pageUrl,
      final Map<String, String> reqHeaders, final boolean manifestHint, final Set<String> seen, final List<JSONObject> subs) {
    final long expectedGen = browseSessionGen.get();
    if (expectedGen <= 0L || browseOverlay == null) return;
    String host = LocalProxyServer.hostOf(streamUrl);
    if (destroyed.get() || browseCaptured.get() || isTrailerOrPromoUrl(streamUrl)) return;
    if (manifestHint) {
      if (streamUrl == null || !streamUrl.startsWith("http") || matchesDomainSet(host, STATIC_CDN_HOSTS)
          || isDisallowedWebViewTarget(streamUrl, host) || isBlockedRequest(streamUrl, host)
          || isSubtitleUrl(streamUrl) || NON_MEDIA_EXTS.contains(pathExtLower(streamUrl.toLowerCase(Locale.US)))) {
        return;
      }
    } else if (!isMediaCandidate(streamUrl, host) || isDisallowedWebViewTarget(streamUrl, host)) {
      return;
    }
    if (seen.size() >= MAX_SEEN_URLS || !seen.add(streamUrl)) return;
    final Map<String, String> hdrs = buildStreamHeaders(streamUrl, pageUrl, reqHeaders);
    final JSONObject metaInit = browseMeta;
    final String browseMediaType = (metaInit != null && "series".equalsIgnoreCase(metaInit.optString("type", ""))) ? "series" : "movie";
    execOn(probePool, () -> {
      if (destroyed.get() || browseCaptured.get() || browseSessionGen.get() != expectedGen) return;
      LocalProxyServer.ProbeResult probe = LocalProxyServer.probeStreamQuality(streamUrl, hdrs, 5500, browseMediaType, false, manifestHint);
      if (!probe.ok || browseSessionGen.get() != expectedGen || !browseCaptured.compareAndSet(false, true)) return;
      String resolvedUrl = probe.finalUrl.isEmpty() ? streamUrl : probe.finalUrl;
      LocalProxyServer lp = proxyServer;
      if (lp != null && !isDisallowedWebViewTarget(resolvedUrl, LocalProxyServer.hostOf(resolvedUrl))) {
        String childSeedUrl = (probe.bestVariantFinalUrl != null && !probe.bestVariantFinalUrl.isEmpty())
            ? probe.bestVariantFinalUrl : probe.bestVariantUrl;
        if (childSeedUrl != null && !childSeedUrl.isEmpty()
            && probe.bestVariantManifestText != null && !probe.bestVariantManifestText.isEmpty()
            && !isDisallowedWebViewTarget(childSeedUrl, LocalProxyServer.hostOf(childSeedUrl))) {
          Map<String, String> childHdrs = new LinkedHashMap<>(hdrs);
          ProxySsrfGuard.stripSensitiveHeadersOnCrossHost(childHdrs, resolvedUrl, childSeedUrl);
          lp.seedManifest(childSeedUrl, probe.bestVariantManifestText, childHdrs, false);
        }
        if (probe.manifestText != null && !probe.manifestText.isEmpty()) {
          lp.seedManifest(resolvedUrl, probe.manifestText, hdrs, true);
        }
      }
      try {
        JSONObject payload = new JSONObject()
            .put("url", resolvedUrl)
            .put("type", probe.type.isEmpty() ? detectTypeFromUrl(streamUrl) : probe.type)
            .put("title", browseTitle)
            .put("site", LocalProxyServer.hostOf(browseSiteUrl))
            .put("siteUrl", browseSiteUrl)
            .put("pageUrl", pageUrl)
            .put("qualityHint", probe.qualityLabel)
            .put("ttfbMs", probe.ttfbMs);
        if (!hdrs.isEmpty()) payload.put("headers", new JSONObject(hdrs));
        if (!subs.isEmpty()) {
          JSONArray sArr = new JSONArray();
          synchronized (subs) { for (JSONObject s : subs) sArr.put(s); }
          payload.put("subtitles", sArr);
        }
        JSONObject metaSnap = browseMeta;
        if (metaSnap != null) {
          Iterator<String> it = metaSnap.keys();
          while (it.hasNext()) {
            String k = it.next();
            if (!payload.has(k)) payload.put(k, metaSnap.get(k));
          }
        }
        final String outJson = payload.toString();
        mainHandler.post(() -> {
          if (destroyed.get() || browseSessionGen.get() != expectedGen) return;
          closeSiteImmediate();
          if (isActivityAlive() && mainWebView != null) {
            mainWebView.evaluateJavascript("window.__epNativeSiteStream && window.__epNativeSiteStream(" + outJson + ")", null);
          }
        });
      } catch (Exception ignored) {}
    });
  }

  private WebView acquireEngineWebView(boolean headless) {
    WebView wv = warmWebViews.pollFirst();
    if (wv != null) {
      ViewGroup p = (ViewGroup) wv.getParent();
      if (p != null) p.removeView(wv);
      runQuietly(wv::onResume);
    } else {
      wv = createEngineWebView();
    }
    WebSettings ws = wv.getSettings();
    ws.setLoadsImagesAutomatically(!headless);
    ws.setBlockNetworkImage(headless);
    ws.setCacheMode(WebSettings.LOAD_DEFAULT);
    return wv;
  }

  private void handleChildRenderProcessGone(final WebView wv) {
    if (wv == null) return;
    runOnMain(() -> {
      warmWebViews.remove(wv);
      if (browseWebView == wv) {
        browseWebView = null;
        closeSiteImmediate();
      }
      for (ActiveRace r : activeRaces.values()) {
        if (r != null) r.onChildWebViewGone(wv);
      }
      destroyWebView(wv);
    });
  }

  private WebViewClient createSafeNullWebViewClient() {
    return new WebViewClient() {
      @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        handleChildRenderProcessGone(view);
        return true;
      }
    };
  }

  private void recycleOrDestroyWebView(WebView wv) {
    if (wv == null) return;
    if (destroyed.get() || !isActivityAlive() || warmWebViews.size() >= warmPoolLimit()) {
      destroyWebView(wv);
      return;
    }
    runQuietly(() -> {
      wv.removeJavascriptInterface("EPPageSniff");
      wv.setWebChromeClient(null);
      wv.setWebViewClient(createSafeNullWebViewClient());
      wv.stopLoading();
      wv.evaluateJavascript(
          "try{if(window.__epPollTimer){clearInterval(window.__epPollTimer);window.__epPollTimer=0;}"
              + "window.__epInjected=false;window.__epHookInstalled=false;window.__epTargetSeason=0;window.__epTargetEpisode=0;"
              + "window.__epSeenStreams={};document.querySelectorAll('video,audio').forEach(function(m){try{m.pause();m.muted=true;m.removeAttribute('src');m.load();}catch(e){}});}catch(e){}",
          null);
      wv.clearFormData();
      wv.clearHistory();
      wv.loadUrl("about:blank");
      wv.onPause();
      ViewGroup p = (ViewGroup) wv.getParent();
      if (p != null) p.removeView(wv);
      warmWebViews.addLast(wv);
    });
  }

  @SuppressLint("SetJavaScriptEnabled")
  private WebView createEngineWebView() {
    WebView wv = new WebView(activity);
    wv.setBackgroundColor(0xFF0E0C13);
    WebSettings ws = wv.getSettings();
    ws.setJavaScriptEnabled(true);
    ws.setDomStorageEnabled(true);
    ws.setAllowFileAccess(false);
    ws.setAllowContentAccess(false);
    ws.setMediaPlaybackRequiresUserGesture(false);
    ws.setJavaScriptCanOpenWindowsAutomatically(false);
    ws.setSupportMultipleWindows(true);
    ws.setUserAgentString(DESKTOP_UA);
    ws.setUseWideViewPort(true);
    ws.setLoadWithOverviewMode(true);
    if (Build.VERSION.SDK_INT >= 21) {
      ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
      try { CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true); } catch (Exception ignored) {}
    }
    wv.setWebViewClient(createSafeNullWebViewClient());
    return wv;
  }

  private void attachSniffer(final WebView wv, final String initialUrl, final boolean fastSkip,
      final int season, final int episode, final List<JSONObject> subs, final MediaHitHandler onMedia,
      final ReadyCheck shouldRun, final SniffCallbacks callbacks) {
    final AtomicReference<String> pageRef = new AtomicReference<>(initialUrl);
    final String autoJs = buildAutoPlayJs(season, episode, !fastSkip);
    wv.addJavascriptInterface(new Object() {
      @JavascriptInterface
      public void onMedia(String u, String pg) {
        if (!shouldRun.shouldRun()) return;
        onMedia.onHit(u, pg != null ? pg : pageRef.get(), null, false);
      }

      @JavascriptInterface
      public void onManifest(String u, String pg, String manifestText) {
        // Never trust JS-supplied manifest bodies or bypass probeStreamQuality.
        if (!shouldRun.shouldRun() || u == null || u.trim().isEmpty()) return;
        onMedia.onHit(u, pg != null ? pg : pageRef.get(), null, true);
      }

      @JavascriptInterface
      public void onSub(String u, String lbl, String lang) {
        addSubtitle(subs, u, lbl, lang);
      }

      @JavascriptInterface
      public void onChallenged(String pg) {
        if (callbacks != null && callbacks.onChallenged != null && shouldRun.shouldRun()) {
          callbacks.onChallenged.run();
        }
      }
    }, "EPPageSniff");

    wv.setWebChromeClient(new WebChromeClient() {
      @Override public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, android.os.Message resultMsg) {
        return false;
      }
      @Override public void onShowCustomView(View view, CustomViewCallback callback) {
        if (!fastSkip && activity instanceof MainActivity) {
          ((MainActivity) activity).showSiteCustomView(view, callback);
        } else if (callback != null) {
          runQuietly(callback::onCustomViewHidden);
        }
      }
      @Override public void onHideCustomView() {
        if (!fastSkip && activity instanceof MainActivity) {
          ((MainActivity) activity).hideSiteCustomView();
        }
      }
    });

    wv.setWebViewClient(new WebViewClient() {
      @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        handleChildRenderProcessGone(view);
        if (callbacks != null && callbacks.onNetFail != null && shouldRun.shouldRun()) {
          runQuietly(callbacks.onNetFail);
        }
        return true;
      }
      private boolean handleOverrideNavigation(String rawUrl, String explicitHost) {
        if (shouldBlockNavigationUrl(rawUrl, explicitHost, adBlocker)) return true;
        pageRef.set(rawUrl.trim());
        return false;
      }

      @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        Uri uri = request != null ? request.getUrl() : null;
        return handleOverrideNavigation(uri != null ? uri.toString() : null, uri != null ? uri.getHost() : null);
      }

      @SuppressWarnings("deprecation")
      @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
        return handleOverrideNavigation(url, null);
      }

      @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri uri = request != null ? request.getUrl() : null;
        if (uri == null) return null;
        String u = uri.toString().trim();
        if (u.isEmpty()) return null;
        String h = uri.getHost();
        if (h == null || h.isEmpty()) h = NativeAdBlocker.extractHostFast(u);
        if (isDisallowedWebViewTarget(u, h) || isBlockedRequest(u, h)) return empty204();
        if (isSubtitleUrl(u)) {
          addSubtitle(subs, u, "", "");
        } else if (isMediaCandidate(u, h)) {
          onMedia.onHit(u, pageRef.get(), request.getRequestHeaders(), false);
          if (fastSkip && isDirectVideoExt(u)) return empty204();
        } else if (fastSkip && isFastSkipResource(u, h, request.getRequestHeaders())) {
          return empty204();
        }
        return null;
      }

      @Override public void onPageStarted(WebView view, String startedUrl, Bitmap favicon) {
        if (!shouldRun.shouldRun()) return;
        if (startedUrl != null && startedUrl.startsWith("http")) pageRef.set(startedUrl);
        view.evaluateJavascript(autoJs, null);
      }

      @Override public void onPageCommitVisible(WebView view, String committedUrl) {
        if (!shouldRun.shouldRun()) return;
        if (committedUrl != null) pageRef.set(committedUrl);
        if (callbacks != null && callbacks.onPageCommit != null) callbacks.onPageCommit.run();
        view.evaluateJavascript(autoJs, null);
      }

      @Override public void onPageFinished(WebView view, String loadedUrl) {
        if (!shouldRun.shouldRun()) return;
        if (loadedUrl != null) pageRef.set(loadedUrl);
        if (callbacks != null && callbacks.onPageCommit != null) callbacks.onPageCommit.run();
        if (callbacks != null && callbacks.onPageFinishedUi != null) callbacks.onPageFinishedUi.run();
        view.evaluateJavascript(autoJs, null);
      }

      @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        if (!shouldRun.shouldRun() || request == null || !request.isForMainFrame()) return;
        if (callbacks != null && callbacks.onNetFail != null) callbacks.onNetFail.run();
      }

      @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
        if (!shouldRun.shouldRun() || request == null || !request.isForMainFrame() || errorResponse == null) return;
        int status = errorResponse.getStatusCode();
        if (!shouldFastFailHttpStatus(status)) return;
        if ((status == 403 || status == 429 || status == 503)) {
          if (callbacks != null && callbacks.onChallenged != null) callbacks.onChallenged.run();
        } else if (callbacks != null && callbacks.onNetFail != null) {
          callbacks.onNetFail.run();
        }
      }
    });
  }

  private void ensureHiddenRaceHost() {
    if (hiddenRaceHost != null && hiddenRaceHost.getParent() != null) return;
    FrameLayout root = activity.findViewById(android.R.id.content);
    if (root == null) return;
    FrameLayout host = new FrameLayout(activity);
    host.setAlpha(0f);
    host.setTranslationX(-12000f);
    host.setClickable(false);
    host.setFocusable(false);
    if (Build.VERSION.SDK_INT >= 16) host.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    root.addView(host, new FrameLayout.LayoutParams(1280, 720));
    hiddenRaceHost = host;
  }

  private final class ActiveRace {
    final String reqId, cacheKey, mediaType;
    final List<SiteSpec> sites;
    final int maxQuality, maxResults, season, episode;
    final boolean enumerate, manualFirst;
    final String manualStem;
    final AtomicBoolean manualFallbacksLaunched = new AtomicBoolean(false);
    final long graceMs, hdSettleMs, perSiteTimeoutMs, enumerateBudgetMs;
    final long startedAt = System.currentTimeMillis();
    final AtomicBoolean settled = new AtomicBoolean(false);
    final AtomicInteger triedCount = new AtomicInteger(0);
    final AtomicInteger completedCount = new AtomicInteger(0);
    final AtomicInteger inFlightProbes = new AtomicInteger(0);
    final AtomicInteger inFlight4kProbes = new AtomicInteger(0);
    final List<Candidate> winners = Collections.synchronizedList(new ArrayList<>());
    final List<WebView> spawnedViews = Collections.synchronizedList(new ArrayList<>());
    final List<ScheduledFuture<?>> siteTimers = Collections.synchronizedList(new ArrayList<>());
    final Set<String> activeHosts = Collections.synchronizedSet(new HashSet<>());
    final Set<String> skipWebHosts = Collections.synchronizedSet(new HashSet<>());
    final Map<String, HostOutcome> hostOutcomes = Collections.synchronizedMap(new LinkedHashMap<>());
    final Set<Integer> remainingSiteIndices = Collections.synchronizedSet(new LinkedHashSet<>());
    final boolean has4kContender;
    ScheduledFuture<?> settleTimer, hardTimer;
    long scheduledDeadlineMs = 0L;
    int scheduledForHeight = 0;

    ActiveRace(String reqId, String cacheKey, List<SiteSpec> sites, int maxQuality, String mediaType, int season, int episode,
        long graceMs, long hdSettleMs, long perSiteTimeoutMs,
        boolean enumerate, int maxResults, long enumerateBudgetMs, boolean manualFirst) {
      this.reqId = reqId; this.cacheKey = cacheKey; this.sites = sites; this.maxQuality = maxQuality;
      this.mediaType = mediaType; this.season = season; this.episode = episode;
      this.graceMs = graceMs; this.hdSettleMs = hdSettleMs; this.perSiteTimeoutMs = perSiteTimeoutMs;
      this.enumerate = enumerate; this.maxResults = maxResults; this.enumerateBudgetMs = enumerateBudgetMs;
      this.manualFirst = manualFirst && !enumerate && !sites.isEmpty();
      this.manualStem = this.manualFirst ? hostStem(sites.get(0).host) : "";
      for (int i = 0; i < sites.size(); i++) remainingSiteIndices.add(i);
      boolean any4k = false;
      if (maxQuality == 0 || maxQuality >= 2100) {
        for (SiteSpec s : sites) { if (s.has4k) { any4k = true; break; } }
      }
      this.has4kContender = any4k;
    }

    void recordSiteOutcome(String host, String outcome, long ms, int height, String via) {
      if (settled.get() || host == null || host.isEmpty()) return;
      String key = host.toLowerCase(Locale.US);
      if (key.startsWith("www.")) key = key.substring(4);
      synchronized (hostOutcomes) {
        HostOutcome prev = hostOutcomes.get(key);
        if (prev != null && "win".equals(prev.outcome) && !"win".equals(outcome)) return;
        hostOutcomes.put(key, new HostOutcome(key, outcome, ms, height, via));
      }
    }

    void launchManualFallbacks(AtomicInteger cursor) {
      if (!manualFirst || !manualFallbacksLaunched.compareAndSet(false, true)) return;
      if (settled.get() || destroyed.get() || sites.size() <= 1) return;
      for (int i = 1; i < sites.size(); i++) {
        SiteSpec s = sites.get(i);
        if (!s.search && !SEARCH_PARAM_RE.matcher(s.url).find()) execOn(httpPool, () -> runTier1(s));
      }
      int perRaceCap = Math.max(1, maxConcurrentWebViews() / Math.max(1, activeRaces.size()));
      int extraWorkers = Math.min(perRaceCap, sites.size() - 1);
      for (int w = 0; w < extraWorkers; w++) mainHandler.post(() -> launchNextWebWorker(cursor));
    }

    void start() {
      emitProgress();
      long overallBudgetMs = enumerate
          ? enumerateBudgetMs
          : Math.min(18_000L, Math.max(perSiteTimeoutMs * 2L + 2_000L, 12_000L));
      if (manualFirst) {
        SiteSpec chosen = sites.get(0);
        if (!chosen.search && !SEARCH_PARAM_RE.matcher(chosen.url).find()) execOn(httpPool, () -> runTier1(chosen));
        final AtomicInteger cursor = new AtomicInteger(0);
        synchronized (this) {
          if (settled.get() || destroyed.get()) return;
          hardTimer = scheduleTask(this::finish, overallBudgetMs);
          mainHandler.post(() -> launchNextWebWorker(cursor));
          if (sites.size() > 1) {
            ScheduledFuture<?> hedge = scheduleTask(() -> launchManualFallbacks(cursor), 1_800L);
            if (hedge != null) siteTimers.add(hedge);
          }
        }
        return;
      }
      boolean anyHttpFast = false;
      for (SiteSpec s : sites) {
        if (s.httpFast) anyHttpFast = true;
        if (!s.search && !SEARCH_PARAM_RE.matcher(s.url).find()) execOn(httpPool, () -> runTier1(s));
      }
      synchronized (this) {
        if (settled.get() || destroyed.get()) return;
        hardTimer = scheduleTask(this::finish, overallBudgetMs);
        Runnable startWebWorkers = () -> {
          if (settled.get() || destroyed.get() || (!enumerate && hasTargetQualityWinner() && !(hasPending4kSite() && !has4kQualityWinner()))) return;
          int perRaceCap = Math.max(1, maxConcurrentWebViews() / Math.max(1, activeRaces.size()));
          int batchCap = Math.min(perRaceCap, sites.size());
          AtomicInteger cursor = new AtomicInteger(0);
          for (int w = 0; w < batchCap; w++) launchNextWebWorker(cursor);
        };
        if (anyHttpFast) scheduleTask(() -> mainHandler.post(startWebWorkers), 45L);
        else mainHandler.post(startWebWorkers);
      }
    }

    boolean hasTargetQualityWinner() {
      int targetQ = Math.min(1080, maxQuality > 0 ? maxQuality : 2160);
      synchronized (winners) {
        for (Candidate c : winners) if (c.qualityHeight >= targetQ) return true;
      }
      return false;
    }

    boolean has4kQualityWinner() {
      synchronized (winners) {
        for (Candidate c : winners) if (c.qualityHeight >= 2100) return true;
      }
      return false;
    }

    boolean hasPending4kSite() {
      boolean remainingHas4k = false;
      if (maxQuality <= 0 || maxQuality >= 2100) {
        synchronized (remainingSiteIndices) {
          for (Integer idx : remainingSiteIndices) {
            if (idx != null && idx >= 0 && idx < sites.size() && sites.get(idx).has4k) {
              remainingHas4k = true;
              break;
            }
          }
        }
      }
      return hasPending4kContender(maxQuality, inFlight4kProbes.get(), remainingHas4k);
    }

    boolean hasPendingAnySite() {
      return !remainingSiteIndices.isEmpty() || inFlightProbes.get() > 0;
    }

    int bestWinnerHeight() {
      int best = 0;
      synchronized (winners) {
        for (Candidate c : winners) {
          if (c.qualityHeight > best) best = c.qualityHeight;
        }
      }
      return best;
    }

    void launchNextWebWorker(final AtomicInteger cursor) {
      if (settled.get() || destroyed.get()) return;
      int idx = cursor.getAndIncrement();
      if (idx >= sites.size()) { if (completedCount.get() >= sites.size()) finish(); return; }
      final int siteIdx = idx;
      final SiteSpec site = sites.get(siteIdx);
      if (skipWebHosts.contains(site.host.toLowerCase(Locale.US))) {
        remainingSiteIndices.remove(siteIdx);
        if (!enumerate && !winners.isEmpty()) evaluateSettle();
        if (completedCount.incrementAndGet() >= sites.size()) finish();
        else if (!settled.get() && !destroyed.get()) launchNextWebWorker(cursor);
        return;
      }
      activeHosts.add(site.host);
      emitProgress();

      mainHandler.post(() -> {
        if (settled.get() || !isActivityAlive()) {
          activeHosts.remove(site.host);
          remainingSiteIndices.remove(siteIdx);
          return;
        }
        final AtomicBoolean siteDone = new AtomicBoolean(false);
        final AtomicBoolean pageCommitted = new AtomicBoolean(false);
        final AtomicBoolean fourkGraceScheduled = new AtomicBoolean(false);
        final AtomicReference<ScheduledFuture<?>> siteTimeoutRef = new AtomicReference<>();
        final AtomicReference<ScheduledFuture<?>> stallTimerRef = new AtomicReference<>();
        final AtomicReference<ScheduledFuture<?>> fourkGraceTimerRef = new AtomicReference<>();
        final AtomicReference<WebView> wvRef = new AtomicReference<>();
        final Runnable markSiteDone = () -> {
          if (!siteDone.compareAndSet(false, true)) return;
          ScheduledFuture<?> pendingTimer = siteTimeoutRef.getAndSet(null);
          if (pendingTimer != null) pendingTimer.cancel(false);
          ScheduledFuture<?> pendingStall = stallTimerRef.getAndSet(null);
          if (pendingStall != null) pendingStall.cancel(false);
          ScheduledFuture<?> pendingFourk = fourkGraceTimerRef.getAndSet(null);
          if (pendingFourk != null) pendingFourk.cancel(false);
          activeHosts.remove(site.host);
          remainingSiteIndices.remove(siteIdx);
          triedCount.incrementAndGet();
          int c = completedCount.incrementAndGet();
          emitProgress();
          final WebView toDestroy = wvRef.getAndSet(null);
          if (toDestroy != null && spawnedViews.remove(toDestroy)) mainHandler.post(() -> recycleOrDestroyWebView(toDestroy));
          if (!enumerate && !winners.isEmpty()) evaluateSettle();
          if (c >= sites.size()) finish();
          else if (!settled.get() && !destroyed.get()) {
            if (manualFirst && siteIdx == 0 && !hasManualWinner() && !manualFallbacksLaunched.get()) launchManualFallbacks(cursor);
            else launchNextWebWorker(cursor);
          }
        };

        WebView wv;
        try {
          ensureHiddenRaceHost();
          wv = acquireEngineWebView(true);
          wvRef.set(wv);
          spawnedViews.add(wv);
          if (hiddenRaceHost != null && wv.getParent() == null) {
            hiddenRaceHost.addView(wv, new FrameLayout.LayoutParams(1280, 720));
          }
        } catch (Throwable ignored) {
          markSiteDone.run();
          return;
        }

        final Set<String> seen = Collections.synchronizedSet(new HashSet<>());
        final List<JSONObject> subs = Collections.synchronizedList(new ArrayList<>());
        if (settled.get() || destroyed.get()) {
          activeHosts.remove(site.host);
          remainingSiteIndices.remove(siteIdx);
          if (spawnedViews.remove(wv)) recycleOrDestroyWebView(wv);
          return;
        }
        final long siteStartAt = System.currentTimeMillis();
        final long siteTimeoutMs = site.search
            ? Math.min(20_000L, Math.max(perSiteTimeoutMs, 7_000L))
            : (site.has4k ? Math.min(20_000L, Math.max(perSiteTimeoutMs, 7_500L)) : perSiteTimeoutMs);
        ScheduledFuture<?> sf = scheduleTask(() -> {
          if (seen.isEmpty() && !siteDone.get()) {
            recordSiteOutcome(site.host, "timeout", System.currentTimeMillis() - siteStartAt, 0, "browser");
          }
          markSiteDone.run();
        }, siteTimeoutMs);
        siteTimeoutRef.set(sf);
        if (sf != null) {
          if (settled.get() || destroyed.get()) sf.cancel(false);
          else siteTimers.add(sf);
        }
        final long commitGuardMs = Math.min(siteTimeoutMs, site.search ? 3_800L : (site.has4k ? 5_000L : 2_600L));
        ScheduledFuture<?> sg = scheduleTask(() -> {
          if (!pageCommitted.get() && seen.isEmpty() && !settled.get() && !siteDone.get()) {
            recordSiteOutcome(site.host, "timeout", System.currentTimeMillis() - siteStartAt, 0, "browser");
            markSiteDone.run();
          }
        }, commitGuardMs);
        stallTimerRef.set(sg);
        if (sg != null) {
          if (settled.get() || destroyed.get()) sg.cancel(false);
          else siteTimers.add(sg);
        }

        final Runnable onBrowserSiteWin = () -> {
          if (!(manualFirst && siteIdx == 0) && site.has4k && (maxQuality == 0 || maxQuality >= 2100)) {
            if (!has4kQualityWinner() && !settled.get() && !siteDone.get()) {
              if (fourkGraceScheduled.compareAndSet(false, true)) {
                ScheduledFuture<?> fg = scheduleTask(markSiteDone, 1_100L);
                fourkGraceTimerRef.set(fg);
                if (fg != null) {
                  if (settled.get() || destroyed.get() || siteDone.get()) fg.cancel(false);
                  else siteTimers.add(fg);
                } else {
                  markSiteDone.run();
                }
              }
              return;
            }
            ScheduledFuture<?> pendingFourk = fourkGraceTimerRef.getAndSet(null);
            if (pendingFourk != null) pendingFourk.cancel(false);
          }
          markSiteDone.run();
        };

        attachSniffer(wv, site.url, true, season, episode, subs,
            (u, pg, hdrs, manifestHint) -> probeAndRecord(site, u, pg, hdrs, manifestHint, "browser", seen, subs, h -> onBrowserSiteWin.run()),
            () -> !settled.get() && !destroyed.get() && !siteDone.get(),
            new SniffCallbacks(
                () -> pageCommitted.set(true),
                null,
                () -> {
                  recordSiteOutcome(site.host, "fail", System.currentTimeMillis() - siteStartAt, 0, "browser");
                  markSiteDone.run();
                },
                () -> {
                  skipWebHosts.add(site.host.toLowerCase(Locale.US));
                  recordSiteOutcome(site.host, "challenged", System.currentTimeMillis() - siteStartAt, 0, "browser");
                  markSiteDone.run();
                }));

        try { wv.loadUrl(site.url); } catch (Throwable ignored) { markSiteDone.run(); }
      });
    }

    void runTier1(SiteSpec site) {
      if (settled.get()) return;
      Set<String> checked = Collections.synchronizedSet(new HashSet<>());
      Set<String> visitedFrames = Collections.synchronizedSet(new HashSet<>());
      visitedFrames.add(site.url);
      runTier1Url(site, site.url, "", 0, checked, visitedFrames);
    }

    void runTier1Url(final SiteSpec site, final String targetUrl, final String referer, final int depth,
        final Set<String> checked, final Set<String> visitedFrames) {
      if (settled.get()) return;
      try {
        Map<String, String> hdrs = new LinkedHashMap<>(4);
        hdrs.put("User-Agent", DESKTOP_UA);
        hdrs.put("Accept", "text/html,*/*");
        if (referer != null && !referer.isEmpty()) hdrs.put("Referer", referer);
        int timeoutMs = depth == 0 ? 1800 : 1200;
        LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(targetUrl, hdrs, 512 * 1024, timeoutMs, true);
        if (settled.get()) return;
        String html = res.body != null ? new String(res.body, StandardCharsets.UTF_8) : "";
        if (res.status == 403 || res.status == 429 || res.status == 503 || isChallengeHtml(html)) {
          return;
        }
        if (res.status < 200 || res.status >= 400) return;
        String baseUrl = res.finalUrl.isEmpty() ? targetUrl : res.finalUrl;
        visitedFrames.add(baseUrl);
        String unpacked = unpackDeanEdwards(html);
        String unescaped = (unpacked.isEmpty() ? html : (html + "\n" + unpacked))
            .replace("&amp;", "&").replace("\\u002F", "/").replace("\\u002f", "/")
            .replace("\\x2f", "/").replace("\\x2F", "/").replace("\\/", "/");

        WinCallback markTier1Win = tier1Height -> {
          if (shouldSkipWebAfterTier1Win(site.has4k, maxQuality, tier1Height)) {
            skipWebHosts.add(site.host.toLowerCase(Locale.US));
          }
        };
        int hits = scanTier1Matches(site, baseUrl, HTTP_STREAM_RE.matcher(unescaped), false, checked, markTier1Win);
        if (hits == 0 && !settled.get()) {
          hits = scanTier1Matches(site, baseUrl, ENCODED_STREAM_RE.matcher(unescaped), true, checked, markTier1Win);
        }
        if (hits == 0 && depth < 2 && !settled.get()) {
          Matcher im = IFRAME_SRC_RE.matcher(unescaped);
          List<String> frames = new ArrayList<>();
          int limit = depth == 0 ? 3 : 2;
          while (im.find() && frames.size() < limit) {
            String raw = im.group(1).trim().replace("&amp;", "&");
            if (raw.isEmpty() || SKIP_IFRAME_RE.matcher(raw).find()) continue;
            String abs = resolveHref(raw, baseUrl);
            if (abs != null && !isBlockedRequest(abs, LocalProxyServer.hostOf(abs))
                && visitedFrames.size() < MAX_VISITED_FRAMES && visitedFrames.add(abs)) {
              frames.add(abs);
            }
          }
          final String refOrigin = LocalProxyServer.originOf(baseUrl);
          final String nextRef = refOrigin.isEmpty() ? "" : (refOrigin + "/");
          for (final String frameUrl : frames) execOn(httpPool, () -> runTier1Url(site, frameUrl, nextRef, depth + 1, checked, visitedFrames));
        }
      } catch (Exception ignored) {}
    }

    private int tier1CandidateScore(String url) {
      String l = url.toLowerCase(Locale.US);
      int score = 0;
      if (l.contains("2160") || l.contains("4k") || l.contains("uhd")) score += 4000;
      else if (l.contains("1440") || l.contains("2k")) score += 2500;
      else if (l.contains("1080") || l.contains("fhd")) score += 2000;
      else if (l.contains("720") || l.contains("hd")) score += 1000;
      else if (l.contains("480")) score += 400;
      if (l.contains(".m3u8") || l.contains("mpegurl")) score += 300;
      else if (l.contains(".mpd") || l.contains("dash")) score += 250;
      if (l.contains("master") || l.contains("playlist") || l.contains("index")) score += 100;
      return score;
    }

    int scanTier1Matches(SiteSpec site, String baseUrl, Matcher m, boolean decode, Set<String> checked, WinCallback markWin) {
      List<String> candidates = new ArrayList<>(8);
      while (m.find() && !settled.get() && candidates.size() < 16) {
        try {
          String found = decode ? URLDecoder.decode(m.group(), "UTF-8") : m.group();
          if (!isMediaCandidate(found, LocalProxyServer.hostOf(found)) || !checked.add(found)) continue;
          candidates.add(found);
        } catch (Exception ignored) {}
      }
      if (candidates.size() > 1) {
        candidates.sort((a, b) -> Integer.compare(tier1CandidateScore(b), tier1CandidateScore(a)));
      }
      int probed = 0;
      for (int i = 0; i < candidates.size() && probed < 4 && !settled.get(); i++) {
        probed++;
        probeAndRecord(site, candidates.get(i), baseUrl, null, false, "http", checked, new ArrayList<>(), markWin);
      }
      return probed;
    }

    void probeAndRecord(final SiteSpec site, final String candidateUrl, final String pageUrl, final Map<String, String> reqHeaders,
        final boolean manifestHint, final String via, final Set<String> seen, final List<JSONObject> subs, final WinCallback onSiteWin) {
      if (settled.get() || destroyed.get() || isTrailerOrPromoUrl(candidateUrl)) return;
      String candHost = LocalProxyServer.hostOf(candidateUrl);
      if (manifestHint) {
        if (candidateUrl == null || !candidateUrl.startsWith("http") || matchesDomainSet(candHost, STATIC_CDN_HOSTS)
            || isDisallowedWebViewTarget(candidateUrl, candHost) || isBlockedRequest(candidateUrl, candHost)
            || isSubtitleUrl(candidateUrl) || NON_MEDIA_EXTS.contains(pathExtLower(candidateUrl.toLowerCase(Locale.US)))) {
          return;
        }
      } else if (!isMediaCandidate(candidateUrl, candHost) || isDisallowedWebViewTarget(candidateUrl, candHost)) {
        return;
      }
      if (seen.size() >= MAX_SEEN_URLS || !seen.add(via + "|" + candidateUrl)) return;
      final Map<String, String> hdrs = buildStreamHeaders(candidateUrl, pageUrl, reqHeaders);
      final boolean track4k = site.has4k && (maxQuality == 0 || maxQuality >= 2100);
      inFlightProbes.incrementAndGet();
      if (track4k) inFlight4kProbes.incrementAndGet();
      boolean submitted = false;
      try {
        submitted = execOn(probePool, () -> {
          try {
            if (settled.get() || destroyed.get()) return;
            LocalProxyServer.ProbeResult probe = LocalProxyServer.probeStreamQuality(candidateUrl, hdrs, 2500, mediaType, false, manifestHint);
            if (!probe.ok) return;
            String resolvedUrl = probe.finalUrl.isEmpty() ? candidateUrl : probe.finalUrl;
            LocalProxyServer lp = proxyServer;
            if (lp != null && !isDisallowedWebViewTarget(resolvedUrl, LocalProxyServer.hostOf(resolvedUrl))) {
              if (probe.manifestText != null && !probe.manifestText.isEmpty()) {
                lp.seedManifest(resolvedUrl, probe.manifestText, hdrs, false);
              }
              String childSeedUrl = (probe.bestVariantFinalUrl != null && !probe.bestVariantFinalUrl.isEmpty())
                  ? probe.bestVariantFinalUrl : probe.bestVariantUrl;
              if (childSeedUrl != null && !childSeedUrl.isEmpty()
                  && probe.bestVariantManifestText != null && !probe.bestVariantManifestText.isEmpty()
                  && !isDisallowedWebViewTarget(childSeedUrl, LocalProxyServer.hostOf(childSeedUrl))) {
                Map<String, String> childHdrs = new LinkedHashMap<>(hdrs);
                ProxySsrfGuard.stripSensitiveHeadersOnCrossHost(childHdrs, resolvedUrl, childSeedUrl);
                lp.seedManifest(childSeedUrl, probe.bestVariantManifestText, childHdrs, false);
              }
            }
            List<JSONObject> subsCopy;
            synchronized (subs) { subsCopy = new ArrayList<>(subs); }
            addWinner(new Candidate(
                resolvedUrl,
                probe.type.isEmpty() ? detectTypeFromUrl(candidateUrl) : probe.type,
                hdrs, subsCopy, site.host, site.url, pageUrl, probe.height, probe.qualityLabel, probe.ttfbMs, via));
            if (onSiteWin != null) onSiteWin.onWin(probe.height);
          } finally {
            inFlightProbes.decrementAndGet();
            if (track4k) inFlight4kProbes.decrementAndGet();
            if (!settled.get() && !destroyed.get() && !winners.isEmpty()) evaluateSettle();
          }
        });
      } finally {
        if (!submitted) {
          inFlightProbes.decrementAndGet();
          if (track4k) inFlight4kProbes.decrementAndGet();
          if (!settled.get() && !destroyed.get() && !winners.isEmpty()) evaluateSettle();
        }
      }
    }

    synchronized void addWinner(Candidate c) {
      if (settled.get() || destroyed.get() || winners.size() >= MAX_WINNERS_PER_RACE) return;
      winners.add(c);
      recordSiteOutcome(c.host, "win", c.ttfbMs, c.qualityHeight, c.via);
      emitProgress();
      evaluateSettle();
    }

    boolean hasManualWinner() {
      if (!manualFirst) return false;
      String chosenUrl = sites.get(0).url;
      synchronized (winners) {
        for (Candidate c : winners) {
          if (chosenUrl.equals(c.siteUrl) || chosenUrl.equals(c.url)) return true;
          if (!manualStem.isEmpty() && manualStem.equals(hostStem(c.host))) return true;
        }
      }
      return false;
    }

    synchronized void evaluateSettle() {
      if (settled.get() || destroyed.get() || winners.isEmpty()) return;
      long now = System.currentTimeMillis();
      long elapsed = Math.max(0L, now - startedAt);
      if (enumerate) {
        int enumTarget = Math.min(maxResults, 8);
        if (winners.size() >= enumTarget && elapsed >= 1200L) {
          execOn(scheduler, this::finish);
        }
        return;
      }
      if (manualFirst && hasManualWinner()) {
        if (settleTimer != null) {
          settleTimer.cancel(false);
          settleTimer = null;
          scheduledDeadlineMs = 0L;
          scheduledForHeight = 0;
        }
        execOn(scheduler, this::finish);
        return;
      }
      int bestH = bestWinnerHeight();
      long delay = computeSettleDelayMs(
          bestH, maxQuality, hasPending4kSite(), hasPendingAnySite(), elapsed, graceMs, hdSettleMs);
      if (delay <= 0L) {
        if (settleTimer != null) {
          settleTimer.cancel(false);
          settleTimer = null;
          scheduledDeadlineMs = 0L;
          scheduledForHeight = 0;
        }
        execOn(scheduler, this::finish);
        return;
      }
      long targetDeadline = now + delay;
      // A higher tier arriving while a lower-quality timer is pending must be
      // allowed to extend the wait (up to its own bounded delay) instead of
      // being cut short by the earlier 480p/720p deadline.
      boolean higherTierArrived = bestH > scheduledForHeight;
      if (settleTimer == null || targetDeadline < scheduledDeadlineMs - 30L || higherTierArrived) {
        if (settleTimer != null) settleTimer.cancel(false);
        scheduledDeadlineMs = targetDeadline;
        scheduledForHeight = bestH;
        settleTimer = scheduleTask(this::finish, delay);
      }
    }

    private void cancelTimers() {
      synchronized (this) {
        if (settleTimer != null) { settleTimer.cancel(false); settleTimer = null; }
        scheduledDeadlineMs = 0L;
        scheduledForHeight = 0;
        if (hardTimer != null) { hardTimer.cancel(false); hardTimer = null; }
      }
      List<ScheduledFuture<?>> copy;
      synchronized (siteTimers) { copy = new ArrayList<>(siteTimers); siteTimers.clear(); }
      for (ScheduledFuture<?> sf : copy) if (sf != null) sf.cancel(false);
    }

    void cancel() {
      if (!settled.compareAndSet(false, true)) return;
      cancelTimers();
      cleanupViews();
      BlockingRace slot = blockingRaces.get(reqId);
      if (slot != null) slot.latch.countDown();
    }

    void finish() {
      if (!settled.compareAndSet(false, true)) return;
      activeRaces.remove(reqId);
      cancelTimers();
      cleanupViews();

      long elapsed = System.currentTimeMillis() - startedAt;
      List<Candidate> sorted;
      synchronized (winners) { sorted = new ArrayList<>(winners); }
      Collections.sort(sorted, (a, b) -> {
        int cmp = Long.compare(scoreCandidate(b, maxQuality), scoreCandidate(a, maxQuality));
        return cmp != 0 ? cmp : Long.compare(a.ttfbMs, b.ttfbMs);
      });
      List<Candidate> unique = new ArrayList<>();
      Set<String> seenUrls = new HashSet<>();
      for (Candidate c : sorted) if (seenUrls.add(c.url)) unique.add(c);

      try {
        JSONObject out = new JSONObject()
            .put("raceId", reqId)
            .put("tried", Math.max(triedCount.get(), unique.isEmpty() ? sites.size() : 1))
            .put("elapsedMs", elapsed);
        if (unique.isEmpty()) {
          out.put("ok", false).put("backups", new JSONArray()).put("error", "No playable stream found across " + sites.size() + " sites");
        } else {
          out.put("ok", true);
          Candidate topWinner = unique.get(0);
          LocalProxyServer lp = proxyServer;
          if (lp != null) {
            lp.prewarm(topWinner.url, topWinner.headers);
            if (unique.size() > 1) {
              final Candidate backup = unique.get(1);
              final LocalProxyServer lpRef = lp;
              scheduleTask(() -> {
                if (!destroyed.get()) lpRef.prewarm(backup.url, backup.headers);
              }, 1_500L);
            }
          }
          out.put("winner", topWinner.toJson());
          JSONArray bArr = new JSONArray();
          int backupLimit = enumerate ? Math.min(unique.size(), maxResults + 1) : Math.min(unique.size(), 4);
          for (int i = 1; i < backupLimit; i++) bArr.put(unique.get(i).toJson());
          out.put("backups", bArr);
        }
        JSONArray outcomesArr = new JSONArray();
        synchronized (hostOutcomes) {
          for (HostOutcome ho : hostOutcomes.values()) outcomesArr.put(ho.toJson());
        }
        out.put("hostOutcomes", outcomesArr);
        sendRaceResult(reqId, out.toString());
      } catch (Exception e) {
        sendRaceResult(reqId, raceErrorJson(reqId, elapsed, null));
      }
    }

    void onChildWebViewGone(WebView wv) {
      spawnedViews.remove(wv);
    }

    void cleanupViews() {
      runOnMain(() -> {
        List<WebView> copy;
        synchronized (spawnedViews) { copy = new ArrayList<>(spawnedViews); spawnedViews.clear(); }
        for (WebView wv : copy) recycleOrDestroyWebView(wv);
        PlaybackActiveCheck check = playbackActiveCheck;
        if (warmWebViews.isEmpty() && !destroyed.get() && (check == null || !check.isActive())) {
          scheduleTask(() -> runOnMain(NativeSiteEngine.this::warmWebView), 250L);
        }
      });
    }

    void emitProgress() {
      if (settled.get() || destroyed.get() || blockingRaces.containsKey(reqId)) return;
      try {
        JSONObject prog = new JSONObject()
            .put("raceId", reqId).put("cacheKey", cacheKey).put("active", true)
            .put("tried", triedCount.get()).put("total", sites.size())
            .put("elapsedMs", System.currentTimeMillis() - startedAt);
        synchronized (activeHosts) {
          JSONArray ah = new JSONArray();
          for (String h : activeHosts) ah.put(h);
          prog.put("activeHosts", ah);
        }
        Candidate best = null;
        synchronized (winners) {
          for (Candidate c : winners) {
            if (best == null || scoreCandidate(c, maxQuality) > scoreCandidate(best, maxQuality)) best = c;
          }
        }
        if (best != null) prog.put("bestQuality", best.qualityLabel).put("bestHost", best.host);
        evalMainJs("window.dispatchEvent(new CustomEvent('easyplay:race',{detail:" + prog.toString() + "}))");
      } catch (Exception ignored) {}
    }
  }

  private void destroyWebView(WebView wv) {
    if (wv == null) return;
    runQuietly(wv::onPause);
    runQuietly(() -> wv.removeJavascriptInterface("EPPageSniff"));
    runQuietly(() -> {
      wv.setWebChromeClient(null);
      wv.setWebViewClient(createSafeNullWebViewClient());
      wv.stopLoading();
      wv.clearHistory();
      wv.loadUrl("about:blank");
      ViewGroup p = (ViewGroup) wv.getParent();
      if (p != null) p.removeView(wv);
      wv.removeAllViews();
      wv.destroy();
    });
  }

  private void sendRaceResult(final String reqId, final String json) {
    BlockingRace slot = blockingRaces.get(reqId);
    if (slot != null) { slot.json = json; slot.latch.countDown(); return; }
    evalMainJs("window.__epNativeRaceDone && window.__epNativeRaceDone(" + JSONObject.quote(reqId) + "," + json + ")");
  }

  private static String raceErrorJson(String reqId, long elapsed, String error) {
    String base = "{\"ok\":false,\"raceId\":" + JSONObject.quote(reqId) + ",\"backups\":[],\"tried\":0,\"elapsedMs\":" + elapsed;
    return error != null ? base + ",\"error\":" + JSONObject.quote(error) + "}" : base + "}";
  }

  static boolean hasPending4kContender(int maxQuality, int inFlight4kProbes, boolean remainingHas4k) {
    return (maxQuality <= 0 || maxQuality >= 2100) && (inFlight4kProbes > 0 || remainingHas4k);
  }

  static boolean shouldSkipWebAfterTier1Win(boolean siteHas4k, int maxQuality, int tier1Height) {
    return !siteHas4k || (maxQuality > 0 && maxQuality < 2100) || tier1Height >= 2100;
  }

  static String hostStem(String raw) {
    if (raw == null) return "";
    String h = raw.trim().toLowerCase(Locale.US);
    if (h.startsWith("www.")) h = h.substring(4);
    int slash = h.indexOf('/');
    if (slash >= 0) h = h.substring(0, slash);
    int colon = h.indexOf(':');
    if (colon >= 0) h = h.substring(0, colon);
    int dot = h.indexOf('.');
    return dot > 0 ? h.substring(0, dot) : h;
  }

  static long computeSettleDelayMs(
      int bestHeight,
      int maxQuality,
      boolean hasPending4k,
      boolean hasPendingHigher,
      long elapsedMs,
      long graceMs,
      long hdSettleMs) {
    int capQ = maxQuality > 0 ? maxQuality : 2160;
    if (bestHeight >= 2100 || (maxQuality > 0 && bestHeight >= maxQuality)) return 0L;
    if (bestHeight >= Math.min(1080, capQ)) {
      if (!hasPending4k || capQ < 2100) return 0L;
      long remaining = Math.max(0L, 5_500L - elapsedMs);
      return Math.min(Math.max(hdSettleMs, 1_800L), remaining);
    }
    if (!hasPendingHigher) return 0L;
    long remaining = Math.max(0L, 4_200L - elapsedMs);
    return Math.min(Math.max(graceMs, 1_600L), remaining);
  }

  static long scoreCandidateMetrics(String type, String via, int qualityHeight, long ttfbMs, int maxQuality) {
    int h = (maxQuality > 0 && qualityHeight > maxQuality) ? maxQuality : qualityHeight;
    // Quality tier strictly dominates; Auto/unknown (0) ranks below verified 720p so real HD wins over unprobed SD.
    long tier = h >= 2100 ? 6_000_000L
        : h >= 1400 ? 5_000_000L
        : h >= 1050 ? 4_000_000L
        : h >= 700 ? 3_000_000L
        : h >= 360 ? 2_000_000L
        : h > 0 ? 1_200_000L
        : 1_000_000L;
    long typeBonus = "hls".equals(type) ? 20_000L : ("dash".equals(type) ? 15_000L : 8_000L);
    long viaBonus = "http".equals(via) ? 5_000L : 0L;
    return tier + typeBonus + viaBonus - Math.min(Math.max(0L, ttfbMs), 50_000L) * 4L;
  }

  private static long scoreCandidate(Candidate c, int maxQuality) {
    return scoreCandidateMetrics(c.type, c.via, c.qualityHeight, c.ttfbMs, maxQuality);
  }

  private static final class HostOutcome {
    final String host, outcome, via;
    final long ms;
    final int height;
    HostOutcome(String host, String outcome, long ms, int height, String via) {
      this.host = host; this.outcome = outcome; this.ms = ms; this.height = height; this.via = via;
    }
    JSONObject toJson() {
      JSONObject o = new JSONObject();
      try {
        o.put("host", host).put("outcome", outcome).put("ms", ms);
        if (height > 0) o.put("height", height);
        if (via != null && !via.isEmpty()) o.put("via", via);
      } catch (Exception ignored) {}
      return o;
    }
  }

  static final class SiteSpec {
    final String url, host;
    final boolean search, has4k, httpFast;
    SiteSpec(String url, String host, boolean search, boolean has4k, boolean httpFast) {
      this.url = url; this.host = host; this.search = search; this.has4k = has4k; this.httpFast = httpFast;
    }
  }

  private static final class Candidate {
    final String url, type, host, siteUrl, pageUrl, qualityLabel, via;
    final Map<String, String> headers;
    final List<JSONObject> subtitles;
    final int qualityHeight;
    final long ttfbMs;

    Candidate(String url, String type, Map<String, String> headers, List<JSONObject> subtitles,
        String host, String siteUrl, String pageUrl, int qualityHeight, String qualityLabel, long ttfbMs, String via) {
      this.url = url; this.type = type; this.headers = headers; this.subtitles = subtitles;
      this.host = host; this.siteUrl = siteUrl; this.pageUrl = pageUrl;
      this.qualityHeight = qualityHeight; this.qualityLabel = qualityLabel; this.ttfbMs = ttfbMs; this.via = via;
    }

    JSONObject toJson() {
      JSONObject o = new JSONObject();
      try {
        o.put("url", url).put("type", type).put("host", host).put("siteUrl", siteUrl)
            .put("pageUrl", pageUrl).put("qualityHeight", qualityHeight)
            .put("qualityLabel", qualityLabel).put("ttfbMs", ttfbMs).put("via", via);
        if (headers != null && !headers.isEmpty()) o.put("headers", new JSONObject(headers));
        if (subtitles != null && !subtitles.isEmpty()) {
          JSONArray sArr = new JSONArray();
          for (JSONObject s : subtitles) sArr.put(s);
          o.put("subtitles", sArr);
        }
      } catch (Exception ignored) {}
      return o;
    }
  }

  private static Map<String, String> buildStreamHeaders(String streamUrl, String pageUrl, Map<String, String> reqHeaders) {
    Map<String, String> out = new LinkedHashMap<>(4);
    String ref = "", ua = DESKTOP_UA, origin = "";
    if (reqHeaders != null) {
      for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
        if (e.getKey() == null || e.getValue() == null) continue;
        String k = e.getKey().toLowerCase(Locale.US);
        if ("referer".equals(k)) ref = e.getValue();
        else if ("user-agent".equals(k)) ua = e.getValue();
        else if ("origin".equals(k)) origin = e.getValue();
      }
    }
    if (ref.isEmpty() && pageUrl != null && pageUrl.startsWith("http")) ref = LocalProxyServer.originOf(pageUrl) + "/";
    if (origin.isEmpty() && !ref.isEmpty()) origin = LocalProxyServer.originOf(ref);
    if (!ref.isEmpty()) out.put("referer", ref);
    if (!origin.isEmpty()) out.put("origin", origin);
    if (!ua.isEmpty()) out.put("user-agent", ua);
    try {
      String ck = CookieManager.getInstance().getCookie(streamUrl);
      if (ck != null && !ck.trim().isEmpty()) out.put("cookie", ck);
    } catch (Exception ignored) {}
    return out;
  }

  private static void addSubtitle(List<JSONObject> list, String url, String label, String lang) {
    if (url == null || !url.startsWith("http") || isStoryboardSubtitleUrl(url, label)) return;
    synchronized (list) {
      String cleanLabel = (label != null && !label.trim().isEmpty()) ? label.trim() : "";
      String cleanLang = (lang != null && !lang.trim().isEmpty()) ? lang.trim() : "";
      for (JSONObject existing : list) {
        if (url.equals(existing.optString("url"))) {
          // Allow DOM <track> callbacks to enrich generic network-intercepted labels/languages
          try {
            if (!cleanLabel.isEmpty() && "External subtitles".equals(existing.optString("label"))) {
              existing.put("label", cleanLabel);
            }
            if (!cleanLang.isEmpty() && existing.optString("lang", "").isEmpty()) {
              existing.put("lang", cleanLang);
            }
          } catch (Exception ignored) {}
          return;
        }
      }
      if (list.size() >= 12) return;
      try {
        JSONObject s = new JSONObject().put("url", url)
            .put("label", !cleanLabel.isEmpty() ? cleanLabel : "External subtitles");
        if (!cleanLang.isEmpty()) s.put("lang", cleanLang);
        list.add(s);
      } catch (Exception ignored) {}
    }
  }

  private static boolean matchesDomainSet(String host, Set<String> domains) {
    return NativeAdBlocker.matchesDomainSetFast(host, domains);
  }

  private static String pathExtLower(String lowerUrl) {
    int end = lowerUrl.indexOf('?');
    int hash = lowerUrl.indexOf('#');
    if (hash >= 0 && (end < 0 || hash < end)) end = hash;
    int lim = end >= 0 ? end : lowerUrl.length();
    int slash = lowerUrl.lastIndexOf('/', lim - 1);
    int dot = lowerUrl.lastIndexOf('.', lim - 1);
    return (dot > slash && lim - dot - 1 <= 8) ? lowerUrl.substring(dot + 1, lim) : "";
  }

  private static boolean isRfc1918OrLocalHost(String rawHost) {
    if (rawHost == null) return true;
    String h = rawHost.trim().toLowerCase(Locale.US);
    if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
      h = h.substring(1, h.length() - 1);
    }
    int zone = h.indexOf('%');
    if (zone >= 0) h = h.substring(0, zone);
    int colon = h.indexOf(':');
    if (colon > 0 && colon == h.lastIndexOf(':')) {
      h = h.substring(0, colon);
    }
    while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
    if (h.isEmpty()) return true;
    if (ProxySsrfGuard.isBlockedHostname(h)) return true;
    if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return true;
    if (h.indexOf(':') >= 0) {
      // IPv6 ULA fc00::/7 and IPv4-mapped RFC1918
      if (h.startsWith("fc") || h.startsWith("fd")
          || h.startsWith("::ffff:10.") || h.startsWith("::ffff:192.168.")
          || h.startsWith("::ffff:100.") || h.startsWith("::ffff:0a")) {
        return true;
      }
      if (h.startsWith("::ffff:172.")) {
        String rest = h.substring(11);
        int dot = rest.indexOf('.');
        if (dot > 0) {
          try {
            int b = Integer.parseInt(rest.substring(0, dot));
            if (b >= 16 && b <= 31) return true;
          } catch (NumberFormatException ignored) {}
        }
      }
      if (h.startsWith("::ffff:c0a8:") || h.startsWith("::ffff:ac1")) {
        return true;
      }
      return false;
    }
    // Dotted quad IPv4 or single integer IPv4 (e.g. 167772161 / 0x0a000001)
    if (h.indexOf('.') < 0) {
      try {
        long val = Long.decode(h);
        if (val >= 0 && val <= 0xFFFFFFFFL) {
          int a = (int) ((val >> 24) & 0xFF);
          int b = (int) ((val >> 16) & 0xFF);
          return a == 0 || a == 10 || a == 127 || (a == 169 && b == 254)
              || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
              || (a == 100 && b >= 64 && b <= 127) || a >= 224;
        }
      } catch (NumberFormatException ignored) {}
      return false;
    }
    String[] parts = h.split("\\.", -1);
    if (parts.length == 4) {
      try {
        int[] oct = new int[4];
        for (int i = 0; i < 4; i++) {
          if (parts[i].isEmpty()) return false;
          int v = Integer.decode(parts[i]);
          if (v < 0 || v > 255) return false;
          oct[i] = v;
        }
        int a = oct[0], b = oct[1];
        return a == 0 || a == 10 || a == 127 || (a == 169 && b == 254)
            || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
            || (a == 100 && b >= 64 && b <= 127) || a >= 224;
      } catch (NumberFormatException ignored) {}
    }
    return false;
  }

  static boolean isDisallowedWebViewTarget(String url, String host) {
    if (url == null || url.isEmpty()) return true;
    String u = url.trim();
    if (u.regionMatches(true, 0, "file:", 0, 5)
        || u.regionMatches(true, 0, "content:", 0, 8)
        || u.regionMatches(true, 0, "javascript:", 0, 11)
        || u.regionMatches(true, 0, "vbscript:", 0, 9)
        || u.regionMatches(true, 0, "intent:", 0, 7)) {
      return true;
    }
    String h = (host != null && !host.trim().isEmpty()) ? host.trim() : NativeAdBlocker.extractHostFast(u);
    if (h == null || h.isEmpty()) {
      return u.regionMatches(true, 0, "http:", 0, 5) || u.regionMatches(true, 0, "https:", 0, 6);
    }
    return isRfc1918OrLocalHost(h);
  }

  static boolean shouldBlockNavigationUrl(String rawUrl, String explicitHost, NativeAdBlocker blocker) {
    String u = rawUrl != null ? rawUrl.trim() : "";
    if (!u.regionMatches(true, 0, "http://", 0, 7) && !u.regionMatches(true, 0, "https://", 0, 8)) {
      return true;
    }
    String h = (explicitHost != null && !explicitHost.isEmpty())
        ? explicitHost
        : NativeAdBlocker.extractHostFast(u);
    if (isDisallowedWebViewTarget(u, h)) return true;
    if (blocker != null && blocker.isBlocked(h)) return true;
    if (NativeAdBlocker.isBuiltinAdHost(h)) return true;
    return containsAsciiIgnoreCase(u, "disable-devtool") || containsAsciiIgnoreCase(u, "devtools-detector");
  }

  private boolean isBlockedRequest(String url, String host) {
    NativeAdBlocker ab = adBlocker;
    if (ab != null && ab.isBlocked(host)) return true;
    if (NativeAdBlocker.isBuiltinAdHost(host)) return true;
    return containsAsciiIgnoreCase(url, "disable-devtool") || containsAsciiIgnoreCase(url, "devtools-detector");
  }

  private static boolean containsAsciiIgnoreCase(String haystack, String lowerNeedle) {
    if (haystack == null) return false;
    int hLen = haystack.length();
    int nLen = lowerNeedle.length();
    if (nLen == 0 || hLen < nLen) return false;
    char firstLower = lowerNeedle.charAt(0);
    char firstUpper = (firstLower >= 'a' && firstLower <= 'z') ? (char) (firstLower - 32) : firstLower;
    int limit = hLen - nLen;
    for (int i = 0; i <= limit; i++) {
      char c = haystack.charAt(i);
      if (c == firstLower || c == firstUpper) {
        if (haystack.regionMatches(true, i, lowerNeedle, 0, nLen)) return true;
      }
    }
    return false;
  }

  static boolean isStoryboardSubtitleUrl(String url, String label) {
    String u = url == null ? "" : url.toLowerCase(Locale.US);
    String l = label == null ? "" : label.toLowerCase(Locale.US);
    return u.contains("storyboard") || u.contains("sprite") || u.contains("trickplay")
        || u.contains("thumb") || u.contains("preview") || u.contains(".bif")
        || l.contains("storyboard") || l.contains("sprite") || l.contains("thumbnail") || l.contains("trickplay");
  }

  private static boolean isSubtitleUrl(String url) {
    String lower = url.toLowerCase(Locale.US);
    if (isStoryboardSubtitleUrl(lower, "")) return false;
    return lower.contains(".vtt") || lower.contains(".srt") || lower.contains(".ass") || lower.contains(".ssa");
  }

  private static boolean isChallengeHtml(String html) {
    if (html == null || html.isEmpty() || html.length() > 180_000) return false;
    String head = html.substring(0, Math.min(html.length(), 16_000)).toLowerCase(Locale.US);
    return head.contains("just a moment") || head.contains("verify you are human")
        || head.contains("checking your browser") || head.contains("cf-challenge") || head.contains("challenge-form");
  }

  private static String resolveHref(String raw, String baseUrl) {
    try {
      String abs = URI.create(baseUrl).resolve(raw).toString();
      return (abs.startsWith("http://") || abs.startsWith("https://")) ? abs : null;
    } catch (Exception ignored) {
      return null;
    }
  }

  private static boolean isDirectVideoExt(String url) {
    if (url == null) return false;
    String ext = pathExtLower(url.toLowerCase(Locale.US));
    return "mp4".equals(ext) || "webm".equals(ext);
  }

  private static boolean isFastSkipResource(String url, String host, Map<String, String> reqHeaders) {
    if (url == null) return false;
    if (matchesDomainSet(host, FAST_SKIP_HOSTS) || matchesDomainSet(host, STATIC_CDN_HOSTS)) return true;
    String lower = url.toLowerCase(Locale.US);
    String ext = pathExtLower(lower);
    if (FAST_SKIP_EXTS.contains(ext)) return true;
    if (SEGMENT_EXTS.contains(ext) && !lower.contains(".m3u8") && !lower.contains(".mpd")
        && !lower.contains(".mp4") && !lower.contains(".png")) {
      return true;
    }
    if (reqHeaders != null && !lower.contains(".m3u8") && !lower.contains(".mpd")
        && !lower.contains(".mp4") && !lower.contains(".png")
        && !lower.contains(".ts") && !lower.contains(".m4s")
        && !lower.contains("/hls/") && !lower.contains("mpegurl")
        && !lower.contains("m3u8") && !lower.contains("mpd")) {
      for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
        if (e.getKey() != null && "accept".equalsIgnoreCase(e.getKey()) && e.getValue() != null) {
          String acc = e.getValue().trim().toLowerCase(Locale.US);
          if (acc.startsWith("image/")) return true;
        }
      }
    }
    return false;
  }

  static boolean isTrailerOrPromoUrl(String url) {
    if (url == null || url.isEmpty()) return false;
    String trimmed = url.trim().toLowerCase(Locale.US);
    if (trimmed.isEmpty()) return false;
    if (TRAILER_EMBED_URL_RE.matcher(trimmed).find()) return true;
    int schemeEnd = trimmed.indexOf("://");
    String body = schemeEnd >= 0 ? trimmed.substring(schemeEnd + 3) : trimmed;
    return TRAILER_KEYWORD_URL_RE.matcher(body).find();
  }

  static boolean isMediaCandidate(String url, String host) {
    if (url == null || !url.startsWith("http") || matchesDomainSet(host, STATIC_CDN_HOSTS) || isTrailerOrPromoUrl(url)) return false;
    String lower = url.toLowerCase(Locale.US);
    String ext = pathExtLower(lower);
    if (NON_MEDIA_EXTS.contains(ext) || "js".equals(ext)) return false;
    if (lower.contains(".js") && !lower.contains(".m3u8") && !lower.contains("m3u8-proxy") && !lower.contains("hls-proxy")) return false;
    if (lower.contains("favicon") || lower.contains("beacon") || lower.contains("analytics") || lower.contains("trailer")) return false;
    if (MEDIA_EXTS.contains(ext) || "m4v".equals(ext)) return true;
    return !lower.contains(".css") && !lower.contains(".png") && !lower.contains(".jpg")
        && (lower.contains(".m3u8?") || lower.contains(".mpd?") || lower.contains("/master.txt")
            || lower.contains("/playlist.txt") || lower.contains("/index.txt") || lower.contains("mpegurl")
            || lower.contains("m3u8-proxy") || lower.contains("hls-proxy") || lower.contains("/hls/")
            || lower.contains("%2em3u8") || lower.contains("%2empd") || lower.contains("format=m3u8")
            || lower.contains("format=hls") || lower.contains("type=hls") || lower.contains("mime=video"));
  }

  private static String encodePackerToken(int c, int a) {
    String prefix = c < a ? "" : encodePackerToken(c / a, a);
    int rem = c % a;
    return prefix + (rem > 35 ? String.valueOf((char) (rem + 29)) : Integer.toString(rem, 36));
  }

  private static int skipWs(String s, int i, int lim) {
    while (i < lim && s.charAt(i) <= ' ') i++;
    return i;
  }

  /** Linear, zero-backtracking scan of a single- or double-quoted JS string literal. */
  private static int scanJsStringLiteral(String s, int start, int maxChars, StringBuilder unescapedOut) {
    int n = s.length();
    if (start >= n) return -1;
    char quote = s.charAt(start);
    if (quote != '\'' && quote != '"') return -1;
    int lim = Math.min(n, start + 1 + maxChars);
    int i = start + 1;
    while (i < lim) {
      char c = s.charAt(i);
      if (c == '\\') {
        if (i + 1 >= n) return -1;
        char next = s.charAt(i + 1);
        if (next == '\'' || next == '"' || next == '\\') {
          unescapedOut.append(next);
        } else {
          unescapedOut.append('\\').append(next);
        }
        i += 2;
        continue;
      }
      if (c == quote) {
        return i + 1;
      }
      unescapedOut.append(c);
      i++;
    }
    return -1;
  }

  private static int scanPackerBodyEnd(String s, int bodyStart) {
    int lim = Math.min(s.length(), bodyStart + MAX_PACKER_BODY_LEN + 1);
    int depth = 1;
    char inQuote = 0;
    for (int i = bodyStart; i < lim; i++) {
      char c = s.charAt(i);
      if (inQuote != 0) {
        if (c == '\\') { i++; continue; }
        if (c == inQuote) inQuote = 0;
        continue;
      }
      if (c == '\'' || c == '"') {
        inQuote = c;
      } else if (c == '{') {
        depth++;
      } else if (c == '}') {
        depth--;
        if (depth == 0) {
          return (i - bodyStart >= 10) ? i : -1;
        }
      }
    }
    return -1;
  }

  private static int parseDigitsEnd(String s, int start, int maxDigits) {
    int n = s.length();
    int i = start;
    int lim = Math.min(n, start + maxDigits);
    while (i < lim) {
      char c = s.charAt(i);
      if (c < '0' || c > '9') break;
      i++;
    }
    return i > start ? i : -1;
  }

  /** Pure deterministic Dean Edwards p,a,c,k,e,d unpacker (linear O(n) scan, zero eval, zero regex backtracking). */
  static String unpackDeanEdwards(String html) {
    if (html == null || !html.contains("eval(")) return "";
    int len = html.length();
    StringBuilder out = new StringBuilder();
    Matcher head = PACKER_HEAD_RE.matcher(html);
    int searchFrom = 0;
    int blocks = 0;
    while (blocks < MAX_PACKER_BLOCKS && searchFrom < len && head.find(searchFrom)) {
      int bodyStart = head.end();
      searchFrom = bodyStart;
      int closeBrace = scanPackerBodyEnd(html, bodyStart);
      if (closeBrace < 0) continue;

      int pos = skipWs(html, closeBrace + 1, len);
      if (pos >= len || html.charAt(pos) != '(') continue;
      pos = skipWs(html, pos + 1, len);

      StringBuilder payloadBuf = new StringBuilder(256);
      int payloadEnd = scanJsStringLiteral(html, pos, MAX_PACKER_STR_LEN, payloadBuf);
      if (payloadEnd < 0 || payloadEnd - pos - 2 < 10) continue;

      pos = skipWs(html, payloadEnd, len);
      if (pos >= len || html.charAt(pos) != ',') continue;
      pos = skipWs(html, pos + 1, len);

      int radixEnd = parseDigitsEnd(html, pos, 2);
      if (radixEnd < 0) continue;
      int radix;
      try { radix = Integer.parseInt(html.substring(pos, radixEnd)); } catch (NumberFormatException e) { continue; }

      pos = skipWs(html, radixEnd, len);
      if (pos >= len || html.charAt(pos) != ',') continue;
      pos = skipWs(html, pos + 1, len);

      int countEnd = parseDigitsEnd(html, pos, 5);
      if (countEnd < 0) continue;
      int count;
      try { count = Integer.parseInt(html.substring(pos, countEnd)); } catch (NumberFormatException e) { continue; }

      pos = skipWs(html, countEnd, len);
      if (pos >= len || html.charAt(pos) != ',') continue;
      pos = skipWs(html, pos + 1, len);

      StringBuilder symBuf = new StringBuilder(256);
      int symEnd = scanJsStringLiteral(html, pos, MAX_PACKER_STR_LEN, symBuf);
      if (symEnd < 0 || symEnd - pos - 2 < 1) continue;

      if (!html.startsWith(".split(", symEnd)) continue;
      int sp = skipWs(html, symEnd + 7, len);
      if (sp + 2 >= len) continue;
      char sq = html.charAt(sp);
      if ((sq != '\'' && sq != '"') || html.charAt(sp + 1) != '|' || html.charAt(sp + 2) != sq) continue;
      sp = skipWs(html, sp + 3, len);
      if (sp >= len || html.charAt(sp) != ')') continue;

      searchFrom = sp + 1;
      blocks++;
      try {
        String payload = payloadBuf.toString();
        String[] symtab = PIPE_SPLIT_RE.split(symBuf.toString(), -1);
        if (radix < 2 || radix > 62 || count < 1 || count > 8192) continue;
        if (count > symtab.length) count = symtab.length;
        Map<String, String> dict = new HashMap<>(count * 2);
        for (int i = 0; i < count; i++) {
          if (symtab[i] != null && !symtab[i].isEmpty()) dict.put(encodePackerToken(i, radix), symtab[i]);
        }
        Matcher tm = PACKER_TOK_RE.matcher(payload);
        StringBuffer sb = new StringBuffer();
        while (tm.find()) {
          String rep = dict.get(tm.group());
          tm.appendReplacement(sb, Matcher.quoteReplacement(rep != null ? rep : tm.group()));
        }
        tm.appendTail(sb);
        out.append(sb).append('\n');
      } catch (Exception ignored) {}
    }
    return out.toString();
  }

  private static String detectTypeFromUrl(String u) {
    String lower = u.toLowerCase(Locale.US);
    return lower.contains(".mpd") ? "dash" : (lower.contains(".mp4") ? "mp4" : (lower.contains(".webm") ? "webm" : "hls"));
  }

  private static WebResourceResponse empty204() {
    return new WebResourceResponse("text/plain", "utf-8", 204, "No Content",
        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
  }

  private Button makeBarButton(String text, int normalColor, int focusedColor, View.OnClickListener onClick) {
    Button btn = new Button(activity);
    btn.setText(text); btn.setAllCaps(false); btn.setTextColor(Color.WHITE);
    btn.setBackground(makeButtonBg(normalColor, focusedColor));
    btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13); btn.setFocusable(true); btn.setOnClickListener(onClick);
    return btn;
  }

  private TextView makeBarText(String text, int color, float sp) {
    TextView tv = new TextView(activity);
    tv.setText(text); tv.setTextColor(color); tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp); tv.setSingleLine(true);
    return tv;
  }

  private StateListDrawable makeButtonBg(int normalColor, int focusedColor) {
    int radius = dp(8);
    GradientDrawable focused = new GradientDrawable(); focused.setColor(focusedColor); focused.setCornerRadius(radius); focused.setStroke(dp(2), Color.WHITE);
    GradientDrawable normal = new GradientDrawable(); normal.setColor(normalColor); normal.setCornerRadius(radius);
    StateListDrawable states = new StateListDrawable();
    states.addState(new int[] {android.R.attr.state_focused}, focused);
    states.addState(new int[] {android.R.attr.state_pressed}, focused);
    states.addState(new int[] {}, normal);
    return states;
  }

  static List<SiteSpec> buildBrowseSiteQueue(JSONObject meta, List<SiteSpec> fallback) {
    List<SiteSpec> out = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    JSONArray metaSites = meta != null ? meta.optJSONArray("sites") : null;
    if (metaSites != null) {
      int cap = Math.min(metaSites.length(), 24);
      for (int i = 0; i < cap; i++) {
        Object item = metaSites.opt(i);
        String u = "";
        String h = "";
        if (item instanceof JSONObject) {
          JSONObject obj = (JSONObject) item;
          u = obj.optString("url", "").trim();
          h = obj.optString("host", "").trim();
        } else if (item instanceof String) {
          u = ((String) item).trim();
        }
        if (!u.startsWith("http") || LocalProxyServer.isBlockedHostname(LocalProxyServer.hostOf(u))) continue;
        if (h.isEmpty()) h = LocalProxyServer.hostOf(u);
        if (seen.add(u)) out.add(new SiteSpec(u, h, false, false, false));
      }
    }
    if (fallback != null) {
      for (SiteSpec s : fallback) {
        if (s != null && s.url != null && s.url.startsWith("http")
            && !LocalProxyServer.isBlockedHostname(LocalProxyServer.hostOf(s.url))
            && seen.add(s.url)) {
          out.add(s);
        }
      }
    }
    return out;
  }

  static int selectInitialSiteIndex(List<String> urls, String currentUrl) {
    if (urls == null || urls.isEmpty() || currentUrl == null) return -1;
    for (int i = 0; i < urls.size(); i++) {
      if (currentUrl.equals(urls.get(i))) return i;
    }
    return -1;
  }

  static int selectNextSiteIndex(List<String> urls, String currentUrl, int currentIdx) {
    if (urls == null || urls.isEmpty()) return -1;
    int idx = currentIdx;
    if (idx < 0 || idx >= urls.size()) {
      idx = selectInitialSiteIndex(urls, currentUrl);
    }
    if (idx < 0) {
      return urls.get(0).equals(currentUrl) && urls.size() == 1 ? -1 : 0;
    }
    if (urls.size() <= 1) return -1;
    int next = (idx + 1) % urls.size();
    return next == idx ? -1 : next;
  }

  private int dp(int v) {
    return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, activity.getResources().getDisplayMetrics()));
  }
}
