package app.easyplay.mobile;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.regex.*;
import java.util.zip.GZIPInputStream;
import java.util.zip.Inflater;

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
  private static final int MAX_COMPRESSED_ITXT_CHUNKS = 64;
  private static final int STREAM_BUF_SIZE = 64 * 1024;
  private static final int DEFAULT_BUF_POOL_MAX = 12;
  private static final int LOW_RAM_BUF_POOL_MAX = 6;
  private static final ArrayBlockingQueue<byte[]> TRANSFER_BUF_POOL = new ArrayBlockingQueue<>(DEFAULT_BUF_POOL_MAX);
  private static volatile int transferBufPoolMax = DEFAULT_BUF_POOL_MAX;
  private static final int PROBE_MAX_BYTES = 16 * 1024;
  private static final int DEFAULT_TIMEOUT_MS = 18_000;
  private static final int TS_PKT = 188;
  private static final byte TS_SYNC = 0x47;
  private static final byte[] PNG_SIG = {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
  private static final String DEFAULT_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
  private static final String PUBLIC_CORS_HEADERS =
      "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\n"
          + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\n"
          + "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n";
  private static final String LOCAL_CORS_TAIL =
      "\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\n";

  private static final Pattern LINE_SPLIT_RE = Pattern.compile("\\r?\\n");
  private static final Pattern WS_RE = Pattern.compile("\\s+");
  private static final Pattern IMAGE_STREAM_RE = Pattern.compile(
      "\\.(?:png|jpe?g|webp|gif)(?:\\?|#|$)|//(?:[^/]+\\.)?(?:imgur\\.com|catbox\\.moe|imgbb\\.|iili\\.io|pixhost\\.)",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_URI_RE = Pattern.compile("URI=\"([^\"]+)\"");
  private static final Pattern HLS_BANDWIDTH_RE = Pattern.compile("BANDWIDTH=(\\d+)", Pattern.CASE_INSENSITIVE);
  private static final Pattern HLS_RES_RE = Pattern.compile("RESOLUTION=(\\d+)x(\\d+)", Pattern.CASE_INSENSITIVE);
  private static final Pattern SAFE_HOST_RE = Pattern.compile("^[A-Za-z0-9.\\-:\\[\\]]{1,255}$");
  private static final Pattern TRUSTED_LOCAL_ORIGIN_RE = Pattern.compile(
      "^(?:https?://(?:localhost|127\\.0\\.0\\.1)(?::\\d{1,5})?|capacitor://localhost)$",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_FIRST_BASE_RE = Pattern.compile("<BaseURL\\b[^>]*>([^<]+)</BaseURL>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_BASE_FULL_RE = Pattern.compile("<BaseURL\\b([^>]*)>([^<]+)</BaseURL>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MPD_ATTR_RE = Pattern.compile("\\b(initialization|media|sourceURL|xlink:href)\\s*=\\s*\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
  private static final Pattern DASH_TMPL_RE = Pattern.compile("\\$[A-Za-z0-9_%-]+\\$");
  private static final Pattern DASH_HEIGHT_RE = Pattern.compile("height=\"(\\d+)\"");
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
  private static final Pattern CONTENT_RANGE_COMPLETE_RE = Pattern.compile("(?i)^bytes\\s+0-(\\d+)/(\\d+)$");

  private static final int MANIFEST_CACHE_MAX = 48;
  private static final long MANIFEST_CACHE_TTL_MS = 60_000L;
  private static final int SEG_CACHE_MAX_ITEMS = 28;
  private static final int DEFAULT_SEG_CACHE_MAX_BYTES = 40 * 1024 * 1024;
  private static final int LOW_RAM_SEG_CACHE_MAX_BYTES = 12 * 1024 * 1024;
  private static final int DEFAULT_SEG_MAX_SINGLE = 10 * 1024 * 1024;
  private static final int LOW_RAM_SEG_MAX_SINGLE = 6 * 1024 * 1024;
  private static final long SEG_CACHE_TTL_MS = 120_000L;
  private static final int NEXT_SEG_MAX = 2048;
  private static final int VOD_SEG_MAX = 2048;
  private static final int VOD_INITIAL_PREFETCH_COUNT = 3;
  private static final long DNS_SAFETY_CACHE_TTL_MS = 60_000L;
  private static final int DNS_SAFETY_CACHE_MAX = 256;
  private static final ConcurrentHashMap<String, Long> DNS_SAFE_CACHE = new ConcurrentHashMap<>();

  private static volatile int unpngMaxBytes = DEFAULT_UNPNG_MAX_BYTES;
  private static volatile int segCacheMaxBytes = DEFAULT_SEG_CACHE_MAX_BYTES;
  private static volatile int segMaxSingle = DEFAULT_SEG_MAX_SINGLE;
  private static volatile int activeListenPort = 0;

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
    ManifestEntry(byte[] bodyBytes, String ct, int s, long at, List<NextSegSpec> initialPrefetch) {
      this.bodyBytes = bodyBytes != null ? bodyBytes : new byte[0];
      this.contentType = ct;
      this.status = s;
      this.at = at;
      this.initialPrefetch = initialPrefetch != null ? initialPrefetch : Collections.emptyList();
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

  private static final class NextSegSpec {
    final String url, ua, ref, origin, ck;
    NextSegSpec(String u, String ua, String ref, String o, String ck) { this.url = u; this.ua = ua; this.ref = ref; this.origin = o; this.ck = ck; }
  }

  public static final class HttpResult {
    public final int status;
    public final String contentType, finalUrl, contentRange;
    public final byte[] body;
    public final long ttfbMs;
    public HttpResult(int status, String contentType, String finalUrl, byte[] body, long ttfbMs) {
      this(status, contentType, finalUrl, body, ttfbMs, "");
    }
    public HttpResult(int status, String contentType, String finalUrl, byte[] body, long ttfbMs, String contentRange) {
      this.status = status; this.contentType = contentType != null ? contentType : "";
      this.finalUrl = finalUrl != null ? finalUrl : ""; this.body = body != null ? body : new byte[0];
      this.ttfbMs = ttfbMs; this.contentRange = contentRange != null ? contentRange : "";
    }
  }

  public static final class ProbeResult {
    public final boolean ok;
    public final String finalUrl, type, qualityLabel, manifestText;
    public final int height;
    public final long ttfbMs;
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs) {
      this(ok, finalUrl, type, height, qualityLabel, ttfbMs, null);
    }
    public ProbeResult(boolean ok, String finalUrl, String type, int height, String qualityLabel, long ttfbMs, String manifestText) {
      this.ok = ok; this.finalUrl = finalUrl; this.type = type; this.height = height;
      this.qualityLabel = qualityLabel; this.ttfbMs = ttfbMs; this.manifestText = manifestText;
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

  public static void setLowRamMode(boolean lowRam) {
    unpngMaxBytes = lowRam ? LOW_RAM_UNPNG_MAX_BYTES : DEFAULT_UNPNG_MAX_BYTES;
    segCacheMaxBytes = lowRam ? LOW_RAM_SEG_CACHE_MAX_BYTES : DEFAULT_SEG_CACHE_MAX_BYTES;
    segMaxSingle = lowRam ? LOW_RAM_SEG_MAX_SINGLE : DEFAULT_SEG_MAX_SINGLE;
    transferBufPoolMax = lowRam ? LOW_RAM_BUF_POOL_MAX : DEFAULT_BUF_POOL_MAX;
    while (TRANSFER_BUF_POOL.size() > transferBufPoolMax && TRANSFER_BUF_POOL.poll() != null) {
      // trim pooled buffers for low-RAM devices
    }
  }

  private static byte[] acquireTransferBuf() {
    byte[] buf = TRANSFER_BUF_POOL.poll();
    return buf != null ? buf : new byte[STREAM_BUF_SIZE];
  }

  private static void releaseTransferBuf(byte[] buf) {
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
    lanExposed = bindLan;
    running = true;
    executor = createDaemonPool(8, 24, 64, "EasyPlayProxyWorker", new ThreadPoolExecutor.AbortPolicy());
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
                sendJson(client.getOutputStream(), "GET", 503, "{\"error\":\"proxy busy\"}", true, null);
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
      startAcceptLoop(sock, "EasyPlayLanProxy");
      return;
    }
    if (lanSocket != null) {
      try { lanSocket.close(); } catch (IOException ignored) {}
      lanSocket = null;
      lanPort = 0;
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
    port = 0;
    if (activeListenPort == prevPort) activeListenPort = 0;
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
    synchronized (nextSegMap) { nextSegMap.clear(); vodSegKeys.clear(); }
    TRANSFER_BUF_POOL.clear();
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
      String requestLine = readLine(in);
      if (requestLine == null || requestLine.trim().isEmpty()) return;
      String[] parts = requestLine.split(" ");
      if (parts.length < 2) {
        sendJson(trackedOut, "GET", 400, "{\"error\":\"bad request\"}", false, null);
        return;
      }
      String method = parts[0].toUpperCase(Locale.US);
      String rawTarget = parts[1];

      Map<String, String> clientHeaders = new HashMap<>(16);
      String line;
      int headerCount = 0;
      while ((line = readLine(in)) != null && !line.isEmpty()) {
        if (++headerCount > MAX_CLIENT_HEADERS) {
          sendJson(trackedOut, "GET", 431, "{\"error\":\"too many headers\"}", false, null);
          return;
        }
        int colon = line.indexOf(':');
        if (colon > 0) {
          clientHeaders.put(line.substring(0, colon).trim().toLowerCase(Locale.US), line.substring(colon + 1).trim());
        }
      }

      int qIdx = rawTarget.indexOf('?');
      String pathOnly = qIdx >= 0 ? rawTarget.substring(0, qIdx) : rawTarget;
      String rawQuery = qIdx >= 0 ? rawTarget.substring(qIdx + 1) : "";
      InetAddress remoteAddr = client.getInetAddress();
      boolean isLoopback = remoteAddr != null && remoteAddr.isLoopbackAddress();
      String localOrigin = resolveTrustedLocalOrigin(clientHeaders.get("origin"));

      if ("/api/fetch".equals(pathOnly)) {
        if (!isLoopback) { sendJson(trackedOut, method, 403, "{\"error\":\"loopback only\"}", false, null); return; }
        if ("OPTIONS".equals(method)) { sendOptions(trackedOut, false, localOrigin); return; }
        handleFetch(method, parseQuery(rawQuery), localOrigin, trackedOut);
        return;
      }
      if ("OPTIONS".equals(method)) { sendOptions(trackedOut, true, null); return; }
      if ("/api/health".equals(pathOnly)) { sendJson(trackedOut, method, 200, "{\"ok\":true,\"proxy\":true}", true, null); return; }

      Map<String, String> query = parseQuery(rawQuery);
      if ("/api/proxy".equals(pathOnly)) { handleStreamProxy(method, query, clientHeaders, trackedOut); return; }
      if (pathOnly.startsWith("/api/downloads/") && pathOnly.endsWith("/file")) {
        if (!isLoopback) { sendJson(trackedOut, method, 403, "{\"error\":\"loopback only\"}", false, null); return; }
        handleDownloadFile(method, pathOnly, clientHeaders.get("range"), trackedOut);
        return;
      }
      StremioHost host = stremioHost;
      if (host != null && pathOnly.startsWith("/stremio")) {
        handleStremio(method, host, pathOnly, clientHeaders.get("host"), isLoopback, trackedOut);
        return;
      }
      sendJson(trackedOut, method, 404, "{\"error\":\"not found\"}", true, null);
    } catch (BlockedUrlException blocked) {
      if (trackedOut != null && !trackedOut.hasWritten()) {
        try { sendJson(trackedOut, "GET", 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", false, null); } catch (IOException ignored) {}
      }
    } catch (Exception e) {
      if (trackedOut != null && !trackedOut.hasWritten()) {
        try { sendJson(trackedOut, "GET", 502, "{\"error\":" + jsonString(e.getMessage()) + "}", false, null); } catch (IOException ignored) {}
      }
    } finally {
      try { client.close(); } catch (IOException ignored) {}
    }
  }

  private void handleDownloadFile(String method, String pathOnly, String rangeHdr, OutputStream out) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null);
      return;
    }
    NativeDownloader dl = nativeDownloader;
    if (dl == null) { sendJson(out, method, 404, "{\"error\":\"downloader unavailable\"}", true, null); return; }
    String id = pathOnly.substring("/api/downloads/".length(), pathOnly.length() - "/file".length());
    try { id = URLDecoder.decode(id, "UTF-8"); } catch (Exception ignored) {}
    File file = dl.resolveCompletedFile(id);
    if (file == null || !file.exists()) { sendJson(out, method, 404, "{\"error\":\"file not found\"}", true, null); return; }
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
      writeHeaders(out, 416, reasonPhrase(416), h416, 0L, true, null);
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
    hdr.append("Connection: close\r\n\r\n");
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

  private void handleStremio(String method, StremioHost host, String pathOnly, String requestHost, boolean isLoopback, OutputStream out) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null);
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
    if (base.isEmpty()) { sendJson(out, method, 503, "{\"error\":\"proxy not ready\"}", true, null); return; }

    if ("/stremio/info".equals(path)) { sendJson(out, method, 200, host.infoJson(base), true, null); return; }
    if ("manifest.json".equals(tail)) { sendJson(out, method, 200, host.manifest(base, configToken), true, null); return; }
    if ("configure".equals(tail)) {
      sendPayload(out, method, 200, "text/html; charset=utf-8", "no-store", null,
          host.configureHtml(base, configToken).getBytes(StandardCharsets.UTF_8), true, null);
      return;
    }
    if (tail.startsWith("stream/")) {
      String[] seg = tail.split("/");
      if (seg.length < 3) { sendJson(out, method, 200, "{\"streams\":[]}", true, null); return; }
      StringBuilder idSb = new StringBuilder(seg[2]);
      for (int i = 3; i < seg.length; i++) idSb.append('/').append(seg[i]);
      sendJson(out, method, 200, host.streams(base, configToken, seg[1], idSb.toString()), true, null);
      return;
    }
    sendJson(out, method, 404, "{\"error\":\"not found\"}", true, null);
  }

  private void handleFetch(String method, Map<String, String> query, String localOrigin, OutputStream out) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, method, 405, "{\"error\":\"method not allowed\"}", false, localOrigin);
      return;
    }
    String target = query.get("url");
    if (!isHttpUrl(target)) {
      sendJson(out, method, 400, "{\"error\":\"invalid url\"}", false, localOrigin);
      return;
    }
    Map<String, String> reqHeaders = buildUpstreamHeaders(
        notEmpty(query.get("ua")) ? query.get("ua") : DEFAULT_UA,
        query.get("ref"), query.get("origin"), query.get("ck"), null, "gzip");
    HttpResult res;
    try {
      res = httpRequestWithRetry(method, target, reqHeaders, 8 * 1024 * 1024, DEFAULT_TIMEOUT_MS, false);
    } catch (BlockedUrlException blocked) {
      sendJson(out, method, 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", false, localOrigin);
      return;
    }
    byte[] body = "HEAD".equals(method) ? new byte[0] : res.body;
    sendPayload(out, method, res.status, notEmpty(res.contentType) ? res.contentType : null, "no-store", null, body, false, localOrigin);
  }

  private void handleStreamProxy(String method, Map<String, String> query, Map<String, String> clientHeaders, OutputStream out) throws IOException {
    if (!"GET".equals(method) && !"HEAD".equals(method)) {
      sendJson(out, "GET", 405, "{\"error\":\"method not allowed\"}", true, null);
      return;
    }
    String target = query.get("url");
    if (!isHttpUrl(target)) {
      sendJson(out, "GET", 400, "{\"error\":\"invalid url\"}", true, null);
      return;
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
    String proxyBase = cleanHost.isEmpty() ? getBaseUrl() : "http://" + cleanHost;
    String segKey = segKeyOf(target, ua, ref, origin, ck);
    String manifestKey = proxyBase + "\0" + segKey;

    if ("GET".equals(method)) {
      if (!notEmpty(clientRange)) {
        ManifestEntry mHit = getManifestCache(manifestKey);
        if (mHit != null) {
          enqueueInitialVodPrefetch(mHit.initialPrefetch);
          sendPayload(out, method, mHit.status, mHit.contentType, "no-store", "none", mHit.bodyBytes, true, null);
          return;
        }
      }
      SegEntry sHit = getSegCache(segKey);
      if (sHit == null) {
        Future<SegEntry> pending = segInflight.get(segKey);
        if (pending != null) { try { sHit = pending.get(12, TimeUnit.SECONDS); } catch (Exception ignored) {} }
      }
      if (sHit != null) {
        triggerLookahead(segKey);
        writeRangedPayload(out, sHit.body, sHit.contentType, clientRange);
        return;
      }
    }

    StreamConnection conn;
    try {
      conn = openWithRedirectsAndRetry(method, target, reqHeaders, DEFAULT_TIMEOUT_MS);
    } catch (BlockedUrlException blocked) {
      sendJson(out, "GET", 403, "{\"error\":" + jsonString(blocked.getMessage()) + "}", true, null);
      return;
    }
    try {
      handleStreamConnection(method, target, ua, ref, origin, ck, clientRange, proxyBase, segKey, manifestKey, conn, out);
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
      boolean looksPng = lowerCtype.startsWith("image/") || maybeImageUrl || isPngBytes(first);
      String peekRaw = new String(first, StandardCharsets.UTF_8);
      String peek = (peekRaw.startsWith("\uFEFF") ? peekRaw.substring(1) : peekRaw).trim();
      boolean looksBinaryMedia = isBinaryMediaMagic(first);
      boolean isHls = !looksPng && !looksBinaryMedia
          && (peek.startsWith("#EXTM3U") || ((looksM3u8Url || looksLikeM3u8Lower(lowerFinal) || lowerCtype.contains("mpegurl")) && peek.contains("#EXTM3U")));
      boolean isMpd = !isHls && !looksPng && !looksBinaryMedia
          && (peek.startsWith("<MPD") || (peek.startsWith("<?xml") && peek.contains("<MPD"))
              || ((looksMpdUrl || looksLikeMpdLower(lowerFinal) || lowerCtype.contains("dash+xml")) && peek.contains("<MPD")));

      if (looksPng && isPngBytes(first)) {
        triggerLookahead(segKey);
        byte[] rest = readAllCapped(conn.stream, Math.max(0, unpngMaxBytes - first.length));
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"image payload too large\"}", true, null); return; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        byte[] ts = unpackPngTs(full);
        if (ts != null) {
          if (isVodSegmentKey(segKey) && ts.length <= segMaxSingle) {
            putSegCache(segKey, new SegEntry(ts, "video/mp2t", System.currentTimeMillis()));
          }
          writeRangedPayload(out, ts, "video/mp2t", clientRange);
          return;
        }
        sendRawConn(out, conn, full, false, clientRange);
        return;
      }

      // Disguised segment with a fake/junk prefix (JPEG/GIF/BMP header, padding, or other bytes
      // before the first MPEG-TS sync) — hls.js/ExoPlayer otherwise fail with fragParsingError.
      if (!isHls && !isMpd && !notEmpty(clientRange) && "GET".equals(method) && conn.status < 400
          && first.length > 0 && (first[0] & 0xFF) != 0x47 && !isBinaryMediaMagic(first)
          && (looksPng || isSegmentPath(lowerTarget) || isSegmentPath(lowerFinal) || isVodSegmentKey(segKey))) {
        triggerLookahead(segKey);
        byte[] rest = readAllCapped(conn.stream, Math.max(0, unpngMaxBytes - first.length));
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"segment payload too large\"}", true, null); return; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        int off = findTsSyncOffset(full, TS_SYNC_SCAN_BYTES);
        if (off > 0) {
          byte[] ts = java.util.Arrays.copyOfRange(full, off, full.length);
          if (isVodSegmentKey(segKey) && ts.length <= segMaxSingle) {
            putSegCache(segKey, new SegEntry(ts, "video/mp2t", System.currentTimeMillis()));
          }
          writeRangedPayload(out, ts, "video/mp2t", clientRange);
          return;
        }
        sendRawConn(out, conn, full, false, clientRange);
        return;
      }

      if (isHls || isMpd) {
        byte[] rest = readAllCapped(conn.stream, MAX_TEXT_BYTES - first.length);
        if (rest == null) { sendJson(out, "GET", 502, "{\"error\":\"manifest too large\"}", true, null); return; }
        conn.fullyRead = true;
        byte[] full = concat(first, rest);
        String text = new String(full, StandardCharsets.UTF_8);
        if (isHls && text.contains("#EXTM3U")) {
          byte[] rewrittenBytes = rewriteAndCacheHls(text, finalUrl, proxyBase, manifestKey, conn.status, ua, ref, origin, ck, "GET".equals(method));
          sendPayload(out, method, conn.status, "application/vnd.apple.mpegurl; charset=utf-8", "no-store", "none", rewrittenBytes, true, null);
          return;
        }
        if (isMpd && text.contains("<MPD")) {
          byte[] rewrittenBytes = rewriteAndCacheMpd(text, finalUrl, proxyBase, manifestKey, conn.status, ua, ref, origin, ck, "GET".equals(method));
          sendPayload(out, method, conn.status, "application/dash+xml; charset=utf-8", "no-store", null, rewrittenBytes, true, null);
          return;
        }
        sendRawConn(out, conn, full, false, clientRange);
        return;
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
      streamConnAndCache(out, conn, segKey, sniffedPrefix, clientRange);
    } else {
      streamConn(out, method, conn, sniffedPrefix, clientRange);
    }
  }

  private void sendRawConn(OutputStream out, StreamConnection conn, byte[] prefix, boolean pipeRest, String clientRange) throws IOException {
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), pipeRest ? conn.contentLength : prefix.length, true, null);
    if (prefix.length > 0) out.write(prefix);
    if (pipeRest) {
      pipe(conn.stream, out);
      conn.fullyRead = true;
    }
    out.flush();
  }

  private static boolean isVodHlsPlaylist(String text) {
    if (text == null || text.isEmpty()) return false;
    if (text.contains("#EXT-X-STREAM-INF")) return false;
    return text.contains("#EXT-X-ENDLIST") || text.contains("#EXT-X-PLAYLIST-TYPE:VOD");
  }

  /** Reorder #EXT-X-STREAM-INF blocks highest resolution/bandwidth first so players start at peak quality on Frame 1. */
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
      String abs = resolveRelUrl(um.group(1), baseUrl);
      if (!isHttpUrl(abs)) continue;
      if (upper.contains("DEFAULT=YES")) return abs;
      if (fallback.isEmpty() && upper.contains("AUTOSELECT=YES")) fallback = abs;
      else if (fallback.isEmpty()) fallback = abs;
    }
    return fallback;
  }

  private void prewarmMasterChildren(String masterText, String finalUrl, String ua, String ref, String origin, String ck) {
    String bestVar = pickBestHlsVariantUrl(masterText, finalUrl);
    String audioUrl = pickDefaultHlsAudioUrl(masterText, finalUrl);
    String baseHost = hostOf(finalUrl);
    if (isHttpUrl(bestVar) && !bestVar.equals(finalUrl)) {
      Map<String, String> vh = new LinkedHashMap<>(4);
      vh.put("user-agent", ua);
      if (!ref.isEmpty()) vh.put("referer", ref);
      if (!origin.isEmpty()) vh.put("origin", origin);
      String varCk = sameHostCookie(bestVar, baseHost, ck);
      if (notEmpty(varCk)) vh.put("cookie", varCk);
      prewarmDepth(bestVar, vh, 1);
    }
    if (isHttpUrl(audioUrl) && !audioUrl.equals(finalUrl) && !audioUrl.equals(bestVar)) {
      Map<String, String> ah = new LinkedHashMap<>(4);
      ah.put("user-agent", ua);
      if (!ref.isEmpty()) ah.put("referer", ref);
      if (!origin.isEmpty()) ah.put("origin", origin);
      String audCk = sameHostCookie(audioUrl, baseHost, ck);
      if (notEmpty(audCk)) ah.put("cookie", audCk);
      prewarmDepth(audioUrl, ah, 1);
    }
  }

  byte[] rewriteAndCacheHls(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache) {
    return rewriteAndCacheHls(text, finalUrl, proxyBase, manifestKey, status, ua, ref, origin, ck, canCache, true);
  }

  private byte[] rewriteAndCacheHls(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache, boolean allowMasterPrewarm) {
    boolean isVod = isVodHlsPlaylist(text);
    boolean isMaster = text.contains("#EXT-X-STREAM-INF");
    boolean hasByteRange = text.contains("#EXT-X-BYTERANGE") || text.contains("BYTERANGE=");
    ParsedHlsVod parsedVod = (canCache && isVod && !hasByteRange) ? new ParsedHlsVod() : null;
    String rewritten = rewriteM3u8(text, finalUrl, proxyBase, ua, ref, origin, ck, parsedVod);
    if (isMaster) rewritten = sortHlsMasterHighestFirst(rewritten);
    byte[] rewrittenBytes = rewritten.getBytes(StandardCharsets.UTF_8);
    List<NextSegSpec> initialPrefetch = parsedVod != null
        ? registerVodPrefetch(parsedVod, finalUrl, ua, ref, origin, ck)
        : Collections.emptyList();
    if (canCache && (isVod || isMaster)) {
      putManifestCache(manifestKey, new ManifestEntry(
          rewrittenBytes, "application/vnd.apple.mpegurl; charset=utf-8", status, System.currentTimeMillis(), initialPrefetch));
    }
    if (!initialPrefetch.isEmpty()) {
      enqueueInitialVodPrefetch(initialPrefetch);
    } else if (canCache && allowMasterPrewarm && isMaster && running) {
      prewarmMasterChildren(text, finalUrl, ua, ref, origin, ck);
    }
    return rewrittenBytes;
  }

  /** Reorder DASH <Representation> blocks highest resolution/bandwidth first inside each <AdaptationSet>. */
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

  /** Extract top video + default audio DASH init & first segment URLs for Frame-1 prewarming. */
  static List<String> extractDashPrimeUrls(String rawMpd, String baseUrl) {
    if (rawMpd == null || !rawMpd.contains("<AdaptationSet")) return Collections.emptyList();
    String effectiveBase = baseUrl;
    Matcher firstBase = MPD_FIRST_BASE_RE.matcher(rawMpd);
    if (firstBase.find()) {
      String rawBase = firstBase.group(1).trim().replace("&amp;", "&");
      if (!rawBase.isEmpty()) {
        String abs = resolveRelUrl(rawBase, baseUrl);
        if (isHttpUrl(abs)) effectiveBase = abs;
      }
    }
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
            String abs = resolveRelUrl(initRaw, effectiveBase);
            if (isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
          }
        }
        Matcher mm = MPD_MEDIA_ATTR_RE.matcher(tmplAttrs);
        if (mm.find()) {
          String mediaRaw = mm.group(1).replace("&amp;", "&")
              .replace("$RepresentationID$", repId)
              .replace("$Number$", startNum);
          if (!mediaRaw.contains("$")) {
            String abs = resolveRelUrl(mediaRaw, effectiveBase);
            if (isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
          }
        }
      } else {
        Matcher repBase = MPD_FIRST_BASE_RE.matcher(topRep);
        if (repBase.find()) {
          String abs = resolveRelUrl(repBase.group(1).trim().replace("&amp;", "&"), effectiveBase);
          if (isHttpUrl(abs) && !urls.contains(abs)) { urls.add(abs); added++; }
        }
      }
      if (added > 0) {
        if (isVideo) gotVideo = true;
        else gotAudio = true;
      }
    }
    return urls;
  }

  private byte[] rewriteAndCacheMpd(String text, String finalUrl, String proxyBase, String manifestKey, int status,
      String ua, String ref, String origin, String ck, boolean canCache) {
    String rewritten = sortMpdHighestFirst(rewriteMpd(text, finalUrl, proxyBase, ua, ref, origin, ck));
    byte[] rewrittenBytes = rewritten.getBytes(StandardCharsets.UTF_8);
    boolean isStatic = !text.contains("type=\"dynamic\"") && !text.contains("minimumUpdatePeriod");
    if (canCache && isStatic) {
      putManifestCache(manifestKey, new ManifestEntry(
          rewrittenBytes, "application/dash+xml; charset=utf-8", status, System.currentTimeMillis(), Collections.emptyList()));
      if (running) {
        String baseHost = hostOf(finalUrl);
        for (String primeUrl : extractDashPrimeUrls(text, finalUrl)) {
          prefetchSegment(segSpec(primeUrl, ua, ref, origin, baseHost, ck));
        }
      }
    }
    return rewrittenBytes;
  }

  private void streamConn(OutputStream out, String method, StreamConnection conn, byte[] prefix, String clientRange) throws IOException {
    long outLen = "HEAD".equals(method) ? (conn.contentLength >= 0 ? conn.contentLength : 0) : conn.contentLength;
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), outLen, true, null);
    if (!"HEAD".equals(method)) {
      if (prefix != null && prefix.length > 0) out.write(prefix);
      pipe(conn.stream, out);
    }
    conn.fullyRead = true;
    out.flush();
  }

  private void streamConnAndCache(OutputStream out, StreamConnection conn, String segKey, byte[] prefix, String clientRange) throws IOException {
    writeHeaders(out, conn.status, reasonPhrase(conn.status), copyStreamHeaders(conn, clientRange), conn.contentLength, true, null);
    int maxSingle = segMaxSingle;
    int initCap = (conn.contentLength > 0L && conn.contentLength <= maxSingle)
        ? (int) conn.contentLength
        : Math.min(256 * 1024, maxSingle);
    ByteArrayOutputStream capture = new ByteArrayOutputStream(initCap);
    byte[] buf = acquireTransferBuf();
    int total = 0;
    try {
      if (prefix != null && prefix.length > 0) {
        out.write(prefix);
        total += prefix.length;
        if (total <= maxSingle) capture.write(prefix);
        else capture = null;
      }
      int n;
      while ((n = conn.stream.read(buf)) != -1) {
        out.write(buf, 0, n);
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
  }

  private static void writeRangedPayload(OutputStream out, byte[] body, String contentType, String clientRange) throws IOException {
    int[] slice = parseByteRange(clientRange, body.length);
    Map<String, String> h = new LinkedHashMap<>(4);
    h.put("Content-Type", contentType);
    h.put("Accept-Ranges", "bytes");
    h.put("Cache-Control", "private, max-age=300");
    if (slice != null) {
      int partLen = slice[1] - slice[0] + 1;
      h.put("Content-Range", "bytes " + slice[0] + "-" + slice[1] + "/" + body.length);
      writeHeaders(out, 206, reasonPhrase(206), h, partLen, true, null);
      out.write(body, slice[0], partLen);
    } else {
      writeHeaders(out, 200, reasonPhrase(200), h, body.length, true, null);
      out.write(body);
    }
    out.flush();
  }

  static final int TS_SYNC_SCAN_BYTES = 256 * 1024;

  /**
   * Offset of the first MPEG-TS packet boundary (0x47 repeated every 188 bytes, 3+ packets or
   * to end of buffer), or -1. Returns 0 when the payload already starts on a sync byte.
   */
  static int findTsSyncOffset(byte[] buf, int maxScan) {
    if (buf == null) return -1;
    int limit = Math.min(buf.length, Math.max(0, maxScan));
    for (int i = 0; i < limit; i++) {
      if ((buf[i] & 0xFF) != 0x47) continue;
      int packets = 0;
      int j = i;
      while (j < buf.length && (buf[j] & 0xFF) == 0x47 && packets < 4) { packets++; j += 188; }
      if (packets >= 3 || (packets >= 1 && j >= buf.length && buf.length - i >= 188)) return i;
    }
    return -1;
  }

  private static boolean isBinaryMediaMagic(byte[] buf) {
    if (buf == null || buf.length < 4) return false;
    // MP4 / ISO BMFF: [size][ftyp|moov|mdat|styp]
    if (buf.length >= 8 && ((buf[4] == 'f' && buf[5] == 't' && buf[6] == 'y' && buf[7] == 'p')
        || (buf[4] == 's' && buf[5] == 't' && buf[6] == 'y' && buf[7] == 'p')
        || (buf[4] == 'm' && buf[5] == 'o' && buf[6] == 'o' && buf[7] == 'v'))) {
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

  public static ProbeResult probeStreamQuality(String rawUrl, Map<String, String> reqHeaders) {
    long start = System.currentTimeMillis();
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
      String rawLower = rawUrl != null ? rawUrl.toLowerCase(Locale.US) : "";
      boolean looksManifest = looksLikeM3u8Lower(rawLower) || looksLikeMpdLower(rawLower);
      int readLimit = looksManifest ? (256 * 1024) : PROBE_MAX_BYTES;
      if (looksManifest) {
        // Avoid Range on manifests: CDNs return HTTP 206 (which skipped seedManifest) and truncate >16 KB 4K masters.
        hdrs.put("Accept-Encoding", "gzip");
      } else {
        hdrs.put("Range", "bytes=0-" + (PROBE_MAX_BYTES - 1));
      }
      HttpResult res = httpRequestWithRetry("GET", rawUrl, hdrs, readLimit, 5500, true);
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

      if (trimmed.contains("#EXTM3U")) {
        int maxH = 0;
        long maxBw = 0;
        for (String raw : LINE_SPLIT_RE.split(text)) {
          String ln = raw.trim();
          if (!ln.startsWith("#EXT-X-STREAM-INF:")) continue;
          Matcher rm = HLS_RES_RE.matcher(ln);
          if (rm.find()) {
            try { maxH = Math.max(maxH, normalizeHeight(Integer.parseInt(rm.group(1)), Integer.parseInt(rm.group(2)))); }
            catch (NumberFormatException ignored) {}
          }
          Matcher bm = HLS_BANDWIDTH_RE.matcher(ln);
          if (bm.find()) {
            try { maxBw = Math.max(maxBw, Long.parseLong(bm.group(1))); } catch (NumberFormatException ignored) {}
          }
        }
        if (maxH == 0 && maxBw > 0) maxH = heightFromBandwidth(maxBw);
        if (maxH == 0) maxH = inferHeightFromLowerUrl(lowerFinal);
        String fullManifest = isCompleteProbeManifest(res, readLimit) ? text : null;
        return new ProbeResult(true, finalUrl, "hls", maxH, labelForHeight(maxH), ttfb, fullManifest);
      }

      if (trimmed.contains("<MPD") || lcType.contains("dash+xml") || looksLikeMpdLower(lowerFinal)) {
        int maxH = 0;
        Matcher hm = DASH_HEIGHT_RE.matcher(text);
        while (hm.find()) {
          try { maxH = Math.max(maxH, Integer.parseInt(hm.group(1))); } catch (NumberFormatException ignored) {}
        }
        if (maxH == 0) maxH = inferHeightFromLowerUrl(lowerFinal);
        String fullManifest = isCompleteProbeManifest(res, readLimit) ? text : null;
        return new ProbeResult(true, finalUrl, "dash", maxH, labelForHeight(maxH), ttfb, fullManifest);
      }

      if (lcType.contains("video/") || lcType.contains("octet-stream") || lowerFinal.contains(".mp4")) {
        int h = inferHeightFromLowerUrl(lowerFinal);
        return new ProbeResult(true, finalUrl, "mp4", h, labelForHeight(h), ttfb);
      }
      return new ProbeResult(false, finalUrl, "", 0, "", ttfb);
    } catch (Exception e) {
      return new ProbeResult(false, rawUrl, "", 0, "", System.currentTimeMillis() - start);
    }
  }

  private static int normalizeHeight(int w, int h) {
    return (w >= 3800 || h >= 2100) ? 2160 : (w >= 1900 || h >= 1060) ? 1080 : (w >= 1260 || h >= 700) ? 720 : (h >= 460 ? 480 : h);
  }
  private static int heightFromBandwidth(long bw) {
    return bw >= 9_000_000L ? 2160 : bw >= 3_500_000L ? 1080 : bw >= 1_500_000L ? 720 : (bw >= 600_000L ? 480 : 360);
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
      return new HttpResult(conn.status, conn.contentType, conn.finalUrl, body, ttfb, conn.contentRange);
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

  private static boolean isHexDigit(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
  }

  private static boolean isDisallowedIpv4Bytes(byte[] b, int off) {
    int b0 = b[off] & 0xFF;
    int b1 = b[off + 1] & 0xFF;
    // Block 0.0.0.0/8, 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local / cloud metadata),
    // and 224.0.0.0/4+ (multicast / reserved).
    return b0 == 0 || b0 == 127 || (b0 == 169 && b1 == 254) || b0 >= 224;
  }

  static boolean isDisallowedAddress(InetAddress a) {
    if (a == null) return true;
    if (a.isLoopbackAddress() || a.isLinkLocalAddress() || a.isAnyLocalAddress() || a.isMulticastAddress()) {
      return true;
    }
    byte[] raw = a.getAddress();
    if (raw == null) return true;
    if (raw.length == 4) {
      return isDisallowedIpv4Bytes(raw, 0);
    }
    if (raw.length == 16) {
      int r0 = raw[0] & 0xFF;
      int r1 = raw[1] & 0xFF;
      // IPv6 link-local fe80::/10 (fe80:: through febf::, including fe90::–febf::)
      if (r0 == 0xFE && (r1 & 0xC0) == 0x80) {
        return true;
      }
      // IPv6 multicast ff00::/8
      if (r0 == 0xFF) {
        return true;
      }
      // IPv4-mapped IPv6 (::ffff:a.b.c.d)
      boolean zeroFirst10 = true;
      for (int i = 0; i < 10; i++) {
        if (raw[i] != 0) { zeroFirst10 = false; break; }
      }
      if (zeroFirst10 && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
        return isDisallowedIpv4Bytes(raw, 12);
      }
      // Deprecated IPv4-compatible IPv6 (::a.b.c.d) & :: / ::1
      if (zeroFirst10 && raw[10] == 0 && raw[11] == 0) {
        if (raw[12] == 0 && raw[13] == 0 && raw[14] == 0 && (raw[15] == 0 || raw[15] == 1)) {
          return true;
        }
        return isDisallowedIpv4Bytes(raw, 12);
      }
      // AWS IMDSv2 IPv6 endpoint (fd00:ec2::/32)
      if (r0 == 0xFD && r1 == 0 && (raw[2] & 0xFF) == 0x0E && (raw[3] & 0xFF) == 0xC2) {
        return true;
      }
      // NAT64 Well-Known Prefix 64:ff9b::/96 and Local-Use 64:ff9b:1::/48
      if (r0 == 0x00 && r1 == 0x64 && (raw[2] & 0xFF) == 0xFF && (raw[3] & 0xFF) == 0x9B) {
        boolean nat64WellKnown = true;
        for (int i = 4; i < 12; i++) {
          if (raw[i] != 0) { nat64WellKnown = false; break; }
        }
        if (nat64WellKnown || (raw[4] == 0 && (raw[5] & 0xFF) == 1)) {
          return true;
        }
      }
      // 6to4 (2002::/16) wrapping a disallowed IPv4 address
      if (r0 == 0x20 && r1 == 0x02 && isDisallowedIpv4Bytes(raw, 2)) {
        return true;
      }
    }
    return false;
  }

  static boolean isBlockedHostname(String rawHost) {
    if (rawHost == null) return true;
    String h = rawHost.trim().toLowerCase(Locale.US);
    if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
      h = h.substring(1, h.length() - 1);
    }
    int zoneIdx = h.indexOf('%');
    if (zoneIdx >= 0) {
      h = h.substring(0, zoneIdx);
    }
    while (h.endsWith(".")) {
      h = h.substring(0, h.length() - 1);
    }
    if (h.isEmpty()) return true;
    if ("localhost".equals(h) || h.endsWith(".localhost")
        || "0.0.0.0".equals(h) || "0".equals(h) || "::".equals(h) || "::1".equals(h)
        || "0:0:0:0:0:0:0:1".equals(h)
        || h.startsWith("169.254.") || h.startsWith("127.") || h.startsWith("0.")
        || "metadata.google.internal".equals(h) || h.endsWith(".metadata.google.internal")
        || "metadata.goog".equals(h) || h.endsWith(".metadata.goog")
        || "metadata".equals(h) || "instance-data".equals(h)
        || "fd00:ec2::254".equals(h)) {
      return true;
    }
    if (h.indexOf(':') >= 0) {
      if (h.startsWith("fd00:ec2:")
          || h.startsWith("64:ff9b:") || h.startsWith("0064:ff9b:")
          || h.startsWith("::ffff:127.") || h.startsWith("::ffff:0.")
          || h.startsWith("::ffff:169.254.") || h.startsWith("::ffff:7f")
          || h.startsWith("::ffff:a9fe:")) {
        return true;
      }
      // IPv6 link-local fe80::/10 literal (fe80:..febf:)
      if (h.length() >= 5 && h.charAt(0) == 'f' && h.charAt(1) == 'e'
          && (h.charAt(2) == '8' || h.charAt(2) == '9' || h.charAt(2) == 'a' || h.charAt(2) == 'b')
          && isHexDigit(h.charAt(3)) && h.charAt(4) == ':') {
        return true;
      }
    }
    return false;
  }

  static void validateUpstreamTarget(String rawUrl) throws IOException {
    if (rawUrl == null || rawUrl.indexOf('\r') >= 0 || rawUrl.indexOf('\n') >= 0 || rawUrl.indexOf('\0') >= 0) {
      throw new BlockedUrlException("Blocked malformed upstream URL");
    }
    URL parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (MalformedURLException e) {
      throw new BlockedUrlException("Blocked invalid upstream URL");
    }
    String proto = parsed.getProtocol();
    if (!"http".equalsIgnoreCase(proto) && !"https".equalsIgnoreCase(proto)) {
      throw new BlockedUrlException("Blocked non-HTTP upstream scheme");
    }
    String host = parsed.getHost();
    if (host == null || host.trim().isEmpty()) throw new BlockedUrlException("Missing upstream host");
    if (isBlockedHostname(host)) throw new BlockedUrlException("Blocked disallowed upstream host");
    int targetPort = parsed.getPort() > 0 ? parsed.getPort() : ("https".equalsIgnoreCase(proto) ? 443 : 80);
    int selfPort = activeListenPort;
    if (selfPort > 0 && targetPort == selfPort) throw new BlockedUrlException("Blocked self-proxy port");
    String normHost = host.trim().toLowerCase(Locale.US);
    long now = System.currentTimeMillis();
    Long safeUntil = DNS_SAFE_CACHE.get(normHost);
    if (safeUntil != null && safeUntil > now) {
      return;
    }
    InetAddress[] addrs = InetAddress.getAllByName(host);
    if (addrs == null || addrs.length == 0) throw new IOException("Unresolvable upstream host");
    for (InetAddress a : addrs) {
      if (isDisallowedAddress(a)) {
        DNS_SAFE_CACHE.remove(normHost);
        throw new BlockedUrlException("Blocked disallowed upstream IP");
      }
    }
    if (DNS_SAFE_CACHE.size() >= DNS_SAFETY_CACHE_MAX) DNS_SAFE_CACHE.clear();
    DNS_SAFE_CACHE.put(normHost, now + DNS_SAFETY_CACHE_TTL_MS);
  }

  static void stripSensitiveHeadersOnCrossHost(Map<String, String> headers, String fromUrl, String toUrl) {
    if (headers == null || headers.isEmpty()) return;
    String fromHost = hostOf(fromUrl);
    String toHost = hostOf(toUrl);
    boolean crossHost = fromHost.isEmpty() || toHost.isEmpty() || !fromHost.equalsIgnoreCase(toHost);
    boolean schemeDowngrade = fromUrl != null && toUrl != null
        && fromUrl.regionMatches(true, 0, "https://", 0, 8)
        && toUrl.regionMatches(true, 0, "http://", 0, 7);
    if (!crossHost && !schemeDowngrade) return;
    Iterator<Map.Entry<String, String>> it = headers.entrySet().iterator();
    while (it.hasNext()) {
      String k = it.next().getKey();
      if (k != null && ("cookie".equalsIgnoreCase(k) || "authorization".equalsIgnoreCase(k)
          || "proxy-authorization".equalsIgnoreCase(k))) {
        it.remove();
      }
    }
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
        boolean gzipped = !"HEAD".equals(method) && enc != null && enc.toLowerCase(Locale.US).contains("gzip");
        InputStream decoded = gzipped ? new GZIPInputStream(rawStream) : rawStream;
        long len = gzipped ? -1L : conn.getContentLengthLong();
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
    String baseHost = hostOf(baseUrl);
    URL baseObj = null;
    try { baseObj = new URL(baseUrl); } catch (Exception ignored) {}
    String alreadyProxiedPrefix = proxyBase + "/api/proxy";
    String proxyPrefix = alreadyProxiedPrefix + "?url=";
    StringBuilder tailSb = new StringBuilder(128);
    if (notEmpty(ua)) tailSb.append("&ua=").append(urlEnc(ua));
    if (notEmpty(ref)) tailSb.append("&ref=").append(urlEnc(ref));
    if (notEmpty(origin)) tailSb.append("&origin=").append(urlEnc(origin));
    String tailNoCk = tailSb.toString();
    String tailWithCk = notEmpty(ck) ? (tailNoCk + "&ck=" + urlEnc(ck)) : tailNoCk;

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
            String absInit = resolveRelUrl(im.group(1), baseObj, baseUrl);
            if (isPrefetchUrlSafeBeforeEnqueue(absInit)) {
              vodOut.initUrl = absInit;
            }
          }
        }
        Matcher m = HLS_URI_RE.matcher(line);
        if (m.find()) {
          StringBuffer rep = new StringBuffer();
          m.reset();
          while (m.find()) {
            String resolved = resolveRelUrl(m.group(1), baseObj, baseUrl);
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
      String absUrl = resolveRelUrl(trimmed, baseObj, baseUrl);
      if (vodOut != null && vodOut.segUrls.size() < VOD_SEG_MAX && isPrefetchUrlSafeBeforeEnqueue(absUrl)) {
        vodOut.segUrls.add(absUrl);
      }
      sb.append(proxyLinkPrecomputed(proxyPrefix, absUrl, baseHost, ck, tailNoCk, tailWithCk)).append('\n');
    }
    return sb.toString();
  }

  private static String proxyLinkPrecomputed(
      String proxyPrefix, String targetUrl, String baseHost, String ck, String tailNoCk, String tailWithCk) {
    String tail = (notEmpty(ck) && !sameHostCookie(targetUrl, baseHost, ck).isEmpty()) ? tailWithCk : tailNoCk;
    String encUrl = urlEnc(targetUrl);
    return new StringBuilder(proxyPrefix.length() + encUrl.length() + tail.length())
        .append(proxyPrefix).append(encUrl).append(tail).toString();
  }

  public static String rewriteMpd(String text, String baseUrl, String proxyBase, String ua, String ref, String origin, String ck) {
    String baseHost = hostOf(baseUrl);
    String effectiveBase = baseUrl;
    Matcher firstBase = MPD_FIRST_BASE_RE.matcher(text);
    if (firstBase.find()) {
      String rawBase = firstBase.group(1).trim().replace("&amp;", "&");
      if (!rawBase.isEmpty()) {
        String absBase = resolveRelUrl(rawBase, baseUrl);
        if (notEmpty(absBase)) effectiveBase = absBase;
      }
    }
    StringBuffer baseOut = new StringBuffer();
    Matcher bm = MPD_BASE_FULL_RE.matcher(text);
    while (bm.find()) {
      String resolved = resolveRelUrl(bm.group(2).trim().replace("&amp;", "&"), baseUrl);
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
    String abs = resolveRelUrl(masked.toString(), baseForUrl);
    if (!notEmpty(abs)) return raw;
    String proxied = proxyLink(proxyBase, abs, ua, ref, origin, baseHost, ck);
    for (int i = 0; i < tokens.size(); i++) proxied = proxied.replace("EPDASHTMPL" + i + "EP", tokens.get(i));
    return proxied.replace("&", "&amp;");
  }

  private static String proxyLink(String proxyBase, String targetUrl, String ua, String ref, String origin, String baseHost, String ck) {
    String cookie = sameHostCookie(targetUrl, baseHost, ck);
    StringBuilder sb = new StringBuilder(proxyBase.length() + targetUrl.length() + 96);
    sb.append(proxyBase).append("/api/proxy?url=").append(urlEnc(targetUrl));
    if (notEmpty(ua)) sb.append("&ua=").append(urlEnc(ua));
    if (notEmpty(ref)) sb.append("&ref=").append(urlEnc(ref));
    if (notEmpty(origin)) sb.append("&origin=").append(urlEnc(origin));
    if (notEmpty(cookie)) sb.append("&ck=").append(urlEnc(cookie));
    return sb.toString();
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

  static String originOf(String url) {
    if (!notEmpty(url)) return "";
    try {
      URI u = URI.create(url);
      return (u.getScheme() != null && u.getAuthority() != null) ? (u.getScheme() + "://" + u.getAuthority()) : "";
    } catch (Exception ignored) {
      return "";
    }
  }

  private static String sameHostCookie(String targetUrl, String baseHost, String ck) {
    if (!notEmpty(ck) || !notEmpty(baseHost)) return "";
    String h = hostOf(targetUrl);
    return (!h.isEmpty() && (h.equals(baseHost) || h.endsWith("." + baseHost) || baseHost.endsWith("." + h))) ? ck : "";
  }

  private static String resolveRelUrl(String rel, String base) {
    try { return new URL(new URL(base), rel).toString(); } catch (Exception e) { return rel; }
  }

  private static String resolveRelUrl(String rel, URL baseObj, String fallbackBase) {
    if (baseObj != null) {
      try { return new URL(baseObj, rel).toString(); } catch (Exception e) { return rel; }
    }
    return resolveRelUrl(rel, fallbackBase);
  }

  static String hostOf(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty()) return "";
    try {
      String h = URI.create(rawUrl).getHost();
      if (h != null && !h.isEmpty()) return h.toLowerCase(Locale.US);
    } catch (Exception ignored) {}
    try {
      String h = new URL(rawUrl).getHost();
      return h != null ? h.toLowerCase(Locale.US) : "";
    } catch (Exception ignored) {
      return "";
    }
  }

  static String urlEnc(String s) {
    try { return URLEncoder.encode(s, "UTF-8"); } catch (Exception e) { return s; }
  }

  private static boolean looksLikeM3u8Lower(String lower) { return lower.contains(".m3u8") || lower.contains("mpegurl"); }
  private static boolean looksLikeMpdLower(String lower) { return lower.contains(".mpd") || lower.contains("dash+xml"); }
  private static boolean notEmpty(String s) { return s != null && !s.trim().isEmpty(); }
  private static boolean isHttpUrl(String u) { return notEmpty(u) && (u.regionMatches(true, 0, "http://", 0, 7) || u.regionMatches(true, 0, "https://", 0, 8)); }
  static String sanitizeHeaderValue(String val) { return val == null ? "" : val.replace('\r', ' ').replace('\n', ' ').replace('\0', ' ').trim(); }
  static String sanitizeHostHeader(String h) { if (h == null) return ""; String t = h.trim(); return SAFE_HOST_RE.matcher(t).matches() ? t : ""; }
  static String resolveTrustedLocalOrigin(String o) { if (o == null) return null; String t = o.trim(); return TRUSTED_LOCAL_ORIGIN_RE.matcher(t).matches() ? t : null; }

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

  private static boolean isPngBytes(byte[] buf) {
    if (buf == null || buf.length < PNG_SIG.length) return false;
    for (int i = 0; i < PNG_SIG.length; i++) if (buf[i] != PNG_SIG[i]) return false;
    return true;
  }

  private static int readU32BE(byte[] b, int off) {
    return ((b[off] & 0xFF) << 24) | ((b[off + 1] & 0xFF) << 16) | ((b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
  }

  private static byte[] inflateZlib(byte[] input, int maxOut) {
    Inflater inf = new Inflater();
    byte[] buf = acquireTransferBuf();
    try {
      inf.setInput(input);
      ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(input.length * 2, STREAM_BUF_SIZE));
      int total = 0;
      while (!inf.finished()) {
        int n = inf.inflate(buf);
        if (n > 0) {
          total += n;
          if (total > maxOut) return null;
          out.write(buf, 0, n);
        } else if (inf.needsInput() || inf.needsDictionary()) break;
      }
      return out.toByteArray();
    } catch (Exception ignored) {
      return null;
    } finally {
      releaseTransferBuf(buf);
      inf.end();
    }
  }

  private static int findTsSync(byte[] buf) {
    for (int i = 0, lim = buf.length - TS_PKT * 2; i < lim; i++) {
      if (buf[i] == TS_SYNC && buf[i + TS_PKT] == TS_SYNC && buf[i + TS_PKT * 2] == TS_SYNC) return i;
    }
    for (int i = 0, lim = buf.length - TS_PKT; i < lim; i++) {
      if (buf[i] == TS_SYNC && buf[i + TS_PKT] == TS_SYNC) return i;
    }
    return -1;
  }

  private static byte[] trimTs(byte[] buf) {
    int start = findTsSync(buf);
    if (start < 0) return null;
    int end = buf.length - ((buf.length - start) % TS_PKT);
    while (end - TS_PKT >= start && buf[end - TS_PKT] != TS_SYNC) end -= TS_PKT;
    if (end <= start) return null;
    byte[] out = new byte[end - start];
    System.arraycopy(buf, start, out, 0, out.length);
    return out;
  }

  private static int paethPredictor(int a, int b, int c) {
    int p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  }

  private static byte[] unfilterScanlines(byte[] raw, int width, int height, int bpp) {
    long strideL = (long) width * bpp, rowSizeL = strideL + 1L, totalL = (long) height * rowSizeL;
    if (strideL <= 0 || totalL > unpngMaxBytes || raw.length < totalL) return null;
    int stride = (int) strideL, rowSize = (int) rowSizeL;
    byte[] pix = new byte[height * stride];
    for (int y = 0; y < height; y++) {
      int srcOff = y * rowSize, dstOff = y * stride, filter = raw[srcOff] & 0xFF;
      for (int x = 0; x < stride; x++) {
        int f = raw[srcOff + 1 + x] & 0xFF;
        int a = x >= bpp ? (pix[dstOff + x - bpp] & 0xFF) : 0;
        int b = y > 0 ? (pix[dstOff - stride + x] & 0xFF) : 0;
        int c = (x >= bpp && y > 0) ? (pix[dstOff - stride + x - bpp] & 0xFF) : 0;
        int val;
        switch (filter) {
          case 0: val = f; break;
          case 1: val = (f + a) & 0xFF; break;
          case 2: val = (f + b) & 0xFF; break;
          case 3: val = (f + ((a + b) >> 1)) & 0xFF; break;
          case 4: val = (f + paethPredictor(a, b, c)) & 0xFF; break;
          default: return null;
        }
        pix[dstOff + x] = (byte) val;
      }
    }
    return pix;
  }

  private static int indexOfZero(byte[] b, int from, int end) {
    for (int i = from; i < end; i++) if (b[i] == 0) return i;
    return -1;
  }

  private static byte[] decodeBase64Strict(String s) {
    int len = s.length();
    if (len == 0) return new byte[0];
    ByteArrayOutputStream out = new ByteArrayOutputStream((len * 3) / 4);
    int val = 0, bits = 0;
    for (int i = 0; i < len; i++) {
      char c = s.charAt(i);
      if (c == '=') break;
      int d;
      if (c >= 'A' && c <= 'Z') d = c - 'A';
      else if (c >= 'a' && c <= 'z') d = c - 'a' + 26;
      else if (c >= '0' && c <= '9') d = c - '0' + 52;
      else if (c == '+' || c == '-') d = 62;
      else if (c == '/' || c == '_') d = 63;
      else throw new IllegalArgumentException("Invalid base64 char");
      val = (val << 6) | d;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.write((val >> bits) & 0xFF);
      }
    }
    return out.toByteArray();
  }

  /** Unpack MPEG-TS disguised in PNG iTXt notes or 8-bit filtered pixel scanlines. */
  public static byte[] unpackPngTs(byte[] buf) {
    int maxBytes = unpngMaxBytes;
    if (!isPngBytes(buf) || buf.length > maxBytes) return null;
    int width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = -1;
    ByteArrayOutputStream idatOut = new ByteArrayOutputStream();
    List<String[]> itxt = new ArrayList<>();
    int compressedItxtChunks = 0;
    int totalItxtBytes = 0;

    for (int pos = PNG_SIG.length; pos + 12 <= buf.length; ) {
      int len = readU32BE(buf, pos);
      if (len < 0 || pos + 12L + len > buf.length) break;
      String type = new String(buf, pos + 4, 4, StandardCharsets.ISO_8859_1);
      int ds = pos + 8, de = ds + len;
      if ("IHDR".equals(type) && len >= 13) {
        width = readU32BE(buf, ds); height = readU32BE(buf, ds + 4);
        bitDepth = buf[ds + 8] & 0xFF; colorType = buf[ds + 9] & 0xFF; interlace = buf[ds + 12] & 0xFF;
      } else if ("IDAT".equals(type)) {
        idatOut.write(buf, ds, len);
      } else if ("iTXt".equals(type)) {
        int kwEnd = indexOfZero(buf, ds, de);
        int langEnd = (kwEnd > ds && kwEnd + 3 <= de) ? indexOfZero(buf, kwEnd + 3, de) : -1;
        int transEnd = langEnd >= 0 ? indexOfZero(buf, langEnd + 1, de) : -1;
        if (transEnd >= 0 && transEnd + 1 <= de) {
          String kw = new String(buf, ds, kwEnd - ds, StandardCharsets.ISO_8859_1);
          int compFlag = buf[kwEnd + 1] & 0xFF;
          if (compFlag == 1 && ++compressedItxtChunks > MAX_COMPRESSED_ITXT_CHUNKS) {
            return null;
          }
          int remainingBudget = maxBytes - totalItxtBytes;
          if (remainingBudget <= 0) {
            return null;
          }
          byte[] tBytes = new byte[de - (transEnd + 1)];
          System.arraycopy(buf, transEnd + 1, tBytes, 0, tBytes.length);
          byte[] decoded;
          if (compFlag == 1) {
            decoded = inflateZlib(tBytes, remainingBudget);
            if (decoded == null) return null;
          } else {
            if (tBytes.length > remainingBudget) return null;
            decoded = tBytes;
          }
          totalItxtBytes += decoded.length;
          if (totalItxtBytes > maxBytes) return null;
          itxt.add(new String[] {kw, new String(decoded, StandardCharsets.UTF_8)});
        }
      } else if ("IEND".equals(type)) break;
      pos = de + 4;
    }

    if (!itxt.isEmpty()) {
      Collections.sort(itxt, (a, b) -> a[0].compareTo(b[0]));
      StringBuilder b64 = new StringBuilder();
      for (String[] entry : itxt) b64.append(entry[1]);
      String cleaned = WS_RE.matcher(b64.toString()).replaceAll("");
      if (cleaned.length() >= 4) {
        try {
          byte[] ts = trimTs(decodeBase64Strict(cleaned));
          if (ts != null) return ts;
        } catch (Exception ignored) {}
      }
    }

    int bpp = colorType == 0 ? 1 : (colorType == 4 ? 2 : (colorType == 2 ? 3 : (colorType == 6 ? 4 : 0)));
    if (width > 0 && height > 0 && bitDepth == 8 && interlace == 0 && bpp > 0 && idatOut.size() > 0) {
      byte[] idatBytes = idatOut.toByteArray(); idatOut = null;
      byte[] inflated = inflateZlib(idatBytes, maxBytes); idatBytes = null;
      if (inflated != null) {
        byte[] pix = unfilterScanlines(inflated, width, height, bpp); inflated = null;
        if (pix != null) return trimTs(pix);
      }
    }
    return null;
  }

  private static boolean isPrefetchUrlSafeBeforeEnqueue(String rawUrl) {
    if (rawUrl == null || rawUrl.indexOf('\r') >= 0 || rawUrl.indexOf('\n') >= 0 || rawUrl.indexOf('\0') >= 0) {
      return false;
    }
    if (!isHttpUrl(rawUrl)) return false;
    try {
      URL parsed = new URL(rawUrl);
      String proto = parsed.getProtocol();
      if (!"http".equalsIgnoreCase(proto) && !"https".equalsIgnoreCase(proto)) return false;
      String host = parsed.getHost();
      if (host == null || host.trim().isEmpty() || isBlockedHostname(host)) return false;
      int targetPort = parsed.getPort() > 0 ? parsed.getPort() : ("https".equalsIgnoreCase(proto) ? 443 : 80);
      int selfPort = activeListenPort;
      return selfPort <= 0 || targetPort != selfPort;
    } catch (MalformedURLException ignored) {
      return false;
    }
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
        HttpResult res = httpRequestWithRetry("GET", spec.url,
            buildUpstreamHeaders(spec.ua, spec.ref, spec.origin, spec.ck, null, null), maxSingle + 1, 10_000, true);
        if (!running || res.status != 200 || res.body.length == 0 || res.body.length > maxSingle) return null;
        byte[] payload = res.body;
        String ctype = notEmpty(res.contentType) ? res.contentType : "application/octet-stream";
        if (IMAGE_STREAM_RE.matcher(spec.url).find() || ctype.toLowerCase(Locale.US).startsWith("image/") || isPngBytes(payload)) {
          byte[] unpacked = unpackPngTs(payload);
          if (unpacked != null) { payload = unpacked; ctype = "video/mp2t"; }
        }
        if (payload.length == 0 || payload.length > maxSingle) return null;
        SegEntry entry = new SegEntry(payload, ctype, System.currentTimeMillis());
        putSegCache(key, entry);
        return entry;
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
    if (getManifestCache(manifestKey) != null) return;
    String clean = rawText.startsWith("\uFEFF") ? rawText.substring(1) : rawText;
    if (clean.trim().startsWith("#EXTM3U")) {
      rewriteAndCacheHls(rawText, targetUrl, localBase, manifestKey, 200, ua, ref, origin, ck, true);
    } else if (clean.contains("<MPD")) {
      rewriteAndCacheMpd(rawText, targetUrl, localBase, manifestKey, 200, ua, ref, origin, ck, true);
    }
  }

  /** Proactively warm a winning HLS/DASH manifest (and top HLS variant + first 3 VOD segments). */
  public void prewarm(final String targetUrl, final Map<String, String> headers) {
    prewarmDepth(targetUrl, headers, 0);
  }

  private void prewarmDepth(final String targetUrl, final Map<String, String> headers, final int depth) {
    ExecutorService pool = prefetchExecutor;
    String localBase = getBaseUrl();
    if (!running || depth > 1 || pool == null || pool.isShutdown() || localBase.isEmpty()
        || !isHttpUrl(targetUrl) || isBinaryNonManifestUrl(targetUrl)) return;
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
    final String manifestKey = localBase + "\0" + segKeyOf(targetUrl, ua, ref, origin, ck);
    if (getManifestCache(manifestKey) != null || !prewarmInflight.add(manifestKey)) return;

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
        String abs = resolveRelUrl(line, baseUrl);
        if (isHttpUrl(abs) && (pendingH > bestH || (pendingH == bestH && pendingBw > bestBw))) {
          bestH = pendingH; bestBw = pendingBw; bestUrl = abs;
        }
        expectUri = false;
      }
    }
    return bestUrl;
  }

  private static void pipe(InputStream in, OutputStream out) throws IOException {
    byte[] buf = acquireTransferBuf();
    try {
      int n;
      while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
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

  private static void sendOptions(OutputStream out, boolean allowPublicCors, String trustedLocalOrigin) throws IOException {
    writeHeaders(out, 204, "No Content", Collections.singletonMap("Access-Control-Max-Age", "86400"), -1, allowPublicCors, trustedLocalOrigin);
    out.flush();
  }

  private static void sendJson(OutputStream out, String method, int status, String json, boolean allowPublicCors, String trustedLocalOrigin) throws IOException {
    sendPayload(out, method, status, "application/json; charset=utf-8", "no-store", null,
        json.getBytes(StandardCharsets.UTF_8), allowPublicCors, trustedLocalOrigin);
  }

  private static void sendPayload(OutputStream out, String method, int status, String contentType, String cacheControl,
      String acceptRanges, byte[] body, boolean allowPublicCors, String trustedLocalOrigin) throws IOException {
    Map<String, String> h = new LinkedHashMap<>(4);
    if (notEmpty(contentType)) h.put("Content-Type", contentType);
    if (notEmpty(cacheControl)) h.put("Cache-Control", cacheControl);
    if (notEmpty(acceptRanges)) h.put("Accept-Ranges", acceptRanges);
    writeHeaders(out, status, reasonPhrase(status), h, body.length, allowPublicCors, trustedLocalOrigin);
    if (body.length > 0 && !"HEAD".equals(method)) out.write(body);
    out.flush();
  }

  private static void writeHeaders(OutputStream out, int status, String reason, Map<String, String> headers,
      long contentLength, boolean allowPublicCors, String trustedLocalOrigin) throws IOException {
    StringBuilder sb = new StringBuilder(256);
    sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
    if (allowPublicCors) {
      sb.append(PUBLIC_CORS_HEADERS);
    } else if (trustedLocalOrigin != null && !trustedLocalOrigin.isEmpty()) {
      sb.append("Access-Control-Allow-Origin: ").append(trustedLocalOrigin).append(LOCAL_CORS_TAIL);
    }
    sb.append("Connection: close\r\n");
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
