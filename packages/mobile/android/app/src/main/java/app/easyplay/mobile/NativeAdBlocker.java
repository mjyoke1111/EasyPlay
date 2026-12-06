package app.easyplay.mobile;

import android.content.Context;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Full on-device HaGeZi Pro mini + pop-up-ads wildcard domain blocklist for standalone
 * Android / Android TV / Fire TV builds — matches @easyplay/server's 174k+ domain engine
 * with instant built-in fallback, disk caching, and O(1) parent-domain matching.
 */
public final class NativeAdBlocker {
  private static final String[] SOURCES = {
      "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.mini-onlydomains.txt",
      "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/popupads-onlydomains.txt"
  };
  private static final long REFRESH_INTERVAL_MS = 3L * 24L * 3600L * 1000L;
  private static final int MAX_LIST_BYTES = 8 * 1024 * 1024;
  private static final int MIN_VALID_DOMAINS = 10_000;

  private static final Set<String> BUILTIN_HOSTS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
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
  )));

  private final File cacheFile;
  private final ExecutorService bgExec;
  private final AtomicBoolean refreshing = new AtomicBoolean(false);
  private volatile Set<String> hosts = BUILTIN_HOSTS;

  public NativeAdBlocker(Context context) {
    this.cacheFile = new File(context.getFilesDir(), "adblock-domains.txt");
    this.bgExec = Executors.newSingleThreadExecutor(r -> {
      Thread t = new Thread(r, "EasyPlayAdBlock");
      t.setDaemon(true);
      return t;
    });
    bgExec.execute(this::loadCacheAndMaybeRefresh);
  }

  public int size() {
    return hosts.size();
  }

  public boolean isBlocked(String host) {
    if (host == null || host.isEmpty()) return false;
    String h = host.toLowerCase(Locale.US);
    Set<String> set = hosts;
    if (set.contains(h)) return true;
    int lastDot = h.lastIndexOf('.');
    if (lastDot <= 0) return false;
    for (int pos = h.indexOf('.'); pos != -1 && pos < lastDot; pos = h.indexOf('.', pos + 1)) {
      if (set.contains(h.substring(pos + 1))) return true;
    }
    return false;
  }

  public boolean triggerRefresh() {
    if (!refreshing.compareAndSet(false, true)) return false;
    try {
      bgExec.execute(this::refreshNow);
      return true;
    } catch (Exception ignored) {
      refreshing.set(false);
      return false;
    }
  }

  public void destroy() {
    try { bgExec.shutdownNow(); } catch (Exception ignored) {}
  }

  private void loadCacheAndMaybeRefresh() {
    long lastMod = 0L;
    if (cacheFile.exists() && cacheFile.length() > 1024L) {
      Set<String> loaded = new HashSet<>(BUILTIN_HOSTS);
      try (BufferedReader br = new BufferedReader(
          new InputStreamReader(new FileInputStream(cacheFile), StandardCharsets.UTF_8), 32 * 1024)) {
        String line;
        while ((line = br.readLine()) != null) {
          String trimmed = line.trim().toLowerCase(Locale.US);
          if (!trimmed.isEmpty() && trimmed.charAt(0) != '#') loaded.add(trimmed);
        }
        if (loaded.size() > BUILTIN_HOSTS.size()) {
          hosts = Collections.unmodifiableSet(loaded);
          lastMod = cacheFile.lastModified();
        }
      } catch (Exception ignored) {}
    }
    if (lastMod == 0L || (System.currentTimeMillis() - lastMod) > REFRESH_INTERVAL_MS) {
      if (refreshing.compareAndSet(false, true)) refreshNow();
    }
  }

  private void refreshNow() {
    try {
      Set<String> fresh = new HashSet<>(BUILTIN_HOSTS);
      Map<String, String> hdrs = new HashMap<>();
      hdrs.put("Accept", "text/plain");
      hdrs.put("Accept-Encoding", "gzip");
      for (String src : SOURCES) {
        LocalProxyServer.HttpResult res = LocalProxyServer.httpFetchBytes(src, hdrs, MAX_LIST_BYTES, 25_000, false);
        if (res.status >= 200 && res.status < 300 && res.body != null && res.body.length > 0) {
          parseDomains(new String(res.body, StandardCharsets.UTF_8), fresh);
        }
      }
      if (fresh.size() < MIN_VALID_DOMAINS) return;
      File tmp = new File(cacheFile.getParentFile(), "adblock-domains.txt.tmp");
      try (BufferedWriter bw = new BufferedWriter(
          new OutputStreamWriter(new FileOutputStream(tmp), StandardCharsets.UTF_8), 32 * 1024)) {
        for (String d : fresh) {
          bw.write(d);
          bw.newLine();
        }
      }
      if (tmp.exists()) {
        if (cacheFile.exists()) { //noinspection ResultOfMethodCallIgnored
          cacheFile.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        tmp.renameTo(cacheFile);
      }
      hosts = Collections.unmodifiableSet(fresh);
    } catch (Exception ignored) {
    } finally {
      refreshing.set(false);
    }
  }

  private static void parseDomains(String text, Set<String> into) {
    int len = text.length();
    int start = 0;
    while (start < len) {
      int end = text.indexOf('\n', start);
      if (end < 0) end = len;
      int s = start;
      int e = end;
      while (s < e && text.charAt(s) <= ' ') s++;
      while (e > s && text.charAt(e - 1) <= ' ') e--;
      if (s < e && text.charAt(s) != '#') {
        into.add(text.substring(s, e).toLowerCase(Locale.US));
      }
      start = end + 1;
    }
  }
}
