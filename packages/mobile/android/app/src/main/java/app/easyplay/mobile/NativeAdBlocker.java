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
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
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
  private static final long DEFERRED_REFRESH_DELAY_SEC = 20L;
  private static final int MAX_LIST_BYTES = 8 * 1024 * 1024;
  private static final int MIN_VALID_DOMAINS = 10_000;
  private static final int MAX_DOMAINS_DEFAULT = 250_000;
  private static final int MAX_DOMAINS_LOW_RAM = 120_000;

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
  private static final long[] BUILTIN_HASHES = buildBuiltinHashes();

  private final File cacheFile;
  private final ScheduledExecutorService bgExec;
  private final int maxDomains;
  private final AtomicBoolean refreshing = new AtomicBoolean(false);
  private final AtomicBoolean cacheLoadScheduled = new AtomicBoolean(false);
  private volatile boolean destroyed;
  // Sorted, deduplicated 64-bit ASCII domain hashes (~2 MB for 250k domains vs ~24 MB HashSet<String>).
  private volatile long[] sortedHashes = BUILTIN_HASHES;

  public NativeAdBlocker(Context context) {
    this.cacheFile = new File(context.getFilesDir(), "adblock-domains.txt");
    boolean lowRam = detectLowRam(context);
    this.maxDomains = lowRam ? MAX_DOMAINS_LOW_RAM : MAX_DOMAINS_DEFAULT;
    this.bgExec = Executors.newSingleThreadScheduledExecutor(r -> {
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
    this.maxDomains = Math.max(BUILTIN_HASHES.length, maxDomains);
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
    return sortedHashes.length;
  }

  /**
   * Lock-free, zero-regex, zero-allocation reverse-domain lookup on compact sorted 64-bit hashes.
   * Walks backwards on '.' indices so eTLD+1 entries (e.g. doubleclick.net) hit on the first check.
   */
  public boolean isBlocked(String host) {
    if (bgExec != null && !cacheLoadScheduled.get()) ensureLoaded();
    if (host == null || host.isEmpty()) return false;
    return isSliceBlocked(host, 0, host.length(), sortedHashes);
  }

  /** Fast URL host extraction + zero-allocation reverse-domain lookup. */
  public boolean isBlockedUrl(String url) {
    if (bgExec != null && !cacheLoadScheduled.get()) ensureLoaded();
    long span = findHostSpan(url);
    if (span < 0L) return false;
    return isSliceBlocked(url, (int) (span >>> 32), (int) span, sortedHashes);
  }

  /** Reverse-domain lookup against the built-in core ad/tracker list. */
  static boolean isBuiltinAdHost(String host) {
    if (host == null || host.isEmpty()) return false;
    return isSliceBlocked(host, 0, host.length(), BUILTIN_HASHES);
  }

  private static long[] buildBuiltinHashes() {
    long[] out = new long[BUILTIN_HOSTS.size()];
    int n = 0;
    for (String h : BUILTIN_HOSTS) {
      out[n++] = hashDomainSlice(h, 0, h.length());
    }
    return sortAndDedup(out, n, out.length);
  }

  /** 64-bit FNV-1a + SplitMix64 finalizer over ASCII-lowercased host slice (zero allocation). */
  static long hashDomainSlice(CharSequence s, int start, int end) {
    long h = 0xcbf29ce484222325L;
    for (int i = start; i < end; i++) {
      char c = s.charAt(i);
      if (c >= 'A' && c <= 'Z') c = (char) (c | 0x20);
      h ^= c;
      h *= 0x100000001b3L;
    }
    h ^= h >>> 30;
    h *= 0xbf58476d1ce4e5b9L;
    h ^= h >>> 27;
    h *= 0x94d049bb133111ebL;
    h ^= h >>> 31;
    return h;
  }

  private static int lastDotInSlice(CharSequence s, int fromInclusive, int startInclusive) {
    for (int i = fromInclusive; i >= startInclusive; i--) {
      if (s.charAt(i) == '.') return i;
    }
    return -1;
  }

  private static boolean isSliceBlocked(CharSequence raw, int start, int end, long[] table) {
    if (raw == null || table == null || table.length == 0) return false;
    int s = start;
    int e = end;
    while (s < e && (raw.charAt(s) <= ' ' || raw.charAt(s) == '.')) s++;
    while (e > s && (raw.charAt(e - 1) <= ' ' || raw.charAt(e - 1) == '.')) e--;
    if (s >= e) return false;

    int lastDot = lastDotInSlice(raw, e - 1, s);
    if (lastDot <= s) {
      return Arrays.binarySearch(table, hashDomainSlice(raw, s, e)) >= 0;
    }
    for (int dot = lastDotInSlice(raw, lastDot - 1, s); dot >= s; dot = lastDotInSlice(raw, dot - 1, s)) {
      if (Arrays.binarySearch(table, hashDomainSlice(raw, dot + 1, e)) >= 0) return true;
    }
    return Arrays.binarySearch(table, hashDomainSlice(raw, s, e)) >= 0;
  }

  private static long[] sortAndDedup(long[] buf, int count, int maxCap) {
    if (count <= 0) return new long[0];
    Arrays.sort(buf, 0, count);
    int w = 1;
    for (int r = 1; r < count; r++) {
      if (buf[r] != buf[w - 1]) {
        if (w >= maxCap) break;
        buf[w++] = buf[r];
      }
    }
    return (w == buf.length) ? buf : Arrays.copyOf(buf, w);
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

  /** Packed [start << 32 | end] host span in url without allocating a String, or -1L if invalid. */
  private static long findHostSpan(String url) {
    if (url == null) return -1L;
    int len = url.length();
    int scheme = url.indexOf("://");
    if (scheme < 0) return -1L;
    int start = scheme + 3;
    if (start >= len) return -1L;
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
    if (start >= end) return -1L;
    if (url.charAt(start) == '[') {
      int close = url.indexOf(']', start + 1);
      if (close > start && close < end) {
        return (((long) (start + 1)) << 32) | (close & 0xFFFFFFFFL);
      }
      return -1L;
    }
    int colon = url.indexOf(':', start);
    if (colon >= start && colon < end) end = colon;
    if (start >= end) return -1L;
    return (((long) start) << 32) | (end & 0xFFFFFFFFL);
  }

  /** Zero-regex, zero-URI hostname extractor from an HTTP(S) URL. */
  public static String extractHostFast(String url) {
    long span = findHostSpan(url);
    if (span < 0L) return "";
    return url.substring((int) (span >>> 32), (int) span);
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

  private long[] readCacheHashes(int estEntries) {
    int cap = Math.min(maxDomains + Math.min(16_384, maxDomains / 8), Math.max(BUILTIN_HASHES.length + 128, estEntries));
    long[] buf = new long[cap];
    System.arraycopy(BUILTIN_HASHES, 0, buf, 0, BUILTIN_HASHES.length);
    int count = BUILTIN_HASHES.length;
    try (BufferedReader br = new BufferedReader(
        new InputStreamReader(new FileInputStream(cacheFile), StandardCharsets.UTF_8), 32 * 1024)) {
      String line;
      while ((line = br.readLine()) != null) {
        if (destroyed) break;
        int s = 0;
        int e = line.length();
        while (s < e && (line.charAt(s) <= ' ' || line.charAt(s) == '.')) s++;
        while (e > s && (line.charAt(e - 1) <= ' ' || line.charAt(e - 1) == '.')) e--;
        if (s >= e || line.charAt(s) == '#') continue;
        if (count >= buf.length) {
          if (buf.length >= maxDomains) {
            buf = sortAndDedup(buf, count, maxDomains);
            count = buf.length;
            if (count >= maxDomains) break;
            buf = Arrays.copyOf(buf, Math.min(maxDomains, count + Math.max(1024, maxDomains / 10)));
          } else {
            buf = Arrays.copyOf(buf, Math.min(maxDomains, buf.length + Math.max(2048, buf.length / 2)));
          }
        }
        buf[count++] = hashDomainSlice(line, s, e);
      }
      return destroyed ? null : sortAndDedup(buf, count, maxDomains);
    } catch (Exception ignored) {
      return null;
    }
  }

  private void loadCacheFileOnly() {
    if (destroyed || cacheFile == null || !cacheFile.exists()) return;
    long len = cacheFile.length();
    if (len <= 0L || len > MAX_LIST_BYTES * 2L) return;
    int estEntries = (int) Math.min(maxDomains, Math.max(128L, len / 16L));
    long[] loaded = readCacheHashes(estEntries);
    if (!destroyed && loaded != null && loaded.length > BUILTIN_HASHES.length) {
      sortedHashes = loaded;
    }
  }

  private void loadCacheAndMaybeRefresh() {
    if (destroyed) return;
    long lastMod = 0L;
    long len = cacheFile.exists() ? cacheFile.length() : 0L;
    if (len > 1024L && len <= MAX_LIST_BYTES * 2L) {
      int estEntries = (int) Math.min(maxDomains, Math.max(1024L, len / 16L));
      long[] loaded = readCacheHashes(estEntries);
      if (!destroyed && loaded != null && loaded.length > BUILTIN_HASHES.length) {
        sortedHashes = loaded;
        lastMod = cacheFile.lastModified();
      }
    }
    if (!destroyed && (lastMod == 0L || (System.currentTimeMillis() - lastMod) > REFRESH_INTERVAL_MS)) {
      if (refreshing.compareAndSet(false, true)) {
        try {
          bgExec.schedule(this::refreshNow, DEFERRED_REFRESH_DELAY_SEC, TimeUnit.SECONDS);
        } catch (Exception ignored) {
          refreshing.set(false);
        }
      }
    }
  }

  private void refreshNow() {
    File tmp = new File(cacheFile.getParentFile(), "adblock-domains.txt.tmp");
    try {
      if (destroyed || Thread.currentThread().isInterrupted()) return;
      long[] buf = new long[Math.min(maxDomains, Math.max(BUILTIN_HASHES.length + 1024, 16_384))];
      System.arraycopy(BUILTIN_HASHES, 0, buf, 0, BUILTIN_HASHES.length);
      int count = BUILTIN_HASHES.length;
      Map<String, String> hdrs = new HashMap<>(4);
      hdrs.put("Accept", "text/plain");
      hdrs.put("Accept-Encoding", "gzip");
      try (BufferedWriter bw = new BufferedWriter(
          new OutputStreamWriter(new FileOutputStream(tmp), StandardCharsets.UTF_8), 32 * 1024)) {
        for (String h : BUILTIN_HOSTS) {
          bw.write(h);
          bw.newLine();
        }
        for (String src : SOURCES) {
          if (destroyed || Thread.currentThread().isInterrupted()) break;
          LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(src, hdrs, MAX_LIST_BYTES, 25_000, false);
          if (res.status >= 200 && res.status < 300 && res.body != null && res.body.length > 0) {
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(new ByteArrayInputStream(res.body), StandardCharsets.UTF_8), 32 * 1024)) {
              String line;
              while ((line = br.readLine()) != null) {
                if (destroyed || Thread.currentThread().isInterrupted()) break;
                int s = 0;
                int e = line.length();
                while (s < e && (line.charAt(s) <= ' ' || line.charAt(s) == '.')) s++;
                while (e > s && (line.charAt(e - 1) <= ' ' || line.charAt(e - 1) == '.')) e--;
                if (s >= e || line.charAt(s) == '#') continue;
                String norm = normalizeAsciiHost(line.substring(s, e));
                if (norm.isEmpty()) continue;
                if (count >= buf.length) {
                  if (buf.length >= maxDomains) {
                    buf = sortAndDedup(buf, count, maxDomains);
                    count = buf.length;
                    if (count >= maxDomains) break;
                  }
                  int nextCap = Math.min(maxDomains, Math.max(count + 1024, buf.length * 2));
                  if (nextCap <= count) break;
                  buf = Arrays.copyOf(buf, nextCap);
                }
                buf[count++] = hashDomainSlice(norm, 0, norm.length());
                bw.write(norm);
                bw.newLine();
              }
            }
          }
          if (count >= maxDomains) break;
        }
      }
      long[] compact = sortAndDedup(buf, count, maxDomains);
      if (destroyed || compact.length < MIN_VALID_DOMAINS) return;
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
      if (!destroyed) sortedHashes = compact;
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
