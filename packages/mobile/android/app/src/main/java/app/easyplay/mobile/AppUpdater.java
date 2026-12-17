package app.easyplay.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Automatic in-app updates from the official GitHub Releases of mjyoke1111/EasyPlay.
 *
 * On launch and resume (at most every 5 minutes) it checks releases/latest, downloads the newer
 * signed APK in the background, verifies it carries the same signing certificate as the installed
 * app and surfaces it for manual installation via the in-app banner or Settings. Android never
 * allows silent installs for sideloaded apps, so the user always confirms the system "Update" prompt.
 */
final class AppUpdater {
  interface Listener {
    void onStatusChanged(String statusJson);
  }

  static final String RELEASES_API = "https://api.github.com/repos/mjyoke1111/EasyPlay/releases/latest";
  static final String RELEASES_PAGE = "https://github.com/mjyoke1111/EasyPlay/releases/latest";
  private static final String PREFS = "easyplay.updater";
  static final long CHECK_INTERVAL_MS = 5L * 60L * 1000L;
  private static final long MAX_APK_BYTES = 300L * 1024L * 1024L;

  private final Activity activity;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final Object checkLock = new Object();
  private final Object restoreLock = new Object();
  private volatile boolean stateRestored;
  private volatile Listener listener;
  private volatile boolean running;
  /** Last outcome, so the UI can show why a check did nothing instead of staying silent. */
  private volatile String lastLatest = "";
  private volatile String lastError = "";
  private volatile boolean lastAvailable;
  private volatile boolean checking;
  private volatile int downloadPercent = -1;
  private volatile File readyApk;
  private volatile String readyVersion = "";
  private volatile boolean readySameSigner;

  AppUpdater(Activity activity) {
    this.activity = activity;
    if (activity != null) {
      Thread init = new Thread(() -> {
        ensureStateRestored();
        notifyStatus();
      }, "easyplay-updater-init");
      init.setDaemon(true);
      init.start();
    }
  }

  void setListener(Listener listener) {
    this.listener = listener;
  }

  static boolean shouldSuppressSkippedVersion(String candidateVersion, String skippedVersion) {
    String cand = stripV(candidateVersion);
    String skip = stripV(skippedVersion);
    if (cand.isEmpty() || skip.isEmpty()) return false;
    return compareVersions(cand, skip) <= 0;
  }

  private void notifyStatus() {
    Listener l = listener;
    if (l != null) {
      try {
        l.onStatusChanged(statusJson());
      } catch (Exception ignored) { /* listener callback errors must not break updater */ }
    }
  }

  private void ensureStateRestored() {
    if (stateRestored) return;
    synchronized (restoreLock) {
      if (stateRestored) return;
      try {
        restorePersistedState();
      } finally {
        stateRestored = true;
      }
    }
  }

  private void restorePersistedState() {
    try {
      SharedPreferences p = prefs();
      if (p == null) return;
      String savedLatest = stripV(p.getString("lastLatest", ""));
      String skipped = stripV(p.getString("skipVersion", ""));
      if (savedLatest.isEmpty()) {
        if (p.getBoolean("lastAvailable", false) || p.contains("lastUrl")) {
          p.edit().remove("lastAvailable").remove("lastUrl").apply();
        }
        return;
      }
      if (!skipped.isEmpty() && compareVersions(savedLatest, skipped) > 0) {
        p.edit().remove("skipVersion").apply();
        skipped = "";
      }
      if (compareVersions(savedLatest, installedVersion()) > 0
          && !shouldSuppressSkippedVersion(savedLatest, skipped)) {
        lastLatest = savedLatest;
        lastAvailable = true;
        File apk = cachedApkFile(savedLatest);
        if (apk != null && apk.isFile() && apk.length() > 0L) {
          ApkVerification v = verifyCandidateApk(apk);
          if (v.expectedPackage && v.newerOrEqualVersionCode) {
            readyApk = apk;
            readyVersion = savedLatest;
            readySameSigner = v.sameSigner;
            downloadPercent = 100;
          } else {
            try { apk.delete(); } catch (Exception ignored) {}
          }
        }
      } else {
        SharedPreferences.Editor ed = p.edit().remove("lastAvailable").remove("lastUrl");
        if (compareVersions(savedLatest, installedVersion()) <= 0) {
          ed.remove("lastLatest").remove("lastEtag");
        }
        ed.apply();
        lastLatest = "";
        lastAvailable = false;
        cleanupCachedApks(null);
      }
    } catch (Exception ignored) {}
  }

  private File cachedApkFile(String version) {
    if (activity == null || version == null || version.isEmpty()) return null;
    File cacheDir = activity.getCacheDir();
    if (cacheDir == null) return null;
    return new File(cacheDir, "downloads/easyPLAY-" + version + ".apk");
  }

  private void cleanupCachedApks(String keepName) {
    if (activity == null) return;
    try {
      File cacheDir = activity.getCacheDir();
      if (cacheDir == null) return;
      File dir = new File(cacheDir, "downloads");
      File[] files = dir.listFiles();
      if (files == null) return;
      for (File f : files) {
        if (f == null || !f.isFile()) continue;
        String name = f.getName();
        if (keepName != null && keepName.equals(name)) continue;
        if (name.startsWith("easyPLAY-") && (name.endsWith(".apk") || name.endsWith(".apk.part"))) {
          try { f.delete(); } catch (Exception ignored) {}
        }
      }
    } catch (Exception ignored) {}
  }

  /** JSON status for the in-app Settings → Updates screen. */
  String statusJson() {
    JSONObject o = new JSONObject();
    try {
      o.put("current", installedVersion());
      o.put("latest", lastLatest);
      o.put("available", lastAvailable);
      o.put("checking", checking);
      o.put("error", lastError);
      o.put("downloaded", readyApk != null && readyApk.isFile());
      o.put("downloadedVersion", readyVersion);
      o.put("sameSigner", readySameSigner);
      int pct = downloadPercent;
      if (pct >= 0) o.put("downloadPercent", pct);
      o.put("releaseUrl", RELEASES_PAGE);
    } catch (Exception ignored) { /* JSONObject only throws on null keys */ }
    return o.toString();
  }

  /** Install an APK this updater already downloaded and verified, if any. */
  boolean installReady() {
    if (activity == null) return false;
    File apk = readyApk;
    String version = readyVersion;
    if (apk == null || !apk.isFile() || apk.length() == 0L) {
      lastError = "No downloaded update yet — run Check for updates first";
      return false;
    }
    main.post(() -> promptInstall(apk, version.isEmpty() ? lastLatest : version, installedVersion(), readySameSigner, prefs()));
    return true;
  }

  private SharedPreferences prefs() {
    return activity == null ? null : activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
  }

  /** Background check honoring the 5-minute throttle. */
  void checkSoon(long delayMs) {
    checkSoon(delayMs, false);
  }

  /** Schedule an update check after {@code delayMs}, optionally bypassing the throttle. */
  void checkSoon(long delayMs, boolean force) {
    main.postDelayed(() -> {
      if (activity != null && !activity.isFinishing() && !activity.isDestroyed()) {
        check(force);
      }
    }, Math.max(0L, delayMs));
  }

  static boolean shouldSkipCheck(long lastCheckAtMs, long nowMs, boolean force) {
    return !force && lastCheckAtMs > 0L && nowMs >= lastCheckAtMs && (nowMs - lastCheckAtMs) < CHECK_INTERVAL_MS;
  }

  void check(boolean force) {
    if (activity == null) return;
    SharedPreferences prefs = prefs();
    if (prefs == null) return;
    long now = System.currentTimeMillis();
    synchronized (checkLock) {
      if (running) return;
      if (shouldSkipCheck(prefs.getLong("lastCheck", 0L), now, force)) return;
      running = true;
      checking = true;
      if (force) lastError = "";
    }
    notifyStatus();
    Thread t = new Thread(() -> {
      try {
        runCheck(prefs);
      } catch (Exception e) {
        lastError = describeFailure(e);
        if (readyApk == null || !readyApk.isFile()) {
          downloadPercent = -1;
        }
      } finally {
        checking = false;
        running = false;
        notifyStatus();
      }
    }, "easyplay-updater");
    t.setDaemon(true);
    t.start();
  }

  /** Turn a raw exception into something the Settings screen can show. */
  static String describeFailure(Exception e) {
    String raw = e == null ? null : e.getMessage();
    String msg = raw == null ? "" : raw.trim();
    if (msg.equals("null")) msg = "";
    if (msg.contains("403")) return "GitHub rate limit — tap Check for updates again in a minute";
    if (msg.contains("404")) return "Release not found on GitHub";
    if (e instanceof java.net.SocketTimeoutException) return "Update check timed out — check your connection";
    if (e instanceof java.net.UnknownHostException || msg.contains("Unable to resolve host")) return "No internet connection";
    return msg.isEmpty() ? "Update check failed" : "Update check failed: " + msg;
  }

  private void runCheck(SharedPreferences prefs) throws Exception {
    ensureStateRestored();
    String current = installedVersion();
    String savedEtag = prefs.getString("lastEtag", "");
    String skipped = stripV(prefs.getString("skipVersion", ""));
    ReleaseResponse resp = null;
    Exception apiFailure = null;
    try {
      resp = httpGetRelease(RELEASES_API, savedEtag);
    } catch (Exception e) {
      apiFailure = e;
    }

    if (resp != null && resp.code == HttpURLConnection.HTTP_NOT_MODIFIED) {
      SharedPreferences.Editor notModEd = prefs.edit().putLong("lastCheck", System.currentTimeMillis());
      if (resp.etag != null && !resp.etag.isEmpty()) {
        notModEd.putString("lastEtag", resp.etag);
      }
      lastError = "";
      String knownLatest = lastLatest;
      if (knownLatest.isEmpty()) {
        knownLatest = stripV(prefs.getString("lastLatest", ""));
      }
      if (!skipped.isEmpty() && compareVersions(knownLatest, skipped) > 0) {
        notModEd.remove("skipVersion");
        skipped = "";
      }
      boolean validUpdate = !knownLatest.isEmpty()
          && compareVersions(knownLatest, current) > 0
          && !shouldSuppressSkippedVersion(knownLatest, skipped);
      lastLatest = validUpdate ? knownLatest : "";
      lastAvailable = validUpdate;
      if (!validUpdate) {
        notModEd.remove("lastAvailable").remove("lastUrl");
      }
      notModEd.apply();
      if (lastAvailable && !lastLatest.isEmpty()) {
        File apk = cachedApkFile(lastLatest);
        if (apk != null && apk.isFile() && apk.length() > 0L) {
          ApkVerification v = verifyCandidateApk(apk);
          if (v.expectedPackage && v.newerOrEqualVersionCode) {
            readyApk = apk;
            readyVersion = lastLatest;
            readySameSigner = v.sameSigner;
            downloadPercent = 100;
            notifyStatus();
            return;
          }
          readyApk = null;
          readyVersion = "";
          readySameSigner = false;
          downloadPercent = -1;
          try { apk.delete(); } catch (Exception ignored) {}
          if (!v.newerOrEqualVersionCode) {
            lastError = v.expectedPackage
                ? "Downloaded APK is not newer than the installed build"
                : "Downloaded APK does not match easyPLAY";
            notifyStatus();
            return;
          }
        } else {
          readyApk = null;
          readyVersion = "";
          readySameSigner = false;
          downloadPercent = -1;
        }
        notifyStatus();
        String savedUrl = prefs.getString("lastUrl", "");
        if (savedUrl == null || !savedUrl.startsWith("https://")) {
          savedUrl = "https://github.com/mjyoke1111/EasyPlay/releases/download/v" + lastLatest + "/EasyPlay.apk";
        }
        downloadAndVerify(lastLatest, savedUrl);
        return;
      }
      readyApk = null;
      readyVersion = "";
      readySameSigner = false;
      downloadPercent = -1;
      notifyStatus();
      return;
    }

    String latest = "";
    String apkUrl = null;
    String newEtag = null;
    boolean apiParsed = false;
    if (resp != null && resp.code == HttpURLConnection.HTTP_OK) {
      try {
        JSONObject rel = new JSONObject(resp.body);
        if (rel.optBoolean("draft") || rel.optBoolean("prerelease")) {
          prefs.edit().putLong("lastCheck", System.currentTimeMillis()).apply();
          lastError = "Latest release is still a draft";
          return;
        }
        latest = stripV(rel.optString("tag_name", ""));
        if (latest.isEmpty()) {
          prefs.edit().putLong("lastCheck", System.currentTimeMillis()).apply();
          lastError = "GitHub returned no release tag";
          return;
        }
        apkUrl = pickApkAsset(rel.optJSONArray("assets"));
        newEtag = resp.etag;
        apiParsed = true;
      } catch (Exception e) {
        apiFailure = e;
      }
    } else if (apiFailure == null) {
      apiFailure = new IOException("HTTP " + (resp != null ? resp.code : 0));
    }

    if (!apiParsed) {
      String redirectTag = null;
      try {
        redirectTag = fetchLatestViaRedirect();
      } catch (Exception ignored) { /* preserve primary API failure if redirect fallback fails too */ }
      if (redirectTag == null || redirectTag.isEmpty()) {
        throw apiFailure;
      }
      latest = redirectTag;
      apkUrl = "https://github.com/mjyoke1111/EasyPlay/releases/download/v" + latest + "/EasyPlay.apk";
    }

    boolean skippedVersion = shouldSuppressSkippedVersion(latest, skipped);
    boolean available = compareVersions(latest, current) > 0 && !skippedVersion;
    lastLatest = skippedVersion ? "" : latest;
    lastAvailable = available;
    lastError = "";
    if (!latest.equals(readyVersion) || !available) {
      readyApk = null;
      readyVersion = "";
      readySameSigner = false;
      downloadPercent = -1;
    }

    SharedPreferences.Editor ed = prefs.edit()
        .putLong("lastCheck", System.currentTimeMillis())
        .putString("lastLatest", latest)
        .putBoolean("lastAvailable", available);
    if (!skipped.isEmpty() && compareVersions(latest, skipped) > 0) {
      ed.remove("skipVersion");
    }
    if (newEtag != null && !newEtag.isEmpty()) {
      ed.putString("lastEtag", newEtag);
    }
    if (available && apkUrl != null && apkUrl.startsWith("https://")) {
      ed.putString("lastUrl", apkUrl);
    } else if (!available) {
      ed.remove("lastUrl");
    }
    ed.apply();

    if (!available) {
      readyApk = null;
      readyVersion = "";
      readySameSigner = false;
      downloadPercent = -1;
      cleanupCachedApks(null);
      notifyStatus();
      return;
    }

    // Emit status before downloading so the Home banner appears without waiting for the APK.
    notifyStatus();
    downloadAndVerify(latest, apkUrl);
  }

  private void downloadAndVerify(String latest, String apkUrl)
      throws IOException {
    if (apkUrl == null || !apkUrl.startsWith("https://")) {
      lastError = "Release has no APK asset";
      return;
    }
    File cacheDir = activity.getCacheDir();
    File dir = cacheDir == null ? null : new File(cacheDir, "downloads");
    if (dir == null || (!dir.isDirectory() && !dir.mkdirs())) {
      lastError = "Cannot write update cache";
      return;
    }
    File apk = new File(dir, "easyPLAY-" + latest + ".apk");
    if (!apk.isFile() || apk.length() == 0L) {
      cleanupCachedApks(apk.getName());
      File part = new File(dir, apk.getName() + ".part");
      download(apkUrl, part);
      if (apk.exists()) {
        try { apk.delete(); } catch (Exception ignored) {}
      }
      if (!part.renameTo(apk)) {
        try { part.delete(); } catch (Exception ignored) {}
        downloadPercent = -1;
        lastError = "Downloaded update could not be saved";
        notifyStatus();
        return;
      }
    }
    ApkVerification v = verifyCandidateApk(apk);
    if (!v.expectedPackage) {
      readyApk = null;
      readyVersion = "";
      readySameSigner = false;
      downloadPercent = -1;
      lastError = "Downloaded APK does not match easyPLAY — reinstall from the release page";
      try { apk.delete(); } catch (Exception ignored) {}
      notifyStatus();
      return;
    }
    if (!v.newerOrEqualVersionCode) {
      readyApk = null;
      readyVersion = "";
      readySameSigner = false;
      downloadPercent = -1;
      lastError = "Downloaded APK is not newer than the installed build";
      try { apk.delete(); } catch (Exception ignored) {}
      notifyStatus();
      return;
    }
    final boolean sameSigner = v.sameSigner;
    readyApk = apk;
    readyVersion = latest;
    readySameSigner = sameSigner;
    downloadPercent = 100;
    lastError = "";
    notifyStatus();
  }

  private void promptInstall(File apk, String latest, String current, boolean sameSigner, SharedPreferences prefs) {
    if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
    AlertDialog.Builder b = new AlertDialog.Builder(activity)
        .setTitle("easyPLAY " + latest + " is ready")
        .setNegativeButton("Later", null)
        .setNeutralButton("Skip this version", (d, w) -> {
          if (prefs != null) {
            prefs.edit().putString("skipVersion", latest).remove("lastAvailable").remove("lastUrl").apply();
          }
          lastAvailable = false;
          lastLatest = "";
          readyApk = null;
          readyVersion = "";
          readySameSigner = false;
          downloadPercent = -1;
          Thread cleaner = new Thread(() -> cleanupCachedApks(null), "easyplay-updater-clean");
          cleaner.setDaemon(true);
          cleaner.start();
          notifyStatus();
        });
    if (sameSigner) {
      b.setMessage("A new version has been downloaded (you have " + current + "). Install it now?")
          .setPositiveButton("Update now", (d, w) -> installApk(apk));
    } else {
      b.setMessage("easyPLAY " + latest + " is available. Your current build (" + current + ") was signed with an "
              + "older key, so Android needs a one-time reinstall: uninstall easyPLAY, then install the new APK. "
              + "After that, updates install automatically.")
          .setPositiveButton("Open download", (d, w) -> openUrl(RELEASES_PAGE));
    }
    try { b.show(); } catch (Exception ignored) { /* activity gone */ }
  }

  private void installApk(File apk) {
    try {
      if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
        Intent perm = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()));
        activity.startActivity(perm);
        return;
      }
      Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", apk);
      Intent i = new Intent(Intent.ACTION_VIEW);
      i.setDataAndType(uri, "application/vnd.android.package-archive");
      i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
      activity.startActivity(i);
    } catch (Exception e) {
      openUrl(RELEASES_PAGE);
    }
  }

  private void openUrl(String url) {
    try {
      activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    } catch (Exception ignored) { /* no browser */ }
  }

  @SuppressWarnings("deprecation")
  private String installedVersion() {
    if (activity == null) return "0";
    try {
      PackageManager pm = activity.getPackageManager();
      if (pm == null) return "0";
      PackageInfo pi = Build.VERSION.SDK_INT >= 33
          ? pm.getPackageInfo(activity.getPackageName(), PackageManager.PackageInfoFlags.of(0L))
          : pm.getPackageInfo(activity.getPackageName(), 0);
      return pi == null || pi.versionName == null ? "0" : pi.versionName;
    } catch (Exception e) {
      return "0";
    }
  }

  private static final class ApkVerification {
    final boolean expectedPackage;
    final boolean newerOrEqualVersionCode;
    final boolean sameSigner;
    ApkVerification(boolean expectedPackage, boolean newerOrEqualVersionCode, boolean sameSigner) {
      this.expectedPackage = expectedPackage;
      this.newerOrEqualVersionCode = newerOrEqualVersionCode;
      this.sameSigner = sameSigner;
    }
  }

  @SuppressWarnings("deprecation")
  private ApkVerification verifyCandidateApk(File apk) {
    try {
      PackageManager pm = activity.getPackageManager();
      String pkgName = activity.getPackageName();
      int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
      PackageInfo installed = pm.getPackageInfo(pkgName, flags);
      PackageInfo candidate = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
      if (candidate == null) return new ApkVerification(false, false, false);
      boolean expectedPkg = pkgName.equals(candidate.packageName);
      boolean newerOrEqual = false;
      if (installed != null) {
        long iv = Build.VERSION.SDK_INT >= 28 ? installed.getLongVersionCode() : installed.versionCode;
        long cv = Build.VERSION.SDK_INT >= 28 ? candidate.getLongVersionCode() : candidate.versionCode;
        newerOrEqual = cv >= iv && cv > 0;
      }
      boolean sameSigner = false;
      if (installed != null) {
        byte[][] instDigests;
        byte[][] candDigests;
        if (Build.VERSION.SDK_INT >= 28) {
          if (installed.signingInfo != null && candidate.signingInfo != null) {
            instDigests = digests(installed.signingInfo.getApkContentsSigners());
            candDigests = digests(candidate.signingInfo.getApkContentsSigners());
          } else {
            instDigests = new byte[0][];
            candDigests = new byte[0][];
          }
        } else {
          instDigests = digests(installed.signatures);
          candDigests = digests(candidate.signatures);
        }
        if (instDigests.length > 0 && instDigests.length == candDigests.length) {
          sameSigner = true;
          for (int i = 0; i < instDigests.length; i++) {
            if (!Arrays.equals(instDigests[i], candDigests[i])) {
              sameSigner = false;
              break;
            }
          }
        }
      }
      return new ApkVerification(expectedPkg, newerOrEqual, sameSigner);
    } catch (Exception e) {
      return new ApkVerification(false, false, false);
    }
  }

  private static byte[][] digests(Signature[] sigs) throws Exception {
    if (sigs == null) return new byte[0][];
    MessageDigest md = MessageDigest.getInstance("SHA-256");
    byte[][] out = new byte[sigs.length][];
    for (int i = 0; i < sigs.length; i++) out[i] = md.digest(sigs[i].toByteArray());
    Arrays.sort(out, AppUpdater::compareBytes);
    return out;
  }

  private static int compareBytes(byte[] a, byte[] b) {
    int n = Math.min(a.length, b.length);
    for (int i = 0; i < n; i++) {
      int d = (a[i] & 0xFF) - (b[i] & 0xFF);
      if (d != 0) return d;
    }
    return a.length - b.length;
  }

  /** Prefer the signed "EasyPlay.apk"; fall back to any non-debug APK, then any APK. */
  static String pickApkAsset(JSONArray assets) {
    if (assets == null) return null;
    String fallback = null;
    String debug = null;
    for (int i = 0; i < assets.length(); i++) {
      JSONObject a = assets.optJSONObject(i);
      if (a == null) continue;
      String name = a.optString("name", "").toLowerCase(Locale.US);
      String url = a.optString("browser_download_url", "");
      if (!name.endsWith(".apk") || !url.startsWith("https://")) continue;
      if (name.equals("easyplay.apk")) return url;
      if (name.contains("debug")) { if (debug == null) debug = url; }
      else if (fallback == null) fallback = url;
    }
    return fallback != null ? fallback : debug;
  }

  /** Extract a version tag from a GitHub releases/tag/&lt;tag&gt; redirect URL. */
  static String extractTagFromReleaseUrl(String url) {
    if (url == null) return "";
    String s = url.trim();
    if (s.isEmpty()) return "";
    if (!s.startsWith("https://") && !s.startsWith("/")) return "";
    int hash = s.indexOf('#');
    if (hash >= 0) s = s.substring(0, hash);
    int query = s.indexOf('?');
    if (query >= 0) s = s.substring(0, query);
    while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
    final String marker = "/releases/tag/";
    int idx = s.indexOf(marker);
    if (idx < 0) return "";
    String rawTag = s.substring(idx + marker.length());
    if (rawTag.isEmpty() || rawTag.indexOf('/') >= 0) return "";
    String tag = stripV(rawTag);
    if (tag.isEmpty() || tag.contains("..") || !Character.isDigit(tag.charAt(0))) return "";
    for (int i = 0; i < tag.length(); i++) {
      char ch = tag.charAt(i);
      boolean ok = (ch >= '0' && ch <= '9')
          || (ch >= 'a' && ch <= 'z')
          || (ch >= 'A' && ch <= 'Z')
          || ch == '.' || ch == '-' || ch == '_' || ch == '+';
      if (!ok) return "";
    }
    return tag;
  }

  static String stripV(String tag) {
    String t = tag == null ? "" : tag.trim();
    return t.startsWith("v") || t.startsWith("V") ? t.substring(1) : t;
  }

  /** Numeric semver-ish compare: "3.4.10" > "3.4.9"; pre-release suffixes are ignored. */
  static int compareVersions(String a, String b) {
    String[] pa = stripV(a).split("[-+]")[0].split("\\.");
    String[] pb = stripV(b).split("[-+]")[0].split("\\.");
    int n = Math.max(pa.length, pb.length);
    for (int i = 0; i < n; i++) {
      int x = i < pa.length ? parseIntSafe(pa[i]) : 0;
      int y = i < pb.length ? parseIntSafe(pb[i]) : 0;
      if (x != y) return x < y ? -1 : 1;
    }
    return 0;
  }

  private static int parseIntSafe(String s) {
    try { return Integer.parseInt(s.replaceAll("[^0-9]", "")); } catch (NumberFormatException e) { return 0; }
  }

  private static final class ReleaseResponse {
    final int code;
    final String body;
    final String etag;
    ReleaseResponse(int code, String body, String etag) {
      this.code = code;
      this.body = body;
      this.etag = etag;
    }
  }

  private static HttpURLConnection open(String url) throws IOException {
    if (url == null || !url.startsWith("https://")) throw new IOException("Untrusted update URL");
    URL parsed;
    try {
      parsed = new URI(url).toURL();
    } catch (URISyntaxException | IllegalArgumentException e) {
      throw new IOException("Invalid update URL", e);
    }
    HttpURLConnection c = (HttpURLConnection) parsed.openConnection();
    c.setConnectTimeout(15000);
    c.setReadTimeout(30000);
    c.setInstanceFollowRedirects(true);
    c.setRequestProperty("User-Agent", "easyPLAY-Android-Updater");
    c.setRequestProperty("Accept", "application/vnd.github+json, application/octet-stream");
    return c;
  }

  private static ReleaseResponse httpGetRelease(String url, String etag) throws IOException {
    HttpURLConnection c = open(url);
    if (etag != null && !etag.isEmpty()) {
      c.setRequestProperty("If-None-Match", etag);
    }
    try {
      int code = c.getResponseCode();
      String newEtag = c.getHeaderField("ETag");
      if (code == HttpURLConnection.HTTP_NOT_MODIFIED) {
        return new ReleaseResponse(code, "", newEtag != null ? newEtag : etag);
      }
      if (code != HttpURLConnection.HTTP_OK) {
        return new ReleaseResponse(code, "", null);
      }
      try (InputStream in = c.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
        byte[] buf = new byte[8192];
        int r;
        while ((r = in.read(buf)) > 0) {
          bos.write(buf, 0, r);
          if (bos.size() > 4 * 1024 * 1024) throw new IOException("response too large");
        }
        return new ReleaseResponse(code, new String(bos.toByteArray(), StandardCharsets.UTF_8), newEtag);
      }
    } finally {
      c.disconnect();
    }
  }

  private static String fetchLatestViaRedirect() throws IOException {
    HttpURLConnection c = open(RELEASES_PAGE);
    c.setInstanceFollowRedirects(false);
    c.setRequestProperty("Accept", "text/html,application/xhtml+xml");
    try {
      int code = c.getResponseCode();
      if (code >= 300 && code < 400) {
        String loc = c.getHeaderField("Location");
        String tag = extractTagFromReleaseUrl(loc);
        if (!tag.isEmpty()) return tag;
        throw new IOException("GitHub redirect had no release tag");
      }
      throw new IOException("HTTP " + code);
    } finally {
      c.disconnect();
    }
  }

  private void download(String url, File dest) throws IOException {
    if (url == null || !url.startsWith("https://")) {
      downloadPercent = -1;
      notifyStatus();
      throw new IOException("Untrusted update URL");
    }
    HttpURLConnection c = open(url);
    boolean ok = false;
    try {
      int code = c.getResponseCode();
      if (code != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + code);
      URL finalUrl = c.getURL();
      if (finalUrl == null || !"https".equalsIgnoreCase(finalUrl.getProtocol())) {
        throw new IOException("Untrusted update redirect");
      }
      long expectedBytes = Build.VERSION.SDK_INT >= 24 ? c.getContentLengthLong() : c.getContentLength();
      downloadPercent = 0;
      notifyStatus();
      int lastReportedPct = 0;
      long total = 0L;
      try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(dest)) {
        byte[] buf = new byte[64 * 1024];
        int r;
        while ((r = in.read(buf)) > 0) {
          total += r;
          if (total > MAX_APK_BYTES) throw new IOException("APK too large");
          out.write(buf, 0, r);
          if (expectedBytes > 0L) {
            int pct = (int) Math.min(99L, (total * 100L) / expectedBytes);
            if (pct >= lastReportedPct + 10) {
              lastReportedPct = pct;
              downloadPercent = pct;
              notifyStatus();
            }
          }
        }
      }
      downloadPercent = 100;
      notifyStatus();
      ok = true;
    } finally {
      c.disconnect();
      if (!ok) {
        downloadPercent = -1;
        try { dest.delete(); } catch (Exception ignored) {}
        notifyStatus();
      }
    }
  }
}
