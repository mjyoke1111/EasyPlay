package app.easyplay.mobile;

import java.net.URL;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Deque;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * HLS .m3u8 and DASH .mpd peak-first sorting, proxy URL rewriting, and pre-warm URL extraction.
 */
final class ManifestRewriter {
  static final Pattern LINE_SPLIT_RE = Pattern.compile("\\r?\\n");
  static final Pattern HLS_URI_RE = Pattern.compile("URI=\"([^\"]+)\"");
  static final Pattern HLS_BANDWIDTH_RE = Pattern.compile("(?<![A-Z0-9_-])BANDWIDTH\\s*=\\s*(\\d+)", Pattern.CASE_INSENSITIVE);
  static final Pattern HLS_AVG_BANDWIDTH_RE = Pattern.compile("AVERAGE-BANDWIDTH\\s*=\\s*(\\d+)", Pattern.CASE_INSENSITIVE);
  static final Pattern HLS_RES_RE = Pattern.compile("RESOLUTION\\s*=\\s*\"?(\\d+)\\s*[xX]\\s*(\\d+)\"?", Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_CODECS_RE = Pattern.compile("CODECS\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern MODERN_4K_CODEC_RE = Pattern.compile("hev1|hvc1|av01|vp09", Pattern.CASE_INSENSITIVE);

  private static final Pattern MPD_FIRST_BASE_RE = Pattern.compile("<BaseURL\\b[^>]*>([^<]+)</BaseURL>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_ATTR_RE = Pattern.compile("\\b(initialization|media|sourceURL|xlink:href)\\s*=\\s*([\"'])([^\"']+)\\2", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_TMPL_RE = Pattern.compile("\\$[A-Za-z0-9_%-]+\\$");
  private static final Pattern MPD_PERIOD_RE = Pattern.compile("(<Period\\b[^>]*?(?<!/)>)([\\s\\S]*?)(</Period>)", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_ADAPT_SET_RE = Pattern.compile("(<AdaptationSet\\b[^>]*?(?<!/)>)([\\s\\S]*?)(</AdaptationSet>)", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_REP_BLOCK_RE = Pattern.compile("<Representation\\b[^>]*/>|<Representation\\b[^>]*>[\\s\\S]*?</Representation>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_BW_RE = Pattern.compile("\\bbandwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_W_RE = Pattern.compile("\\bwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_H_RE = Pattern.compile("\\bheight\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_SEG_TMPL_RE = Pattern.compile("<SegmentTemplate\\b([^>]*)/?>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_INIT_ATTR_RE = Pattern.compile("\\binitialization\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_MEDIA_ATTR_RE = Pattern.compile("\\bmedia\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_START_NUM_RE = Pattern.compile("\\bstartNumber\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_REP_ID_RE = Pattern.compile("\\bid\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);

  private ManifestRewriter() {}

  static int normalizeHeight(int w, int h) {
    return (w >= 3800 || h >= 2100) ? 2160
        : (w >= 2500 || h >= 1400) ? 1440
        : (w >= 1900 || h >= 1060) ? 1080
        : (w >= 1260 || h >= 700) ? 720
        : (h >= 460 ? 480 : h);
  }

  static int heightFromBandwidth(long bw, boolean modernCodec) {
    return bw >= (modernCodec ? 5_500_000L : 9_000_000L) ? 2160
        : bw >= (modernCodec ? 3_800_000L : 6_000_000L) ? 1440
        : bw >= 2_500_000L ? 1080 : bw >= 1_000_000L ? 720 : (bw > 0L ? 480 : 0);
  }

  private static long parseHlsBandwidth(String line) {
    Matcher bm = HLS_BANDWIDTH_RE.matcher(line);
    if (bm.find()) {
      try { return Long.parseLong(bm.group(1)); } catch (NumberFormatException ignored) {}
    }
    Matcher am = HLS_AVG_BANDWIDTH_RE.matcher(line);
    if (am.find()) {
      try { return Long.parseLong(am.group(1)); } catch (NumberFormatException ignored) {}
    }
    return 0L;
  }

  private static int parseHlsHeight(String line, long bw) {
    Matcher rm = HLS_RES_RE.matcher(line);
    if (rm.find()) {
      try { return normalizeHeight(Integer.parseInt(rm.group(1)), Integer.parseInt(rm.group(2))); }
      catch (NumberFormatException ignored) {}
    }
    if (bw > 0L) {
      Matcher cm = HLS_CODECS_RE.matcher(line);
      boolean modernCodec = cm.find() && MODERN_4K_CODEC_RE.matcher(cm.group(1)).find();
      return heightFromBandwidth(bw, modernCodec);
    }
    return 0;
  }

  static boolean isVodHlsPlaylist(String text) {
    if (text == null || text.isEmpty()) return false;
    if (indexOfIgnoreCase(text, "#EXT-X-STREAM-INF", 0) >= 0) return false;
    return text.contains("#EXT-X-ENDLIST") || text.contains("#EXT-X-PLAYLIST-TYPE:VOD");
  }

  static String sortHlsMasterHighestFirst(String text) {
    if (text == null || indexOfIgnoreCase(text, "#EXT-X-STREAM-INF", 0) < 0) return text;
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
          long bw = parseHlsBandwidth(trimmed);
          int h = parseHlsHeight(trimmed, bw);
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
      if (line.regionMatches(true, 0, "#EXT-X-STREAM-INF:", 0, 18)) {
        pendingBw = parseHlsBandwidth(line);
        pendingH = parseHlsHeight(line, pendingBw);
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

  private static boolean shouldSkipUriRewrite(String raw, String alreadyProxiedPrefix) {
    if (raw == null) return true;
    String t = raw.trim();
    if (t.isEmpty() || t.startsWith("#")) return true;
    String lower = t.toLowerCase(Locale.US);
    if (lower.startsWith("data:") || lower.startsWith("skd:") || lower.startsWith("urn:")) return true;
    if ((alreadyProxiedPrefix != null && t.startsWith(alreadyProxiedPrefix))
        || t.startsWith("/api/proxy?") || t.startsWith("/api/proxy/") || "/api/proxy".equals(t)
        || lower.contains("/api/proxy?url=")) {
      return true;
    }
    return false;
  }

  static String rewriteM3u8(
      String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck,
      LocalProxyServer.ParsedHlsVod vodOut, int vodSegMax, int selfPort) {
    return rewriteM3u8(text, baseUrl, proxyBase, ua, ref, origin, ck, vodOut, vodSegMax, selfPort, 0, null);
  }

  static String rewriteM3u8(
      String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck,
      LocalProxyServer.ParsedHlsVod vodOut, int vodSegMax, int selfPort, int lanPort, Set<String> encryptedUrlsOut) {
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
    boolean activeEncrypted = false;
    for (String line : lines) {
      String trimmed = line.trim();
      if (trimmed.isEmpty()) { sb.append('\n'); continue; }
      if (trimmed.startsWith("#")) {
        if (trimmed.regionMatches(true, 0, "#EXT-X-KEY:", 0, 11)) {
          activeEncrypted = !trimmed.toUpperCase(Locale.US).contains("METHOD=NONE");
        }
        if (vodOut != null && vodOut.initUrl == null
            && trimmed.regionMatches(true, 0, "#EXT-X-MAP:", 0, 11)
            && !trimmed.toUpperCase(Locale.US).contains("BYTERANGE=")) {
          Matcher im = HLS_URI_RE.matcher(trimmed);
          if (im.find()) {
            String rawInit = im.group(1);
            if (!shouldSkipUriRewrite(rawInit, alreadyProxiedPrefix)) {
              String absInit = ProxySsrfGuard.resolveRelUrl(rawInit, baseObj, baseUrl);
              if (ProxySsrfGuard.isPrefetchUrlSafeBeforeEnqueue(absInit, selfPort, lanPort)) {
                vodOut.initUrl = absInit;
              }
            }
          }
        }
        Matcher m = HLS_URI_RE.matcher(line);
        if (m.find()) {
          StringBuffer rep = new StringBuffer();
          m.reset();
          while (m.find()) {
            String rawUri = m.group(1);
            if (shouldSkipUriRewrite(rawUri, alreadyProxiedPrefix)) {
              m.appendReplacement(rep, Matcher.quoteReplacement(m.group(0)));
              continue;
            }
            String resolved = ProxySsrfGuard.resolveRelUrl(rawUri, baseObj, baseUrl);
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
      if (shouldSkipUriRewrite(trimmed, alreadyProxiedPrefix)) {
        sb.append(line).append('\n');
        continue;
      }
      String absUrl = ProxySsrfGuard.resolveRelUrl(trimmed, baseObj, baseUrl);
      if (activeEncrypted && encryptedUrlsOut != null) {
        encryptedUrlsOut.add(absUrl);
      }
      if (vodOut != null && vodOut.segUrls.size() < vodSegMax
          && ProxySsrfGuard.isPrefetchUrlSafeBeforeEnqueue(absUrl, selfPort, lanPort)) {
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

  private static boolean isMpdVideoAdaptationSet(String openTag, String body) {
    String lowerSet = (openTag + " " + body.substring(0, Math.min(body.length(), 256))).toLowerCase(Locale.US);
    return lowerSet.contains("video/") || lowerSet.contains("contenttype=\"video\"")
        || lowerSet.contains("contenttype='video'") || lowerSet.contains("height=");
  }

  private static boolean isMpdAudioAdaptationSet(String openTag, String body) {
    if (isMpdVideoAdaptationSet(openTag, body)) return false;
    String lowerSet = (openTag + " " + body.substring(0, Math.min(body.length(), 256))).toLowerCase(Locale.US);
    return lowerSet.contains("audio/") || lowerSet.contains("contenttype=\"audio\"")
        || lowerSet.contains("contenttype='audio'");
  }

  private static long[] measureRepQuality(String repHead) {
    int w = 0, h = 0;
    long bw = 0L;
    Matcher wm = MPD_W_RE.matcher(repHead);
    if (wm.find()) { try { w = Integer.parseInt(wm.group(1)); } catch (NumberFormatException ignored) {} }
    Matcher hm = MPD_H_RE.matcher(repHead);
    if (hm.find()) { try { h = Integer.parseInt(hm.group(1)); } catch (NumberFormatException ignored) {} }
    Matcher bm = MPD_BW_RE.matcher(repHead);
    if (bm.find()) { try { bw = Long.parseLong(bm.group(1)); } catch (NumberFormatException ignored) {} }
    int normH = (w > 0 || h > 0) ? normalizeHeight(w, h) : 0;
    if (normH == 0 && bw > 0L) {
      Matcher cm = HLS_CODECS_RE.matcher(repHead);
      boolean modernCodec = cm.find() && MODERN_4K_CODEC_RE.matcher(cm.group(1)).find();
      normH = heightFromBandwidth(bw, modernCodec);
    }
    return new long[] { normH, bw };
  }

  private static String sortMpdScopeHighestFirst(String scopeText, boolean[] changedOut) {
    Matcher am = MPD_ADAPT_SET_RE.matcher(scopeText);
    List<String> rebuiltSets = new ArrayList<>();
    List<int[]> setSpans = new ArrayList<>();
    List<Integer> videoPositions = new ArrayList<>();
    List<int[]> videoHeightsAndIdx = new ArrayList<>();
    List<Long> videoMaxBws = new ArrayList<>();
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
      int maxSetH = 0;
      long maxSetBw = 0L;
      String setText;
      if (blocks.isEmpty()) {
        setText = am.group(0);
      } else {
        final int n = blocks.size();
        final int[] heights = new int[n];
        final long[] bws = new long[n];
        Integer[] order = new Integer[n];
        for (int i = 0; i < n; i++) {
          order[i] = i;
          String blk = blocks.get(i);
          int tagEnd = blk.indexOf('>');
          String head = tagEnd > 0 ? blk.substring(0, tagEnd + 1) : blk;
          long[] q = measureRepQuality(head);
          heights[i] = (int) q[0];
          bws[i] = q[1];
          if (heights[i] > maxSetH || (heights[i] == maxSetH && bws[i] > maxSetBw)) {
            maxSetH = heights[i];
            maxSetBw = bws[i];
          }
        }
        boolean sorted = true;
        for (int i = 1; i < n; i++) {
          if (heights[i] > heights[i - 1] || (heights[i] == heights[i - 1] && bws[i] > bws[i - 1])) {
            sorted = false;
            break;
          }
        }
        if (n < 2 || sorted) {
          setText = am.group(0);
        } else {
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
          setText = openTag + rebuilt + closeTag;
        }
      }
      int pos = rebuiltSets.size();
      rebuiltSets.add(setText);
      setSpans.add(new int[] { am.start(), am.end() });
      if (isMpdVideoAdaptationSet(openTag, body)) {
        videoPositions.add(pos);
        videoHeightsAndIdx.add(new int[] { maxSetH, videoHeightsAndIdx.size() });
        videoMaxBws.add(maxSetBw);
      }
    }

    if (videoPositions.size() >= 2) {
      boolean videoSorted = true;
      for (int i = 1; i < videoHeightsAndIdx.size(); i++) {
        int prevH = videoHeightsAndIdx.get(i - 1)[0];
        int curH = videoHeightsAndIdx.get(i)[0];
        long prevBw = videoMaxBws.get(i - 1);
        long curBw = videoMaxBws.get(i);
        if (curH > prevH || (curH == prevH && curBw > prevBw)) {
          videoSorted = false;
          break;
        }
      }
      if (!videoSorted) {
        final int vn = videoPositions.size();
        Integer[] vOrder = new Integer[vn];
        for (int i = 0; i < vn; i++) vOrder[i] = i;
        Arrays.sort(vOrder, (a, b) -> {
          int ha = videoHeightsAndIdx.get(a)[0];
          int hb = videoHeightsAndIdx.get(b)[0];
          if (ha != hb) return Integer.compare(hb, ha);
          int bwCmp = Long.compare(videoMaxBws.get(b), videoMaxBws.get(a));
          if (bwCmp != 0) return bwCmp;
          return Integer.compare(a, b);
        });
        String[] origVideoSets = new String[vn];
        for (int i = 0; i < vn; i++) origVideoSets[i] = rebuiltSets.get(videoPositions.get(i));
        for (int i = 0; i < vn; i++) rebuiltSets.set(videoPositions.get(i), origVideoSets[vOrder[i]]);
        anyChanged = true;
      }
    }

    if (!anyChanged) return scopeText;
    changedOut[0] = true;
    StringBuilder out = new StringBuilder(scopeText.length() + 16);
    int cursor = 0;
    for (int i = 0; i < rebuiltSets.size(); i++) {
      out.append(scopeText, cursor, setSpans.get(i)[0]);
      out.append(rebuiltSets.get(i));
      cursor = setSpans.get(i)[1];
    }
    out.append(scopeText, cursor, scopeText.length());
    return out.toString();
  }

  static String sortMpdHighestFirst(String text) {
    if (text == null || !text.contains("<Representation") || !text.contains("<AdaptationSet")) return text;
    boolean[] anyChanged = new boolean[] { false };
    Matcher pm = MPD_PERIOD_RE.matcher(text);
    StringBuffer out = new StringBuffer(text.length());
    boolean sawPeriod = false;
    while (pm.find()) {
      sawPeriod = true;
      String sortedBody = sortMpdScopeHighestFirst(pm.group(2), anyChanged);
      pm.appendReplacement(out, Matcher.quoteReplacement(pm.group(1) + sortedBody + pm.group(3)));
    }
    if (sawPeriod) {
      pm.appendTail(out);
      return anyChanged[0] ? out.toString() : text;
    }
    return sortMpdScopeHighestFirst(text, anyChanged);
  }

  private static final class MpdScope {
    final String tag;
    final String inheritedBase;
    String baseUrl;
    boolean baseSet;

    MpdScope(String tag, String inheritedBase) {
      this.tag = tag;
      this.inheritedBase = inheritedBase;
      this.baseUrl = inheritedBase;
    }
  }

  private static String findOwnBaseUrl(String xmlChunk, String parentBase, String... childTagMarkers) {
    int cut = xmlChunk.length();
    for (String marker : childTagMarkers) {
      int idx = indexOfIgnoreCase(xmlChunk, marker, 0);
      if (idx >= 0 && idx < cut) cut = idx;
    }
    String headSection = xmlChunk.substring(0, cut);
    Matcher bm = MPD_FIRST_BASE_RE.matcher(headSection);
    if (bm.find()) {
      String rawBase = bm.group(1).trim().replace("&amp;", "&");
      if (!rawBase.isEmpty() && !shouldSkipUriRewrite(rawBase, null)) {
        String absBase = ProxySsrfGuard.resolveRelUrl(rawBase, parentBase);
        if (ProxySsrfGuard.isHttpUrl(absBase)) return absBase;
      }
    }
    return parentBase;
  }

  private static int indexOfIgnoreCase(String haystack, String needle, int fromIndex) {
    int hLen = haystack.length();
    int nLen = needle.length();
    for (int i = Math.max(0, fromIndex); i <= hLen - nLen; i++) {
      if (haystack.regionMatches(true, i, needle, 0, nLen)) return i;
    }
    return -1;
  }

  static List<String> extractDashPrimeUrls(String rawMpd, String baseUrl) {
    if (rawMpd == null || !rawMpd.contains("<AdaptationSet")) return Collections.emptyList();
    String sortedMpd = sortMpdHighestFirst(rawMpd);
    String mpdBase = findOwnBaseUrl(sortedMpd, baseUrl, "<Period", "<AdaptationSet");
    Matcher pm = MPD_PERIOD_RE.matcher(sortedMpd);
    List<String> periodBodies = new ArrayList<>(2);
    List<String> periodBases = new ArrayList<>(2);
    while (pm.find()) {
      String pBody = pm.group(2);
      periodBodies.add(pBody);
      periodBases.add(findOwnBaseUrl(pBody, mpdBase, "<AdaptationSet", "<Representation"));
    }
    if (periodBodies.isEmpty()) {
      periodBodies.add(sortedMpd);
      periodBases.add(mpdBase);
    }
    List<String> bestVideoUrls = Collections.emptyList();
    int bestVideoH = -1;
    long bestVideoBw = -1L;
    List<String> bestAudioUrls = Collections.emptyList();
    for (int pIdx = 0; pIdx < periodBodies.size(); pIdx++) {
      String pBody = periodBodies.get(pIdx);
      String periodBase = periodBases.get(pIdx);
      Matcher am = MPD_ADAPT_SET_RE.matcher(pBody);
      while (am.find()) {
        String openTag = am.group(1);
        String body = am.group(2);
        boolean isVideo = isMpdVideoAdaptationSet(openTag, body);
        boolean isAudio = isMpdAudioAdaptationSet(openTag, body);
        if (!isVideo && !isAudio) continue;
        if (isAudio && !bestAudioUrls.isEmpty()) continue;
        String adaptBase = findOwnBaseUrl(body, periodBase, "<Representation");
        Matcher rm = MPD_REP_BLOCK_RE.matcher(body);
        String topRep = rm.find() ? rm.group() : "";
        int repH = 0;
        long repBw = 0L;
        if (isVideo && !topRep.isEmpty()) {
          int tagEnd = topRep.indexOf('>');
          String head = tagEnd > 0 ? topRep.substring(0, tagEnd + 1) : topRep;
          long[] q = measureRepQuality(head);
          repH = (int) q[0];
          repBw = q[1];
          if (!bestVideoUrls.isEmpty() && (repH < bestVideoH || (repH == bestVideoH && repBw <= bestVideoBw))) {
            continue;
          }
        }
        String repBaseUrl = topRep.isEmpty()
            ? adaptBase
            : findOwnBaseUrl(topRep, adaptBase, "<SegmentTemplate", "<SegmentList", "<SegmentBase");
        String repId = "";
        if (!topRep.isEmpty()) {
          Matcher idm = MPD_REP_ID_RE.matcher(topRep);
          if (idm.find()) repId = idm.group(1);
        }
        String tmplAttrs = null;
        if (!topRep.isEmpty()) {
          Matcher repTmpl = MPD_SEG_TMPL_RE.matcher(topRep);
          if (repTmpl.find()) tmplAttrs = repTmpl.group(1);
        }
        if (tmplAttrs == null) {
          Matcher setTmpl = MPD_SEG_TMPL_RE.matcher(body);
          if (setTmpl.find()) tmplAttrs = setTmpl.group(1);
        }
        List<String> extracted = new ArrayList<>(2);
        if (tmplAttrs != null) {
          String startNum = "1";
          Matcher snm = MPD_START_NUM_RE.matcher(tmplAttrs);
          if (snm.find()) startNum = snm.group(1);
          Matcher im = MPD_INIT_ATTR_RE.matcher(tmplAttrs);
          if (im.find()) {
            String initRaw = im.group(1).replace("&amp;", "&").replace("$RepresentationID$", repId);
            if (!initRaw.contains("$")) {
              String abs = ProxySsrfGuard.resolveRelUrl(initRaw, repBaseUrl);
              if (ProxySsrfGuard.isHttpUrl(abs) && !extracted.contains(abs)) extracted.add(abs);
            }
          }
          Matcher mm = MPD_MEDIA_ATTR_RE.matcher(tmplAttrs);
          if (mm.find()) {
            String mediaRaw = mm.group(1).replace("&amp;", "&")
                .replace("$RepresentationID$", repId)
                .replace("$Number$", startNum);
            if (!mediaRaw.contains("$")) {
              String abs = ProxySsrfGuard.resolveRelUrl(mediaRaw, repBaseUrl);
              if (ProxySsrfGuard.isHttpUrl(abs) && !extracted.contains(abs)) extracted.add(abs);
            }
          }
        } else {
          Matcher repBase = MPD_FIRST_BASE_RE.matcher(topRep);
          if (repBase.find()) {
            String abs = ProxySsrfGuard.resolveRelUrl(repBase.group(1).trim().replace("&amp;", "&"), adaptBase);
            if (ProxySsrfGuard.isHttpUrl(abs) && !extracted.contains(abs)) extracted.add(abs);
          }
        }
        if (!extracted.isEmpty()) {
          if (isVideo) {
            bestVideoUrls = extracted;
            bestVideoH = repH;
            bestVideoBw = repBw;
          } else {
            bestAudioUrls = extracted;
          }
        }
      }
    }
    List<String> urls = new ArrayList<>(bestVideoUrls.size() + bestAudioUrls.size());
    for (String u : bestVideoUrls) if (!urls.contains(u)) urls.add(u);
    for (String u : bestAudioUrls) if (!urls.contains(u)) urls.add(u);
    return urls;
  }

  private static boolean isMpdScopeTag(String lowerTag) {
    return "mpd".equals(lowerTag) || "period".equals(lowerTag)
        || "adaptationset".equals(lowerTag) || "representation".equals(lowerTag);
  }

  private static int findXmlTagEnd(String s, int gtSearchStart) {
    char quote = 0;
    for (int i = gtSearchStart; i < s.length(); i++) {
      char c = s.charAt(i);
      if (quote != 0) {
        if (c == quote) quote = 0;
      } else if (c == '"' || c == '\'') {
        quote = c;
      } else if (c == '>') {
        return i;
      }
    }
    return -1;
  }

  static String rewriteMpd(String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck) {
    if (text == null || text.isEmpty()) return text;
    String baseHost = ProxySsrfGuard.hostOf(baseUrl);
    Deque<MpdScope> stack = new ArrayDeque<>(6);
    stack.push(new MpdScope("root", baseUrl));
    StringBuilder out = new StringBuilder(text.length() + 512);
    int len = text.length();
    int i = 0;
    while (i < len) {
      int lt = text.indexOf('<', i);
      if (lt < 0) {
        out.append(text, i, len);
        break;
      }
      if (lt > i) out.append(text, i, lt);
      if (text.startsWith("<!--", lt)) {
        int end = text.indexOf("-->", lt + 4);
        int next = end >= 0 ? end + 3 : len;
        out.append(text, lt, next);
        i = next;
        continue;
      }
      if (text.startsWith("<![CDATA[", lt)) {
        int end = text.indexOf("]]>", lt + 9);
        int next = end >= 0 ? end + 3 : len;
        out.append(text, lt, next);
        i = next;
        continue;
      }
      if (text.startsWith("<?", lt) || text.startsWith("<!", lt)) {
        int end = text.indexOf('>', lt + 2);
        int next = end >= 0 ? end + 1 : len;
        out.append(text, lt, next);
        i = next;
        continue;
      }

      int gt = findXmlTagEnd(text, lt + 1);
      if (gt < 0) {
        out.append(text, lt, len);
        break;
      }
      String rawTag = text.substring(lt, gt + 1);
      boolean isClosing = rawTag.length() > 1 && rawTag.charAt(1) == '/';
      int nameStart = isClosing ? 2 : 1;
      int nameEnd = nameStart;
      while (nameEnd < rawTag.length()) {
        char c = rawTag.charAt(nameEnd);
        if (c <= ' ' || c == '/' || c == '>') break;
        nameEnd++;
      }
      String tagName = rawTag.substring(nameStart, nameEnd).toLowerCase(Locale.US);

      if (!isClosing && "baseurl".equals(tagName)) {
        boolean selfClosing = gt > lt + 1 && text.charAt(gt - 1) == '/';
        if (selfClosing) {
          out.append(rawTag);
          i = gt + 1;
          continue;
        }
        int closeIdx = indexOfIgnoreCase(text, "</BaseURL", gt + 1);
        int closeEnd = closeIdx >= 0 ? text.indexOf('>', closeIdx + 9) : -1;
        if (closeIdx >= 0 && closeEnd >= 0) {
          String attrs = rawTag.substring(nameEnd, rawTag.length() - 1);
          String inner = text.substring(gt + 1, closeIdx);
          MpdScope cur = stack.peek();
          String parentBase = cur.inheritedBase;
          if (shouldSkipUriRewrite(inner, null)) {
            out.append(rawTag).append(inner).append(text, closeIdx, closeEnd + 1);
          } else {
            String decoded = inner.trim().replace("&amp;", "&");
            String resolved = ProxySsrfGuard.resolveRelUrl(decoded, parentBase);
            if (!cur.baseSet && ProxySsrfGuard.isHttpUrl(resolved)) {
              cur.baseUrl = resolved;
              cur.baseSet = true;
            }
            if (resolved.endsWith("/")) {
              // Directory BaseURL is absorbed into attribute resolution so players do not double-resolve proxied URLs.
            } else {
              out.append("<BaseURL").append(attrs).append('>')
                  .append(proxyDashAttrUrl(inner, parentBase, proxyBase, ua, ref, origin, baseHost, ck))
                  .append("</BaseURL>");
            }
          }
          i = closeEnd + 1;
          continue;
        }
      }

      if (isClosing) {
        if (isMpdScopeTag(tagName) && stack.size() > 1 && tagName.equals(stack.peek().tag)) {
          stack.pop();
        }
        out.append(rawTag);
        i = gt + 1;
        continue;
      }

      MpdScope cur = stack.peek();
      String rewrittenTag = rewriteMpdTagAttrs(rawTag, cur.baseUrl, proxyBase, ua, ref, origin, baseHost, ck);
      out.append(rewrittenTag);
      boolean selfClosing = gt > lt + 1 && text.charAt(gt - 1) == '/';
      if (!selfClosing && isMpdScopeTag(tagName)) {
        stack.push(new MpdScope(tagName, cur.baseUrl));
      }
      i = gt + 1;
    }
    return out.toString();
  }

  private static String rewriteMpdTagAttrs(
      String tag, String baseForAttrs, String proxyBase, String ua, String ref, String origin, String baseHost, String ck) {
    Matcher am = MPD_ATTR_RE.matcher(tag);
    if (!am.find()) return tag;
    StringBuffer sb = new StringBuffer(tag.length() + 128);
    am.reset();
    while (am.find()) {
      am.appendReplacement(sb, Matcher.quoteReplacement(
          am.group(1) + "=\"" + proxyDashAttrUrl(am.group(3), baseForAttrs, proxyBase, ua, ref, origin, baseHost, ck) + "\""));
    }
    am.appendTail(sb);
    return sb.toString();
  }

  private static String proxyDashAttrUrl(String raw, String baseForUrl, String proxyBase, String ua, String ref, String origin, String baseHost, String ck) {
    String trimmed = raw.trim();
    if (shouldSkipUriRewrite(trimmed, null)) return raw;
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
