package app.easyplay.mobile;

import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * HLS .m3u8 and DASH .mpd peak-first sorting, proxy URL rewriting, and pre-warm URL extraction.
 */
final class ManifestRewriter {
  static final Pattern LINE_SPLIT_RE = Pattern.compile("\\r?\\n");
  static final Pattern HLS_URI_RE = Pattern.compile("URI=\"([^\"]+)\"");
  static final Pattern HLS_BANDWIDTH_RE = Pattern.compile("BANDWIDTH=(\\d+)", Pattern.CASE_INSENSITIVE);
  static final Pattern HLS_RES_RE = Pattern.compile("RESOLUTION=(\\d+)x(\\d+)", Pattern.CASE_INSENSITIVE);

  private static final Pattern MPD_FIRST_BASE_RE = Pattern.compile("<BaseURL\\b[^>]*>([^<]+)</BaseURL>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_BASE_FULL_RE = Pattern.compile("<BaseURL\\b([^>]*)>([^<]+)</BaseURL>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_ATTR_RE = Pattern.compile("\\b(initialization|media|sourceURL|xlink:href)\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_TMPL_RE = Pattern.compile("\\$[A-Za-z0-9_%-]+\\$");
  private static final Pattern MPD_ADAPT_SET_RE = Pattern.compile("(<AdaptationSet\\b[^>]*>)([\\s\\S]*?)(</AdaptationSet>)", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_REP_BLOCK_RE = Pattern.compile("<Representation\\b[^>]*/>|<Representation\\b[^>]*>[\\s\\S]*?</Representation>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_BW_RE = Pattern.compile("\\bbandwidth\\s*=\\s*\"(\\d+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_W_RE = Pattern.compile("\\bwidth\\s*=\\s*\"(\\d+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_H_RE = Pattern.compile("\\bheight\\s*=\\s*\"(\\d+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_SEG_TMPL_RE = Pattern.compile("<SegmentTemplate\\b([^>]*)/?>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_INIT_ATTR_RE = Pattern.compile("\\binitialization\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_MEDIA_ATTR_RE = Pattern.compile("\\bmedia\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_START_NUM_RE = Pattern.compile("\\bstartNumber\\s*=\\s*\"(\\d+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_REP_ID_RE = Pattern.compile("\\bid\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);

  private ManifestRewriter() {}

  static int normalizeHeight(int w, int h) {
    return (w >= 3800 || h >= 2100) ? 2160
        : (w >= 2500 || h >= 1400) ? 1440
        : (w >= 1900 || h >= 1060) ? 1080
        : (w >= 1260 || h >= 700) ? 720
        : (h >= 460 ? 480 : h);
  }

  static boolean isVodHlsPlaylist(String text) {
    if (text == null || text.isEmpty()) return false;
    if (text.contains("#EXT-X-STREAM-INF")) return false;
    return text.contains("#EXT-X-ENDLIST") || text.contains("#EXT-X-PLAYLIST-TYPE:VOD");
  }

  static String sortHlsMasterHighestFirst(String text) {
    if (text == null || !text.contains("#EXT-X-STREAM-INF")) return text;
    String[] lines = LINE_SPLIT_RE.split(text, -1);
    final class VariantBlock {
      final List<String> blockLines;
      final int height;
      final long bw;
      final int idx;
      VariantBlock(List<String> bl, int h, long b, int i) { this.blockLines = bl; this.height = h; this.bw = b; this.idx = i; }
    }
    List<Object> slots = new ArrayList<>(lines.length);
    List<VariantBlock> variants = new ArrayList<>(8);
    for (int i = 0; i < lines.length; i++) {
      String trimmed = lines[i].trim();
      if (trimmed.startsWith("\uFEFF")) trimmed = trimmed.substring(1);
      if (trimmed.regionMatches(true, 0, "#EXT-X-STREAM-INF:", 0, 18)) {
        List<String> block = new ArrayList<>(2);
        block.add(lines[i]);
        int j = i + 1;
        while (j < lines.length) {
          String nt = lines[j].trim();
          block.add(lines[j]);
          if (!nt.isEmpty() && !nt.startsWith("#")) break;
          j++;
        }
        if (j < lines.length) {
          int h = 0;
          Matcher rm = HLS_RES_RE.matcher(trimmed);
          if (rm.find()) {
            try { h = normalizeHeight(Integer.parseInt(rm.group(1)), Integer.parseInt(rm.group(2))); }
            catch (NumberFormatException ignored) {}
          }
          long bw = 0L;
          Matcher bm = HLS_BANDWIDTH_RE.matcher(trimmed);
          if (bm.find()) {
            try { bw = Long.parseLong(bm.group(1)); } catch (NumberFormatException ignored) {}
          }
          VariantBlock vb = new VariantBlock(block, h, bw, variants.size());
          variants.add(vb);
          slots.add(vb);
          i = j;
          continue;
        }
      }
      slots.add(lines[i]);
    }
    if (variants.size() < 2) return text;
    boolean alreadySorted = true;
    for (int i = 1; i < variants.size(); i++) {
      VariantBlock prev = variants.get(i - 1);
      VariantBlock cur = variants.get(i);
      if (cur.height > prev.height || (cur.height == prev.height && cur.bw > prev.bw)) {
        alreadySorted = false;
        break;
      }
    }
    if (alreadySorted) return text;
    List<VariantBlock> sorted = new ArrayList<>(variants);
    Collections.sort(sorted, (a, b) -> {
      if (b.height != a.height) return Integer.compare(b.height, a.height);
      if (b.bw != a.bw) return Long.compare(b.bw, a.bw);
      return Integer.compare(a.idx, b.idx);
    });
    StringBuilder out = new StringBuilder(text.length() + 16);
    int vCur = 0;
    boolean firstLine = true;
    for (Object slot : slots) {
      if (slot instanceof String) {
        if (!firstLine) out.append('\n');
        firstLine = false;
        out.append((String) slot);
      } else {
        VariantBlock vb = sorted.get(vCur++);
        for (String bl : vb.blockLines) {
          if (!firstLine) out.append('\n');
          firstLine = false;
          out.append(bl);
        }
      }
    }
    return out.toString();
  }

  static String pickDefaultHlsAudioUrl(String masterText, String baseUrl) {
    if (masterText == null || !masterText.contains("#EXT-X-MEDIA:")) return "";
    String fallback = "";
    for (String raw : LINE_SPLIT_RE.split(masterText)) {
      String line = raw.trim();
      if (!line.regionMatches(true, 0, "#EXT-X-MEDIA:", 0, 13)) continue;
      String upper = line.toUpperCase(Locale.US);
      if (!upper.contains("TYPE=AUDIO")) continue;
      Matcher um = HLS_URI_RE.matcher(line);
      if (!um.find()) continue;
      String abs = ProxySsrfGuard.resolveRelUrl(um.group(1), baseUrl);
      if (!ProxySsrfGuard.isHttpUrl(abs)) continue;
      if (upper.contains("DEFAULT=YES")) return abs;
      if (fallback.isEmpty() && upper.contains("AUTOSELECT=YES")) fallback = abs;
      else if (fallback.isEmpty()) fallback = abs;
    }
    return fallback;
  }

  static String pickBestHlsVariantUrl(String masterText, String baseUrl) {
    String bestUrl = "";
    int bestH = -1, pendingH = 0;
    long bestBw = -1L, pendingBw = 0L;
    boolean expectUri = false;
    for (String raw : LINE_SPLIT_RE.split(masterText)) {
      String line = raw.trim();
      if (line.isEmpty()) continue;
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        pendingH = 0; pendingBw = 0L;
        Matcher rm = HLS_RES_RE.matcher(line);
        if (rm.find()) { try { pendingH = Integer.parseInt(rm.group(2)); } catch (Exception ignored) {} }
        Matcher bm = HLS_BANDWIDTH_RE.matcher(line);
        if (bm.find()) { try { pendingBw = Long.parseLong(bm.group(1)); } catch (Exception ignored) {} }
        expectUri = true;
      } else if (!line.startsWith("#") && expectUri) {
        String abs = ProxySsrfGuard.resolveRelUrl(line, baseUrl);
        if (ProxySsrfGuard.isHttpUrl(abs) && (pendingH > bestH || (pendingH == bestH && pendingBw > bestBw))) {
          bestH = pendingH; bestBw = pendingBw; bestUrl = abs;
        }
        expectUri = false;
      }
    }
    return bestUrl;
  }

  static String rewriteM3u8(
      String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck,
      LocalProxyServer.ParsedHlsVod vodOut, int vodSegMax, int selfPort) {
    String baseHost = ProxySsrfGuard.hostOf(baseUrl);
    URL baseObj = null;
    try { baseObj = new URL(baseUrl); } catch (Exception ignored) {}
    String alreadyProxiedPrefix = proxyBase + "/api/proxy";
    String proxyPrefix = alreadyProxiedPrefix + "?url=";
    StringBuilder tailSb = new StringBuilder(128);
    if (ProxySsrfGuard.notEmpty(ua)) tailSb.append("&ua=").append(ProxySsrfGuard.urlEnc(ua));
    if (ProxySsrfGuard.notEmpty(ref)) tailSb.append("&ref=").append(ProxySsrfGuard.urlEnc(ref));
    if (ProxySsrfGuard.notEmpty(origin)) tailSb.append("&origin=").append(ProxySsrfGuard.urlEnc(origin));
    String tailNoCk = tailSb.toString();
    String tailWithCk = ProxySsrfGuard.notEmpty(ck) ? (tailNoCk + "&ck=" + ProxySsrfGuard.urlEnc(ck)) : tailNoCk;

    String[] lines = LINE_SPLIT_RE.split(text);
    StringBuilder sb = new StringBuilder(text.length() + 512);
    for (String line : lines) {
      String trimmed = line.trim();
      if (trimmed.isEmpty()) { sb.append('\n'); continue; }
      if (trimmed.startsWith("#")) {
        if (vodOut != null && vodOut.initUrl == null
            && trimmed.regionMatches(true, 0, "#EXT-X-MAP:", 0, 11)
            && !trimmed.toUpperCase(Locale.US).contains("BYTERANGE=")) {
          Matcher im = HLS_URI_RE.matcher(trimmed);
          if (im.find()) {
            String absInit = ProxySsrfGuard.resolveRelUrl(im.group(1), baseObj, baseUrl);
            if (ProxySsrfGuard.isPrefetchUrlSafeBeforeEnqueue(absInit, selfPort)) {
              vodOut.initUrl = absInit;
            }
          }
        }
        Matcher m = HLS_URI_RE.matcher(line);
        if (m.find()) {
          StringBuffer rep = new StringBuffer();
          m.reset();
          while (m.find()) {
            String resolved = ProxySsrfGuard.resolveRelUrl(m.group(1), baseObj, baseUrl);
            m.appendReplacement(rep, Matcher.quoteReplacement(
                "URI=\"" + proxyLinkPrecomputed(proxyPrefix, resolved, baseHost, ck, tailNoCk, tailWithCk) + "\""));
          }
          m.appendTail(rep);
          sb.append(rep);
        } else {
          sb.append(line);
        }
        sb.append('\n');
        continue;
      }
      if (trimmed.startsWith(alreadyProxiedPrefix) || trimmed.startsWith("/api/proxy")) {
        sb.append(line).append('\n');
        continue;
      }
      String absUrl = ProxySsrfGuard.resolveRelUrl(trimmed, baseObj, baseUrl);
      if (vodOut != null && vodOut.segUrls.size() < vodSegMax && ProxySsrfGuard.isPrefetchUrlSafeBeforeEnqueue(absUrl, selfPort)) {
        vodOut.segUrls.add(absUrl);
      }
      sb.append(proxyLinkPrecomputed(proxyPrefix, absUrl, baseHost, ck, tailNoCk, tailWithCk)).append('\n');
    }
    return sb.toString();
  }

  private static String proxyLinkPrecomputed(
      String proxyPrefix, String targetUrl, String baseHost, String ck, String tailNoCk, String tailWithCk) {
    String tail = (ProxySsrfGuard.notEmpty(ck) && !ProxySsrfGuard.sameHostCookie(targetUrl, baseHost, ck).isEmpty())
        ? tailWithCk : tailNoCk;
    String encUrl = ProxySsrfGuard.urlEnc(targetUrl);
    return new StringBuilder(proxyPrefix.length() + encUrl.length() + tail.length())
        .append(proxyPrefix).append(encUrl).append(tail).toString();
  }

  static String sortMpdHighestFirst(String text) {
    if (text == null || !text.contains("<Representation") || !text.contains("<AdaptationSet")) return text;
    StringBuffer out = new StringBuffer(text.length());
    Matcher am = MPD_ADAPT_SET_RE.matcher(text);
    boolean anyChanged = false;
    while (am.find()) {
      String openTag = am.group(1);
      String body = am.group(2);
      String closeTag = am.group(3);
      Matcher rm = MPD_REP_BLOCK_RE.matcher(body);
      List<String> blocks = new ArrayList<>();
      List<int[]> spans = new ArrayList<>();
      while (rm.find()) {
        blocks.add(rm.group());
        spans.add(new int[] { rm.start(), rm.end() });
      }
      if (blocks.size() < 2) {
        am.appendReplacement(out, Matcher.quoteReplacement(am.group(0)));
        continue;
      }
      final int n = blocks.size();
      final int[] heights = new int[n];
      final long[] bws = new long[n];
      Integer[] order = new Integer[n];
      for (int i = 0; i < n; i++) {
        order[i] = i;
        String blk = blocks.get(i);
        int tagEnd = blk.indexOf('>');
        String head = tagEnd > 0 ? blk.substring(0, tagEnd + 1) : blk;
        int w = 0, h = 0;
        Matcher wm = MPD_W_RE.matcher(head);
        if (wm.find()) { try { w = Integer.parseInt(wm.group(1)); } catch (NumberFormatException ignored) {} }
        Matcher hm = MPD_H_RE.matcher(head);
        if (hm.find()) { try { h = Integer.parseInt(hm.group(1)); } catch (NumberFormatException ignored) {} }
        heights[i] = (w > 0 || h > 0) ? normalizeHeight(w, h) : 0;
        Matcher bm = MPD_BW_RE.matcher(head);
        if (bm.find()) { try { bws[i] = Long.parseLong(bm.group(1)); } catch (NumberFormatException ignored) {} }
      }
      boolean sorted = true;
      for (int i = 1; i < n; i++) {
        if (heights[i] > heights[i - 1] || (heights[i] == heights[i - 1] && bws[i] > bws[i - 1])) {
          sorted = false;
          break;
        }
      }
      if (sorted) {
        am.appendReplacement(out, Matcher.quoteReplacement(am.group(0)));
        continue;
      }
      Arrays.sort(order, (a, b) -> {
        if (heights[a] != heights[b]) return Integer.compare(heights[b], heights[a]);
        if (bws[a] != bws[b]) return Long.compare(bws[b], bws[a]);
        return Integer.compare(a, b);
      });
      anyChanged = true;
      StringBuilder rebuilt = new StringBuilder(body.length() + 16);
      int cursor = 0;
      for (int i = 0; i < n; i++) {
        rebuilt.append(body, cursor, spans.get(i)[0]);
        rebuilt.append(blocks.get(order[i]));
        cursor = spans.get(i)[1];
      }
      rebuilt.append(body, cursor, body.length());
      am.appendReplacement(out, Matcher.quoteReplacement(openTag + rebuilt + closeTag));
    }
    am.appendTail(out);
    return anyChanged ? out.toString() : text;
  }

  static List<String> extractDashPrimeUrls(String rawMpd, String baseUrl) {
    if (rawMpd == null || !rawMpd.contains("<AdaptationSet")) return Collections.emptyList();
    String effectiveBase = resolveEffectiveMpdBase(rawMpd, baseUrl);
    List<String> urls = new ArrayList<>(4);
    boolean gotVideo = false, gotAudio = false;
    Matcher am = MPD_ADAPT_SET_RE.matcher(sortMpdHighestFirst(rawMpd));
    while (am.find() && (!gotVideo || !gotAudio)) {
      String openTag = am.group(1);
      String body = am.group(2);
      String lowerSet = (openTag + " " + body.substring(0, Math.min(body.length(), 256))).toLowerCase(Locale.US);
      boolean isVideo = lowerSet.contains("video/") || lowerSet.contains("contenttype=\"video\"") || lowerSet.contains("height=");
      boolean isAudio = !isVideo && (lowerSet.contains("audio/") || lowerSet.contains("contenttype=\"audio\""));
      if (isVideo && gotVideo) continue;
      if (isAudio && gotAudio) continue;
      if (!isVideo && !isAudio) continue;
      Matcher rm = MPD_REP_BLOCK_RE.matcher(body);
      if (!rm.find()) continue;
      String topRep = rm.group();
      String repId = "";
      Matcher idm = MPD_REP_ID_RE.matcher(topRep);
      if (idm.find()) repId = idm.group(1);
      String tmplAttrs = null;
      Matcher repTmpl = MPD_SEG_TMPL_RE.matcher(topRep);
      if (repTmpl.find()) tmplAttrs = repTmpl.group(1);
      else {
        Matcher setTmpl = MPD_SEG_TMPL_RE.matcher(body);
        if (setTmpl.find()) tmplAttrs = setTmpl.group(1);
      }
      int added = 0;
      if (tmplAttrs != null) {
        String startNum = "1";
        Matcher snm = MPD_START_NUM_RE.matcher(tmplAttrs);
        if (snm.find()) startNum = snm.group(1);
        Matcher im = MPD_INIT_ATTR_RE.matcher(tmplAttrs);
        if (im.find()) {
          String initRaw = im.group(1).replace("&amp;", "&").replace("$RepresentationID$", repId);
          if (!initRaw.contains("$")) {
            String abs = ProxySsrfGuard.resolveRelUrl(initRaw, effectiveBase);
            if (ProxySsrfGuard.isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
          }
        }
        Matcher mm = MPD_MEDIA_ATTR_RE.matcher(tmplAttrs);
        if (mm.find()) {
          String mediaRaw = mm.group(1).replace("&amp;", "&")
              .replace("$RepresentationID$", repId)
              .replace("$Number$", startNum);
          if (!mediaRaw.contains("$")) {
            String abs = ProxySsrfGuard.resolveRelUrl(mediaRaw, effectiveBase);
            if (ProxySsrfGuard.isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
          }
        }
      } else {
        Matcher repBase = MPD_FIRST_BASE_RE.matcher(topRep);
        if (repBase.find()) {
          String abs = ProxySsrfGuard.resolveRelUrl(repBase.group(1).trim().replace("&amp;", "&"), effectiveBase);
          if (ProxySsrfGuard.isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
        }
      }
      if (added > 0) {
        if (isVideo) gotVideo = true;
        else gotAudio = true;
      }
    }
    return urls;
  }

  static String rewriteMpd(String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck) {
    String baseHost = ProxySsrfGuard.hostOf(baseUrl);
    String effectiveBase = resolveEffectiveMpdBase(text, baseUrl);
    StringBuffer baseOut = new StringBuffer();
    Matcher bm = MPD_BASE_FULL_RE.matcher(text);
    while (bm.find()) {
      String resolved = ProxySsrfGuard.resolveRelUrl(bm.group(2).trim().replace("&amp;", "&"), baseUrl);
      if (resolved.endsWith("/")) bm.appendReplacement(baseOut, "");
      else bm.appendReplacement(baseOut, Matcher.quoteReplacement("<BaseURL" + bm.group(1) + ">" + proxyDashAttrUrl(bm.group(2), baseUrl, proxyBase, ua, ref, origin, baseHost, ck) + "</BaseURL>"));
    }
    bm.appendTail(baseOut);

    StringBuffer attrOut = new StringBuffer();
    Matcher am = MPD_ATTR_RE.matcher(baseOut.toString());
    while (am.find()) {
      am.appendReplacement(attrOut, Matcher.quoteReplacement(am.group(1) + "=\"" + proxyDashAttrUrl(am.group(2), effectiveBase, proxyBase, ua, ref, origin, baseHost, ck) + "\""));
    }
    am.appendTail(attrOut);
    return attrOut.toString();
  }

  private static String resolveEffectiveMpdBase(String mpdText, String baseUrl) {
    Matcher firstBase = MPD_FIRST_BASE_RE.matcher(mpdText);
    if (firstBase.find()) {
      String rawBase = firstBase.group(1).trim().replace("&amp;", "&");
      if (!rawBase.isEmpty()) {
        String absBase = ProxySsrfGuard.resolveRelUrl(rawBase, baseUrl);
        if (ProxySsrfGuard.isHttpUrl(absBase)) return absBase;
      }
    }
    return baseUrl;
  }

  private static String proxyDashAttrUrl(String raw, String baseForUrl, String proxyBase, String ua, String ref, String origin, String baseHost, String ck) {
    String trimmed = raw.trim();
    if (trimmed.isEmpty() || trimmed.contains("/api/proxy") || trimmed.startsWith("#") || trimmed.toLowerCase(Locale.US).startsWith("data:")) return raw;
    String decoded = trimmed.replace("&amp;", "&");
    List<String> tokens = new ArrayList<>();
    StringBuffer masked = new StringBuffer();
    Matcher tm = DASH_TMPL_RE.matcher(decoded);
    while (tm.find()) {
      tokens.add(tm.group());
      tm.appendReplacement(masked, Matcher.quoteReplacement("EPDASHTMPL" + (tokens.size() - 1) + "EP"));
    }
    tm.appendTail(masked);
    String abs = ProxySsrfGuard.resolveRelUrl(masked.toString(), baseForUrl);
    if (!ProxySsrfGuard.notEmpty(abs)) return raw;
    String proxied = proxyLink(proxyBase, abs, ua, ref, origin, baseHost, ck);
    for (int i = 0; i < tokens.size(); i++) proxied = proxied.replace("EPDASHTMPL" + i + "EP", tokens.get(i));
    return proxied.replace("&", "&amp;");
  }

  private static String proxyLink(String proxyBase, String targetUrl, String ua, String ref, String origin, String baseHost, String ck) {
    String cookie = ProxySsrfGuard.sameHostCookie(targetUrl, baseHost, ck);
    StringBuilder sb = new StringBuilder(proxyBase.length() + targetUrl.length() + 96);
    sb.append(proxyBase).append("/api/proxy?url=").append(ProxySsrfGuard.urlEnc(targetUrl));
    if (ProxySsrfGuard.notEmpty(ua)) sb.append("&ua=").append(ProxySsrfGuard.urlEnc(ua));
    if (ProxySsrfGuard.notEmpty(ref)) sb.append("&ref=").append(ProxySsrfGuard.urlEnc(ref));
    if (ProxySsrfGuard.notEmpty(origin)) sb.append("&origin=").append(ProxySsrfGuard.urlEnc(origin));
    if (ProxySsrfGuard.notEmpty(cookie)) sb.append("&ck=").append(ProxySsrfGuard.urlEnc(cookie));
    return sb.toString();
  }
}
