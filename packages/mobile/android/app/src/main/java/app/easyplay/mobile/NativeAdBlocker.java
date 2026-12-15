package app.easyplay.mobile;

import android.app.ActivityManager;
import android.content.Context;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Lock-free reverse-domain HaGeZi Pro mini + pop-up-ads wildcard blocklist for standalone
 * Android / Android TV / Fire TV builds. Zero regex, zero String.split allocations, fast
 * ASCII lowercase normalization, and right-to-left parent-domain walking for sub-microsecond
 * request filtering in WebView.shouldInterceptRequest on low-end Fire TV sticks.
 */
public final class NativeAdBlocker {
  private static final String[] SOURCES = {
      "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.mini-onlydomains.txt",
      "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/popupads-onlydomains.txt"
  };
  private static final long REFRESH_INTERVAL_MS = 3L * 24L * 3600L * 1000L;
  private static final int MAX_LIST_BYTES = 8 * 1024 * 1024;
  private static final int MIN_VALID_DOMAINS = 10_000;
  private static final int MAX_DOMAINS_DEFAULT = 250_000;
  private static final int MAX_DOMAINS_LOW_RAM = 120_000;
  private static final int INITIAL_CAP_DEFAULT = 131_072;
  private static final int INITIAL_CAP_LOW_RAM = 65_536;

  private static final HashSet<String> BUILTIN_HOSTS = new HashSet<>(Arrays.asList(
      "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com",
      "adnxs.com", "adsrvr.org", "popads.net", "popcash.net", "propellerads.com", "propu.sh",
      "pushame.com", "exoclick.com", "juicyads.com", "trafficjunky.com", "hilltopads.net",
      "onclickalgo.com", "onclickmax.com", "acscdn.com", "adsco.re", "adsterra.com",
      "highperformanceformat.com", "effectivegatecpm.com", "a-ads.com", "mgid.com", "taboola.com",
      "outbrain.com", "revcontent.com", "yandex.ru", "mc.yandex.ru", "histats.com", "amung.us",
      "disable-devtool", "devtools-detector", "clarity.ms", "googletagmanager.com",
      "google-analytics.com", "facebook.net", "connect.facebook.net", "twitter.com", "t.co",
      "hotjar.com", "sentry.io", "intercom.io", "crisp.chat", "chatango.com", "onesignal.com",
      "pushengage.com", "pubfuture.com", "bidswitch.net", "casalemedia.com", "criteo.com",
      "openx.net", "pubmatic.com", "rubiconproject.com", "smartadserver.com", "3lift.com",
      "teads.tv", "sharethis.com", "addthis.com", "monetag.com", "alwingulla.com", "richpush.co",
      "megapu.sh", "dolohen.com", "realsrv.com", "tsyndicate.com"
  ));

  private final File cacheFile;
  private final ExecutorService bgExec;
  private final int maxDomains;
  private final int initialCapacity;
  private final AtomicBoolean refreshing = new AtomicBoolean(false);
  private final AtomicBoolean cacheLoadScheduled = new AtomicBoolean(false);
  private volatile boolean destroyed;
  // Published immutably after construction — lock-free reads on WebView IO threads.
  private volatile HashSet<String> hosts = BUILTIN_HOSTS;

  public NativeAdBlocker(Context context) {
    this.cacheFile = new File(context.getFilesDir(), "adblock-domains.txt");
    boolean lowRam = detectLowRam(context);
    this.maxDomains = lowRam ? MAX_DOMAINS_LOW_RAM : MAX_DOMAINS_DEFAULT;
    this.initialCapacity = lowRam ? INITIAL_CAP_LOW_RAM : INITIAL_CAP_DEFAULT;
    this.bgExec = Executors.newSingleThreadExecutor(r -> {
      Thread t = new Thread(r, "EasyPlayAdBlock");
      t.setDaemon(true);
      return t;
    });
  }

  /** Start background disk-cache load and periodic refresh once (safe to call lazily after cold boot). */
  public void ensureLoaded() {
    if (destroyed || bgExec == null || !cacheLoadScheduled.compareAndSet(false, true)) return;
    try {
      bgExec.execute(this::loadCacheAndMaybeRefresh);
    } catch (Exception ignored) {
      cacheLoadScheduled.set(false);
    }
  }

  /** Package-private constructor for offline/unit tests (loads cache file without network refresh). */
  NativeAdBlocker(File cacheFile) {
    this(cacheFile, MAX_DOMAINS_DEFAULT);
  }

  NativeAdBlocker(File cacheFile, int maxDomains) {
    this.cacheFile = cacheFile;
    this.maxDomains = Math.max(BUILTIN_HOSTS.size(), maxDomains);
    this.initialCapacity = Math.min(INITIAL_CAP_LOW_RAM, Math.max(64, this.maxDomains));
    this.bgExec = null;
    if (cacheFile != null && cacheFile.exists() && cacheFile.isFile()) {
      loadCacheFileOnly();
    }
  }

  static boolean detectLowRam(Context context) {
    try {
      ActivityManager am = context != null
          ? (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE)
          : null;
      if (am != null) {
        if (am.isLowRamDevice()) return true;
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(mi);
        if (mi.totalMem > 0L && mi.totalMem <= 2_300_000_000L) return true;
      }
    } catch (Exception ignored) {}
    return false;
  }

  public int size() {
    return hosts.size();
  }

  /**
   * Lock-free, zero-regex, zero-split reverse-domain lookup.
   * Walks backwards on '.' indices so eTLD+1 entries (e.g. doubleclick.net) hit on the first check.
   */
  public boolean isBlocked(String host) {
    if (bgExec != null && !cacheLoadScheduled.get()) ensureLoaded();
    if (host == null || host.isEmpty()) return false;
    String h = normalizeAsciiHost(host);
    if (h.isEmpty()) return false;
    return isNormalizedHostBlocked(h, hosts);
  }

  /** Fast URL host extraction + reverse-domain lookup without URI/regex allocation. */
  public boolean isBlockedUrl(String url) {
    if (url == null || url.isEmpty()) return false;
    String host = extractHostFast(url);
    return !host.isEmpty() && isBlocked(host);
  }

  /** Reverse-domain lookup against the built-in core ad/tracker list. */
  static boolean isBuiltinAdHost(String host) {
    return matchesDomainSetFast(host, BUILTIN_HOSTS);
  }

  /** Fast reverse-domain match helper reusable against any lowercase domain set. */
  public static boolean matchesDomainSetFast(String host, Set<String> set) {
    if (host == null || host.isEmpty() || set == null || set.isEmpty()) return false;
    String h = normalizeAsciiHost(host);
    if (h.isEmpty()) return false;
    return isNormalizedHostBlocked(h, set);
  }

  private static boolean isNormalizedHostBlocked(String h, Set<String> set) {
    int lastDot = h.lastIndexOf('.');
    if (lastDot <= 0) return set.contains(h);
    for (int dot = h.lastIndexOf('.', lastDot - 1); dot >= 0; dot = h.lastIndexOf('.', dot - 1)) {
      if (set.contains(h.substring(dot + 1))) return true;
    }
    return set.contains(h);
  }

  /**
   * Zero-allocation ASCII lowercase & trim check for hostnames.
   * Returns the original String directly when already lowercase and trimmed.
   */
  static String normalizeAsciiHost(String raw) {
    int len = raw.length();
    int start = 0;
    int end = len;
    while (start < end && (raw.charAt(start) <= ' ' || raw.charAt(start) == '.')) start++;
    while (end > start && (raw.charAt(end - 1) <= ' ' || raw.charAt(end - 1) == '.')) end--;
    if (start >= end) return "";
    boolean needsLower = false;
    for (int i = start; i < end; i++) {
      char c = raw.charAt(i);
      if (c >= 'A' && c <= 'Z') {
        needsLower = true;
        break;
      }
    }
    if (!needsLower) {
      return (start == 0 && end == len) ? raw : raw.substring(start, end);
    }
    char[] out = new char[end - start];
    for (int i = start; i < end; i++) {
      char c = raw.charAt(i);
      out[i - start] = (c >= 'A' && c <= 'Z') ? (char) (c | 0x20) : c;
    }
    return new String(out);
  }

  /** Zero-regex, zero-URI hostname extractor from an HTTP(S) URL. */
  public static String extractHostFast(String url) {
    if (url == null) return "";
    int len = url.length();
    int scheme = url.indexOf("://");
    if (scheme < 0) return "";
    int start = scheme + 3;
    if (start >= len) return "";
    int end = len;
    for (int i = start; i < len; i++) {
      char c = url.charAt(i);
      if (c == '/' || c == '?' || c == '#') {
        end = i;
        break;
      }
    }
    int at = url.lastIndexOf('@', end - 1);
    if (at >= start) start = at + 1;
    if (start >= end) return "";
    if (url.charAt(start) == '[') {
      int close = url.indexOf(']', start + 1);
      return (close > start && close < end) ? url.substring(start + 1, close) : "";
    }
    int colon = url.indexOf(':', start);
    if (colon >= start && colon < end) end = colon;
    return start < end ? url.substring(start, end) : "";
  }

  public boolean triggerRefresh() {
    if (destroyed || bgExec == null || !refreshing.compareAndSet(false, true)) return false;
    try {
      bgExec.execute(this::refreshNow);
      return true;
    } catch (Exception ignored) {
      refreshing.set(false);
      return false;
    }
  }

  public void destroy() {
    destroyed = true;
    if (bgExec != null) {
      try { bgExec.shutdownNow(); } catch (Exception ignored) {}
    }
  }

  private void loadCacheFileOnly() {
    if (destroyed || cacheFile == null || !cacheFile.exists()) return;
    long len = cacheFile.length();
    if (len <= 0L || len > MAX_LIST_BYTES * 2L) return;
    int estEntries = (int) Math.min(maxDomains, Math.max(128L, len / 16L));
    HashSet<String> loaded = new HashSet<>((int) (estEntries / 0.75f) + 64);
    loaded.addAll(BUILTIN_HOSTS);
    try (BufferedReader br = new BufferedReader(
        new InputStreamReader(new FileInputStream(cacheFile), StandardCharsets.UTF_8), 32 * 1024)) {
      String line;
      while ((line = br.readLine()) != null) {
        if (destroyed || loaded.size() >= maxDomains) break;
        if (line.isEmpty() || line.charAt(0) == '#') continue;
        String norm = normalizeAsciiHost(line);
        if (!norm.isEmpty() && norm.charAt(0) != '#') loaded.add(norm);
      }
      if (!destroyed && loaded.size() > BUILTIN_HOSTS.size()) {
        hosts = loaded;
      }
    } catch (Exception ignored) {}
  }

  private void loadCacheAndMaybeRefresh() {
    if (destroyed) return;
    long lastMod = 0L;
    long len = cacheFile.exists() ? cacheFile.length() : 0L;
    if (len > 1024L && len <= MAX_LIST_BYTES * 2L) {
      int estEntries = (int) Math.min(maxDomains, Math.max(1024L, len / 16L));
      HashSet<String> loaded = new HashSet<>((int) (estEntries / 0.75f) + 64);
      loaded.addAll(BUILTIN_HOSTS);
      try (BufferedReader br = new BufferedReader(
          new InputStreamReader(new FileInputStream(cacheFile), StandardCharsets.UTF_8), 32 * 1024)) {
        String line;
        while ((line = br.readLine()) != null) {
          if (destroyed || loaded.size() >= maxDomains) break;
          if (line.isEmpty() || line.charAt(0) == '#') continue;
          String norm = normalizeAsciiHost(line);
          if (!norm.isEmpty() && norm.charAt(0) != '#') loaded.add(norm);
        }
        if (!destroyed && loaded.size() > BUILTIN_HOSTS.size()) {
          hosts = loaded;
          lastMod = cacheFile.lastModified();
        }
      } catch (Exception ignored) {}
    }
    if (!destroyed && (lastMod == 0L || (System.currentTimeMillis() - lastMod) > REFRESH_INTERVAL_MS)) {
      if (refreshing.compareAndSet(false, true)) refreshNow();
    }
  }

  private void refreshNow() {
    File tmp = new File(cacheFile.getParentFile(), "adblock-domains.txt.tmp");
    try {
      if (destroyed || Thread.currentThread().isInterrupted()) return;
      HashSet<String> fresh = new HashSet<>(initialCapacity);
      fresh.addAll(BUILTIN_HOSTS);
      Map<String, String> hdrs = new HashMap<>(4);
      hdrs.put("Accept", "text/plain");
      hdrs.put("Accept-Encoding", "gzip");
      for (String src : SOURCES) {
        if (destroyed || Thread.currentThread().isInterrupted() || fresh.size() >= maxDomains) break;
        LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(src, hdrs, MAX_LIST_BYTES, 25_000, false);
        if (res.status >= 200 && res.status < 300 && res.body != null && res.body.length > 0) {
          parseDomainBytes(res.body, fresh, maxDomains);
        }
      }
      if (destroyed || fresh.size() < MIN_VALID_DOMAINS) return;
      try (BufferedWriter bw = new BufferedWriter(
          new OutputStreamWriter(new FileOutputStream(tmp), StandardCharsets.UTF_8), 32 * 1024)) {
        for (String d : fresh) {
          bw.write(d);
          bw.newLine();
        }
      }
      if (tmp.exists() && !destroyed) {
        if (!tmp.renameTo(cacheFile)) {
          if (cacheFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            cacheFile.delete();
          }
          //noinspection ResultOfMethodCallIgnored
          tmp.renameTo(cacheFile);
        }
      }
      if (!destroyed) hosts = fresh;
    } catch (Exception ignored) {
    } finally {
      if (tmp.exists()) {
        //noinspection ResultOfMethodCallIgnored
        tmp.delete();
      }
      refreshing.set(false);
    }
  }

  static void parseDomainBytes(byte[] rawBytes, Set<String> into, int limit) {
    try (BufferedReader br = new BufferedReader(
        new InputStreamReader(new ByteArrayInputStream(rawBytes), StandardCharsets.UTF_8), 32 * 1024)) {
      String line;
      while ((line = br.readLine()) != null) {
        if (into.size() >= limit) break;
        int s = 0;
        int e = line.length();
        while (s < e && line.charAt(s) <= ' ') s++;
        while (e > s && line.charAt(e - 1) <= ' ') e--;
        if (s < e && line.charAt(s) != '#') {
          String norm = normalizeAsciiHost(line.substring(s, e));
          if (!norm.isEmpty()) into.add(norm);
        }
      }
    } catch (Exception ignored) {}
  }
}
