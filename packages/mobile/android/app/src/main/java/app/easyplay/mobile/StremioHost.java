package app.easyplay.mobile;

import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * On-device Stremio / Nuvio stream addon backed by easyPLAY's WebView engine
 * over LocalProxyServer so phones and LAN Smart TVs need no PC or cloud host.
 */
public final class StremioHost {
  private static final String UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  private static final String[] DEEPLINK_MIRRORS = {
    "https://raw.githubusercontent.com/mjyoke1111/EasyPlay-Feeds/main/feeds/deeplinks.json"
  };

  private static final String[] EXCLUDED_IFACE_PREFIXES = {
    "lo", "tun", "tap", "wg", "ppp", "vpn", "utun", "ipsec", "docker", "br-",
    "veth", "virbr", "vmnet", "vboxnet", "dummy", "sit", "gre", "rmnet",
    "ccmni", "pdp", "clat", "wwan", "seth_lte", "epdg", "v4-"
  };

  private static final Pattern SAFE_TOKEN_RE = Pattern.compile("^[A-Za-z0-9_\\-]{1,1024}$");
  private static final Pattern DIGITS_RE = Pattern.compile("\\d+");
  private static final Pattern IMDB_RE = Pattern.compile("(?i)tt\\d+");
  private static final Pattern WWW_PREFIX_RE = Pattern.compile("^www\\.");
  private static final Pattern UNRESOLVED_PLACEHOLDER_RE = Pattern.compile("\\{[^{}]+\\}");

  private static final int TMDB_CACHE_MAX = 256;
  private static final long TMDB_CACHE_TTL_MS = 6L * 3600_000L;

  private static final class TmdbCacheEntry {
    final String tmdb;
    final long at;
    TmdbCacheEntry(String tmdb, long at) { this.tmdb = tmdb; this.at = at; }
  }

  private final String appVersion;
  private final Engine engine;
  private final Object deeplinksLock = new Object();
  private final LinkedHashMap<String, TmdbCacheEntry> tmdbCache =
      new LinkedHashMap<String, TmdbCacheEntry>(64, 0.75f, true) {
        private static final long serialVersionUID = 1L;
        @Override protected boolean removeEldestEntry(Map.Entry<String, TmdbCacheEntry> e) {
          return size() > TMDB_CACHE_MAX;
        }
      };
  private volatile JSONObject deeplinks;
  private volatile long deeplinksAt;
  private volatile boolean stopped;

  public interface Engine {
    String raceBlocking(String type, String imdb, String tmdb, int season, int episode, JSONArray sites, long budgetMs, int maxQuality);
  }

  public StremioHost(String appVersion, Engine engine) {
    this.appVersion = (appVersion != null && !appVersion.trim().isEmpty()) ? appVersion.trim() : "3.8.2";
    this.engine = engine;
  }

  public void stop() {
    stopped = true;
    synchronized (deeplinksLock) {
      deeplinks = null;
      deeplinksAt = 0L;
    }
    synchronized (tmdbCache) {
      tmdbCache.clear();
    }
  }

  /** Selects the best LAN IPv4 (Ethernet/Wi-Fi RFC1918 over VPN, Docker, virtual, cellular). */
  public static String selectLanIpv4() {
    String bestIp = "";
    int bestScore = -1;
    try {
      Enumeration<NetworkInterface> nics = NetworkInterface.getNetworkInterfaces();
      while (nics != null && nics.hasMoreElements()) {
        NetworkInterface nic = nics.nextElement();
        try {
          if (!nic.isUp() || nic.isLoopback() || nic.isVirtual() || nic.isPointToPoint()) continue;
        } catch (Exception ignored) { continue; }
        String name = nic.getName() != null ? nic.getName().toLowerCase(Locale.US) : "";
        if (isExcludedInterface(name)) continue;

        int ifaceBase = (name.startsWith("eth") || name.startsWith("en")) ? 105
            : (name.startsWith("wlan") || name.startsWith("wifi") || name.startsWith("wl")) ? 100
            : (name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") || name.startsWith("rndis") || name.startsWith("usb")) ? 70
            : 40;

        Enumeration<InetAddress> addrs = nic.getInetAddresses();
        while (addrs.hasMoreElements()) {
          InetAddress a = addrs.nextElement();
          if (!(a instanceof Inet4Address) || a.isLoopbackAddress() || a.isLinkLocalAddress()
              || a.isMulticastAddress() || a.isAnyLocalAddress()) continue;
          String ip = a.getHostAddress();
          if (ip == null || ip.isEmpty()) continue;
          int score = ifaceBase + (a.isSiteLocalAddress() ? (ip.startsWith("192.168.") ? 22 : 20) : 0);
          if (score > bestScore) { bestScore = score; bestIp = ip; }
        }
      }
    } catch (Exception ignored) {}
    return bestIp;
  }

  static boolean isExcludedInterface(String lowerName) {
    if (lowerName == null || lowerName.isEmpty()) return false;
    for (String prefix : EXCLUDED_IFACE_PREFIXES) {
      if (lowerName.startsWith(prefix)) return true;
    }
    return false;
  }

  public String manifest(String baseUrl, String configToken) {
    JSONObject cfg = parseConfig(configToken);
    int maxQuality = cfg.optInt("maxQuality", 0);
    String suffix = ("direct".equals(cfg.optString("mode", "proxy")) ? " (Direct)" : "")
        + (maxQuality > 0 ? " · ≤" + maxQuality + "p" : "");
    try {
      JSONObject m = new JSONObject()
          .put("id", "org.easyplay.addon")
          .put("version", appVersion)
          .put("name", "easyPLAY" + suffix)
          .put("description", "easyPLAY's on-device WebView engine: scrapes the sites you added and returns playable, header-safe streams to Stremio and Nuvio. Runs entirely on this device.")
          .put("resources", new JSONArray().put("stream"))
          .put("types", new JSONArray().put("movie").put("series"))
          .put("idPrefixes", new JSONArray().put("tt").put("tmdb:"))
          .put("catalogs", new JSONArray())
          .put("behaviorHints", new JSONObject().put("configurable", true).put("configurationRequired", false));
      return m.toString();
    } catch (Exception e) {
      return "{\"id\":\"org.easyplay.addon\",\"version\":" + JSONObject.quote(appVersion)
          + ",\"name\":\"easyPLAY\",\"resources\":[\"stream\"],\"types\":[\"movie\",\"series\"],\"idPrefixes\":[\"tt\",\"tmdb:\"],\"catalogs\":[]}";
    }
  }

  static final class ParsedStreamId {
    final String imdb;
    final String tmdb;
    final int season;
    final int episode;

    ParsedStreamId(String imdb, String tmdb, int season, int episode) {
      this.imdb = imdb;
      this.tmdb = tmdb;
      this.season = season;
      this.episode = episode;
    }
  }

  static ParsedStreamId parseStreamId(String rawType, String rawId) {
    if (!"movie".equals(rawType) && !"series".equals(rawType)) return null;
    String imdb = "", tmdb = "";
    int season = 1, episode = 1;
    String clean = rawId == null ? "" : rawId;
    int dot = clean.toLowerCase(Locale.US).lastIndexOf(".json");
    if (dot > 0) clean = clean.substring(0, dot);
    try { clean = URLDecoder.decode(clean, "UTF-8"); } catch (Exception ignored) {}
    String[] parts = clean.split(":");
    if (parts.length == 0) return null;
    if ("tmdb".equals(parts[0])) {
      if (parts.length < 2 || !DIGITS_RE.matcher(parts[1]).matches()) return null;
      tmdb = parts[1];
      if ("series".equals(rawType)) {
        season = parts.length > 2 ? safeInt(parts[2], 1) : 1;
        episode = parts.length > 3 ? safeInt(parts[3], 1) : 1;
      }
    } else if (IMDB_RE.matcher(parts[0]).matches()) {
      imdb = parts[0];
      if ("series".equals(rawType)) {
        season = parts.length > 1 ? safeInt(parts[1], 1) : 1;
        episode = parts.length > 2 ? safeInt(parts[2], 1) : 1;
      }
    } else {
      return null;
    }
    return new ParsedStreamId(imdb, tmdb, season, episode);
  }

  public String streams(String baseUrl, String configToken, String rawType, String rawId) {
    if (stopped || engine == null) return emptyStreams();
    ParsedStreamId parsedId = parseStreamId(rawType, rawId);
    if (parsedId == null) return emptyStreams();
    JSONObject cfg = parseConfig(configToken);
    String imdb = parsedId.imdb;
    String tmdb = parsedId.tmdb;
    int season = parsedId.season;
    int episode = parsedId.episode;

    if (tmdb.isEmpty() && !imdb.isEmpty()) tmdb = imdbToTmdb(rawType, imdb);
    if ((tmdb.isEmpty() && imdb.isEmpty()) || stopped) return emptyStreams();

    int maxQuality = Math.max(0, cfg.optInt("maxQuality", 0));
    int maxSites = Math.max(4, Math.min(16, cfg.optInt("maxSites", 12)));
    JSONArray sites = buildSites(imdb, tmdb, rawType, season, episode, maxSites, maxQuality);
    if (sites.length() == 0 || stopped) return emptyStreams();

    String raceJson = engine.raceBlocking(rawType, imdb, tmdb, season, episode, sites, 26_000L, maxQuality);
    return toStremioStreams(baseUrl, raceJson, cfg);
  }

  String toStremioStreams(String baseUrl, String raceJson, JSONObject cfg) {
    List<JSONObject> out = new ArrayList<>();
    try {
      JSONObject race = new JSONObject(raceJson == null ? "{}" : raceJson);
      if (!race.optBoolean("ok", false)) return emptyStreams();
      List<JSONObject> cands = new ArrayList<>();
      JSONObject w = race.optJSONObject("winner");
      if (w != null) cands.add(w);
      JSONArray backups = race.optJSONArray("backups");
      if (backups != null) {
        for (int i = 0; i < backups.length(); i++) {
          JSONObject b = backups.optJSONObject(i);
          if (b != null) cands.add(b);
        }
      }
      boolean direct = "direct".equals(cfg.optString("mode", "proxy"));
      String pin = cfg.optString("pin", "");
      int maxQuality = Math.max(0, cfg.optInt("maxQuality", 0));
      Set<Integer> onlyQualities = parseQualitySet(cfg.optJSONArray("onlyQualities"));

      List<JSONObject> filtered = new ArrayList<>();
      for (JSONObject c : cands) {
        int h = c.optInt("qualityHeight", 0);
        if (!onlyQualities.isEmpty() && h > 0 && !onlyQualities.contains(normalizeQualityBucket(h))) continue;
        if (maxQuality > 0 && h > maxQuality) continue;
        filtered.add(c);
      }
      List<JSONObject> chosen = !filtered.isEmpty() ? filtered : (onlyQualities.isEmpty() ? cands : filtered);
      Set<String> seenRawUrls = new HashSet<>();

      for (JSONObject c : chosen) {
        String url = c.optString("url", "").trim();
        if (url.isEmpty() || (!url.regionMatches(true, 0, "http://", 0, 7)
            && !url.regionMatches(true, 0, "https://", 0, 8)) || !seenRawUrls.add(url)) continue;

        JSONObject hdrs = c.optJSONObject("headers");
        String ref = hdrs != null ? hdrs.optString("referer", "") : "";
        String origin = hdrs != null ? hdrs.optString("origin", "") : "";
        String ck = hdrs != null ? hdrs.optString("cookie", "") : "";
        String ua = (hdrs != null && !hdrs.optString("user-agent", "").trim().isEmpty()) ? hdrs.optString("user-agent").trim() : UA;
        boolean needsProxy = !direct || !ck.isEmpty() || !ref.isEmpty();

        String playUrl = needsProxy ? proxyUrl(baseUrl, url, ua, ref, origin, ck, pin) : url;
        int h = c.optInt("qualityHeight", 0);
        String q = c.optString("qualityLabel", "");
        if (q.isEmpty()) q = h >= 2160 ? "4K" : h > 0 ? h + "p" : "Auto";
        String host = c.optString("host", "").trim();
        if (host.isEmpty()) host = LocalProxyServer.hostOf(url);
        long ttfb = c.optLong("ttfbMs", 0);
        String via = c.optString("via", "http");
        String viaTag = "addon".equals(via) ? "Addon" : "http".equals(via) ? "HTTP" : "cache".equals(via) ? "Cached" : "Browser";
        String type = c.optString("type", "hls").toUpperCase(Locale.US);

        JSONObject s = new JSONObject()
            .put("name", "▶ easyPLAY\n" + q)
            .put("title", "🎬 " + host + " · " + String.format(Locale.US, "%.2f", Math.max(1, ttfb) / 1000.0) + "s · " + type
                + "\n⚡ " + viaTag + " · " + (needsProxy ? "Proxy" : "Direct"))
            .put("url", playUrl)
            .put("behaviorHints", new JSONObject().put("bingeGroup", "easyplay-" + WWW_PREFIX_RE.matcher(host.toLowerCase(Locale.US)).replaceFirst("")));

        JSONArray subs = c.optJSONArray("subtitles");
        if (subs != null && subs.length() > 0) {
          JSONArray sOut = new JSONArray();
          for (int i = 0; i < Math.min(subs.length(), 12); i++) {
            JSONObject sub = subs.optJSONObject(i);
            String su = sub != null ? sub.optString("url", "").trim() : "";
            if (!su.regionMatches(true, 0, "http://", 0, 7) && !su.regionMatches(true, 0, "https://", 0, 8)) continue;
            sOut.put(new JSONObject().put("id", "ep-sub-" + i).put("url", su).put("lang", sub.optString("lang", sub.optString("label", "eng"))));
          }
          if (sOut.length() > 0) s.put("subtitles", sOut);
        }
        out.add(s);
      }
    } catch (Exception ignored) {}
    if (out.isEmpty()) return emptyStreams();
    try {
      JSONArray arr = new JSONArray();
      for (JSONObject o : out) arr.put(o);
      return new JSONObject().put("streams", arr).toString();
    } catch (Exception ignored) {
      return emptyStreams();
    }
  }

  static Set<Integer> parseQualitySet(JSONArray arr) {
    Set<Integer> out = new HashSet<>();
    if (arr != null) {
      for (int i = 0; i < arr.length(); i++) {
        int q = arr.optInt(i, 0);
        if (q > 0) out.add(normalizeQualityBucket(q));
      }
    }
    return out;
  }

  static int normalizeQualityBucket(int h) {
    return h >= 2100 ? 2160 : (h >= 1060 ? 1080 : (h >= 700 ? 720 : (h >= 460 ? 480 : 360)));
  }

  private static String proxyUrl(String base, String url, String ua, String ref, String origin, String ck, String pin) {
    StringBuilder sb = new StringBuilder(base).append("/api/proxy?url=").append(LocalProxyServer.urlEnc(url))
        .append("&ua=").append(LocalProxyServer.urlEnc(ua != null && !ua.isEmpty() ? ua : UA));
    if (!ref.isEmpty()) sb.append("&ref=").append(LocalProxyServer.urlEnc(ref));
    if (!origin.isEmpty()) sb.append("&origin=").append(LocalProxyServer.urlEnc(origin));
    if (!ck.isEmpty()) sb.append("&ck=").append(LocalProxyServer.urlEnc(ck));
    if (!pin.isEmpty()) sb.append("&pin=").append(LocalProxyServer.urlEnc(pin));
    return sb.toString();
  }

  private static String emptyStreams() { return "{\"streams\":[]}"; }

  private static int safeInt(String s, int fallback) {
    try { int v = Integer.parseInt(s.trim()); return v > 0 ? v : fallback; } catch (Exception e) { return fallback; }
  }

  private static JSONObject fetchJson(String url, int maxBytes, int timeoutMs) {
    try {
      Map<String, String> h = new LinkedHashMap<>(2);
      h.put("User-Agent", UA);
      h.put("Accept", "application/json");
      LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(url, h, maxBytes, timeoutMs);
      if (res.status < 200 || res.status >= 400) return null;
      return new JSONObject(new String(res.body, StandardCharsets.UTF_8));
    } catch (Exception ignored) {
      return null;
    }
  }

  private String imdbToTmdb(String type, String imdb) {
    String key = type + ":" + imdb;
    long now = System.currentTimeMillis();
    synchronized (tmdbCache) {
      TmdbCacheEntry hit = tmdbCache.get(key);
      if (hit != null) {
        if (now - hit.at < TMDB_CACHE_TTL_MS) return hit.tmdb;
        tmdbCache.remove(key);
      }
    }
    JSONObject root = fetchJson("https://v3-cinemeta.strem.io/meta/" + type + "/" + imdb + ".json", 256 * 1024, 7000);
    JSONObject meta = root != null ? root.optJSONObject("meta") : null;
    if (meta == null) return "";
    String tmdb = meta.optString("moviedb_id", "").trim();
    if (tmdb.isEmpty()) {
      String id = meta.optString("id", "").trim();
      if (id.startsWith("tmdb:")) tmdb = id.substring(5).trim();
    }
    if (!DIGITS_RE.matcher(tmdb).matches()) return "";
    synchronized (tmdbCache) {
      if (!stopped) tmdbCache.put(key, new TmdbCacheEntry(tmdb, System.currentTimeMillis()));
    }
    return tmdb;
  }

  private JSONObject loadDeeplinks() {
    JSONObject cached = deeplinks;
    if (cached != null && System.currentTimeMillis() - deeplinksAt < 3_600_000L) return cached;
    synchronized (deeplinksLock) {
      if (stopped) return new JSONObject();
      cached = deeplinks;
      if (cached != null && System.currentTimeMillis() - deeplinksAt < 3_600_000L) return cached;
      for (String u : DEEPLINK_MIRRORS) {
        if (stopped) break;
        JSONObject parsed = fetchJson(u, 2 * 1024 * 1024, 9000);
        if (parsed != null) {
          deeplinks = parsed;
          deeplinksAt = System.currentTimeMillis();
          return parsed;
        }
      }
      return cached != null ? cached : new JSONObject();
    }
  }

  private JSONArray buildSites(String imdb, String tmdb, String type, int season, int episode, int maxSites, int maxQuality) {
    return buildSitesFromTable(loadDeeplinks(), imdb, tmdb, type, season, episode, maxSites, maxQuality);
  }

  static JSONArray buildSitesFromTable(
      JSONObject table, String imdb, String tmdb, String type, int season, int episode, int maxSites) {
    return buildSitesFromTable(table, imdb, tmdb, type, season, episode, maxSites, 0);
  }

  static JSONArray buildSitesFromTable(
      JSONObject table, String imdb, String tmdb, String type, int season, int episode, int maxSites, int maxQuality) {
    JSONArray out = new JSONArray();
    if (table == null || maxSites <= 0) return out;
    String safeImdb = imdb != null ? imdb.trim() : "";
    String safeTmdb = tmdb != null ? tmdb.trim() : "";
    boolean prefer4k = (maxQuality == 0 || maxQuality >= 2100);
    List<JSONObject> stable4kList = new ArrayList<>();
    List<JSONObject> normal4kList = new ArrayList<>();
    List<JSONObject> stableList = new ArrayList<>();
    List<JSONObject> normalList = new ArrayList<>();
    List<JSONObject> cf4kList = new ArrayList<>();
    List<JSONObject> cfList = new ArrayList<>();
    Iterator<String> keys = table.keys();
    boolean series = "series".equals(type);
    while (keys.hasNext()) {
      String host = keys.next();
      if (host.startsWith("@") || host.contains("/") || host.contains("@") || host.contains(" ")) continue;
      JSONObject tpl = table.optJSONObject(host);
      if (tpl == null) continue;
      String path = !series ? tpl.optString("movie", "") : tpl.optString("episode", "");
      if (series && path.isEmpty()) path = tpl.optString("tv", "");
      if (path.isEmpty() || !path.startsWith("/")) continue;
      if (path.contains("{imdb}") && safeImdb.isEmpty()) continue;
      if (path.contains("{tmdb}") && safeTmdb.isEmpty()) continue;
      String resolvedPath = path
          .replace("{imdb}", safeImdb)
          .replace("{tmdb}", safeTmdb)
          .replace("{season}", String.valueOf(season))
          .replace("{episode}", String.valueOf(episode));
      if (resolvedPath.indexOf('{') >= 0 || resolvedPath.indexOf('}') >= 0
          || UNRESOLVED_PLACEHOLDER_RE.matcher(resolvedPath).find()) {
        continue;
      }
      String url = "https://" + host + resolvedPath;
      try {
        boolean has4k = tpl.optBoolean("has4k", false) || tpl.optInt("maxHeight", 0) >= 2160;
        JSONObject item = new JSONObject().put("url", url).put("host", host).put("has4k", has4k);
        if (tpl.optBoolean("cloudflare", false)) {
          if (prefer4k && has4k) cf4kList.add(item);
          else cfList.add(item);
        } else if (tpl.optBoolean("stable", false)) {
          if (prefer4k && has4k) stable4kList.add(item);
          else stableList.add(item);
        } else {
          if (prefer4k && has4k) normal4kList.add(item);
          else normalList.add(item);
        }
      } catch (Exception ignored) {}
    }
    List<List<JSONObject>> buckets = new ArrayList<>(6);
    buckets.add(stable4kList);
    buckets.add(normal4kList);
    buckets.add(stableList);
    buckets.add(normalList);
    buckets.add(cf4kList);
    buckets.add(cfList);
    for (List<JSONObject> bucket : buckets) {
      for (JSONObject item : bucket) {
        if (out.length() >= maxSites) return out;
        out.put(item);
      }
    }
    return out;
  }

  private static int b64UrlVal(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-' || c == '+') return 62;
    if (c == '_' || c == '/') return 63;
    return -1;
  }

  /** Pure-Java RFC 4648 Base64URL decoder (works on API 22+ and plain JVM unit tests). */
  static byte[] decodeBase64Url(String input) {
    int end = input.length();
    while (end > 0 && input.charAt(end - 1) == '=') end--;
    int rem = end & 3;
    if (rem == 1) throw new IllegalArgumentException("Invalid base64url length");
    int fullQuads = end >> 2;
    int outLen = fullQuads * 3 + (rem == 2 ? 1 : (rem == 3 ? 2 : 0));
    byte[] out = new byte[outLen];
    int inPos = 0, outPos = 0;
    for (int i = 0; i < fullQuads; i++) {
      int a = b64UrlVal(input.charAt(inPos++));
      int b = b64UrlVal(input.charAt(inPos++));
      int c = b64UrlVal(input.charAt(inPos++));
      int d = b64UrlVal(input.charAt(inPos++));
      if ((a | b | c | d) < 0) throw new IllegalArgumentException("Invalid base64url char");
      int v = (a << 18) | (b << 12) | (c << 6) | d;
      out[outPos++] = (byte) ((v >> 16) & 0xFF);
      out[outPos++] = (byte) ((v >> 8) & 0xFF);
      out[outPos++] = (byte) (v & 0xFF);
    }
    if (rem == 2) {
      int a = b64UrlVal(input.charAt(inPos++));
      int b = b64UrlVal(input.charAt(inPos));
      if ((a | b) < 0) throw new IllegalArgumentException("Invalid base64url char");
      out[outPos] = (byte) (((a << 6) | b) >> 4);
    } else if (rem == 3) {
      int a = b64UrlVal(input.charAt(inPos++));
      int b = b64UrlVal(input.charAt(inPos++));
      int c = b64UrlVal(input.charAt(inPos));
      if ((a | b | c) < 0) throw new IllegalArgumentException("Invalid base64url char");
      int v = (a << 12) | (b << 6) | c;
      out[outPos++] = (byte) ((v >> 10) & 0xFF);
      out[outPos] = (byte) ((v >> 2) & 0xFF);
    }
    return out;
  }

  public static JSONObject parseConfig(String token) {
    if (token == null || token.isEmpty() || token.length() > 2048 || !SAFE_TOKEN_RE.matcher(token).matches()) {
      return new JSONObject();
    }
    try {
      String json = new String(decodeBase64Url(token), StandardCharsets.UTF_8);
      if (json.trim().startsWith("{")) return new JSONObject(json);
    } catch (Exception ignored) {}
    return new JSONObject();
  }

  private static String escapeHtml(String s) {
    return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;").replace("'", "&#39;");
  }

  public String configureHtml(String baseUrl, String configToken) {
    boolean hasToken = configToken != null && SAFE_TOKEN_RE.matcher(configToken).matches();
    String safeManifest = escapeHtml(hasToken ? baseUrl + "/stremio/" + configToken + "/manifest.json" : baseUrl + "/stremio/manifest.json");
    return "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        + "<title>easyPLAY · Stremio &amp; Nuvio addon</title>"
        + "<style>body{margin:0;font-family:system-ui,sans-serif;background:#0e0c13;color:#f4f2fa;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}"
        + ".c{width:100%;max-width:560px;background:#171320;border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:22px}h1{font-size:1.2rem;margin:0 0 8px}"
        + "p{color:#a79fb8;font-size:.9rem;line-height:1.5;margin:0 0 14px}code{display:block;background:#0c0912;border:1px solid rgba(139,92,246,.35);border-radius:10px;padding:10px;font-size:.78rem;color:#c4b5fd;word-break:break-all;margin:10px 0}"
        + "label{display:block;font-size:.82rem;color:#cfc9dc;margin:12px 0 5px}a.b,button.b{display:block;width:100%;box-sizing:border-box;text-align:center;text-decoration:none;padding:11px;border-radius:10px;font-weight:600;margin-top:10px;background:#8b5cf6;color:#fff;border:0;font-size:.95rem;cursor:pointer}"
        + ".b.sec{background:#241e33;border:1px solid rgba(255,255,255,.12)}.t{min-height:18px;font-size:.82rem;color:#86efac;margin-top:10px}</style></head><body><div class=\"c\">"
        + "<h1>▶ easyPLAY addon</h1><p>Runs on <b>this device</b>. Copy the URL below into <b>Nuvio → Addons → Add Addon</b> or <b>Stremio → Addons</b>; easyPLAY's WebView engine finds and proxies the streams.</p>"
        + "<label>Addon URL</label><code id=\"u\">" + safeManifest + "</code>"
        + "<button class=\"b\" id=\"cp\" type=\"button\">Copy addon URL</button><a class=\"b sec\" id=\"a\" href=\"#\">Open in Stremio app</a><div class=\"t\" id=\"t\"></div>"
        + "<p style=\"margin-top:12px\" id=\"hn\">Plain HTTP servers cannot use <code>stremio://</code> deep links (Stremio &amp; Nuvio rewrite them to HTTPS) — copy and paste the URL above instead.</p></div><script>"
        + "(function(){var m=document.getElementById('u').textContent,t=document.getElementById('t'),a=document.getElementById('a'),sec=location.protocol==='https:';"
        + "function fb(){try{var x=document.createElement('textarea');x.value=m;document.body.appendChild(x);x.select();document.execCommand('copy');document.body.removeChild(x);t.textContent='Copied — paste into Nuvio or Stremio → Addons';}catch(e){t.textContent=m;}}"
        + "document.getElementById('cp').onclick=function(){if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(m).then(function(){t.textContent='Copied — paste into Nuvio or Stremio → Addons';}).catch(fb);}else{fb();}};"
        + "if(sec){a.href=m.replace(/^https?:\\/\\//i,'stremio://');document.getElementById('hn').style.display='none';}"
        + "else{a.href='https://web.stremio.com/#/addons?addon='+encodeURIComponent(m);a.target='_blank';a.rel='noreferrer';a.textContent='Open in Stremio Web';}})();"
        + "</script></body></html>";
  }

  public String infoJson(String baseUrl) {
    try {
      return new JSONObject().put("ok", true).put("baseUrl", baseUrl)
          .put("manifestUrl", baseUrl + "/stremio/manifest.json")
          .put("configureUrl", baseUrl + "/stremio/configure").toString();
    } catch (Exception e) {
      return "{\"ok\":false}";
    }
  }
}
