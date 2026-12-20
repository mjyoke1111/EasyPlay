package app.easyplay.mobile;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.regex.*;
import java.util.zip.GZIPInputStream;

/**
 * On-device HTTP proxy for easyPLAY Android / TV: loopback-only /api/fetch,
 * streaming /api/proxy (Range, HLS .m3u8 & DASH .mpd rewrite, PNG-TS unpack, retry,
 * quality probing), and LAN-reachable /stremio/* addon routes.
 */
public final class LocalProxyServer {
  private static final int MAX_REDIRECTS = 5;
  private static final int MAX_CLIENT_HEADERS = 64;
  private static final int MAX_TEXT_BYTES = 4 * 1024 * 1024;
  private static final int DEFAULT_UNPNG_MAX_BYTES = 12 * 1024 * 1024;
  private static final int LOW_RAM_UNPNG_MAX_BYTES = 8 * 1024 * 1024;
  static final int STREAM_BUF_SIZE = 64 * 1024;
  private static final int DEFAULT_BUF_POOL_MAX = 12;
  private static final int LOW_RAM_BUF_POOL_MAX = 6;
  private static final ArrayBlockingQueue<byte[]> TRANSFER_BUF_POOL = new ArrayBlockingQueue<>(DEFAULT_BUF_POOL_MAX);
  private static volatile int transferBufPoolMax = DEFAULT_BUF_POOL_MAX;
  private static final int PROBE_MAX_BYTES = 16 * 1024;
  private static final int DEFAULT_TIMEOUT_MS = 18_000;
  private static final String DEFAULT_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
  private static final String PUBLIC_CORS_HEADERS =
      "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\n"
          + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\n"
          + "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n";
  private static final String LOCAL_CORS_TAIL =
      "\r\nAccess-Control-Allow-Private-Network: true\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\n";

  private static final Pattern IMAGE_STREAM_RE = Pattern.compile(
      "\\.(?:png|jpe?g|webp|gif)(?:\\?|#|$)|//(?:[^/]+\\.)?(?:imgur\\.com|catbox\\.moe|imgbb\\.|iili\\.io|pixhost\\.)",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_HEIGHT_RE = Pattern.compile("\\bheight\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_WIDTH_RE = Pattern.compile("\\bwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_BW_RE = Pattern.compile("\\bbandwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_CODECS_RE = Pattern.compile("\\bcodecs\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_DUR_ATTR_RE = Pattern.compile("\\bmediaPresentationDuration\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_TYPE_ATTR_RE = Pattern.compile("\\btype\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_REP_TAG_RE = Pattern.compile("<Representation\\b([^>]*)>", Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_AVG_BW_RE = Pattern.compile("AVERAGE-BANDWIDTH=(\\d+)", Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_CODECS_RE = Pattern.compile("CODECS=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_EXTINF_RE = Pattern.compile("^#EXTINF:\\s*([0-9]+(?:\\.[0-9]+)?)", Pattern.CASE_INSENSITIVE);
  private static final Pattern MODERN_4K_CODEC_RE = Pattern.compile("hev1|hvc1|av01|vp09", Pattern.CASE_INSENSITIVE);
  private static final Pattern CONTENT_RANGE_COMPLETE_RE = Pattern.compile("(?i)^bytes\\s+0-(\\d+)/(\\d+)$");
  private static final Pattern CONTENT_RANGE_TOTAL_RE = Pattern.compile("(?i)^bytes\\s+\\d+-\\d+/(\\d+)$");

  private static final int MANIFEST_CACHE_MAX = 48;
  private static final long MANIFEST_CACHE_TTL_MS = 60_000L;
  private static final int SEG_CACHE_MAX_ITEMS = 28;
  private static final int DEFAULT_SEG_CACHE_MAX_BYTES = 40 * 1024 * 1024;
  private static final int LOW_RAM_SEG_CACHE_MAX_BYTES = 12 * 1024 * 1024;
  private static final int DEFAULT_SEG_MAX_SINGLE = 18 * 1024 * 1024;
  private static final int LOW_RAM_SEG_MAX_SINGLE = 10 * 1024 * 1024;
  private static final long SEG_CACHE_TTL_MS = 120_000L;
  private static final int RANGE_HEAD_CACHE_MAX = 8;
  private static final int RANGE_HEAD_CACHE_MAX_BYTES = 8 * 1024 * 1024;
  private static final int RANGE_HEAD_CHUNK_BYTES = 524_288;
  private static final long RANGE_HEAD_TTL_MS = 120_000L;
  private static final int NEXT_SEG_MAX = 2048;
  private static final int VOD_SEG_MAX = 2048;
  private static final int VOD_INITIAL_PREFETCH_COUNT = 3;

  private static volatile int unpngMaxBytes = DEFAULT_UNPNG_MAX_BYTES;
  private static volatile int segCacheMaxBytes = DEFAULT_SEG_CACHE_MAX_BYTES;
  private static volatile int segMaxSingle = DEFAULT_SEG_MAX_SINGLE;
  private static volatile int activeListenPort = 0;
  private static volatile int activeLanListenPort = 0;
  private static final int MAX_KEEP_ALIVE_REQUESTS = 100;

  private ServerSocket serverSocket;
  private ServerSocket lanSocket;
  private volatile ExecutorService executor;
  private volatile ExecutorService prefetchExecutor;
  private volatile boolean running;
  private volatile boolean lanExposed;
  private volatile int port;
  private volatile int lanPort;
  private volatile StremioHost stremioHost;
  private volatile NativeDownloader nativeDownloader;

  private static final class TrackedOutputStream extends OutputStream {
    private final OutputStream delegate;
    private boolean written;
    TrackedOutputStream(OutputStream d) { this.delegate = d; }
    boolean hasWritten() { return written; }
    void resetForRequest() { written = false; }
    @Override public void write(int b) throws IOException { written = true; delegate.write(b); }
    @Override public void write(byte[] b, int off, int len) throws IOException { if (len > 0) written = true; delegate.write(b, off, len); }
    @Override public void flush() throws IOException { delegate.flush(); }
  }

  private static final class ManifestEntry {
    final byte[] bodyBytes;
    final String contentType;
    final int status;
    final long at;
    final List<NextSegSpec> initialPrefetch;
    final String finalUrl;
    final String prewarmBestVarUrl;
    final String prewarmAudioUrl;
    final AtomicBoolean childPrewarmTriggered;
    ManifestEntry(byte[] bodyBytes, String ct, int s, long at, List<NextSegSpec> initialPrefetch,
        String finalUrl, String prewarmBestVarUrl, String prewarmAudioUrl, boolean alreadyPrewarmed) {
      this.bodyBytes = bodyBytes != null ? bodyBytes : new byte[0];
      this.contentType = ct;
      this.status = s;
      this.at = at;
      this.initialPrefetch = initialPrefetch != null ? initialPrefetch : Collections.emptyList();
      this.finalUrl = finalUrl != null ? finalUrl : "";
      this.prewarmBestVarUrl = prewarmBestVarUrl != null ? prewarmBestVarUrl : "";
      this.prewarmAudioUrl = prewarmAudioUrl != null ? prewarmAudioUrl : "";
      this.childPrewarmTriggered = new AtomicBoolean(alreadyPrewarmed);
    }
  }

  static final class ParsedHlsVod {
    String initUrl;
    final List<String> segUrls = new ArrayList<>();
  }

  static final class SegEntry {
    final byte[] body; final String contentType; final long at;
    SegEntry(byte[] b, String ct, long at) { this.body = b; this.contentType = ct; this.at = at; }
  }

  private static final class RangeHeadEntry {
    final byte[] body; final String contentType; final long totalSize; final long at;
    RangeHeadEntry(byte[] b, String ct, long totalSize, long at) {
      this.body = b; this.contentType = ct; this.totalSize = totalSize; this.at = at;
    }
  }

  private static final class NextSegSpec {
    final String url, ua, ref, origin, ck;
    NextSegSpec(String u, String ua, String ref, String o, String ck) { this.url = u; this.ua = ua; this.ref = ref; this.origin = o; this.ck = ck; }
  }

  public static final class HttpResult {
    public final int status;
    public final String contentType, finalUrl, contentRange;
    public final byte[] body;
    public final long ttfbMs;
    public final long contentLength;
    public HttpResult(int status, String contentType, String finalUrl, byte[] body, long ttfbMs) {
      this(status, contentType, finalUrl, body, ttfbMs, "", -1L);
    }
    public HttpResult(int status, String contentType, String finalUrl, byte[] body, long ttfbMs, String contentRange) {
      this(status, contentType, finalUrl, body, ttfbMs, contentRange, -1L);
    }
    public HttpResult(int status, String contentType, String finalUrl, byte[] body, long ttfbMs, String contentRange, long contentLength) {
      this.status = status; this.contentType = contentType != null ? contentType : "";
      this.finalUrl = finalUrl != null ? finalUrl : ""; this.body = body != null ? body : new byte[0];
      this.ttfbMs = ttfbMs; this.contentRange = contentRange != null ? contentRange : "";
      this.contentLength = contentLength;
    }
  }

  public static final class ProbeResult {
    public final boolean ok;
    public final String finalUrl, type, qualityLabel, manifestText, bestVariantUrl, bestVariantFinalUrl, bestVariantManifestText;
    public final int height;
    public final long ttfbMs;
    public final boolean isMaster, isVod, trailerRejected;
    public final double totalDurationSec;
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs) {
      this(ok, finalUrl, type, height, qualityLabel, ttfbMs, null, false, false, 0.0, null, false, null, null);
    }
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs, String manifestText) {
      this(ok, finalUrl, type, height, qualityLabel, ttfbMs, manifestText, false, false, 0.0, null, false, null, null);
    }
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs,
        String manifestText, boolean isMaster, boolean isVod, double totalDurationSec, String bestVariantUrl, boolean trailerRejected) {
      this(ok, finalUrl, type, height, qualityLabel, ttfbMs, manifestText, isMaster, isVod, totalDurationSec, bestVariantUrl, trailerRejected, null, null);
    }
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs,
        String manifestText, boolean isMaster, boolean isVod, double totalDurationSec, String bestVariantUrl, boolean trailerRejected,
        String bestVariantManifestText) {
      this(ok, finalUrl, type, height, qualityLabel, ttfbMs, manifestText, isMaster, isVod, totalDurationSec, bestVariantUrl, trailerRejected, bestVariantManifestText, bestVariantUrl);
    }
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs,
        String manifestText, boolean isMaster, boolean isVod, double totalDurationSec, String bestVariantUrl, boolean trailerRejected,
        String bestVariantManifestText, String bestVariantFinalUrl) {
      this.ok = ok; this.finalUrl = finalUrl; this.type = type; this.height = height;
      this.qualityLabel = qualityLabel; this.ttfbMs = ttfbMs; this.manifestText = manifestText;
      this.isMaster = isMaster; this.isVod = isVod; this.totalDurationSec = totalDurationSec;
      this.bestVariantUrl = bestVariantUrl; this.trailerRejected = trailerRejected;
      this.bestVariantManifestText = bestVariantManifestText;
      this.bestVariantFinalUrl = bestVariantFinalUrl != null ? bestVariantFinalUrl : bestVariantUrl;
    }
  }

  static final class StreamConnection {
    final HttpURLConnection conn; final InputStream stream; final int status;
    final String contentType, contentRange, acceptRanges, finalUrl; final long contentLength;
    boolean fullyRead;
    StreamConnection(HttpURLConnection c, InputStream s, int st, String ct, String cr, String ar, long cl, String fu) {
      this.conn = c; this.stream = s; this.status = st; this.contentType = ct;
      this.contentRange = cr; this.acceptRanges = ar; this.contentLength = cl; this.finalUrl = fu;
    }
    void close() {
      if (stream != null) { try { stream.close(); } catch (IOException ignored) {} }
      if (conn != null && !fullyRead) { try { conn.disconnect(); } catch (Exception ignored) {} }
    }
  }

  private final LinkedHashMap<String, ManifestEntry> manifestCache =
      new LinkedHashMap<String, ManifestEntry>(48, 0.75f, true) {
        private static final long serialVersionUID = 1L;
        @Override protected boolean removeEldestEntry(Map.Entry<String, ManifestEntry> e) { return size() > MANIFEST_CACHE_MAX; }
      };
  private final LinkedHashMap<String, SegEntry> segCache = new LinkedHashMap<>(32, 0.75f, true);
  private int segCacheBytes = 0;
  private final LinkedHashMap<String, RangeHeadEntry> rangeHeadCache = new LinkedHashMap<>(16, 0.75f, true);
  private int rangeHeadCacheBytes = 0;
  private final ConcurrentHashMap<String, Future<SegEntry>> segInflight = new ConcurrentHashMap<>();
  private final Set<String> prewarmInflight = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
  private final LinkedHashMap<String, NextSegSpec> nextSegMap =
      new LinkedHashMap<String, NextSegSpec>(256, 0.75f, false) {
        private static final long serialVersionUID = 1L;
        @Override protected boolean removeEldestEntry(Map.Entry<String, NextSegSpec> e) { return size() > NEXT_SEG_MAX; }
      };
  private final LinkedHashMap<String, Boolean> vodSegKeys =
      new LinkedHashMap<String, Boolean>(256, 0.75f, false) {
        private static final long serialVersionUID = 1L;
        @Override protected boolean removeEldestEntry(Map.Entry<String, Boolean> e) { return size() > VOD_SEG_MAX; }
      };
  private final LinkedHashMap<String, Boolean> encryptedSegKeys =
      new LinkedHashMap<String, Boolean>(256, 0.75f, false) {
        private static final long serialVersionUID = 1L;
        @Override protected boolean removeEldestEntry(Map.Entry<String, Boolean> e) { return size() > VOD_SEG_MAX; }
      };

  public static void setLowRamMode(boolean lowRam) {
    unpngMaxBytes = lowRam ? LOW_RAM_UNPNG_MAX_BYTES : DEFAULT_UNPNG_MAX_BYTES;
    segCacheMaxBytes = lowRam ? LOW_RAM_SEG_CACHE_MAX_BYTES : DEFAULT_SEG_CACHE_MAX_BYTES;
    segMaxSingle = lowRam ? LOW_RAM_SEG_MAX_SINGLE : DEFAULT_SEG_MAX_SINGLE;
    transferBufPoolMax = lowRam ? LOW_RAM_BUF_POOL_MAX : DEFAULT_BUF_POOL_MAX;
    while (TRANSFER_BUF_POOL.size() > transferBufPoolMax && TRANSFER_BUF_POOL.poll() != null) {
      // trim pooled buffers for low-RAM devices
    }
  }

  static int getUnpngMaxBytes() { return unpngMaxBytes; }

  static byte[] acquireTransferBuf() {
    byte[] buf = TRANSFER_BUF_POOL.poll();
    return buf != null ? buf : new byte[STREAM_BUF_SIZE];
  }

  static void releaseTransferBuf(byte[] buf) {
    if (buf == null || buf.length != STREAM_BUF_SIZE) return;
    if (TRANSFER_BUF_POOL.size() < transferBufPoolMax) {
      TRANSFER_BUF_POOL.offer(buf);
    }
  }

  public void setStremioHost(StremioHost host) { this.stremioHost = host; }
  public void setNativeDownloader(NativeDownloader dl) { this.nativeDownloader = dl; }
  public int getPort() { return port; }
  public boolean isLanExposed() { return lanExposed || lanPort > 0; }
  public String getBaseUrl() { return port > 0 ? "http://127.0.0.1:" + port : ""; }
  public static String lanAddress() { return StremioHost.selectLanIpv4(); }

  public String getLanBaseUrl() {
    int p = lanPort > 0 ? lanPort : (lanExposed ? port : 0);
    if (p <= 0) return "";
    String ip = lanAddress();
    return ip.isEmpty() ? "" : "http://" + ip + ":" + p;
  }

  static final class BlockedUrlException extends IOException {
    private static final long serialVersionUID = 1L;
    BlockedUrlException(String msg) { super(msg); }
  }

  static ThreadPoolExecutor createDaemonPool(int core, int max, int queueCap, final String prefix, RejectedExecutionHandler policy) {
    final AtomicInteger seq = new AtomicInteger(1);
    ThreadFactory tf = r -> { Thread t = new Thread(r, prefix + "-" + seq.getAndIncrement()); t.setDaemon(true); return t; };
    ThreadPoolExecutor pool = new ThreadPoolExecutor(core, max, 30L, TimeUnit.SECONDS, new LinkedBlockingQueue<>(queueCap), tf, policy);
    pool.allowCoreThreadTimeOut(true);
    return pool;
  }

  static ThreadPoolExecutor createScalingDaemonPool(
      int core, int max, long keepAliveSec, final String prefix, RejectedExecutionHandler policy) {
    final AtomicInteger seq = new AtomicInteger(1);
    ThreadFactory tf = r -> { Thread t = new Thread(r, prefix + "-" + seq.getAndIncrement()); t.setDaemon(true); return t; };
    ThreadPoolExecutor pool = new ThreadPoolExecutor(
        core, max, keepAliveSec, TimeUnit.SECONDS, new SynchronousQueue<>(), tf, policy);
    pool.allowCoreThreadTimeOut(true);
    return pool;
  }

  /** Starts the local proxy bound to loopback 127.0.0.1 by default. */
  public synchronized void start() throws IOException {
    start(false);
  }

  /**
   * Starts the local proxy bound to 127.0.0.1 (default) or 0.0.0.0 when LAN exposure
   * (e.g. Stremio LAN Host / Casting) is explicitly opted in.
   */
  public synchronized void start(boolean bindLan) throws IOException {
    if (running) return;
    System.setProperty("http.keepAlive", "true");
    System.setProperty("http.maxConnections", "48");
    ServerSocket sock = new ServerSocket();
    try {
      sock.setReuseAddress(true);
      InetAddress bindAddr = bindLan ? InetAddress.getByName("0.0.0.0") : InetAddress.getByName("127.0.0.1");
      sock.bind(new InetSocketAddress(bindAddr, 0), 64);
    } catch (IOException bindErr) {
      try { sock.close(); } catch (IOException ignored) {}
      throw bindErr;
    }
    serverSocket = sock;
    port = sock.getLocalPort();
    activeListenPort = port;
    activeLanListenPort = 0;
    lanExposed = bindLan;
    running = true;
    executor = createScalingDaemonPool(8, 96, 15L, "EasyPlayProxyWorker", new ThreadPoolExecutor.AbortPolicy());
    prefetchExecutor = createDaemonPool(4, 4, 48, "EasyPlayProxyPrefetch", new ThreadPoolExecutor.AbortPolicy());
    startAcceptLoop(sock, "EasyPlayLocalProxy");
  }

  private void startAcceptLoop(final ServerSocket sock, String name) {
    Thread acceptThread = new Thread(() -> {
      while (running) {
        try {
          final Socket client = sock.accept();
          ExecutorService pool = executor;
          if (pool != null && !pool.isShutdown()) {
            try {
              pool.execute(() -> handleClient(client));
            } catch (RejectedExecutionException rej) {
              try {
                client.setSoTimeout(1_000);
                sendJson(client.getOutputStream(), "GET", 503, "{\"error\":\"proxy busy\"}", true, null, false);
              } catch (IOException ignored) {
              } finally {
                try { client.close(); } catch (IOException ignored) {}
              }
            }
          } else {
            try { client.close(); } catch (IOException ignored) {}
          }
        } catch (IOException ignored) {
          if (!running || sock.isClosed()) break;
        }
      }
    }, name);
    acceptThread.setDaemon(true);
    acceptThread.start();
  }

  /**
   * Opens (or closes) an extra LAN-bound listener on 0.0.0.0 while keeping the loopback proxy
   * (and its port) stable, so casting can hand a Wi-Fi-reachable URL to a TV without breaking
   * an in-progress local playback.
   */
  public synchronized void setLanBindEnabled(boolean enabled) throws IOException {
    if (!running) {
      start(enabled);
      return;
    }
    if (enabled) {
      if (lanExposed || lanPort > 0) return;
      ServerSocket sock = new ServerSocket();
      try {
        sock.setReuseAddress(true);
        sock.bind(new InetSocketAddress(InetAddress.getByName("0.0.0.0"), 0), 64);
      } catch (IOException e) {
        try { sock.close(); } catch (IOException ignored) {}
        throw e;
      }
      lanSocket = sock;
      lanPort = sock.getLocalPort();
      activeLanListenPort = lanPort;
      startAcceptLoop(sock, "EasyPlayLanProxy");
      return;
    }
    if (lanSocket != null) {
      int prevLan = lanPort;
      try { lanSocket.close(); } catch (IOException ignored) {}
      lanSocket = null;
      lanPort = 0;
      if (activeLanListenPort == prevLan) activeLanListenPort = 0;
    }
    if (lanExposed) {
      stop();
      start(false);
    }
  }

  public synchronized void stop() {
    running = false;
    lanExposed = false;
    int prevPort = port;
    int prevLanPort = lanPort;
    port = 0;
    if (activeListenPort == prevPort) activeListenPort = 0;
    if (activeLanListenPort == prevLanPort) activeLanListenPort = 0;
    if (serverSocket != null) { try { serverSocket.close(); } catch (IOException ignored) {} serverSocket = null; }
    ServerSocket ls = lanSocket;
    lanSocket = null;
    lanPort = 0;
    if (ls != null) { try { ls.close(); } catch (IOException ignored) {} }
    ExecutorService w = executor; executor = null; if (w != null) w.shutdownNow();
    ExecutorService p = prefetchExecutor; prefetchExecutor = null; if (p != null) p.shutdownNow();
    for (Future<SegEntry> f : segInflight.values()) { try { f.cancel(true); } catch (Exception ignored) {} }
    segInflight.clear();
    prewarmInflight.clear();
    synchronized (manifestCache) { manifestCache.clear(); }
    synchronized (segCache) { segCache.clear(); segCacheBytes = 0; }
    synchronized (rangeHeadCache) { rangeHeadCache.clear(); rangeHeadCacheBytes = 0; }
    synchronized (nextSegMap) { nextSegMap.clear(); vodSegKeys.clear(); encryptedSegKeys.clear(); }
    TRANSFER_BUF_POOL.clear();
  }

  static boolean isTrustedLocalRequest(Map<String, String> headers) {
    String hostHdr = headers.get("host");
    if (notEmpty(hostHdr) && !ProxySsrfGuard.isLoopbackHostHeader(hostHdr)) return false;
    String rawOrigin = headers.get("origin");
    boolean trustedOrigin = notEmpty(rawOrigin) && resolveTrustedLocalOrigin(rawOrigin) != null;
    if (notEmpty(rawOrigin) && !trustedOrigin) return false;
    String sfs = headers.get("sec-fetch-site");
    if (notEmpty(sfs) && "cross-site".equalsIgnoreCase(sfs.trim())) {
      if (trustedOrigin) return true;
      String refOrigin = originOf(headers.get("referer"));
      return notEmpty(refOrigin) && resolveTrustedLocalOrigin(refOrigin) != null;
    }
    return true;
  }

  private void handleClient(Socket client) {
    TrackedOutputStream trackedOut = null;
    try {
      client.setSoTimeout(30_000);
      try {
        client.setTcpNoDelay(true);
        client.setSendBufferSize(128 * 1024);
      } catch (Exception ignored) {}
      BufferedInputStream in = new BufferedInputStream(client.getInputStream());
      trackedOut = new TrackedOutputStream(client.getOutputStream());
      InetAddress remoteAddr = client.getInetAddress();
      boolean isLoopback = remoteAddr != null && remoteAddr.isLoopbackAddress();

      for (int reqIdx = 0; reqIdx < MAX_KEEP_ALIVE_REQUESTS && running; reqIdx++) {
        trackedOut.resetForRequest();
        if (reqIdx > 0) {
          client.setSoTimeout(10_000);
        }
        String requestLine;
        try {
          requestLine = readLine(in);
        } catch (IOException readErr) {
          break;
        }
        if (requestLine == null) break;
        if (requestLine.trim().isEmpty()) {
          if (reqIdx > 0) continue;
          break;
        }
        if (reqIdx > 0) {
          client.setSoTimeout(30_000);
        }
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) {
          sendJson(trackedOut, "GET", 400, "{\"error\":\"bad request\"}", false, null, false);
          break;
        }
        String method = parts[0].toUpperCase(Locale.US);
        String rawTarget = parts[1];
        String httpVersion = parts.length >= 3 ? parts[2].toUpperCase(Locale.US) : "HTTP/1.0";

        Map<String, String> clientHeaders = new HashMap<>(16);
        String line;
        int headerCount = 0;
        boolean tooManyHeaders = false;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
          if (++headerCount > MAX_CLIENT_HEADERS) {
            sendJson(trackedOut, "GET", 431, "{\"error\":\"too many headers\"}", false, null, false);
            tooManyHeaders = true;
            break;
          }
          int colon = line.indexOf(':');
          if (colon > 0) {
            clientHeaders.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
          }
        }
        if (tooManyHeaders) break;

        String connHdr = clientHeaders.get("connection");
        String connLower = connHdr != null ? connHdr.toLowerCase(Locale.US) : "";
        boolean hasReqBody = notEmpty(clientHeaders.get("transfer-encoding"))
            || (notEmpty(clientHeaders.get("content-length")) && !"0".equals(clientHeaders.get("content-length").trim()));
        ExecutorService activePool = executor;
        boolean poolBusy = activePool instanceof ThreadPoolExecutor
            && ((ThreadPoolExecutor) activePool).getActiveCount() >= 48;
        boolean keepAlive = running && !hasReqBody && !poolBusy && reqIdx < (MAX_KEEP_ALIVE_REQUESTS - 1)
            && ("HTTP/1.1".equals(httpVersion) ? !connLower.contains("close") : connLower.contains("keep-alive"));

        int qIdx = rawTarget.indexOf('?');
        String pathOnly = qIdx >= 0 ? rawTarget.substring(0, qIdx) : rawTarget;
        String rawQuery = qIdx >= 0 ? rawTarget.substring(qIdx + 1) : "";
        String localOrigin = resolveTrustedLocalOrigin(clientHeaders.get("origin"));

        boolean keepSocket;
        if ("/api/fetch".equals(pathOnly)) {
          if (!isLoopback || !isTrustedLocalRequest(clientHeaders)) {
            sendJson(trackedOut, method, 403, "{\"error\":\"loopback only\"}", false, null, false);
            break;
          }
          if ("OPTIONS".equals(method)) {
            sendOptions(trackedOut, false, localOrigin, keepAlive);
            keepSocket = keepAlive;
          } else {
            handleFetch(method, parseQuery(rawQuery), localOrigin, trackedOut, keepAlive);
            keepSocket = keepAlive;
          }
        } else if ("OPTIONS".equals(method)) {
          sendOptions(trackedOut, true, null, keepAlive);
          keepSocket = keepAlive;
        } else if ("/api/health".equals(pathOnly)) {
          sendJson(trackedOut, method, 200, "{\"ok\":true,\"proxy\":true}", true, null, keepAlive);
          keepSocket = keepAlive;
        } else if ("/api/proxy".equals(pathOnly)) {
          if ((!isLoopback && !isLanExposed()) || (isLoopback && !isLanExposed() && !isTrustedLocalRequest(clientHeaders))) {
            sendJson(trackedOut, method, 403, "{\"error\":\"forbidden\"}", true, null, false);
            break;
          }
          keepSocket = handleStreamProxy(method, parseQuery(rawQuery), clientHeaders, trackedOut, keepAlive);
        } else if (pathOnly.startsWith("/api/downloads/") && pathOnly.endsWith("/file")) {
          if (!isLoopback || !isTrustedLocalRequest(clientHeaders)) {
            sendJson(trackedOut, method, 403, "{\"error\":\"loopback only\"}", false, null, false);
            break;
          }
          handleDownloadFile(method, pathOnly, clientHeaders.get("range"), trackedOut, keepAlive);
          keepSocket = keepAlive;
        } else {
          StremioHost host = stremioHost;
          if (host != null && pathOnly.startsWith("/stremio")) {
            handleStremio(method, host, pathOnly, clientHeaders.get("host"), isLoopback, trackedOut, keepAlive);
            keepSocket = keepAlive;
          } else {
            sendJson(trackedOut, method, 404, "{\"error\":\"not found\"}", true, null, keepAlive);
            keepSocket = keepAlive;
          }
        }
        if (!keepSocket) break;
      }
    } catch (BlockedUrlException blocked) {
      if (trackedOut != null && !trackedOut.hasWritten()) {
        try { sendJson(trackedOut, "GET", 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", false, null, false); } catch (IOException ignored) {}
      }
    } catch (Exception e) {
      if (trackedOut != null && !trackedOut.hasWritten()) {
        try { sendJson(trackedOut, "GET", 502, "{\"error\":" + jsonString(e.getMessage()) + "}", false, null, false); } catch (IOException ignored) {}
      }
    } finally {
      try { client.close(); } catch (IOException ignored) {}
    }
  }

  private void handleDownloadFile(String method, String pathOnly, String rangeHdr, OutputStream out, boolean keepAlive) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null, keepAlive);
      return;
    }
    NativeDownloader dl = nativeDownloader;
    if (dl == null) { sendJson(out, method, 404, "{\"error\":\"downloader unavailable\"}", true, null, keepAlive); return; }
    String id = pathOnly.substring("/api/downloads/".length(), pathOnly.length() - "/file".length());
    try { id = URLDecoder.decode(id, "UTF-8"); } catch (Exception ignored) {}
    File file = dl.resolveCompletedFile(id);
    if (file == null || !file.exists()) { sendJson(out, method, 404, "{\"error\":\"file not found\"}", true, null, keepAlive); return; }
    long total = file.length();
    long start = 0L;
    long end = total > 0L ? total - 1L : 0L;
    boolean partial = false;
    boolean unsatisfiable = false;
    if (rangeHdr != null && rangeHdr.toLowerCase(Locale.US).startsWith("bytes=")) {
      String spec = rangeHdr.substring(6).split(",")[0].trim();
      int dash = spec.indexOf('-');
      if (dash >= 0) {
        String a = spec.substring(0, dash).trim();
        String b = spec.substring(dash + 1).trim();
        try {
          if (a.isEmpty() && !b.isEmpty()) {
            long suffix = Long.parseLong(b);
            if (suffix <= 0L || total <= 0L) {
              unsatisfiable = true;
            } else {
              start = Math.max(0L, total - suffix);
              end = total - 1L;
              partial = true;
            }
          } else {
            if (!a.isEmpty()) start = Long.parseLong(a);
            if (!b.isEmpty()) end = Math.min(total - 1L, Long.parseLong(b));
            if (start >= 0L && start <= end && start < total) {
              partial = true;
            } else {
              unsatisfiable = true;
            }
          }
        } catch (Exception ignored) {
          start = 0L;
          end = total > 0L ? total - 1L : 0L;
        }
      }
    }
    if (unsatisfiable) {
      Map<String, String> h416 = new LinkedHashMap<>(2);
      h416.put("Content-Range", "bytes */" + total);
      h416.put("Accept-Ranges", "bytes");
      writeHeaders(out, 416, reasonPhrase(416), h416, 0L, true, null, keepAlive);
      out.flush();
      return;
    }
    long len = total > 0L ? Math.max(0L, end - start + 1L) : 0L;
    String lowerName = file.getName().toLowerCase(Locale.US);
    String ct = lowerName.endsWith(".ts") ? "video/mp2t"
        : lowerName.endsWith(".mkv") ? "video/x-matroska"
        : lowerName.endsWith(".webm") ? "video/webm"
        : "video/mp4";
    StringBuilder hdr = new StringBuilder(256);
    hdr.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
    hdr.append(PUBLIC_CORS_HEADERS);
    hdr.append("Content-Type: ").append(ct).append("\r\n");
    hdr.append("Accept-Ranges: bytes\r\n");
    hdr.append("Content-Length: ").append(len).append("\r\n");
    if (partial) hdr.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
    hdr.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
    out.write(hdr.toString().getBytes(StandardCharsets.ISO_8859_1));
    if ("HEAD".equals(method) || len <= 0L) { out.flush(); return; }
    byte[] buf = acquireTransferBuf();
    try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
      raf.seek(start);
      long rem = len;
      while (rem > 0L) {
        int n = raf.read(buf, 0, (int) Math.min(buf.length, rem));
        if (n <= 0) break;
        out.write(buf, 0, n);
        rem -= n;
      }
      out.flush();
    } finally {
      releaseTransferBuf(buf);
    }
  }

  private void handleStremio(String method, StremioHost host, String pathOnly, String requestHost, boolean isLoopback, OutputStream out, boolean keepAlive) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null, keepAlive);
      return;
    }
    String path = pathOnly.length() > 1 && pathOnly.endsWith("/") ? pathOnly.substring(0, pathOnly.length() - 1) : pathOnly;
    String rest = path.substring("/stremio".length());
    if (rest.startsWith("/")) rest = rest.substring(1);
    String configToken = "";
    String tail = rest.isEmpty() ? "configure" : rest;
    int slash = rest.indexOf('/');
    if (slash > 0) {
      String first = rest.substring(0, slash);
      if (!"manifest.json".equals(first) && !"configure".equals(first) && !"stream".equals(first)) {
        configToken = first;
        tail = rest.substring(slash + 1);
      }
    }

    String cleanHost = sanitizeHostHeader(requestHost);
    boolean callerLoopback = cleanHost.isEmpty() || cleanHost.startsWith("127.") || cleanHost.startsWith("localhost") || cleanHost.startsWith("[::1]");
    String base;
    if (isLoopback && callerLoopback && tail.startsWith("stream/")) {
      base = getBaseUrl();
    } else if (!callerLoopback) {
      base = "http://" + cleanHost;
    } else {
      String lan = getLanBaseUrl();
      base = lan.isEmpty() ? getBaseUrl() : lan;
    }
    if (base.isEmpty()) { sendJson(out, method, 503, "{\"error\":\"proxy not ready\"}", true, null, keepAlive); return; }

    if ("/stremio/info".equals(path)) { sendJson(out, method, 200, host.infoJson(base), true, null, keepAlive); return; }
    if ("manifest.json".equals(tail)) { sendJson(out, method, 200, host.manifest(base, configToken), true, null, keepAlive); return; }
    if ("configure".equals(tail)) {
      sendPayload(out, method, 200, "text/html; charset=utf-8", "no-store", null,
          host.configureHtml(base, configToken).getBytes(StandardCharsets.UTF_8), true, null, keepAlive);
      return;
    }
    if (tail.startsWith("stream/")) {
      String[] seg = tail.split("/");
      if (seg.length < 3) { sendJson(out, method, 200, "{\"streams\":[]}", true, null, keepAlive); return; }
      StringBuilder idSb = new StringBuilder(seg[2]);
      for (int i = 3; i < seg.length; i++) idSb.append('/').append(seg[i]);
      sendJson(out, method, 200, host.streams(base, configToken, seg[1], idSb.toString()), true, null, keepAlive);
      return;
    }
    sendJson(out, method, 404, "{\"error\":\"not found\"}", true, null, keepAlive);
  }

  private void handleFetch(String method, Map<String, String> query, String localOrigin, OutputStream out, boolean keepAlive) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, method, 405, "{\"error\":\"method not allowed\"}", false, localOrigin, keepAlive);
      return;
    }
    String target = query.get("url");
    if (!isHttpUrl(target)) {
      sendJson(out, method, 400, "{\"error\":\"invalid url\"}", false, localOrigin, keepAlive);
      return;
    }
    Map<String, String> reqHeaders = buildUpstreamHeaders(
        notEmpty(query.get("ua")) ? query.get("ua") : DEFAULT_UA,
        query.get("ref"), query.get("origin"), query.get("ck"), null, "gzip");
    boolean singleAttempt = "1".equals(query.get("single"));
    HttpResult res;
    try {
      res = httpRequestWithRetry(method, target, reqHeaders, 8 * 1024 * 1024, DEFAULT_TIMEOUT_MS, singleAttempt);
    } catch (BlockedUrlException blocked) {
      sendJson(out, method, 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", false, localOrigin, keepAlive);
      return;
    }
    byte[] body = "HEAD".equals(method) ? new byte[0] : res.body;
    sendPayload(out, method, res.status, notEmpty(res.contentType) ? res.contentType : null, "no-store", null, body, false, localOrigin, keepAlive);
  }

  private boolean handleStreamProxy(String method, Map<String, String> query, Map<String, String> clientHeaders, OutputStream out, boolean keepAlive) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null, keepAlive);
      return keepAlive;
    }
    String target = query.get("url");
    if (!isHttpUrl(target)) {
      sendJson(out, "GET", 400, "{\"error\":\"invalid url\"}", true, null, keepAlive);
      return keepAlive;
    }
    String ua = notEmpty(query.get("ua")) ? query.get("ua") : DEFAULT_UA;
    String ref = query.get("ref");
    String origin = notEmpty(query.get("origin")) ? query.get("origin") : originOf(ref);
    String ck = query.get("ck");
    String clientRange = clientHeaders.get("range");
    String lowerTarget = target.toLowerCase(Locale.US);
    boolean looksM3u8Url = looksLikeM3u8Lower(lowerTarget);
    boolean looksMpdUrl = looksLikeMpdLower(lowerTarget);
    boolean maybeImageUrl = IMAGE_STREAM_RE.matcher(target).find();

    String acceptEnc = (!notEmpty(clientRange) && (looksM3u8Url || looksMpdUrl)) ? "gzip" : "identity";
    Map<String, String> reqHeaders = buildUpstreamHeaders(
        ua, ref, origin, ck, maybeImageUrl ? null : clientRange, acceptEnc);
    String cleanHost = sanitizeHostHeader(clientHeaders.get("host"));
    String base = getBaseUrl();
    String proxyBase = cleanHost.isEmpty() ? base : "http://" + cleanHost;
    // Normalize loopback host variants (localhost / 127.0.0.1 / [::1]) in manifest cache key so seeded entries always hit.
    String cacheBase = (proxyBase.equals(base) || isLoopbackUrl(proxyBase)) ? base : proxyBase;
    String segKey = segKeyOf(target, ua, ref, origin, ck);
    String manifestKey = cacheBase + "\0" + segKey;

    if ("GET".equals(method)) {
      if (!notEmpty(clientRange)) {
        ManifestEntry mHit = getManifestCache(manifestKey);
        if (mHit != null) {
          triggerManifestEntryPrewarm(mHit, ua, ref, origin, ck);
          sendPayload(out, method, mHit.status, mHit.contentType, "no-store", "none", mHit.bodyBytes, true, null, keepAlive);
          return keepAlive;
        }
      }
      SegEntry sHit = getSegCache(segKey);
      if (sHit == null) {
        Future<SegEntry> pending = segInflight.get(segKey);
        if (pending != null) { try { sHit = pending.get(1500, TimeUnit.MILLISECONDS); } catch (Exception ignored) {} }
      }
      if (sHit != null) {
        triggerLookahead(segKey);
        writeRangedPayload(out, method, sHit.body, sHit.contentType, clientRange, keepAlive);
        return keepAlive;
      }
    }
    if (("GET".equals(method) || "HEAD".equals(method)) && notEmpty(clientRange)) {
      RangeHeadEntry hHit = getRangeHeadCache(segKey);
      if (hHit != null) {
        long[] slice = parseLongByteRange(clientRange, hHit.totalSize);
        if (slice != null && slice[0] >= 0L && slice[0] < hHit.body.length) {
          long end = (slice[0] == 0L && slice[1] >= hHit.body.length) ? (hHit.body.length - 1L) : slice[1];
          if (end >= slice[0] && end < hHit.body.length) {
            int startIdx = (int) slice[0];
            int partLen = (int) (end - slice[0] + 1L);
            Map<String, String> h = new LinkedHashMap<>(4);
            h.put("Content-Type", hHit.contentType);
            h.put("Accept-Ranges", "bytes");
            h.put("Cache-Control", "private, max-age=300");
            h.put("Content-Range", "bytes " + slice[0] + "-" + end + "/" + hHit.totalSize);
            writeHeaders(out, 206, reasonPhrase(206), h, partLen, true, null, keepAlive);
            if (!"HEAD".equals(method)) out.write(hHit.body, startIdx, partLen);
            out.flush();
            return keepAlive;
          }
        }
      }
    }

    StreamConnection conn;
    try {
      conn = openWithRedirectsAndRetry(method, target, reqHeaders, DEFAULT_TIMEOUT_MS);
    } catch (BlockedUrlException blocked) {
      sendJson(out, "GET", 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", true, null, keepAlive);
      return keepAlive;
    }
    try {
      return handleStreamConnection(method, target, ua, ref, origin, ck, clientRange, proxyBase, segKey, manifestKey, conn, out, keepAlive);
    } finally {
      conn.close();
    }
  }

  void handleStreamConnection(
      String method,
      String target,
      String ua,
      String ref,
      String origin,
      String ck,
      String clientRange,
      String proxyBase,
      String segKey,
      String manifestKey,
      StreamConnection conn,
      OutputStream out) throws IOException {
    handleStreamConnection(method, target, ua, ref, origin, ck, clientRange, proxyBase, segKey, manifestKey, conn, out, false);
  }

  boolean handleStreamConnection(
      String method,
      String target,
      String ua,
      String ref,
      String origin,
      String ck,
      String clientRange,
      String proxyBase,
      String segKey,
      String manifestKey,
      StreamConnection conn,
      OutputStream out,
      boolean keepAlive) throws IOException {
    String lowerTarget = target.toLowerCase(Locale.US);
    boolean looksM3u8Url = looksLikeM3u8Lower(lowerTarget);
    boolean looksMpdUrl = looksLikeMpdLower(lowerTarget);
    boolean maybeImageUrl = IMAGE_STREAM_RE.matcher(target).find();
    String lowerCtype = conn.contentType != null ? conn.contentType.toLowerCase(Locale.US) : "";
    String finalUrl = conn.finalUrl, lowerFinal = finalUrl.toLowerCase(Locale.US);
    boolean skipPeek = !looksM3u8Url && !looksMpdUrl && !maybeImageUrl && notEmpty(clientRange);
    boolean maybeManifest = !skipPeek && !"HEAD".equals(method) && conn.status < 400
        && (looksM3u8Url || looksMpdUrl || maybeImageUrl
            || looksLikeM3u8Lower(lowerFinal) || looksLikeMpdLower(lowerFinal)
            || lowerCtype.startsWith("image/") || lowerCtype.contains("mpegurl")
            || lowerCtype.contains("dash+xml") || lowerCtype.contains("text/plain")
            || lowerCtype.contains("octet-stream") || lowerCtype.isEmpty());

    byte[] sniffedPrefix = null;
    if (maybeManifest) {
      byte[] first = readUpTo(conn.stream, 1024);
      boolean isEncrypted = isEncryptedSegKey(segKey);
      boolean looksPng = lowerCtype.startsWith("image/") || maybeImageUrl || isPngBytes(first);
      boolean isDisguisedImage = looksPng || PngTsUnpacker.isImageMagic(first);
      String peekRaw = new String(first, StandardCharsets.UTF_8);
      String peek = (peekRaw.startsWith("\uFEFF") ? peekRaw.substring(1) : peekRaw).trim();
      boolean looksBinaryMedia = isBinaryMediaMagic(first);
      boolean isHls = !looksPng && !looksBinaryMedia
          && (peek.startsWith("#EXTM3U") || ((looksM3u8Url || looksLikeM3u8Lower(lowerFinal) || lowerCtype.contains("mpegurl")) && peek.contains("#EXTM3U")));
      boolean isMpd = !isHls && !looksPng && !looksBinaryMedia
          && (peek.startsWith("<MPD") || (peek.startsWith("<?xml") && peek.contains("<MPD"))
              || ((looksMpdUrl || looksLikeMpdLower(lowerFinal) || lowerCtype.contains("dash+xml")) && peek.contains("<MPD")));

      if (!isEncrypted && isDisguisedImage && isPngBytes(first)) {
        triggerLookahead(segKey);
        byte[] rest = readAllCapped(conn.stream, Math.max(0, unpngMaxBytes - first.length));
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"image payload too large\"}", true, null, false); return false; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        byte[] ts = PngTsUnpacker.unpackDisguisedImageTs(full, true, false, !notEmpty(clientRange) && "GET".equals(method));
        if (ts != null) {
          if (isVodSegmentKey(segKey) && ts.length <= segMaxSingle) {
            putSegCache(segKey, new SegEntry(ts, "video/mp2t", System.currentTimeMillis()));
          }
          writeRangedPayload(out, method, ts, "video/mp2t", clientRange, keepAlive);
          return keepAlive;
        }
        return sendRawConn(out, method, conn, full, false, clientRange, keepAlive);
      }

      // Disguised unencrypted image segment with a fake/junk prefix (JPEG/GIF/BMP/WebP/padding)
      // before the first MPEG-TS sync — hls.js/ExoPlayer otherwise fail with fragParsingError.
      if (!isHls && !isMpd && !notEmpty(clientRange) && "GET".equals(method) && conn.status < 400
          && !isEncrypted && isDisguisedImage
          && first.length > 0 && (first[0] & 0xFF) != 0x47 && !isBinaryMediaMagic(first)) {
        triggerLookahead(segKey);
        byte[] rest = readAllCapped(conn.stream, Math.max(0, unpngMaxBytes - first.length));
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"segment payload too large\"}", true, null, false); return false; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        byte[] ts = PngTsUnpacker.unpackDisguisedImageTs(full, true, false, true);
        if (ts != null) {
          if (isVodSegmentKey(segKey) && ts.length <= segMaxSingle) {
            putSegCache(segKey, new SegEntry(ts, "video/mp2t", System.currentTimeMillis()));
          }
          writeRangedPayload(out, method, ts, "video/mp2t", clientRange, keepAlive);
          return keepAlive;
        }
        return sendRawConn(out, method, conn, full, false, clientRange, keepAlive);
      }

      if (isHls || isMpd) {
        byte[] rest = readAllCapped(conn.stream, MAX_TEXT_BYTES - first.length);
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"manifest too large\"}", true, null, false); return false; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        String text = new String(full, StandardCharsets.UTF_8);
        if (isHls && text.contains("#EXTM3U")) {
          byte[] rewrittenBytes = rewriteAndCacheHls(text, finalUrl, proxyBase, manifestKey, conn.status, ua, ref, origin, ck, "GET".equals(method));
          sendPayload(out, method, conn.status, "application/vnd.apple.mpegurl; charset=utf-8", "no-store", "none", rewrittenBytes, true, null, keepAlive);
          return keepAlive;
        }
        if (isMpd && text.contains("<MPD")) {
          byte[] rewrittenBytes = rewriteAndCacheMpd(text, finalUrl, proxyBase, manifestKey, conn.status, ua, ref, origin, ck, "GET".equals(method));
          sendPayload(out, method, conn.status, "application/dash+xml; charset=utf-8", "no-store", null, rewrittenBytes, true, null, keepAlive);
          return keepAlive;
        }
        return sendRawConn(out, method, conn, full, false, clientRange, keepAlive);
      }

      // Non-manifest binary payload (e.g. application/octet-stream or empty Content-Type):
      // fall through with sniffedPrefix so lookahead and segment caching still run.
      sniffedPrefix = first;
    }

    boolean isSeg = "GET".equals(method) && (conn.status == 200 || conn.status == 206)
        && (isSegmentPath(lowerTarget) || isSegmentPath(lowerFinal) || isVodSegmentKey(segKey));
    if (isSeg) {
      triggerLookahead(segKey);
    }
    boolean canCacheSeg = "GET".equals(method) && conn.status == 200 && !notEmpty(clientRange)
        && isVodSegmentKey(segKey)
        && (conn.contentLength < 0L || conn.contentLength <= segMaxSingle);
    if (canCacheSeg) {
      return streamConnAndCache(out, conn, segKey, sniffedPrefix, clientRange, keepAlive);
    } else {
      return streamConn(out, method, conn, sniffedPrefix, clientRange, keepAlive);
    }
  }

  private boolean sendRawConn(OutputStream out, String method, StreamConnection conn, byte[] prefix, boolean pipeRest, String clientRange, boolean keepAlive) throws IOException {
    boolean isHead = "HEAD".equals(method);
    long outLen = pipeRest ? (isHead && conn.contentLength < 0L ? 0L : conn.contentLength) : prefix.length;
    boolean sendKeepAlive = keepAlive && outLen >= 0L;
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), outLen, true, null, sendKeepAlive);
    long bodyWritten = 0L;
    if (!isHead) {
      if (prefix.length > 0) {
        out.write(prefix);
        bodyWritten += prefix.length;
      }
      if (pipeRest) {
        bodyWritten += pipe(conn.stream, out);
        conn.fullyRead = true;
      }
    } else {
      conn.fullyRead = true;
    }
    out.flush();
    return sendKeepAlive && (isHead || bodyWritten == outLen);
  }

  private static boolean isVodHlsPlaylist(String text) {
    return ManifestRewriter.isVodHlsPlaylist(text);
  }

  /** Reorder #EXT-X-STREAM-INF blocks highest resolution/bandwidth first so players start at peak quality on Frame 1. */
  static String sortHlsMasterHighestFirst(String text) {
    return ManifestRewriter.sortHlsMasterHighestFirst(text);
  }

  static String pickDefaultHlsAudioUrl(String masterText, String baseUrl) {
    return ManifestRewriter.pickDefaultHlsAudioUrl(masterText, baseUrl);
  }

  private void prewarmMasterChildUrls(String bestVar, String audioUrl, String finalUrl, String ua, String ref, String origin, String ck) {
    String baseHost = hostOf(finalUrl);
    String safeUa = notEmpty(ua) ? ua : DEFAULT_UA;
    if (isHttpUrl(bestVar) && !bestVar.equals(finalUrl)) {
      Map<String, String> vh = new LinkedHashMap<>(4);
      vh.put("user-agent", safeUa);
      if (notEmpty(ref)) vh.put("referer", ref);
      if (notEmpty(origin)) vh.put("origin", origin);
      String varCk = sameHostCookie(bestVar, baseHost, ck);
      if (notEmpty(varCk)) vh.put("cookie", varCk);
      prewarmDepth(bestVar, vh, 1);
    }
    if (isHttpUrl(audioUrl) && !audioUrl.equals(finalUrl) && !audioUrl.equals(bestVar)) {
      Map<String, String> ah = new LinkedHashMap<>(4);
      ah.put("user-agent", safeUa);
      if (notEmpty(ref)) ah.put("referer", ref);
      if (notEmpty(origin)) ah.put("origin", origin);
      String audCk = sameHostCookie(audioUrl, baseHost, ck);
      if (notEmpty(audCk)) ah.put("cookie", audCk);
      prewarmDepth(audioUrl, ah, 1);
    }
  }

  private void triggerManifestEntryPrewarm(ManifestEntry entry, String ua, String ref, String origin, String ck) {
    if (!running || entry == null || !entry.childPrewarmTriggered.compareAndSet(false, true)) return;
    if (!entry.initialPrefetch.isEmpty()) {
      enqueueInitialVodPrefetch(entry.initialPrefetch);
    } else if (notEmpty(entry.prewarmBestVarUrl) || notEmpty(entry.prewarmAudioUrl)) {
      prewarmMasterChildUrls(entry.prewarmBestVarUrl, entry.prewarmAudioUrl, entry.finalUrl, ua, ref, origin, ck);
    }
  }

  byte[] rewriteAndCacheHls(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache) {
    return rewriteAndCacheHls(text, finalUrl, proxyBase, manifestKey, status, ua, ref, origin, ck, canCache, true);
  }

  private byte[] rewriteAndCacheHls(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache, boolean allowChildPrewarm) {
    boolean isVod = isVodHlsPlaylist(text);
    boolean isMaster = text.contains("#EXT-X-STREAM-INF");
    boolean hasByteRange = text.contains("#EXT-X-BYTERANGE") || text.contains("BYTERANGE=");
    ParsedHlsVod parsedVod = (canCache && isVod && !hasByteRange) ? new ParsedHlsVod() : null;
    Set<String> encryptedUrls = new HashSet<>();
    String rewritten = ManifestRewriter.rewriteM3u8(
        text, finalUrl, proxyBase, ua, ref, origin, ck, parsedVod, VOD_SEG_MAX, activeListenPort, activeLanListenPort, encryptedUrls);
    if (isMaster) rewritten = sortHlsMasterHighestFirst(rewritten);
    byte[] rewrittenBytes = rewritten.getBytes(StandardCharsets.UTF_8);
    if (!encryptedUrls.isEmpty()) {
      String baseHost = hostOf(finalUrl);
      synchronized (nextSegMap) {
        for (String eu : encryptedUrls) {
          encryptedSegKeys.put(segKeyOf(eu, ua, ref, origin, sameHostCookie(eu, baseHost, ck)), Boolean.TRUE);
        }
      }
    }
    List<NextSegSpec> initialPrefetch = parsedVod != null
        ? registerVodPrefetch(parsedVod, finalUrl, ua, ref, origin, ck)
        : Collections.emptyList();
    String bestVarUrl = (canCache && isMaster) ? pickBestHlsVariantUrl(text, finalUrl) : "";
    String defaultAudioUrl = (canCache && isMaster) ? pickDefaultHlsAudioUrl(text, finalUrl) : "";
    boolean hasDeferredWork = !initialPrefetch.isEmpty() || notEmpty(bestVarUrl) || notEmpty(defaultAudioUrl);
    if (canCache && (isVod || isMaster)) {
      putManifestCache(manifestKey, new ManifestEntry(
          rewrittenBytes, "application/vnd.apple.mpegurl; charset=utf-8", status, System.currentTimeMillis(),
          initialPrefetch, finalUrl, bestVarUrl, defaultAudioUrl, allowChildPrewarm || !hasDeferredWork));
    }
    if (allowChildPrewarm && running) {
      if (!initialPrefetch.isEmpty()) {
        enqueueInitialVodPrefetch(initialPrefetch);
      } else if (canCache && isMaster) {
        prewarmMasterChildUrls(bestVarUrl, defaultAudioUrl, finalUrl, ua, ref, origin, ck);
      }
    }
    return rewrittenBytes;
  }

  static String sortMpdHighestFirst(String text) {
    return ManifestRewriter.sortMpdHighestFirst(text);
  }

  static List<String> extractDashPrimeUrls(String rawMpd, String baseUrl) {
    return ManifestRewriter.extractDashPrimeUrls(rawMpd, baseUrl);
  }

  private byte[] rewriteAndCacheMpd(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache) {
    return rewriteAndCacheMpd(text, finalUrl, proxyBase, manifestKey, status, ua, ref, origin, ck, canCache, true);
  }

  private byte[] rewriteAndCacheMpd(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache, boolean allowChildPrewarm) {
    String rewritten = sortMpdHighestFirst(rewriteMpd(text, finalUrl, proxyBase, ua, ref, origin, ck));
    byte[] rewrittenBytes = rewritten.getBytes(StandardCharsets.UTF_8);
    boolean isStatic = !text.contains("type=\"dynamic\"") && !text.contains("type='dynamic'") && !text.contains("minimumUpdatePeriod");
    if (canCache && isStatic) {
      String baseHost = hostOf(finalUrl);
      List<String> primeUrls = extractDashPrimeUrls(text, finalUrl);
      List<NextSegSpec> primeSpecs = new ArrayList<>(primeUrls.size());
      for (String primeUrl : primeUrls) {
        primeSpecs.add(segSpec(primeUrl, ua, ref, origin, baseHost, ck));
      }
      List<NextSegSpec> immSpecs = primeSpecs.isEmpty() ? Collections.emptyList() : Collections.unmodifiableList(primeSpecs);
      putManifestCache(manifestKey, new ManifestEntry(
          rewrittenBytes, "application/dash+xml; charset=utf-8", status, System.currentTimeMillis(),
          immSpecs, finalUrl, "", "", allowChildPrewarm || immSpecs.isEmpty()));
      if (allowChildPrewarm && running && !immSpecs.isEmpty()) {
        enqueueInitialVodPrefetch(immSpecs);
      }
    }
    return rewrittenBytes;
  }

  private boolean streamConn(OutputStream out, String method, StreamConnection conn, byte[] prefix, String clientRange, boolean keepAlive) throws IOException {
    long outLen = "HEAD".equals(method) ? (conn.contentLength >= 0 ? conn.contentLength : 0) : conn.contentLength;
    boolean sendKeepAlive = keepAlive && outLen >= 0L;
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), outLen, true, null, sendKeepAlive);
    long bodyWritten = 0L;
    if (!"HEAD".equals(method)) {
      if (prefix != null && prefix.length > 0) {
        out.write(prefix);
        bodyWritten += prefix.length;
      }
      bodyWritten += pipe(conn.stream, out);
    }
    conn.fullyRead = true;
    out.flush();
    return sendKeepAlive && ("HEAD".equals(method) || bodyWritten == outLen);
  }

  private boolean streamConnAndCache(OutputStream out, StreamConnection conn, String segKey, byte[] prefix, String clientRange, boolean keepAlive) throws IOException {
    boolean sendKeepAlive = keepAlive && conn.contentLength >= 0L;
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), conn.contentLength, true, null, sendKeepAlive);
    int maxSingle = segMaxSingle;
    int initCap = (conn.contentLength > 0L && conn.contentLength <= maxSingle)
        ? (int) conn.contentLength
        : Math.min(256 * 1024, maxSingle);
    ByteArrayOutputStream capture = new ByteArrayOutputStream(initCap);
    byte[] buf = acquireTransferBuf();
    int total = 0;
    long totalWritten = 0L;
    try {
      if (prefix != null && prefix.length > 0) {
        out.write(prefix);
        totalWritten += prefix.length;
        total += prefix.length;
        if (total <= maxSingle) capture.write(prefix);
        else capture = null;
      }
      int n;
      while ((n = conn.stream.read(buf)) != -1) {
        out.write(buf, 0, n);
        totalWritten += n;
        if (capture != null) {
          total += n;
          if (total <= maxSingle) capture.write(buf, 0, n);
          else capture = null;
        }
      }
      conn.fullyRead = true;
      out.flush();
    } finally {
      releaseTransferBuf(buf);
    }
    if (capture != null && total > 0) {
      String ctype = notEmpty(conn.contentType) ? conn.contentType : "application/octet-stream";
      putSegCache(segKey, new SegEntry(capture.toByteArray(), ctype, System.currentTimeMillis()));
    }
    return sendKeepAlive && totalWritten == conn.contentLength;
  }

  static void writeRangedPayload(OutputStream out, String method, byte[] body, String contentType, String clientRange, boolean keepAlive) throws IOException {
    int[] slice = parseByteRange(clientRange, body.length);
    boolean isHead = "HEAD".equals(method);
    Map<String, String> h = new LinkedHashMap<>(4);
    h.put("Content-Type", contentType);
    h.put("Accept-Ranges", "bytes");
    h.put("Cache-Control", "private, max-age=300");
    if (slice != null) {
      int partLen = slice[1] - slice[0] + 1;
      h.put("Content-Range", "bytes " + slice[0] + "-" + slice[1] + "/" + body.length);
      writeHeaders(out, 206, reasonPhrase(206), h, partLen, true, null, keepAlive);
      if (!isHead) out.write(body, slice[0], partLen);
    } else {
      writeHeaders(out, 200, reasonPhrase(200), h, body.length, true, null, keepAlive);
      if (!isHead) out.write(body);
    }
    out.flush();
  }

  static final int TS_SYNC_SCAN_BYTES = PngTsUnpacker.TS_SYNC_SCAN_BYTES;

  static int findTsSyncOffset(byte[] buf, int maxScan) {
    return PngTsUnpacker.findTsSyncOffset(buf, maxScan);
  }

  private static boolean matchBox(byte[] b, int off, char c0, char c1, char c2, char c3) {
    return b[off] == c0 && b[off + 1] == c1 && b[off + 2] == c2 && b[off + 3] == c3;
  }

  private static boolean isIsoBmffBox(byte[] b, int off) {
    return matchBox(b, off, 'f', 't', 'y', 'p')
        || matchBox(b, off, 's', 't', 'y', 'p')
        || matchBox(b, off, 'm', 'o', 'o', 'v')
        || matchBox(b, off, 'm', 'o', 'o', 'f')
        || matchBox(b, off, 's', 'i', 'd', 'x')
        || matchBox(b, off, 'm', 'd', 'a', 't')
        || matchBox(b, off, 'e', 'm', 's', 'g')
        || matchBox(b, off, 'p', 'r', 'f', 't')
        || matchBox(b, off, 'f', 'r', 'e', 'e');
  }

  static boolean isBinaryMediaMagic(byte[] buf) {
    if (buf == null || buf.length < 4) return false;
    // MP4 / ISO BMFF / fMP4: [size][ftyp|styp|moov|moof|sidx|mdat|emsg|prft|free]
    if (buf.length >= 8 && isIsoBmffBox(buf, 4)) {
      return true;
    }
    // EBML (MKV/WebM): 1A 45 DF A3
    if ((buf[0] & 0xFF) == 0x1A && (buf[1] & 0xFF) == 0x45 && (buf[2] & 0xFF) == 0xDF && (buf[3] & 0xFF) == 0xA3) {
      return true;
    }
    // MPEG-TS sync packets (0x47 at 0 and 188)
    if (buf.length >= 189 && (buf[0] & 0xFF) == 0x47 && (buf[188] & 0xFF) == 0x47) {
      return true;
    }
    // FLV / Ogg
    if ((buf[0] == 'F' && buf[1] == 'L' && buf[2] == 'V')
        || (buf[0] == 'O' && buf[1] == 'g' && buf[2] == 'g' && buf[3] == 'S')) {
      return true;
    }
    return false;
  }

  static String resolveAcceptRanges(int status, String clientRange, String upstreamAcceptRanges, String contentRange, long contentLength) {
    String ar = upstreamAcceptRanges != null ? upstreamAcceptRanges.trim().toLowerCase(Locale.US) : "";
    if ("none".equals(ar)) return "none";
    if (status == 206 || notEmpty(contentRange)) return "bytes";
    if (notEmpty(clientRange) && status == 200) return "none";
    if ("bytes".equals(ar) && contentLength > 0L) return "bytes";
    return "none";
  }

  private static Map<String, String> copyStreamHeaders(StreamConnection conn, String clientRange) {
    Map<String, String> h = new LinkedHashMap<>(4);
    if (notEmpty(conn.contentType)) h.put("Content-Type", conn.contentType);
    if (notEmpty(conn.contentRange)) h.put("Content-Range", conn.contentRange);
    h.put("Accept-Ranges", resolveAcceptRanges(conn.status, clientRange, conn.acceptRanges, conn.contentRange, conn.contentLength));
    h.put("Cache-Control", conn.status >= 400 ? "no-store" : "private, max-age=300");
    return h;
  }

  public static HttpResult httpFetchBytes(String url, Map<String, String> reqHeaders, int maxBytes, int timeoutMs) throws IOException {
    return httpRequestWithRetry("GET", url, reqHeaders, maxBytes, timeoutMs, false);
  }

  public static HttpResult httpFetchBytes(String url, Map<String, String> reqHeaders, int maxBytes, int timeoutMs, boolean singleAttempt) throws IOException {
    return httpRequestWithRetry("GET", url, reqHeaders, maxBytes, timeoutMs, singleAttempt);
  }

  interface ProbeFetcher {
    HttpResult fetch(String url, Map<String, String> headers, int readLimit, int timeoutMs) throws IOException;
  }

  public static ProbeResult probeStreamQuality(String rawUrl, Map<String, String> reqHeaders) {
    return probeStreamQuality(rawUrl, reqHeaders, 5500, "movie", false);
  }

  public static ProbeResult probeStreamQuality(String rawUrl, Map<String, String> reqHeaders, int timeoutMs) {
    return probeStreamQuality(rawUrl, reqHeaders, timeoutMs, "movie", false);
  }

  public static ProbeResult probeStreamQuality(
      String rawUrl, Map<String, String> reqHeaders, int timeoutMs, String mediaType, boolean enforceMinDuration) {
    return probeStreamQuality(
        rawUrl,
        reqHeaders,
        timeoutMs,
        mediaType,
        enforceMinDuration,
        false,
        (u, hdrs, limit, tMs) -> httpRequestWithRetry("GET", u, hdrs, limit, tMs, true));
  }

  public static ProbeResult probeStreamQuality(
      String rawUrl, Map<String, String> reqHeaders, int timeoutMs, String mediaType, boolean enforceMinDuration, boolean manifestHint) {
    return probeStreamQuality(
        rawUrl,
        reqHeaders,
        timeoutMs,
        mediaType,
        enforceMinDuration,
        manifestHint,
        (u, hdrs, limit, tMs) -> httpRequestWithRetry("GET", u, hdrs, limit, tMs, true));
  }

  static ProbeResult probeStreamQuality(
      String rawUrl,
      Map<String, String> reqHeaders,
      int timeoutMs,
      String mediaType,
      boolean enforceMinDuration,
      ProbeFetcher fetcher) {
    return probeStreamQuality(rawUrl, reqHeaders, timeoutMs, mediaType, enforceMinDuration, false, fetcher);
  }

  static ProbeResult probeStreamQuality(
      String rawUrl,
      Map<String, String> reqHeaders,
      int timeoutMs,
      String mediaType,
      boolean enforceMinDuration,
      boolean manifestHint,
      ProbeFetcher fetcher) {
    long start = System.currentTimeMillis();
    if (NativeSiteEngine.isTrailerOrPromoUrl(rawUrl)) {
      return new ProbeResult(false, rawUrl != null ? rawUrl : "", "", 0, "", 1L, null, false, false, 0.0, null, true);
    }
    boolean enforceGate = enforceMinDuration || !isLoopbackUrl(rawUrl);
    int minVodSec = "series".equalsIgnoreCase(mediaType) ? 360 : 1500;
    long minBytes = "series".equalsIgnoreCase(mediaType) ? (15L * 1024L * 1024L) : (80L * 1024L * 1024L);
    int clampedTimeout = Math.max(1200, Math.min(timeoutMs, 8000));
    try {
      Map<String, String> hdrs = new LinkedHashMap<>(8);
      boolean hasUa = false;
      if (reqHeaders != null) {
        for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
          if (notEmpty(e.getValue())) {
            hdrs.put(e.getKey(), e.getValue());
            if ("user-agent".equalsIgnoreCase(e.getKey())) hasUa = true;
          }
        }
      }
      if (!hasUa) hdrs.put("User-Agent", DEFAULT_UA);
      hdrs.put("Accept", "*/*");
      boolean looksManifest = manifestHint || looksManifest(rawUrl);
      int readLimit = looksManifest ? (256 * 1024) : PROBE_MAX_BYTES;
      if (looksManifest) {
        // Avoid Range on manifests: CDNs return HTTP 206 (which skipped seedManifest) and truncate >16 KB 4K masters.
        hdrs.put("Accept-Encoding", "gzip");
      } else {
        hdrs.put("Range", "bytes=0-" + (PROBE_MAX_BYTES - 1));
      }
      HttpResult res = fetcher.fetch(rawUrl, hdrs, readLimit, clampedTimeout);
      long ttfb = Math.max(1L, res.ttfbMs > 0 ? res.ttfbMs : (System.currentTimeMillis() - start));
      if (res.status < 200 || res.status >= 400) return new ProbeResult(false, res.finalUrl, "", 0, "", ttfb);
      String lcType = res.contentType.toLowerCase(Locale.US);
      String finalUrl = notEmpty(res.finalUrl) ? res.finalUrl : rawUrl;
      String lowerFinal = finalUrl.toLowerCase(Locale.US);
      String text = new String(res.body, StandardCharsets.UTF_8);
      String trimmed = text.trim();
      String headLower = trimmed.substring(0, Math.min(trimmed.length(), 16)).toLowerCase(Locale.US);
      if (lcType.contains("text/html") || headLower.startsWith("<!doctype") || headLower.startsWith("<html")) {
        return new ProbeResult(false, finalUrl, "", 0, "", ttfb);
      }

      boolean full = isCompleteProbeManifest(res, readLimit);
      ProbeResult manifestProbe = analyzeManifestProbe(finalUrl, lcType, text, ttfb, full);
      if (manifestProbe != null) {
        String bestChildManifest = null;
        String bestChildFinalUrl = manifestProbe.bestVariantUrl;
        if (enforceGate) {
          if (manifestProbe.isMaster && "hls".equals(manifestProbe.type) && notEmpty(manifestProbe.bestVariantUrl)) {
            if (NativeSiteEngine.isTrailerOrPromoUrl(manifestProbe.bestVariantUrl)) {
              return new ProbeResult(false, finalUrl, manifestProbe.type, 0, "", ttfb, null, true, false, 0.0, manifestProbe.bestVariantUrl, true);
            }
            try {
              Map<String, String> childHdrs = new LinkedHashMap<>(hdrs);
              childHdrs.remove("Range");
              childHdrs.put("Accept-Encoding", "gzip");
              stripSensitiveHeadersOnCrossHost(childHdrs, finalUrl, manifestProbe.bestVariantUrl);
              HttpResult childRes = fetcher.fetch(manifestProbe.bestVariantUrl, childHdrs, 192 * 1024, Math.min(1600, clampedTimeout));
              if (childRes.status >= 200 && childRes.status < 400 && childRes.body.length > 0) {
                String childTxt = new String(childRes.body, StandardCharsets.UTF_8);
                String childFinalUrl = notEmpty(childRes.finalUrl) ? childRes.finalUrl : manifestProbe.bestVariantUrl;
                boolean childTruncated = childRes.body.length >= (192 * 1024) && !childTxt.contains("#EXT-X-ENDLIST");
                ProbeResult childProbe = analyzeManifestProbe(childFinalUrl, childRes.contentType, childTxt, ttfb, false);
                if (childProbe != null && childProbe.isVod && !childTruncated && childProbe.totalDurationSec > 0.0 && childProbe.totalDurationSec < minVodSec) {
                  return new ProbeResult(false, finalUrl, manifestProbe.type, 0, "", ttfb, null, true, true, childProbe.totalDurationSec, manifestProbe.bestVariantUrl, true);
                }
                if (childProbe != null && isCompleteProbeManifest(childRes, 192 * 1024)) {
                  bestChildManifest = childTxt;
                  bestChildFinalUrl = childFinalUrl;
                }
              }
            } catch (Exception ignored) {}
          } else {
            boolean rootTruncated = !full && !text.contains("#EXT-X-ENDLIST");
            if (manifestProbe.isVod && !rootTruncated && manifestProbe.totalDurationSec > 0.0 && manifestProbe.totalDurationSec < minVodSec) {
              return new ProbeResult(false, finalUrl, manifestProbe.type, 0, "", ttfb, null, manifestProbe.isMaster, true, manifestProbe.totalDurationSec, null, true);
            }
          }
        }
        if (bestChildManifest != null) {
          return new ProbeResult(
              manifestProbe.ok, manifestProbe.finalUrl, manifestProbe.type, manifestProbe.height,
              manifestProbe.qualityLabel, manifestProbe.ttfbMs, manifestProbe.manifestText,
              manifestProbe.isMaster, manifestProbe.isVod, manifestProbe.totalDurationSec,
              manifestProbe.bestVariantUrl, manifestProbe.trailerRejected, bestChildManifest, bestChildFinalUrl);
        }
        return manifestProbe;
      }

      if (lcType.contains("video/") || lcType.contains("octet-stream") || lowerFinal.contains(".mp4")
          || lowerFinal.contains(".mkv") || lowerFinal.contains(".webm")) {
        if (enforceGate) {
          long totalBytes = parseTotalBytesFromProbe(res);
          if (totalBytes > 0L && totalBytes < minBytes) {
            return new ProbeResult(false, finalUrl, "mp4", 0, "", ttfb, null, false, false, 0.0, null, true);
          }
        }
        int h = inferHeightFromLowerUrl(lowerFinal);
        return new ProbeResult(true, finalUrl, "mp4", h, labelForHeight(h), ttfb);
      }
      return new ProbeResult(false, finalUrl, "", 0, "", ttfb);
    } catch (Exception e) {
      return new ProbeResult(false, rawUrl, "", 0, "", System.currentTimeMillis() - start);
    }
  }

  private static long parseTotalBytesFromProbe(HttpResult res) {
    if (res == null) return 0L;
    if (notEmpty(res.contentRange)) {
      Matcher m = CONTENT_RANGE_TOTAL_RE.matcher(res.contentRange.trim());
      if (m.find()) {
        try { return Long.parseLong(m.group(1)); } catch (NumberFormatException ignored) {}
      }
    } else if (res.status != 206 && res.contentLength > 0L) {
      return res.contentLength;
    }
    return 0L;
  }

  static boolean isLoopbackUrl(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty()) return false;
    String host = hostOf(rawUrl).toLowerCase(Locale.US);
    return "localhost".equals(host) || "127.0.0.1".equals(host) || "::1".equals(host)
        || "[::1]".equals(host) || host.startsWith("127.") || "0:0:0:0:0:0:0:1".equals(host);
  }

  static double parseIso8601DurationSec(String raw) {
    if (raw == null || raw.isEmpty()) return 0.0;
    String s = raw.trim();
    if (s.isEmpty() || (s.charAt(0) != 'P' && s.charAt(0) != 'p')) return 0.0;
    int i = 1;
    boolean inTime = false;
    double total = 0.0;
    while (i < s.length()) {
      char ch = s.charAt(i);
      if (ch == 'T' || ch == 't') { inTime = true; i++; continue; }
      int ns = i;
      boolean hasDigit = false;
      while (i < s.length() && (Character.isDigit(s.charAt(i)) || s.charAt(i) == '.' || s.charAt(i) == ',')) {
        if (Character.isDigit(s.charAt(i))) hasDigit = true;
        i++;
      }
      if (!hasDigit || i >= s.length()) break;
      double val;
      try { val = Double.parseDouble(s.substring(ns, i).replace(',', '.')); }
      catch (NumberFormatException ignored) { val = 0.0; }
      char unit = Character.toLowerCase(s.charAt(i++));
      if (!Double.isFinite(val) || val < 0.0) continue;
      if (!inTime && unit == 'd') total += val * 86_400.0;
      else if (!inTime && unit == 'w') total += val * 604_800.0;
      else if (inTime && unit == 'h') total += val * 3600.0;
      else if (inTime && unit == 'm') total += val * 60.0;
      else if (inTime && unit == 's') total += val;
    }
    return Double.isFinite(total) && total > 0.0 ? total : 0.0;
  }

  static ProbeResult analyzeManifestProbe(String finalUrl, String contentType, String text, long ttfb, boolean includeManifestText) {
    if (text == null || text.isEmpty()) return null;
    String lcType = contentType != null ? contentType.toLowerCase(Locale.US) : "";
    String lowerFinal = finalUrl != null ? finalUrl.toLowerCase(Locale.US) : "";
    String trimmed = text.trim();
    if (trimmed.startsWith("\uFEFF")) trimmed = trimmed.substring(1).trim();
    String headLower = trimmed.substring(0, Math.min(trimmed.length(), 16)).toLowerCase(Locale.US);
    if (lcType.contains("text/html") || headLower.startsWith("<!doctype") || headLower.startsWith("<html")) {
      return null;
    }
    if (trimmed.regionMatches(true, 0, "#EXTM3U", 0, 7)) {
      boolean isMaster = false;
      boolean isVod = false;
      int maxH = 0;
      long maxBw = 0L;
      double totalDur = 0.0;
      String bestVariantUrl = null;
      int pendingH = -1;
      long pendingBw = 0L;
      for (String raw : ManifestRewriter.LINE_SPLIT_RE.split(text)) {
        String ln = raw.trim();
        if (ln.isEmpty()) continue;
        if (ln.charAt(0) == '#') {
          if (ln.regionMatches(true, 0, "#EXT-X-STREAM-INF", 0, 17)
              && (ln.length() == 17 || ln.charAt(17) == ':' || Character.isWhitespace(ln.charAt(17)))) {
            isMaster = true;
            int vh = 0;
            long vbw = 0L;
            Matcher rm = ManifestRewriter.HLS_RES_RE.matcher(ln);
            if (rm.find()) {
              try { vh = normalizeHeight(Integer.parseInt(rm.group(1)), Integer.parseInt(rm.group(2))); }
              catch (NumberFormatException ignored) {}
            }
            Matcher bm = ManifestRewriter.HLS_BANDWIDTH_RE.matcher(ln);
            if (bm.find()) {
              try { vbw = Math.max(vbw, Long.parseLong(bm.group(1))); } catch (NumberFormatException ignored) {}
            }
            Matcher am = HLS_AVG_BW_RE.matcher(ln);
            if (am.find()) {
              try { vbw = Math.max(vbw, Long.parseLong(am.group(1))); } catch (NumberFormatException ignored) {}
            }
            if (vh == 0 && vbw > 0L) {
              Matcher cm = HLS_CODECS_RE.matcher(ln);
              boolean modernCodec = cm.find() && MODERN_4K_CODEC_RE.matcher(cm.group(1)).find();
              vh = heightFromBandwidth(vbw, modernCodec);
            }
            pendingH = vh;
            pendingBw = vbw;
          } else if (ln.toUpperCase(Locale.US).startsWith("#EXT-X-ENDLIST")
              || (ln.toUpperCase(Locale.US).startsWith("#EXT-X-PLAYLIST-TYPE:")
                  && ln.substring(21).trim().equalsIgnoreCase("VOD"))) {
            isVod = true;
          } else if (ln.length() > 8 && ln.regionMatches(true, 0, "#EXTINF:", 0, 8)) {
            Matcher em = HLS_EXTINF_RE.matcher(ln);
            if (em.find()) {
              try {
                double d = Double.parseDouble(em.group(1));
                if (Double.isFinite(d) && d > 0.0) totalDur += d;
              } catch (NumberFormatException ignored) {}
            }
          }
          continue;
        }
        if (pendingH >= 0) {
          String resolvedVar = notEmpty(finalUrl) ? resolveRelUrl(ln, finalUrl) : ln;
          if (pendingH > maxH || (pendingH == maxH && pendingBw > maxBw) || bestVariantUrl == null) {
            maxH = pendingH;
            maxBw = pendingBw;
            bestVariantUrl = resolvedVar;
          }
          pendingH = -1;
          pendingBw = 0L;
        }
      }
      if (pendingH >= 0 && (pendingH > maxH || (pendingH == maxH && pendingBw > maxBw))) {
        maxH = pendingH;
        maxBw = pendingBw;
      }
      if (maxH == 0 && maxBw > 0L) maxH = heightFromBandwidth(maxBw, false);
      if (maxH == 0) maxH = inferHeightFromLowerUrl(lowerFinal);
      String fullManifest = includeManifestText ? text : null;
      return new ProbeResult(true, finalUrl, "hls", maxH, labelForHeight(maxH), ttfb, fullManifest, isMaster, isVod, totalDur, bestVariantUrl, false);
    }
    if (trimmed.contains("<MPD") || trimmed.contains("<mpd") || lcType.contains("dash+xml") || looksLikeMpdLower(lowerFinal)) {
      int maxH = 0;
      long maxBw = 0L;
      int repCount = 0;
      boolean isVod = false;
      double totalDur = 0.0;
      Matcher dm = DASH_DUR_ATTR_RE.matcher(text);
      if (dm.find()) totalDur = parseIso8601DurationSec(dm.group(1));
      Matcher tm = DASH_TYPE_ATTR_RE.matcher(text);
      String mpdType = tm.find() ? tm.group(1).trim().toLowerCase(Locale.US) : "";
      if ("static".equals(mpdType) || (mpdType.isEmpty() && totalDur > 0.0)) isVod = true;
      else if ("dynamic".equals(mpdType)) isVod = false;

      Matcher rm = DASH_REP_TAG_RE.matcher(text);
      while (rm.find()) {
        repCount++;
        String attrs = rm.group(1);
        int rw = 0, rh = 0;
        long rbw = 0L;
        Matcher wm = DASH_WIDTH_RE.matcher(attrs);
        if (wm.find()) { try { rw = Integer.parseInt(wm.group(1)); } catch (NumberFormatException ignored) {} }
        Matcher hm = DASH_HEIGHT_RE.matcher(attrs);
        if (hm.find()) { try { rh = Integer.parseInt(hm.group(1)); } catch (NumberFormatException ignored) {} }
        Matcher bm = DASH_BW_RE.matcher(attrs);
        if (bm.find()) { try { rbw = Long.parseLong(bm.group(1)); } catch (NumberFormatException ignored) {} }
        Matcher cm = DASH_CODECS_RE.matcher(attrs);
        boolean rModern = cm.find() && MODERN_4K_CODEC_RE.matcher(cm.group(1)).find();
        int normH = (rw > 0 || rh > 0) ? normalizeHeight(rw, rh) : heightFromBandwidth(rbw, rModern);
        if (normH > maxH || (normH == maxH && rbw > maxBw)) {
          maxH = normH;
          maxBw = rbw;
        }
      }
      if (maxH == 0) {
        Matcher hm = DASH_HEIGHT_RE.matcher(text);
        while (hm.find()) {
          try { maxH = Math.max(maxH, normalizeHeight(0, Integer.parseInt(hm.group(1)))); } catch (NumberFormatException ignored) {}
        }
      }
      if (maxH == 0) maxH = inferHeightFromLowerUrl(lowerFinal);
      String fullManifest = includeManifestText ? text : null;
      return new ProbeResult(true, finalUrl, "dash", maxH, labelForHeight(maxH), ttfb, fullManifest, repCount > 1, isVod, totalDur, null, false);
    }
    return null;
  }

  private static int normalizeHeight(int w, int h) {
    return ManifestRewriter.normalizeHeight(w, h);
  }
  private static int heightFromBandwidth(long bw, boolean modernCodec) {
    return bw >= (modernCodec ? 5_500_000L : 9_000_000L) ? 2160
        : bw >= (modernCodec ? 3_800_000L : 6_000_000L) ? 1440
        : bw >= 2_500_000L ? 1080 : bw >= 1_000_000L ? 720 : (bw > 0L ? 480 : 0);
  }
  private static int inferHeightFromLowerUrl(String lower) {
    return (lower.contains("2160") || lower.contains("4k") || lower.contains("uhd")) ? 2160
        : (lower.contains("1080") || lower.contains("fhd")) ? 1080 : lower.contains("720") ? 720 : (lower.contains("480") ? 480 : 0);
  }
  private static boolean isCompleteProbeManifest(HttpResult res, int readLimit) {
    if (res == null || res.body.length <= 0 || res.body.length >= readLimit) return false;
    if (res.status == 200) return true;
    if (res.status == 206 && notEmpty(res.contentRange)) {
      Matcher m = CONTENT_RANGE_COMPLETE_RE.matcher(res.contentRange.trim());
      if (m.matches()) {
        try {
          long end = Long.parseLong(m.group(1));
          long total = Long.parseLong(m.group(2));
          return total > 0L && end + 1L == total && res.body.length == total;
        } catch (NumberFormatException ignored) {}
      }
    }
    return false;
  }

  private static boolean isBinaryNonManifestUrl(String url) {
    if (url == null || url.isEmpty()) return false;
    String lower = url.toLowerCase(Locale.US);
    int cut = lower.indexOf('?');
    int hash = lower.indexOf('#');
    if (hash >= 0 && (cut < 0 || hash < cut)) cut = hash;
    String p = cut >= 0 ? lower.substring(0, cut) : lower;
    return p.endsWith(".mp4") || p.endsWith(".mkv") || p.endsWith(".webm")
        || p.endsWith(".ts") || p.endsWith(".m4s") || p.endsWith(".mp3")
        || p.endsWith(".aac") || p.endsWith(".avi") || p.endsWith(".mov");
  }

  private static String labelForHeight(int h) { return h >= 2100 ? "4K" : (h > 0 ? h + "p" : "Auto"); }

  private static HttpResult httpRequestWithRetry(String method, String url, Map<String, String> reqHeaders, int maxBytes, int timeoutMs, boolean singleAttempt) throws IOException {
    long t0 = System.currentTimeMillis();
    StreamConnection conn = singleAttempt
        ? openWithRedirects(method, url, reqHeaders, timeoutMs)
        : openWithRedirectsAndRetry(method, url, reqHeaders, timeoutMs);
    try {
      long ttfb = System.currentTimeMillis() - t0;
      byte[] body;
      if ("HEAD".equals(method)) {
        body = new byte[0];
        conn.fullyRead = true;
      } else {
        body = readUpTo(conn.stream, maxBytes);
        if (body.length < maxBytes) conn.fullyRead = true;
      }
      return new HttpResult(conn.status, conn.contentType, conn.finalUrl, body, ttfb, conn.contentRange, conn.contentLength);
    } finally {
      conn.close();
    }
  }

  private static StreamConnection openWithRedirectsAndRetry(String method, String url, Map<String, String> reqHeaders, int timeoutMs) throws IOException {
    IOException lastErr = null;
    for (int attempt = 0; attempt < 2; attempt++) {
      try {
        StreamConnection sc = openWithRedirects(method, url, reqHeaders, timeoutMs);
        if (attempt == 0 && (sc.status == 502 || sc.status == 503 || sc.status == 504)) {
          sc.close();
          sleepRetry();
          continue;
        }
        return sc;
      } catch (BlockedUrlException blocked) {
        throw blocked;
      } catch (IOException e) {
        lastErr = e;
        if (attempt == 0 && !Thread.currentThread().isInterrupted()) {
          try { Thread.sleep(150); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
        }
      }
    }
    throw lastErr != null ? lastErr : new IOException("Upstream request failed");
  }

  private static void sleepRetry() throws IOException {
    try { Thread.sleep(150); }
    catch (InterruptedException ie) { Thread.currentThread().interrupt(); throw new IOException("Interrupted during retry", ie); }
  }

  static boolean isDisallowedAddress(InetAddress a) {
    return ProxySsrfGuard.isDisallowedAddress(a);
  }

  static boolean isBlockedHostname(String rawHost) {
    return ProxySsrfGuard.isBlockedHostname(rawHost);
  }

  static void validateUpstreamTarget(String rawUrl) throws IOException {
    ProxySsrfGuard.validateUpstreamTarget(rawUrl, activeListenPort, activeLanListenPort);
  }

  static void stripSensitiveHeadersOnCrossHost(Map<String, String> headers, String fromUrl, String toUrl) {
    ProxySsrfGuard.stripSensitiveHeadersOnCrossHost(headers, fromUrl, toUrl);
  }

  private static StreamConnection openWithRedirects(String method, String rawUrl, Map<String, String> reqHeaders, int timeoutMs) throws IOException {
    String current = rawUrl;
    Map<String, String> activeHeaders = reqHeaders != null ? new LinkedHashMap<>(reqHeaders) : null;
    for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isHttpUrl(current)) throw new BlockedUrlException("Invalid upstream URL scheme");
      validateUpstreamTarget(current);
      HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
      InputStream rawStream = null;
      boolean handedOff = false;
      try {
        conn.setInstanceFollowRedirects(false);
        conn.setRequestMethod(method);
        conn.setConnectTimeout(Math.min(timeoutMs, 10_000));
        conn.setReadTimeout(timeoutMs);
        if (activeHeaders != null) {
          for (Map.Entry<String, String> e : activeHeaders.entrySet()) {
            String v = sanitizeHeaderValue(e.getValue());
            if (!v.isEmpty()) conn.setRequestProperty(e.getKey(), v);
          }
        }
        int status = conn.getResponseCode();
        if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
          String loc = conn.getHeaderField("Location");
          if (!notEmpty(loc)) throw new IOException("Redirect without Location");
          String next = resolveRelUrl(loc, current);
          if (!isHttpUrl(next)) throw new BlockedUrlException("Blocked non-HTTP redirect");
          validateUpstreamTarget(next);
          stripSensitiveHeadersOnCrossHost(activeHeaders, current, next);
          current = next;
          continue;
        }
        rawStream = status >= 400
            ? (conn.getErrorStream() != null ? conn.getErrorStream() : new ByteArrayInputStream(new byte[0]))
            : conn.getInputStream();
        String enc = conn.getContentEncoding();
        long rawContentLen = conn.getContentLengthLong();
        boolean gzipped = !"HEAD".equals(method)
            && status != 204
            && status != 304
            && rawContentLen != 0L
            && enc != null
            && enc.toLowerCase(Locale.US).contains("gzip");
        InputStream decoded = rawStream;
        if (gzipped) {
          PushbackInputStream pb = new PushbackInputStream(rawStream, 1);
          int firstByte = pb.read();
          if (firstByte == -1) {
            decoded = new ByteArrayInputStream(new byte[0]);
            gzipped = false;
          } else {
            pb.unread(firstByte);
            decoded = new GZIPInputStream(pb);
          }
        }
        long len = gzipped ? -1L : rawContentLen;
        StreamConnection sc = new StreamConnection(conn, decoded, status, conn.getContentType(),
            conn.getHeaderField("Content-Range"), conn.getHeaderField("Accept-Ranges"), len, current);
        handedOff = true;
        return sc;
      } finally {
        if (!handedOff) {
          if (rawStream != null) { try { rawStream.close(); } catch (IOException ignored) {} }
          try { conn.disconnect(); } catch (Exception ignored) {}
        }
      }
    }
    throw new IOException("Too many redirects");
  }

  static String rewriteM3u8(
      String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck) {
    return rewriteM3u8(text, baseUrl, proxyBase, ua, ref, origin, ck, null);
  }

  static String rewriteM3u8(
      String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck, ParsedHlsVod vodOut) {
    return ManifestRewriter.rewriteM3u8(text, baseUrl, proxyBase, ua, ref, origin, ck, vodOut, VOD_SEG_MAX, activeListenPort, activeLanListenPort, null);
  }

  public static String rewriteMpd(String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck) {
    return ManifestRewriter.rewriteMpd(text, baseUrl, proxyBase, ua, ref, origin, ck);
  }

  private static Map<String, String> buildUpstreamHeaders(String ua, String ref, String origin, String ck, String range, String acceptEncoding) {
    Map<String, String> h = new LinkedHashMap<>(10);
    h.put("User-Agent", sanitizeHeaderValue(notEmpty(ua) ? ua : DEFAULT_UA));
    if (notEmpty(ref)) h.put("Referer", sanitizeHeaderValue(ref));
    if (notEmpty(origin)) h.put("Origin", sanitizeHeaderValue(origin));
    if (notEmpty(ck)) h.put("Cookie", sanitizeHeaderValue(ck));
    if (notEmpty(range)) h.put("Range", sanitizeHeaderValue(range));
    h.put("Accept", "*/*");
    h.put("Connection", "keep-alive");
    if (notEmpty(acceptEncoding)) h.put("Accept-Encoding", acceptEncoding);
    return h;
  }

  static String originOf(String url) { return ProxySsrfGuard.originOf(url); }
  private static String sameHostCookie(String targetUrl, String baseHost, String ck) { return ProxySsrfGuard.sameHostCookie(targetUrl, baseHost, ck); }
  private static String resolveRelUrl(String rel, String base) { return ProxySsrfGuard.resolveRelUrl(rel, base); }
  static String hostOf(String rawUrl) { return ProxySsrfGuard.hostOf(rawUrl); }
  static String urlEnc(String s) { return ProxySsrfGuard.urlEnc(s); }
  private static boolean looksLikeM3u8Lower(String lower) { return lower.contains(".m3u8") || lower.contains("mpegurl"); }
  private static boolean looksLikeMpdLower(String lower) { return lower.contains(".mpd") || lower.contains("dash+xml"); }
  static boolean looksManifest(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty() || isBinaryNonManifestUrl(rawUrl)) return false;
    String lower = rawUrl.toLowerCase(Locale.US);
    return looksLikeM3u8Lower(lower) || looksLikeMpdLower(lower)
        || lower.contains("/master.txt") || lower.contains("/playlist.txt")
        || lower.contains("/index.txt") || lower.contains("/hls/")
        || lower.contains("m3u8") || lower.contains("format=hls") || lower.contains("type=hls");
  }
  private static boolean notEmpty(String s) { return ProxySsrfGuard.notEmpty(s); }
  private static boolean isHttpUrl(String u) { return ProxySsrfGuard.isHttpUrl(u); }
  static String sanitizeHeaderValue(String val) { return ProxySsrfGuard.sanitizeHeaderValue(val); }
  static String sanitizeHostHeader(String h) { return ProxySsrfGuard.sanitizeHostHeader(h); }
  static String resolveTrustedLocalOrigin(String o) { return ProxySsrfGuard.resolveTrustedLocalOrigin(o); }

  private static Map<String, String> parseQuery(String q) {
    Map<String, String> map = new HashMap<>(8);
    if (q == null || q.isEmpty()) return map;
    for (String pair : q.split("&")) {
      if (pair.isEmpty()) continue;
      int eq = pair.indexOf('=');
      try {
        map.put(URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, "UTF-8"),
            eq >= 0 ? URLDecoder.decode(pair.substring(eq + 1), "UTF-8") : "");
      } catch (Exception ignored) {}
    }
    return map;
  }

  private static String readLine(InputStream in) throws IOException {
    ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
    int b;
    while ((b = in.read()) != -1) {
      if (b == '\n') break;
      if (b != '\r') buf.write(b);
      if (buf.size() > 32_768) throw new IOException("HTTP header line too long");
    }
    return (b == -1 && buf.size() == 0) ? null : new String(buf.toByteArray(), StandardCharsets.US_ASCII);
  }

  private static byte[] readUpTo(InputStream in, int maxBytes) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(Math.max(maxBytes, 64), STREAM_BUF_SIZE));
    byte[] buf = acquireTransferBuf();
    try {
      int remaining = maxBytes;
      while (remaining > 0) {
        int n = in.read(buf, 0, Math.min(buf.length, remaining));
        if (n <= 0) break;
        out.write(buf, 0, n);
        remaining -= n;
      }
      return out.toByteArray();
    } finally {
      releaseTransferBuf(buf);
    }
  }

  private static byte[] readAllCapped(InputStream in, int maxBytes) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(Math.max(maxBytes, 1024), STREAM_BUF_SIZE));
    byte[] buf = acquireTransferBuf();
    try {
      int total = 0, n;
      while ((n = in.read(buf)) != -1) {
        total += n;
        if (total > maxBytes) return null;
        out.write(buf, 0, n);
      }
      return out.toByteArray();
    } finally {
      releaseTransferBuf(buf);
    }
  }

  private static boolean isSegmentPath(String lower) {
    int q = lower.indexOf('?');
    String p = q >= 0 ? lower.substring(0, q) : lower;
    return p.endsWith(".ts") || p.endsWith(".m4s") || p.endsWith(".mp4") || p.endsWith(".m4v") || p.endsWith(".aac") || p.endsWith(".m4a");
  }

  private ManifestEntry getManifestCache(String key) {
    long now = System.currentTimeMillis();
    synchronized (manifestCache) {
      ManifestEntry hit = manifestCache.get(key);
      if (hit == null) return null;
      if (now - hit.at >= MANIFEST_CACHE_TTL_MS) { manifestCache.remove(key); return null; }
      return hit;
    }
  }

  private void putManifestCache(String key, ManifestEntry entry) {
    if (entry == null) return;
    synchronized (manifestCache) {
      if (!running) return;
      manifestCache.put(key, entry);
    }
  }

  static String segKeyOf(String url, String ua, String ref, String origin, String ck) {
    return url + "\0" + (ua != null ? ua : "") + "\0" + (ref != null ? ref : "") + "\0" + (origin != null ? origin : "") + "\0" + (ck != null ? ck : "");
  }

  SegEntry getSegCache(String key) {
    long now = System.currentTimeMillis();
    synchronized (segCache) {
      SegEntry hit = segCache.get(key);
      if (hit == null) return null;
      if (now - hit.at >= SEG_CACHE_TTL_MS) {
        segCache.remove(key);
        segCacheBytes = Math.max(0, segCacheBytes - hit.body.length);
        if (segCache.isEmpty()) segCacheBytes = 0;
        return null;
      }
      return hit;
    }
  }

  private void putSegCache(String key, SegEntry entry) {
    if (entry == null || entry.body == null) return;
    int maxBytes = segCacheMaxBytes;
    int maxSingle = segMaxSingle;
    if (entry.body.length == 0 || entry.body.length > maxSingle || entry.body.length > maxBytes) return;
    long now = System.currentTimeMillis();
    synchronized (segCache) {
      if (!running) return;
      SegEntry prev = segCache.remove(key);
      if (prev != null) segCacheBytes = Math.max(0, segCacheBytes - prev.body.length);
      Iterator<Map.Entry<String, SegEntry>> expIt = segCache.entrySet().iterator();
      while (expIt.hasNext()) {
        Map.Entry<String, SegEntry> e = expIt.next();
        if (now - e.getValue().at >= SEG_CACHE_TTL_MS) {
          expIt.remove();
          segCacheBytes = Math.max(0, segCacheBytes - e.getValue().body.length);
        }
      }
      while (segCache.size() >= SEG_CACHE_MAX_ITEMS || segCacheBytes + entry.body.length > maxBytes) {
        Iterator<Map.Entry<String, SegEntry>> it = segCache.entrySet().iterator();
        if (!it.hasNext()) break;
        Map.Entry<String, SegEntry> eldest = it.next();
        it.remove();
        segCacheBytes = Math.max(0, segCacheBytes - eldest.getValue().body.length);
      }
      if (segCache.isEmpty()) segCacheBytes = 0;
      segCache.put(key, entry);
      segCacheBytes += entry.body.length;
    }
  }

  private boolean isVodSegmentKey(String key) {
    synchronized (nextSegMap) {
      return vodSegKeys.containsKey(key) || nextSegMap.containsKey(key);
    }
  }

  private boolean isEncryptedSegKey(String key) {
    synchronized (nextSegMap) {
      return encryptedSegKeys.containsKey(key);
    }
  }

  static int[] parseByteRange(String rangeHeader, int totalLength) {
    if (!notEmpty(rangeHeader) || totalLength <= 0) return null;
    String trimmed = rangeHeader.trim().toLowerCase(Locale.US);
    if (!trimmed.startsWith("bytes=")) return null;
    String rest = trimmed.substring(6);
    int dash = rest.indexOf('-');
    if (dash < 0) return null;
    try {
      String sPart = rest.substring(0, dash).trim(), ePart = rest.substring(dash + 1).trim();
      if (sPart.isEmpty() && ePart.isEmpty()) return null;
      int start, end;
      if (sPart.isEmpty()) {
        int suffix = Integer.parseInt(ePart);
        if (suffix <= 0) return null;
        start = Math.max(0, totalLength - suffix);
        end = totalLength - 1;
      } else {
        start = Integer.parseInt(sPart);
        end = ePart.isEmpty() ? totalLength - 1 : Math.min(totalLength - 1, Integer.parseInt(ePart));
      }
      return (start >= 0 && end >= start && start < totalLength) ? new int[] {start, end} : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private static boolean isPngBytes(byte[] buf) { return PngTsUnpacker.isPngBytes(buf); }

  public static byte[] unpackPngTs(byte[] buf) { return PngTsUnpacker.unpackPngTs(buf); }

  private static boolean isPrefetchUrlSafeBeforeEnqueue(String rawUrl) {
    return ProxySsrfGuard.isPrefetchUrlSafeBeforeEnqueue(rawUrl, activeListenPort, activeLanListenPort);
  }

  private void prefetchSegment(final NextSegSpec spec) {
    if (!running || spec == null || !isPrefetchUrlSafeBeforeEnqueue(spec.url)) return;
    final String key = segKeyOf(spec.url, spec.ua, spec.ref, spec.origin, spec.ck);
    if (getSegCache(key) != null || segInflight.containsKey(key)) return;
    ExecutorService pool = prefetchExecutor;
    if (pool == null || pool.isShutdown()) return;
    final AtomicReference<FutureTask<SegEntry>> taskRef = new AtomicReference<>();
    FutureTask<SegEntry> task = new FutureTask<>(() -> {
      try {
        if (!running) return null;
        validateUpstreamTarget(spec.url);
        int maxSingle = segMaxSingle;
        StreamConnection conn = openWithRedirects("GET", spec.url,
            buildUpstreamHeaders(spec.ua, spec.ref, spec.origin, spec.ck, null, null), 10_000);
        try {
          if (!running || conn.status != 200 || conn.contentLength > maxSingle) return null;
          byte[] payload = readUpTo(conn.stream, maxSingle + 1);
          if (payload.length < maxSingle + 1) conn.fullyRead = true;
          if (!running || payload.length == 0 || payload.length > maxSingle) return null;
          String ctype = notEmpty(conn.contentType) ? conn.contentType : "application/octet-stream";
          boolean isEncrypted = isEncryptedSegKey(key);
          boolean isDisguisedImage = IMAGE_STREAM_RE.matcher(spec.url).find()
              || ctype.toLowerCase(Locale.US).startsWith("image/")
              || PngTsUnpacker.isImageMagic(payload);
          byte[] unpacked = PngTsUnpacker.unpackDisguisedImageTs(payload, isDisguisedImage, isEncrypted, true);
          if (unpacked != null) {
            payload = unpacked;
            ctype = "video/mp2t";
          }
          if (payload.length == 0 || payload.length > maxSingle) return null;
          SegEntry entry = new SegEntry(payload, ctype, System.currentTimeMillis());
          putSegCache(key, entry);
          return entry;
        } finally {
          conn.close();
        }
      } catch (BlockedUrlException ignored) {
        return null;
      } catch (Exception ignored) {
        return null;
      } finally {
        FutureTask<SegEntry> ref = taskRef.get();
        if (ref != null) segInflight.remove(key, ref);
      }
    });
    taskRef.set(task);
    if (segInflight.putIfAbsent(key, task) != null) return;
    try {
      pool.execute(task);
    } catch (RejectedExecutionException ignored) {
      segInflight.remove(key, task);
      task.cancel(false);
    } catch (Exception ignored) {
      segInflight.remove(key, task);
      task.cancel(false);
    }
  }

  private void triggerLookahead(String key) {
    NextSegSpec n1, n2 = null, n3 = null;
    synchronized (nextSegMap) {
      n1 = nextSegMap.get(key);
      if (n1 != null) {
        n2 = nextSegMap.get(segKeyOf(n1.url, n1.ua, n1.ref, n1.origin, n1.ck));
        if (n2 != null) n3 = nextSegMap.get(segKeyOf(n2.url, n2.ua, n2.ref, n2.origin, n2.ck));
      }
    }
    if (n1 != null) prefetchSegment(n1);
    if (n2 != null) prefetchSegment(n2);
    if (n3 != null) prefetchSegment(n3);
  }

  private static NextSegSpec segSpec(String u, String ua, String ref, String origin, String baseHost, String ck) {
    return new NextSegSpec(u, ua, ref, origin, sameHostCookie(u, baseHost, ck));
  }

  private List<NextSegSpec> registerVodPrefetch(ParsedHlsVod vod, String baseUrl, String ua, String ref, String origin, String ck) {
    if (!running || vod == null) return Collections.emptyList();
    String baseHost = hostOf(baseUrl);
    String initUrl = vod.initUrl;
    List<String> segUrls = vod.segUrls;
    synchronized (nextSegMap) {
      if (!running) return Collections.emptyList();
      if (initUrl != null) {
        vodSegKeys.put(segKeyOf(initUrl, ua, ref, origin, sameHostCookie(initUrl, baseHost, ck)), Boolean.TRUE);
      }
      int limit = Math.min(segUrls.size(), VOD_SEG_MAX);
      for (int i = 0; i < limit; i++) {
        String u0 = segUrls.get(i);
        String k0 = segKeyOf(u0, ua, ref, origin, sameHostCookie(u0, baseHost, ck));
        vodSegKeys.put(k0, Boolean.TRUE);
        if (i + 1 < limit) {
          String u1 = segUrls.get(i + 1);
          nextSegMap.put(k0, segSpec(u1, ua, ref, origin, baseHost, ck));
        }
      }
    }
    List<NextSegSpec> initial = new ArrayList<>(VOD_INITIAL_PREFETCH_COUNT + 1);
    if (initUrl != null) {
      initial.add(segSpec(initUrl, ua, ref, origin, baseHost, ck));
    }
    int prefetchCount = Math.min(VOD_INITIAL_PREFETCH_COUNT, segUrls.size());
    for (int i = 0; i < prefetchCount; i++) {
      initial.add(segSpec(segUrls.get(i), ua, ref, origin, baseHost, ck));
    }
    return initial.isEmpty() ? Collections.emptyList() : Collections.unmodifiableList(initial);
  }

  private void enqueueInitialVodPrefetch(List<NextSegSpec> specs) {
    if (!running || specs == null || specs.isEmpty()) return;
    for (int i = 0; i < specs.size(); i++) {
      prefetchSegment(specs.get(i));
    }
  }

  /** Seed manifestCache directly from a probe response (eliminates duplicate master fetch + starts top-variant prewarm immediately). */
  public void seedManifest(final String targetUrl, final String rawText, final Map<String, String> headers) {
    seedManifest(targetUrl, rawText, headers, true);
  }

  /** Seed manifestCache directly from a probe response; when allowChildPrewarm is false, defers child/segment fetches until prewarm() or playback. */
  public void seedManifest(final String targetUrl, final String rawText, final Map<String, String> headers, final boolean allowChildPrewarm) {
    String localBase = getBaseUrl();
    if (!running || localBase.isEmpty() || !isHttpUrl(targetUrl) || rawText == null || rawText.isEmpty() || rawText.length() > MAX_TEXT_BYTES) return;
    if (!isPrefetchUrlSafeBeforeEnqueue(targetUrl)) return;
    String ua = DEFAULT_UA, ref = "", origin = "", ck = "";
    if (headers != null) {
      for (Map.Entry<String, String> e : headers.entrySet()) {
        if (e.getKey() == null || e.getValue() == null) continue;
        String k = e.getKey().toLowerCase(Locale.US);
        if ("user-agent".equals(k) && !e.getValue().isEmpty()) ua = e.getValue();
        else if ("referer".equals(k)) ref = e.getValue();
        else if ("origin".equals(k)) origin = e.getValue();
        else if ("cookie".equals(k)) ck = e.getValue();
      }
    }
    if (origin.isEmpty() && !ref.isEmpty()) origin = originOf(ref);
    String manifestKey = localBase + "\0" + segKeyOf(targetUrl, ua, ref, origin, ck);
    ManifestEntry existing = getManifestCache(manifestKey);
    if (existing != null) {
      if (allowChildPrewarm) triggerManifestEntryPrewarm(existing, ua, ref, origin, ck);
      return;
    }
    String clean = rawText.startsWith("\uFEFF") ? rawText.substring(1) : rawText;
    if (clean.trim().startsWith("#EXTM3U")) {
      rewriteAndCacheHls(rawText, targetUrl, localBase, manifestKey, 200, ua, ref, origin, ck, true, allowChildPrewarm);
    } else if (clean.contains("<MPD")) {
      rewriteAndCacheMpd(rawText, targetUrl, localBase, manifestKey, 200, ua, ref, origin, ck, true, allowChildPrewarm);
    }
  }

  /** Proactively warm a winning HLS/DASH manifest (and top HLS variant + first 3 VOD segments). */
  public void prewarm(final String targetUrl, final Map<String, String> headers) {
    prewarmDepth(targetUrl, headers, 0);
  }

  private RangeHeadEntry getRangeHeadCache(String key) {
    long now = System.currentTimeMillis();
    synchronized (rangeHeadCache) {
      RangeHeadEntry e = rangeHeadCache.get(key);
      if (e == null) return null;
      if (now - e.at >= RANGE_HEAD_TTL_MS) {
        rangeHeadCache.remove(key);
        rangeHeadCacheBytes = Math.max(0, rangeHeadCacheBytes - e.body.length);
        return null;
      }
      return e;
    }
  }

  private void putRangeHeadCache(String key, RangeHeadEntry entry) {
    if (entry == null || entry.body.length == 0 || entry.body.length > RANGE_HEAD_CHUNK_BYTES || entry.totalSize <= 0L) return;
    synchronized (rangeHeadCache) {
      RangeHeadEntry prev = rangeHeadCache.remove(key);
      if (prev != null) rangeHeadCacheBytes = Math.max(0, rangeHeadCacheBytes - prev.body.length);
      while ((rangeHeadCache.size() >= RANGE_HEAD_CACHE_MAX || rangeHeadCacheBytes + entry.body.length > RANGE_HEAD_CACHE_MAX_BYTES)
          && !rangeHeadCache.isEmpty()) {
        Iterator<Map.Entry<String, RangeHeadEntry>> it = rangeHeadCache.entrySet().iterator();
        if (!it.hasNext()) break;
        Map.Entry<String, RangeHeadEntry> old = it.next();
        rangeHeadCacheBytes = Math.max(0, rangeHeadCacheBytes - old.getValue().body.length);
        it.remove();
      }
      rangeHeadCache.put(key, entry);
      rangeHeadCacheBytes += entry.body.length;
    }
  }

  private static long[] parseLongByteRange(String rangeHeader, long totalLength) {
    if (!notEmpty(rangeHeader) || totalLength <= 0L) return null;
    String trimmed = rangeHeader.trim().toLowerCase(Locale.US);
    if (!trimmed.startsWith("bytes=")) return null;
    String rest = trimmed.substring(6).split(",")[0].trim();
    int dash = rest.indexOf('-');
    if (dash < 0) return null;
    try {
      String sPart = rest.substring(0, dash).trim(), ePart = rest.substring(dash + 1).trim();
      if (sPart.isEmpty()) return null;
      long start = Long.parseLong(sPart);
      long end = ePart.isEmpty() ? totalLength - 1L : Math.min(totalLength - 1L, Long.parseLong(ePart));
      return (start >= 0L && end >= start && start < totalLength) ? new long[] {start, end} : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private void prewarmDepth(final String targetUrl, final Map<String, String> headers, final int depth) {
    ExecutorService pool = prefetchExecutor;
    String localBase = getBaseUrl();
    if (!running || depth > 1 || pool == null || pool.isShutdown() || localBase.isEmpty()
        || !isHttpUrl(targetUrl)) return;
    String uaTmp = DEFAULT_UA, refTmp = "", originTmp = "", ckTmp = "";
    if (headers != null) {
      for (Map.Entry<String, String> e : headers.entrySet()) {
        if (e.getKey() == null || e.getValue() == null) continue;
        String k = e.getKey().toLowerCase(Locale.US);
        if ("user-agent".equals(k) && !e.getValue().isEmpty()) uaTmp = e.getValue();
        else if ("referer".equals(k)) refTmp = e.getValue();
        else if ("origin".equals(k)) originTmp = e.getValue();
        else if ("cookie".equals(k)) ckTmp = e.getValue();
      }
    }
    if (originTmp.isEmpty() && !refTmp.isEmpty()) originTmp = originOf(refTmp);
    final String ua = uaTmp, ref = refTmp, origin = originTmp, ck = ckTmp;
    final String segKey = segKeyOf(targetUrl, ua, ref, origin, ck);
    if (isBinaryNonManifestUrl(targetUrl)) {
      if (depth != 0) return;
      final String headKey = "head:" + segKey;
      if (getRangeHeadCache(segKey) != null || !prewarmInflight.add(headKey)) return;
      try {
        pool.execute(() -> {
          try {
            if (!running) return;
            HttpResult res = httpRequestWithRetry(
                "GET",
                targetUrl,
                buildUpstreamHeaders(ua, ref, origin, ck, "bytes=0-" + (RANGE_HEAD_CHUNK_BYTES - 1), "identity"),
                RANGE_HEAD_CHUNK_BYTES,
                5500,
                true);
            if (!running || res.status != 206 || res.body.length == 0 || res.body.length > RANGE_HEAD_CHUNK_BYTES) return;
            String cr = res.contentRange != null ? res.contentRange.trim() : "";
            if (!cr.toLowerCase(Locale.US).startsWith("bytes 0-")) return;
            long total = parseTotalBytesFromProbe(res);
            if (total <= 0L) return;
            String ct = notEmpty(res.contentType) ? res.contentType : "application/octet-stream";
            putRangeHeadCache(segKey, new RangeHeadEntry(res.body, ct, total, System.currentTimeMillis()));
          } catch (Exception ignored) {
          } finally {
            prewarmInflight.remove(headKey);
          }
        });
      } catch (Exception ignored) {
        prewarmInflight.remove(headKey);
      }
      return;
    }
    final String manifestKey = localBase + "\0" + segKey;
    ManifestEntry cached = getManifestCache(manifestKey);
    if (cached != null) {
      triggerManifestEntryPrewarm(cached, ua, ref, origin, ck);
      return;
    }
    if (!prewarmInflight.add(manifestKey)) return;

    try {
      pool.execute(() -> {
        try {
          if (!running) return;
          HttpResult res = httpFetchBytes(targetUrl, buildUpstreamHeaders(ua, ref, origin, ck, null, "gzip"), 2 * 1024 * 1024, 5500);
          if (!running || res.status < 200 || res.status >= 400 || res.body.length == 0) return;
          String finalUrl = notEmpty(res.finalUrl) ? res.finalUrl : targetUrl;
          String text = new String(res.body, StandardCharsets.UTF_8);
          String clean = text.startsWith("\uFEFF") ? text.substring(1) : text;
          if (clean.trim().startsWith("#EXTM3U")) {
            rewriteAndCacheHls(text, finalUrl, localBase, manifestKey, res.status, ua, ref, origin, ck, true, depth == 0);
          } else if (clean.contains("<MPD")) {
            rewriteAndCacheMpd(text, finalUrl, localBase, manifestKey, res.status, ua, ref, origin, ck, true);
          }
        } catch (Exception ignored) {
        } finally {
          prewarmInflight.remove(manifestKey);
        }
      });
    } catch (Exception ignored) {
      prewarmInflight.remove(manifestKey);
    }
  }

  static String pickBestHlsVariantUrl(String masterText, String baseUrl) {
    return ManifestRewriter.pickBestHlsVariantUrl(masterText, baseUrl);
  }

  private static long pipe(InputStream in, OutputStream out) throws IOException {
    byte[] buf = acquireTransferBuf();
    long total = 0L;
    try {
      int n;
      while ((n = in.read(buf)) != -1) {
        out.write(buf, 0, n);
        total += n;
      }
      return total;
    } finally {
      releaseTransferBuf(buf);
    }
  }

  private static byte[] concat(byte[] a, byte[] b) {
    byte[] res = new byte[a.length + b.length];
    System.arraycopy(a, 0, res, 0, a.length);
    System.arraycopy(b, 0, res, a.length, b.length);
    return res;
  }

  private static void sendOptions(OutputStream out, boolean allowPublicCors, String trustedLocalOrigin, boolean keepAlive) throws IOException {
    writeHeaders(out, 204, "No Content", Collections.singletonMap("Access-Control-Max-Age", "86400"), -1, allowPublicCors, trustedLocalOrigin, keepAlive);
    out.flush();
  }

  private static void sendJson(OutputStream out, String method, int status, String json, boolean allowPublicCors, String trustedLocalOrigin, boolean keepAlive) throws IOException {
    sendPayload(out, method, status, "application/json; charset=utf-8", "no-store", null,
        json.getBytes(StandardCharsets.UTF_8), allowPublicCors, trustedLocalOrigin, keepAlive);
  }

  private static void sendPayload(OutputStream out, String method, int status, String contentType, String cacheControl,
      String acceptRanges, byte[] body, boolean allowPublicCors, String trustedLocalOrigin, boolean keepAlive) throws IOException {
    Map<String, String> h = new LinkedHashMap<>(4);
    if (notEmpty(contentType)) h.put("Content-Type", contentType);
    if (notEmpty(cacheControl)) h.put("Cache-Control", cacheControl);
    if (notEmpty(acceptRanges)) h.put("Accept-Ranges", acceptRanges);
    writeHeaders(out, status, reasonPhrase(status), h, body.length, allowPublicCors, trustedLocalOrigin, keepAlive);
    if (body.length > 0 && !"HEAD".equals(method)) out.write(body);
    out.flush();
  }

  private static void writeHeaders(OutputStream out, int status, String reason, Map<String, String> headers,
      long contentLength, boolean allowPublicCors, String trustedLocalOrigin, boolean keepAlive) throws IOException {
    StringBuilder sb = new StringBuilder(256);
    sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
    if (allowPublicCors) {
      sb.append(PUBLIC_CORS_HEADERS);
    } else if (trustedLocalOrigin != null && !trustedLocalOrigin.isEmpty()) {
      sb.append("Access-Control-Allow-Origin: ").append(trustedLocalOrigin).append(LOCAL_CORS_TAIL);
    }
    sb.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n");
    if (keepAlive) sb.append("Keep-Alive: timeout=10, max=").append(MAX_KEEP_ALIVE_REQUESTS).append("\r\n");
    if (contentLength >= 0 && status != 204) sb.append("Content-Length: ").append(contentLength).append("\r\n");
    for (Map.Entry<String, String> e : headers.entrySet()) {
      if (notEmpty(e.getValue())) {
        sb.append(e.getKey()).append(": ").append(sanitizeHeaderValue(e.getValue())).append("\r\n");
      }
    }
    sb.append("\r\n");
    out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
  }

  private static String reasonPhrase(int code) {
    switch (code) {
      case 200: return "OK"; case 204: return "No Content"; case 206: return "Partial Content";
      case 400: return "Bad Request"; case 403: return "Forbidden"; case 404: return "Not Found";
      case 405: return "Method Not Allowed"; case 416: return "Range Not Satisfiable";
      case 431: return "Request Header Fields Too Large";
      case 502: return "Bad Gateway"; case 503: return "Service Unavailable"; case 504: return "Gateway Timeout";
      default: return "OK";
    }
  }

  private static String jsonString(String s) {
    return s == null ? "\"\"" : "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "") + "\"";
  }
}
