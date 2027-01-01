package app.easyplay.mobile;

import android.content.Context;
import android.net.wifi.WifiManager;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Pure-Java on-device offline media downloader for standalone Android / Android TV / Fire TV.
 * Supports direct MP4/MKV/WebM files (with resume/Range) and HLS VOD (.m3u8, variant pick,
 * AES-128 decryption, PNG-TS unpack, concurrent segment batches), persisted across launches
 * and served offline with Range support via LocalProxyServer.
 */
public final class NativeDownloader {
  private static final String DEFAULT_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  private static final Pattern HLS_URI_RE = Pattern.compile("URI=\"([^\"]+)\"");
  private static final Pattern HLS_BYTERANGE_RE = Pattern.compile("BYTERANGE=\"(\\d+)(?:@(\\d+))?\"");
  private static final Pattern HLS_IV_RE = Pattern.compile("IV=0x([0-9a-fA-F]+)");
  private static final Pattern HLS_METHOD_RE = Pattern.compile("METHOD=([^,\\s]+)");
  private static final Pattern HLS_BW_RE = Pattern.compile("(?<![A-Z0-9-])BANDWIDTH=(\\d+)");
  private static final Pattern HLS_RES_RE = Pattern.compile("RESOLUTION=\\d+x(\\d+)");
  private static final Pattern HLS_CODECS_RE = Pattern.compile("CODECS=\"([^\"]+)\"");
  private static final Pattern HLS_AUDIO_ATTR_RE = Pattern.compile("AUDIO=\"([^\"]+)\"");
  private static final Pattern HLS_MEDIA_GROUP_RE = Pattern.compile("GROUP-ID=\"([^\"]+)\"");
  private static final Pattern HLS_TAG_BYTERANGE_RE = Pattern.compile("^#EXT-X-BYTERANGE:(\\d+)(?:@(\\d+))?");
  private static final long HLS_SAVE_THROTTLE_MS = 2_500L;
  private static final int MAX_JOBS = 200;
  private static final int MAX_HLS_SEGMENTS = 20_000;
  private static final int MAX_HLS_KEYS = 64;
  private static final int MAX_REDIRECTS = 5;
  private static final int DEFAULT_MAX_SEG_BYTES = 12 * 1024 * 1024;
  private static final int LOW_RAM_MAX_SEG_BYTES = 8 * 1024 * 1024;

  private static final class Job {
    String id;
    String title;
    String url;
    String type;
    volatile String state; // queued | running | paused | done | error
    volatile double progress;
    volatile long receivedBytes;
    volatile long totalBytes;
    volatile int completedSegs;
    volatile String filePath;
    volatile String error;
    long createdAt;
    int connections;
    Map<String, String> headers = new HashMap<>();
    final AtomicBoolean paused = new AtomicBoolean(false);
    final AtomicBoolean cancelled = new AtomicBoolean(false);
    final AtomicBoolean deleted = new AtomicBoolean(false);
    final AtomicBoolean activeWorker = new AtomicBoolean(false);
    final AtomicBoolean pendingRestart = new AtomicBoolean(false);
    volatile Thread workerThread;
    final Set<HttpURLConnection> activeConns = Collections.synchronizedSet(new HashSet<>());
    final Object fileLock = new Object();
    volatile boolean deleteFilesOnCancel;

    JSONObject toJson() {
      return toJson(false);
    }

    JSONObject toJson(boolean includeInternal) {
      try {
        JSONObject o = new JSONObject()
            .put("id", id)
            .put("title", title)
            .put("url", url)
            .put("type", type)
            .put("state", state)
            .put("progress", progress)
            .put("receivedBytes", receivedBytes)
            .put("totalBytes", totalBytes)
            .put("createdAt", createdAt);
        if (filePath != null && !filePath.isEmpty()) o.put("filePath", filePath);
        if (error != null && !error.isEmpty()) o.put("error", error);
        if (includeInternal) {
          o.put("connections", connections);
          o.put("completedSegs", completedSegs);
          if (headers != null && !headers.isEmpty()) {
            JSONObject hObj = new JSONObject();
            for (Map.Entry<String, String> e : headers.entrySet()) {
              if (e.getKey() != null && e.getValue() != null) hObj.put(e.getKey(), e.getValue());
            }
            o.put("headers", hObj);
          }
        }
        return o;
      } catch (Exception e) {
        return new JSONObject();
      }
    }
  }

  static final class HlsSegment {
    final String url;
    final String keyUrl;
    final byte[] iv;
    final int seq;
    final boolean isInit;
    final String byteRange;

    HlsSegment(String url, String keyUrl, byte[] iv, int seq) {
      this(url, keyUrl, iv, seq, false, null);
    }

    HlsSegment(String url, String keyUrl, byte[] iv, int seq, boolean isInit, String byteRange) {
      this.url = url;
      this.keyUrl = keyUrl;
      this.iv = iv;
      this.seq = seq;
      this.isInit = isInit;
      this.byteRange = byteRange;
    }
  }

  static final class ParsedHlsPlaylist {
    final List<HlsSegment> segments;
    final boolean isFmp4;

    ParsedHlsPlaylist(List<HlsSegment> segments, boolean isFmp4) {
      this.segments = segments;
      this.isFmp4 = isFmp4;
    }
  }

  private final Context appContext;
  private WifiManager.WifiLock dlWifiLock;
  private volatile Runnable onActiveStateChanged;
  private final File dlDir;
  private final File indexFile;
  private final boolean lowRamDevice;
  private final int maxSegBytes;
  private final Object loadLock = new Object();
  private final Object saveLock = new Object();
  private volatile boolean jobsLoaded;
  private final AtomicInteger idSeq = new AtomicInteger(1);
  private final AtomicBoolean destroyed = new AtomicBoolean(false);
  private final Map<String, Job> jobs = Collections.synchronizedMap(new LinkedHashMap<>());
  private final ExecutorService queueExec = Executors.newFixedThreadPool(2, r -> {
    Thread t = new Thread(r, "EasyPlayDlQueue");
    t.setDaemon(true);
    return t;
  });
  private final ExecutorService segPool = Executors.newFixedThreadPool(4, r -> {
    Thread t = new Thread(r, "EasyPlayDlSeg");
    t.setDaemon(true);
    return t;
  });

  public NativeDownloader(Context context) {
    this.appContext = context != null ? context.getApplicationContext() : null;
    File base = context.getExternalFilesDir("EasyPlayDownloads");
    if (base == null) base = new File(context.getFilesDir(), "EasyPlayDownloads");
    this.dlDir = base;
    this.indexFile = new File(dlDir, "jobs.json");
    this.lowRamDevice = detectLowRam(context);
    this.maxSegBytes = lowRamDevice ? LOW_RAM_MAX_SEG_BYTES : DEFAULT_MAX_SEG_BYTES;
    try {
      queueExec.execute(this::ensureJobsLoaded);
    } catch (Exception ignored) {
      // Falls back to lazy ensureJobsLoaded() on first access
    }
  }

  public boolean hasActiveDownloads() {
    if (destroyed.get()) return false;
    synchronized (jobs) {
      for (Job j : jobs.values()) {
        if (j != null && ("running".equals(j.state) || "queued".equals(j.state))) {
          return true;
        }
      }
    }
    return false;
  }

  void setOnActiveStateChangedListener(Runnable listener) {
    this.onActiveStateChanged = listener;
  }

  private synchronized void syncWifiLock(boolean active) {
    if (appContext == null) return;
    try {
      if (active) {
        if (dlWifiLock == null) {
          WifiManager wm = (WifiManager) appContext.getSystemService(Context.WIFI_SERVICE);
          if (wm != null) {
            @SuppressWarnings("deprecation")
            int mode = WifiManager.WIFI_MODE_FULL_HIGH_PERF;
            dlWifiLock = wm.createWifiLock(mode, "EasyPlay:Downloader");
            dlWifiLock.setReferenceCounted(false);
          }
        }
        if (dlWifiLock != null && !dlWifiLock.isHeld()) dlWifiLock.acquire();
      } else if (dlWifiLock != null && dlWifiLock.isHeld()) {
        dlWifiLock.release();
      }
    } catch (Throwable ignored) {}
  }

  private void syncActiveState() {
    boolean active = !destroyed.get() && hasActiveDownloads();
    syncWifiLock(active);
    Runnable cb = onActiveStateChanged;
    if (cb != null) {
      try { cb.run(); } catch (Throwable ignored) {}
    }
  }

  private static void abortActiveIo(Job j) {
    if (j == null) return;
    Thread wt = j.workerThread;
    if (wt != null) wt.interrupt();
    HttpURLConnection[] snap;
    synchronized (j.activeConns) {
      snap = j.activeConns.toArray(new HttpURLConnection[0]);
    }
    for (HttpURLConnection c : snap) {
      if (c != null) {
        try { c.disconnect(); } catch (Exception ignored) {}
      }
    }
  }

  private void ensureJobsLoaded() {
    if (jobsLoaded) return;
    synchronized (loadLock) {
      if (jobsLoaded) return;
      try {
        if (!dlDir.exists()) {
          //noinspection ResultOfMethodCallIgnored
          dlDir.mkdirs();
        }
        loadJobs();
      } finally {
        jobsLoaded = true;
      }
    }
  }

  private static boolean detectLowRam(Context context) {
    return NativeAdBlocker.detectLowRam(context);
  }

  public File resolveCompletedFile(String id) {
    ensureJobsLoaded();
    if (id == null || id.isEmpty()) return null;
    Job j = jobs.get(id);
    if (j == null || !"done".equals(j.state) || j.filePath == null || j.filePath.isEmpty()) return null;
    try {
      File f = new File(j.filePath);
      String baseCanon = dlDir.getCanonicalPath();
      String fileCanon = f.getCanonicalPath();
      if (!fileCanon.startsWith(baseCanon + File.separator)) return null;
      return f.exists() && f.isFile() ? f : null;
    } catch (IOException ignored) {
      return null;
    }
  }

  public String listJson() {
    ensureJobsLoaded();
    JSONArray arr = new JSONArray();
    synchronized (jobs) {
      List<Job> list = new ArrayList<>(jobs.values());
      Collections.reverse(list);
      for (Job j : list) arr.put(j.toJson());
    }
    return arr.toString();
  }

  public String add(String payloadJson) {
    ensureJobsLoaded();
    if (destroyed.get()) return "{\"error\":\"Downloader stopped\"}";
    if (jobs.size() >= MAX_JOBS) return "{\"error\":\"Download queue limit reached\"}";
    try {
      JSONObject req = new JSONObject(payloadJson);
      String url = req.optString("url", "").trim();
      if (!url.regionMatches(true, 0, "http://", 0, 7) && !url.regionMatches(true, 0, "https://", 0, 8)) {
        return new JSONObject().put("error", "Valid http(s) stream URL required").toString();
      }
      String title = req.optString("title", "Video").trim();
      if (title.isEmpty()) title = "Video";
      String year = req.optString("year", "").trim();
      String quality = req.optString("quality", "").trim();
      String reqType = req.optString("type", "").trim().toLowerCase(Locale.US);
      String lowerUrl = url.toLowerCase(Locale.US);
      String type = "hls".equals(reqType) || lowerUrl.contains(".m3u8") ? "hls" : "file";
      int maxConns = lowRamDevice ? 2 : 4;
      int conns = Math.max(1, Math.min(maxConns, req.optInt("connections", maxConns)));

      Job j = new Job();
      j.id = "ndl-" + System.currentTimeMillis() + "-" + Integer.toHexString(idSeq.getAndIncrement());
      j.title = title;
      j.url = url;
      j.type = type;
      j.state = "queued";
      j.progress = 0.0d;
      j.createdAt = System.currentTimeMillis();
      j.connections = conns;
      JSONObject hdrs = req.optJSONObject("headers");
      if (hdrs != null) {
        Iterator<String> keys = hdrs.keys();
        while (keys.hasNext()) {
          String k = keys.next();
          String v = hdrs.optString(k, "");
          if (!v.isEmpty()) j.headers.put(k, v);
        }
      }
      String ext = "hls".equals(type) ? ".ts" : inferExt(url);
      String safeName = sanitizeFilename(title, year, quality) + ext;
      File out = new File(dlDir, safeName);
      if (out.exists()) out = new File(dlDir, sanitizeFilename(title, year, quality) + "." + j.id.substring(4) + ext);
      j.filePath = out.getAbsolutePath();

      jobs.put(j.id, j);
      saveJobs();
      enqueue(j);
      return j.toJson().toString();
    } catch (Exception e) {
      return "{\"error\":\"Invalid download payload\"}";
    }
  }

  public boolean pause(String id) {
    ensureJobsLoaded();
    Job j = jobs.get(id);
    if (j == null || (!"running".equals(j.state) && !"queued".equals(j.state))) return false;
    j.paused.set(true);
    j.pendingRestart.set(false);
    j.state = "paused";
    abortActiveIo(j);
    saveJobs();
    syncActiveState();
    return true;
  }

  public boolean resume(String id) {
    ensureJobsLoaded();
    if (destroyed.get()) return false;
    Job j = jobs.get(id);
    if (j == null || (!"paused".equals(j.state) && !"error".equals(j.state))) return false;
    j.paused.set(false);
    j.cancelled.set(false);
    j.error = null;
    j.state = "queued";
    j.pendingRestart.set(true);
    saveJobs();
    if (!j.activeWorker.get() && j.pendingRestart.compareAndSet(true, false)) {
      enqueue(j);
    }
    syncActiveState();
    return true;
  }

  public boolean remove(String id, boolean keepFile) {
    ensureJobsLoaded();
    Job j = jobs.remove(id);
    if (j == null) return false;
    j.deleted.set(true);
    j.cancelled.set(true);
    j.paused.set(true);
    j.pendingRestart.set(false);
    if (!keepFile) {
      j.deleteFilesOnCancel = true;
    }
    abortActiveIo(j);
    synchronized (j.fileLock) {
      if (!keepFile) {
        deleteJobFiles(j.filePath);
      }
    }
    saveJobs();
    syncActiveState();
    return true;
  }

  private static void deleteQuietly(File f) {
    if (f == null) return;
    try {
      if (f.exists()) {
        //noinspection ResultOfMethodCallIgnored
        f.delete();
      }
    } catch (Exception ignored) {}
  }

  private static void deleteJobFiles(String filePath) {
    if (filePath == null || filePath.isEmpty()) return;
    deleteQuietly(new File(filePath));
    deleteQuietly(new File(filePath + ".part"));
  }

  public void destroy() {
    if (!destroyed.compareAndSet(false, true)) return;
    if (jobsLoaded) {
      synchronized (jobs) {
        for (Job j : jobs.values()) {
          j.pendingRestart.set(false);
          if ("running".equals(j.state) || "queued".equals(j.state)) {
            j.paused.set(true);
            j.state = "paused";
            abortActiveIo(j);
          }
        }
      }
      saveJobs();
    }
    syncWifiLock(false);
    Runnable cb = onActiveStateChanged;
    if (cb != null) {
      try { cb.run(); } catch (Throwable ignored) {}
    }
    try { queueExec.shutdownNow(); } catch (Exception ignored) {}
    try { segPool.shutdownNow(); } catch (Exception ignored) {}
  }

  private void enqueue(Job job) {
    if (destroyed.get()) return;
    try {
      queueExec.execute(() -> runJob(job));
      syncActiveState();
    } catch (Exception ignored) {}
  }

  private void runJob(Job job) {
    if (destroyed.get() || job.cancelled.get() || job.deleted.get() || job.paused.get()) return;
    if (!job.activeWorker.compareAndSet(false, true)) return;
    job.workerThread = Thread.currentThread();
    job.state = "running";
    job.error = null;
    saveJobs();
    syncActiveState();
    try {
      if ("hls".equals(job.type)) downloadHls(job);
      else downloadDirect(job);
      if (job.cancelled.get() || job.deleted.get() || jobs.get(job.id) != job) return;
      if (job.pendingRestart.get() || "queued".equals(job.state)) return;
      if (job.paused.get()) {
        job.state = "paused";
        saveJobs();
        return;
      }
      job.progress = 1.0d;
      job.state = "done";
      saveJobs();
    } catch (Exception e) {
      if (job.cancelled.get() || job.deleted.get() || jobs.get(job.id) != job) return;
      if (job.pendingRestart.get() || "queued".equals(job.state)) return;
      if (job.paused.get()) {
        job.state = "paused";
      } else {
        job.state = "error";
        job.error = e.getMessage() != null ? e.getMessage() : "Download failed";
      }
      saveJobs();
    } finally {
      job.workerThread = null;
      Thread.interrupted();
      if (job.cancelled.get() || job.deleted.get()) {
        job.pendingRestart.set(false);
        synchronized (job.fileLock) {
          if (job.deleteFilesOnCancel) {
            deleteJobFiles(job.filePath);
          } else {
            deleteQuietly(new File(job.filePath + ".part"));
          }
        }
      }
      job.activeWorker.set(false);
      if (!destroyed.get() && !job.deleted.get() && !job.cancelled.get()
          && job.pendingRestart.compareAndSet(true, false)
          && "queued".equals(job.state) && !job.paused.get()) {
        enqueue(job);
      }
      syncActiveState();
    }
  }

  private void downloadDirect(Job job) throws Exception {
    File target = new File(job.filePath);
    File part = new File(job.filePath + ".part");
    long existing = part.exists() ? part.length() : 0L;
    HttpURLConnection conn = openConn(job, job.url, job.headers, existing > 0L ? ("bytes=" + existing + "-") : null);
    try {
      int status = conn.getResponseCode();
      if (status >= 400) throw new IOException("Server returned HTTP " + status);
      boolean append = (status == 206 && existing > 0L);
      if (!append) existing = 0L;
      long contentLen = conn.getContentLengthLong();
      job.totalBytes = contentLen > 0L ? (existing + contentLen) : 0L;
      job.receivedBytes = existing;

      try (InputStream in = conn.getInputStream();
           BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(part, append), 64 * 1024)) {
        byte[] buf = new byte[32 * 1024];
        int n;
        long lastSave = System.currentTimeMillis();
        while ((n = in.read(buf)) != -1) {
          if (job.cancelled.get() || job.deleted.get() || job.paused.get() || job.pendingRestart.get()) return;
          out.write(buf, 0, n);
          job.receivedBytes += n;
          if (job.totalBytes > 0L) job.progress = Math.min(0.99d, (double) job.receivedBytes / (double) job.totalBytes);
          long now = System.currentTimeMillis();
          if (now - lastSave > 1500L) {
            lastSave = now;
            saveJobs();
          }
        }
      }
      synchronized (job.fileLock) {
        if (job.cancelled.get() || job.deleted.get()) {
          if (job.deleteFilesOnCancel) deleteJobFiles(job.filePath);
          else deleteQuietly(part);
          return;
        }
        if (job.paused.get() || job.pendingRestart.get() || destroyed.get()) return;
        if (!part.renameTo(target)) {
          copyAndDelete(part, target);
        }
      }
    } finally {
      job.activeConns.remove(conn);
      conn.disconnect();
    }
  }

  static String hlsOutputPathForPlaylist(String currentPath, boolean isFmp4) {
    if (currentPath == null || currentPath.isEmpty()) return currentPath;
    if (isFmp4 && currentPath.toLowerCase(Locale.US).endsWith(".ts")) {
      return currentPath.substring(0, currentPath.length() - 3) + ".mp4";
    }
    return currentPath;
  }

  private void downloadHls(Job job) throws Exception {
    String mediaUrl = job.url;
    String manifest = fetchText(job, mediaUrl, job.headers, maxSegBytes);
    if (!manifest.contains("#EXTM3U")) throw new IOException("Not a valid HLS playlist");
    if (manifest.contains("#EXT-X-STREAM-INF")) {
      String best = pickBestVariant(manifest, mediaUrl);
      if (best != null) {
        mediaUrl = best;
        manifest = fetchText(job, mediaUrl, job.headers, maxSegBytes);
      }
    }
    if (!manifest.contains("#EXT-X-ENDLIST") && !manifest.contains("VOD")) {
      throw new IOException("Live streams cannot be downloaded.");
    }
    ParsedHlsPlaylist parsed = parseHlsPlaylist(manifest, mediaUrl);
    List<HlsSegment> segs = parsed.segments;
    if (segs.isEmpty()) throw new IOException("No media segments found in playlist");

    if (parsed.isFmp4 && job.completedSegs == 0 && job.filePath != null) {
      String nextPath = hlsOutputPathForPlaylist(job.filePath, true);
      if (nextPath != null && !nextPath.equals(job.filePath)) {
        synchronized (job.fileLock) {
          if (!job.cancelled.get() && !job.deleted.get()) {
            File candidate = new File(nextPath);
            if (candidate.exists()) {
              int dot = nextPath.lastIndexOf('.');
              String stem = dot > 0 ? nextPath.substring(0, dot) : nextPath;
              candidate = new File(stem + "." + job.id.substring(Math.min(4, job.id.length())) + ".mp4");
            }
            deleteQuietly(new File(job.filePath + ".part"));
            job.filePath = candidate.getAbsolutePath();
          }
        }
        saveJobs();
      }
    }

    Map<String, byte[]> keyCache = new HashMap<>();
    final String activePath = job.filePath;
    File target = new File(activePath);
    File part = new File(activePath + ".part");
    int maxBatch = lowRamDevice ? 2 : 4;
    int batchSize = Math.max(1, Math.min(maxBatch, job.connections));
    boolean resumeAppend = part.exists() && part.length() > 0L && job.completedSegs > 0 && job.completedSegs < segs.size();
    int startIdx = resumeAppend ? job.completedSegs : 0;
    int done = startIdx;
    if (!resumeAppend) {
      job.completedSegs = 0;
      job.receivedBytes = 0L;
    } else {
      job.receivedBytes = part.length();
    }

    try (BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(part, resumeAppend), 64 * 1024)) {
      long lastSave = System.currentTimeMillis();
      for (int i = startIdx; i < segs.size(); i += batchSize) {
        if (destroyed.get() || job.cancelled.get() || job.deleted.get() || job.paused.get() || job.pendingRestart.get()) return;
        int end = Math.min(segs.size(), i + batchSize);
        List<Future<byte[]>> futs = new ArrayList<>(end - i);
        try {
          for (int k = i; k < end; k++) {
            final HlsSegment seg = segs.get(k);
            final byte[] keyBytes;
            if (seg.keyUrl != null) {
              byte[] cached = keyCache.get(seg.keyUrl);
              if (cached == null) {
                cached = fetchRawBytes(job, seg.keyUrl, job.headers, 1024, null);
                if (keyCache.size() >= MAX_HLS_KEYS) keyCache.clear();
                keyCache.put(seg.keyUrl, cached);
              }
              keyBytes = cached;
            } else {
              keyBytes = null;
            }
            final int segCap = maxSegBytes;
            Callable<byte[]> segTask = () -> {
              byte[] raw = null;
              IOException lastErr = null;
              for (int attempt = 0; attempt < 2; attempt++) {
                if (destroyed.get() || job.cancelled.get() || job.deleted.get()
                    || job.paused.get() || job.pendingRestart.get() || Thread.currentThread().isInterrupted()) {
                  throw new IOException("Download interrupted");
                }
                try {
                  raw = fetchRawBytes(job, seg.url, job.headers, segCap, seg.byteRange);
                  break;
                } catch (IOException ex) {
                  lastErr = ex;
                  if (attempt == 0 && !job.paused.get() && !job.cancelled.get() && !job.deleted.get() && !job.pendingRestart.get()) {
                    try {
                      Thread.sleep(250L);
                    } catch (InterruptedException ie) {
                      Thread.currentThread().interrupt();
                      throw new IOException("Download interrupted", ie);
                    }
                  }
                }
              }
              if (raw == null) throw lastErr != null ? lastErr : new IOException("Segment fetch failed");
              if (keyBytes != null && keyBytes.length == 16) raw = decryptAes128(raw, keyBytes, seg.iv, seg.seq);
              if (!seg.isInit) {
                byte[] unpacked = LocalProxyServer.unpackPngTs(raw);
                if (unpacked != null) return unpacked;
              }
              return raw;
            };
            futs.add(segPool.submit(segTask));
          }
          for (Future<byte[]> f : futs) {
            if (destroyed.get() || job.cancelled.get() || job.deleted.get() || job.paused.get() || job.pendingRestart.get()) return;
            byte[] data = f.get();
            out.write(data);
            job.receivedBytes += data.length;
            done++;
            job.completedSegs = done;
            job.progress = Math.min(0.99d, (double) done / (double) segs.size());
          }
          long now = System.currentTimeMillis();
          if (now - lastSave >= HLS_SAVE_THROTTLE_MS || done >= segs.size()) {
            out.flush();
            saveJobs();
            lastSave = now;
          }
        } finally {
          for (Future<byte[]> f : futs) {
            if (!f.isDone()) f.cancel(true);
          }
        }
      }
    }
    synchronized (job.fileLock) {
      if (job.cancelled.get() || job.deleted.get()) {
        if (job.deleteFilesOnCancel) deleteJobFiles(activePath);
        else deleteQuietly(part);
        return;
      }
      if (job.paused.get() || job.pendingRestart.get() || destroyed.get()) return;
      if (!part.renameTo(target)) copyAndDelete(part, target);
    }
  }

  private static boolean isAudioOnlyVariant(String streamInfLine, int resHeight) {
    if (resHeight > 0) return false;
    if (streamInfLine.contains("VIDEO=\"NO\"") || streamInfLine.contains("VIDEO=\"none\"")) return true;
    Matcher cm = HLS_CODECS_RE.matcher(streamInfLine);
    if (!cm.find()) return false;
    String codecs = cm.group(1).toLowerCase(Locale.US);
    boolean hasAudioCodec = codecs.contains("mp4a") || codecs.contains("ac-3")
        || codecs.contains("ec-3") || codecs.contains("opus") || codecs.contains("flac");
    boolean hasVideoCodec = codecs.contains("avc") || codecs.contains("hvc")
        || codecs.contains("hev") || codecs.contains("vp09") || codecs.contains("vp9")
        || codecs.contains("av01") || codecs.contains("mp4v");
    return hasAudioCodec && !hasVideoCodec;
  }

  static String pickBestVariant(String manifest, String baseUrl) {
    String[] lines = ManifestRewriter.LINE_SPLIT_RE.split(manifest);
    Set<String> externalAudioGroups = new HashSet<>();
    for (String raw : lines) {
      String l = raw.trim();
      if (!l.startsWith("#EXT-X-MEDIA:")) continue;
      String upper = l.toUpperCase(Locale.US);
      if (upper.contains("TYPE=AUDIO") && upper.contains("URI=\"")) {
        Matcher gm = HLS_MEDIA_GROUP_RE.matcher(l);
        if (gm.find()) externalAudioGroups.add(gm.group(1));
      }
    }
    int bestTier = -1; // 2 = muxed video, 1 = demuxed video (separate audio group URI), 0 = audio-only
    int bestHeight = -1;
    long bestBw = -1L;
    String bestUrl = null;
    for (int i = 0; i < lines.length; i++) {
      String line = lines[i].trim();
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      long bw = 0L;
      Matcher m = HLS_BW_RE.matcher(line);
      if (m.find()) {
        try { bw = Long.parseLong(m.group(1)); } catch (Exception ignored) {}
      }
      int height = 0;
      Matcher rm = HLS_RES_RE.matcher(line);
      if (rm.find()) {
        try { height = Integer.parseInt(rm.group(1)); } catch (Exception ignored) {}
      }
      boolean audioOnly = isAudioOnlyVariant(line, height);
      boolean demuxedAudio = false;
      if (!audioOnly && !externalAudioGroups.isEmpty()) {
        Matcher am = HLS_AUDIO_ATTR_RE.matcher(line);
        if (am.find() && externalAudioGroups.contains(am.group(1))) {
          demuxedAudio = true;
        }
      }
      int tier = audioOnly ? 0 : (demuxedAudio ? 1 : 2);
      for (int j = i + 1; j < lines.length; j++) {
        String next = lines[j].trim();
        if (next.isEmpty() || next.startsWith("#")) continue;
        boolean better = tier > bestTier
            || (tier == bestTier && height > bestHeight)
            || (tier == bestTier && height == bestHeight && bw >= bestBw);
        if (better) {
          String resolved = resolveUrl(baseUrl, next);
          if (resolved != null) {
            bestTier = tier;
            bestHeight = height;
            bestBw = bw;
            bestUrl = resolved;
          }
        }
        break;
      }
    }
    return bestUrl;
  }

  static ParsedHlsPlaylist parseHlsPlaylist(String manifest, String baseUrl) throws IOException {
    List<HlsSegment> out = new ArrayList<>();
    String[] lines = ManifestRewriter.LINE_SPLIT_RE.split(manifest);
    String keyUrl = null;
    byte[] iv = null;
    int seq = 0;
    boolean isFmp4 = false;
    String lastInitKey = null;
    long nextByteRangeOff = 0L;
    String pendingByteRange = null;
    for (String raw : lines) {
      String line = raw.trim();
      if (line.isEmpty()) continue;
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        try { seq = Integer.parseInt(line.substring("#EXT-X-MEDIA-SEQUENCE:".length()).trim()); } catch (Exception ignored) {}
        continue;
      }
      if (line.startsWith("#EXT-X-KEY:")) {
        Matcher mm = HLS_METHOD_RE.matcher(line);
        String method = mm.find() ? mm.group(1).toUpperCase(Locale.US) : "NONE";
        if ("NONE".equals(method)) {
          keyUrl = null;
          iv = null;
        } else if ("AES-128".equals(method)) {
          Matcher um = HLS_URI_RE.matcher(line);
          keyUrl = um.find() ? resolveUrl(baseUrl, um.group(1)) : null;
          Matcher im = HLS_IV_RE.matcher(line);
          iv = im.find() ? hexToBytes(im.group(1)) : null;
        } else {
          throw new IOException("This stream is protected (DRM) and cannot be downloaded.");
        }
        continue;
      }
      if (line.startsWith("#EXT-X-BYTERANGE:")) {
        Matcher bm = HLS_TAG_BYTERANGE_RE.matcher(line);
        if (bm.find()) {
          try {
            long len = Long.parseLong(bm.group(1));
            long off = bm.group(2) != null ? Long.parseLong(bm.group(2)) : nextByteRangeOff;
            if (len > 0L && off >= 0L) {
              pendingByteRange = "bytes=" + off + "-" + (off + len - 1L);
              nextByteRangeOff = off + len;
            }
          } catch (Exception ignored) {}
        }
        continue;
      }
      if (line.startsWith("#EXT-X-MAP:")) {
        pendingByteRange = null;
        Matcher um = HLS_URI_RE.matcher(line);
        if (um.find()) {
          String initAbs = resolveUrl(baseUrl, um.group(1));
          if (initAbs != null && out.size() < MAX_HLS_SEGMENTS) {
            isFmp4 = true;
            String initRange = null;
            Matcher brm = HLS_BYTERANGE_RE.matcher(line);
            if (brm.find()) {
              try {
                long len = Long.parseLong(brm.group(1));
                long off = brm.group(2) != null ? Long.parseLong(brm.group(2)) : 0L;
                if (len > 0L && off >= 0L) {
                  initRange = "bytes=" + off + "-" + (off + len - 1L);
                }
              } catch (Exception ignored) {}
            }
            String dedupeKey = initAbs + "\0" + (initRange != null ? initRange : "");
            if (!dedupeKey.equals(lastInitKey)) {
              lastInitKey = dedupeKey;
              out.add(new HlsSegment(initAbs, iv != null ? keyUrl : null, iv, seq, true, initRange));
            }
          }
        }
        continue;
      }
      if (line.startsWith("#")) continue;
      if (out.size() >= MAX_HLS_SEGMENTS) break;
      String abs = resolveUrl(baseUrl, line);
      if (abs != null) {
        String lowerAbs = abs.toLowerCase(Locale.US);
        int qIdx = lowerAbs.indexOf('?');
        String pathOnly = qIdx >= 0 ? lowerAbs.substring(0, qIdx) : lowerAbs;
        if (pathOnly.endsWith(".m4s") || pathOnly.endsWith(".cmfv") || pathOnly.endsWith(".mp4")) {
          isFmp4 = true;
        }
        out.add(new HlsSegment(abs, keyUrl, iv, seq++, false, pendingByteRange));
        pendingByteRange = null;
      }
    }
    return new ParsedHlsPlaylist(out, isFmp4);
  }

  static List<HlsSegment> parseHlsSegments(String manifest, String baseUrl) throws IOException {
    return parseHlsPlaylist(manifest, baseUrl).segments;
  }

  private static byte[] decryptAes128(byte[] data, byte[] key, byte[] iv, int seq) throws Exception {
    byte[] useIv = iv;
    if (useIv == null || useIv.length != 16) {
      useIv = new byte[16];
      useIv[12] = (byte) ((seq >>> 24) & 0xff);
      useIv[13] = (byte) ((seq >>> 16) & 0xff);
      useIv[14] = (byte) ((seq >>> 8) & 0xff);
      useIv[15] = (byte) (seq & 0xff);
    }
    Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
    cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(useIv));
    return cipher.doFinal(data);
  }

  private static byte[] hexToBytes(String hex) {
    String clean = hex.length() % 2 == 1 ? ("0" + hex) : hex;
    int len = Math.min(32, clean.length());
    byte[] out = new byte[16];
    int bytes = len / 2;
    int off = 16 - bytes;
    for (int i = 0; i < bytes; i++) {
      out[off + i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  private static String sanitizeHeaderVal(String v) {
    return LocalProxyServer.sanitizeHeaderValue(v);
  }

  private static HttpURLConnection openConn(Job job, String urlStr, Map<String, String> headers, String range) throws IOException {
    String current = urlStr;
    Map<String, String> activeHeaders = headers != null ? new LinkedHashMap<>(headers) : null;
    for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (job != null && (job.cancelled.get() || job.deleted.get() || job.paused.get() || job.pendingRestart.get())) {
        throw new IOException("Download interrupted");
      }
      LocalProxyServer.validateUpstreamTarget(current);
      HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
      if (job != null) job.activeConns.add(conn);
      boolean handedOff = false;
      try {
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(25_000);
        conn.setRequestProperty("User-Agent", DEFAULT_UA);
        if (activeHeaders != null) {
          for (Map.Entry<String, String> e : activeHeaders.entrySet()) {
            String v = sanitizeHeaderVal(e.getValue());
            if (e.getKey() != null && !v.isEmpty()) conn.setRequestProperty(e.getKey(), v);
          }
        }
        if (range != null) conn.setRequestProperty("Range", sanitizeHeaderVal(range));
        int status = conn.getResponseCode();
        if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
          String loc = conn.getHeaderField("Location");
          if (loc == null || loc.trim().isEmpty()) throw new IOException("Redirect without Location");
          String next = resolveUrl(current, loc.trim());
          if (next == null || (!next.regionMatches(true, 0, "http://", 0, 7)
              && !next.regionMatches(true, 0, "https://", 0, 8))) {
            throw new IOException("Blocked non-HTTP redirect");
          }
          LocalProxyServer.stripSensitiveHeadersOnCrossHost(activeHeaders, current, next);
          current = next;
          continue;
        }
        handedOff = true;
        return conn;
      } finally {
        if (!handedOff) {
          if (job != null) job.activeConns.remove(conn);
          try { conn.disconnect(); } catch (Exception ignored) {}
        }
      }
    }
    throw new IOException("Too many redirects");
  }

  private static String fetchText(Job job, String urlStr, Map<String, String> headers, int maxBytes) throws IOException {
    return new String(fetchRawBytes(job, urlStr, headers, maxBytes, null), StandardCharsets.UTF_8);
  }

  private static byte[] fetchRawBytes(Job job, String urlStr, Map<String, String> headers, int maxBytes, String range) throws IOException {
    HttpURLConnection conn = openConn(job, urlStr, headers, range);
    try {
      int status = conn.getResponseCode();
      if (status >= 400) throw new IOException("HTTP " + status + " for " + urlStr);
      try (InputStream in = conn.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream(32 * 1024)) {
        byte[] buf = new byte[16 * 1024];
        int n;
        int total = 0;
        while ((n = in.read(buf)) != -1) {
          if (job != null && (job.cancelled.get() || job.deleted.get() || job.paused.get() || job.pendingRestart.get())) {
            throw new IOException("Download interrupted");
          }
          total += n;
          if (total > maxBytes) throw new IOException("Upstream payload exceeds safety cap");
          bos.write(buf, 0, n);
        }
        return bos.toByteArray();
      }
    } finally {
      if (job != null) job.activeConns.remove(conn);
      conn.disconnect();
    }
  }

  private static String resolveUrl(String base, String rel) {
    try { return URI.create(base).resolve(rel).toString(); }
    catch (Exception e) { return rel.startsWith("http") ? rel : null; }
  }

  private static String inferExt(String url) {
    String lower = url.toLowerCase(Locale.US);
    if (lower.contains(".mkv")) return ".mkv";
    if (lower.contains(".webm")) return ".webm";
    if (lower.contains(".ts")) return ".ts";
    return ".mp4";
  }

  private static String sanitizeFilename(String title, String year, String quality) {
    StringBuilder sb = new StringBuilder();
    sb.append(title.replaceAll("[^A-Za-z0-9._-]+", ".").replaceAll("^\\.+|\\.+$", ""));
    if (year != null && !year.isEmpty()) sb.append('.').append(year.replaceAll("[^0-9]", ""));
    if (quality != null && !quality.isEmpty()) sb.append('.').append(quality.replaceAll("[^A-Za-z0-9]", ""));
    sb.append(".EasyPlay");
    String s = sb.toString();
    return s.length() > 110 ? s.substring(0, 110) : s;
  }

  private static void copyAndDelete(File src, File dst) throws IOException {
    try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(dst)) {
      byte[] buf = new byte[32 * 1024];
      int n;
      while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
    }
    //noinspection ResultOfMethodCallIgnored
    src.delete();
  }

  private void loadJobs() {
    if (!indexFile.exists()) return;
    long fileLen = indexFile.length();
    if (fileLen <= 0L) return;
    int maxLen = (int) Math.min(fileLen, 2 * 1024 * 1024);
    try (FileInputStream in = new FileInputStream(indexFile)) {
      byte[] buf = new byte[maxLen];
      int off = 0;
      while (off < maxLen) {
        int n = in.read(buf, off, maxLen - off);
        if (n <= 0) break;
        off += n;
      }
      if (off <= 0) return;
      JSONArray arr = new JSONArray(new String(buf, 0, off, StandardCharsets.UTF_8));
      int count = Math.min(arr.length(), MAX_JOBS);
      for (int i = 0; i < count; i++) {
        JSONObject o = arr.optJSONObject(i);
        if (o == null) continue;
        Job j = new Job();
        j.id = o.optString("id", "");
        j.title = o.optString("title", "Video");
        j.url = o.optString("url", "");
        j.type = o.optString("type", "file");
        String st = o.optString("state", "paused");
        j.state = ("running".equals(st) || "queued".equals(st)) ? "paused" : st;
        j.progress = o.optDouble("progress", 0.0d);
        j.receivedBytes = o.optLong("receivedBytes", 0L);
        j.totalBytes = o.optLong("totalBytes", 0L);
        j.filePath = o.optString("filePath", "");
        j.error = o.optString("error", "");
        j.createdAt = o.optLong("createdAt", System.currentTimeMillis());
        j.connections = Math.max(1, Math.min(4, o.optInt("connections", 4)));
        j.completedSegs = Math.max(0, o.optInt("completedSegs", 0));
        JSONObject hObj = o.optJSONObject("headers");
        if (hObj != null) {
          Iterator<String> keys = hObj.keys();
          while (keys.hasNext()) {
            String k = keys.next();
            String val = hObj.optString(k, "");
            if (!val.isEmpty()) j.headers.put(k, val);
          }
        }
        if (!j.id.isEmpty()) jobs.put(j.id, j);
      }
    } catch (Exception ignored) {}
  }

  private void saveJobs() {
    synchronized (saveLock) {
      File tmp = new File(dlDir, "jobs." + System.nanoTime() + ".tmp");
      try {
        JSONArray arr = new JSONArray();
        synchronized (jobs) {
          for (Job j : jobs.values()) arr.put(j.toJson(true));
        }
        try (FileOutputStream out = new FileOutputStream(tmp)) {
          out.write(arr.toString().getBytes(StandardCharsets.UTF_8));
          out.getFD().sync();
        }
        if (!tmp.renameTo(indexFile)) {
          copyAndDelete(tmp, indexFile);
        }
      } catch (Exception ignored) {
      } finally {
        if (tmp.exists()) {
          //noinspection ResultOfMethodCallIgnored
          tmp.delete();
        }
      }
    }
  }
}
