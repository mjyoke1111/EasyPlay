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
 * On launch (at most every 6 hours) it checks releases/latest, downloads the newer signed APK in
 * the background, verifies it carries the same signing certificate as the installed app and then
 * opens the system installer. Android never allows silent installs for sideloaded apps, so the
 * user only confirms the system "Update" prompt.
 */
final class AppUpdater {
  static final String RELEASES_API = "https://api.github.com/repos/mjyoke1111/EasyPlay/releases/latest";
  static final String RELEASES_PAGE = "https://github.com/mjyoke1111/EasyPlay/releases/latest";
  private static final String PREFS = "easyplay.updater";
  private static final long CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L;
  private static final long MAX_APK_BYTES = 300L * 1024L * 1024L;

  private final Activity activity;
  private final Handler main = new Handler(Looper.getMainLooper());
  private volatile boolean running;
  /** Last outcome, so the UI can show why a check did nothing instead of staying silent. */
  private volatile String lastLatest = "";
  private volatile String lastError = "";
  private volatile boolean lastAvailable;
  private volatile boolean checking;
  private volatile File readyApk;
  private volatile String readyVersion = "";
  private volatile boolean readySameSigner;

  AppUpdater(Activity activity) {
    this.activity = activity;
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
      o.put("releaseUrl", RELEASES_PAGE);
    } catch (Exception ignored) { /* JSONObject only throws on null keys */ }
    return o.toString();
  }

  /** Install an APK this updater already downloaded and verified, if any. */
  boolean installReady() {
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
    return activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
  }

  /** Background check honoring the 6-hour throttle. */
  void checkSoon(long delayMs) {
    main.postDelayed(() -> check(false), Math.max(0L, delayMs));
  }

  void check(boolean force) {
    if (running) return;
    SharedPreferences prefs = prefs();
    long now = System.currentTimeMillis();
    if (!force && now - prefs.getLong("lastCheck", 0L) < CHECK_INTERVAL_MS) return;
    running = true;
    checking = true;
    if (force) lastError = "";
    Thread t = new Thread(() -> {
      try {
        prefs.edit().putLong("lastCheck", now).apply();
        runCheck(prefs);
      } catch (Exception e) {
        lastError = describeFailure(e);
      } finally {
        checking = false;
        running = false;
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
    String current = installedVersion();
    JSONObject rel = new JSONObject(httpGetText(RELEASES_API));
    if (rel.optBoolean("draft") || rel.optBoolean("prerelease")) {
      lastError = "Latest release is still a draft";
      return;
    }
    String latest = stripV(rel.optString("tag_name", ""));
    lastLatest = latest;
    if (latest.isEmpty()) {
      lastError = "GitHub returned no release tag";
      return;
    }
    lastAvailable = compareVersions(latest, current) > 0;
    if (!lastAvailable) return;
    if (latest.equals(prefs.getString("skipVersion", ""))) {
      lastError = "Version " + latest + " is skipped";
      return;
    }
    String apkUrl = pickApkAsset(rel.optJSONArray("assets"));
    if (apkUrl == null) {
      lastError = "Release has no APK asset";
      return;
    }

    File dir = new File(activity.getCacheDir(), "downloads");
    if (!dir.isDirectory() && !dir.mkdirs()) {
      lastError = "Cannot write update cache";
      return;
    }
    File apk = new File(dir, "easyPLAY-" + latest + ".apk");
    if (!apk.isFile() || apk.length() == 0L) {
      File part = new File(dir, apk.getName() + ".part");
      download(apkUrl, part);
      if (!part.renameTo(apk)) {
        lastError = "Downloaded update could not be saved";
        return;
      }
    }
    ApkVerification v = verifyCandidateApk(apk);
    if (!v.expectedPackage) {
      lastError = "Downloaded APK does not match easyPLAY — reinstall from the release page";
      try { apk.delete(); } catch (Exception ignored) {}
      return;
    }
    if (!v.newerOrEqualVersionCode) {
      lastError = "Downloaded APK is not newer than the installed build";
      return;
    }
    final boolean sameSigner = v.sameSigner;
    readyApk = apk;
    readyVersion = latest;
    readySameSigner = sameSigner;
    lastError = "";
    main.post(() -> promptInstall(apk, latest, current, sameSigner, prefs));
  }

  private void promptInstall(File apk, String latest, String current, boolean sameSigner, SharedPreferences prefs) {
    if (activity.isFinishing()) return;
    AlertDialog.Builder b = new AlertDialog.Builder(activity)
        .setTitle("easyPLAY " + latest + " is ready")
        .setNegativeButton("Later", null)
        .setNeutralButton("Skip this version", (d, w) -> prefs.edit().putString("skipVersion", latest).apply());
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

  private String installedVersion() {
    try {
      PackageInfo pi = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
      return pi.versionName == null ? "0" : pi.versionName;
    } catch (PackageManager.NameNotFoundException e) {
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

  private static HttpURLConnection open(String url) throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
    c.setConnectTimeout(15000);
    c.setReadTimeout(30000);
    c.setInstanceFollowRedirects(true);
    c.setRequestProperty("User-Agent", "easyPLAY-Android-Updater");
    c.setRequestProperty("Accept", "application/vnd.github+json, application/octet-stream");
    return c;
  }

  private static String httpGetText(String url) throws IOException {
    HttpURLConnection c = open(url);
    try {
      if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
      try (InputStream in = c.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
        byte[] buf = new byte[8192];
        int r;
        while ((r = in.read(buf)) > 0) {
          bos.write(buf, 0, r);
          if (bos.size() > 4 * 1024 * 1024) throw new IOException("response too large");
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
      }
    } finally {
      c.disconnect();
    }
  }

  private static void download(String url, File dest) throws IOException {
    HttpURLConnection c = open(url);
    try {
      int code = c.getResponseCode();
      if (code != 200) throw new IOException("HTTP " + code);
      long total = 0L;
      try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(dest)) {
        byte[] buf = new byte[64 * 1024];
        int r;
        while ((r = in.read(buf)) > 0) {
          total += r;
          if (total > MAX_APK_BYTES) throw new IOException("APK too large");
          out.write(buf, 0, r);
        }
      }
    } finally {
      c.disconnect();
    }
  }
}
