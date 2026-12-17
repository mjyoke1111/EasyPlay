package app.easyplay.mobile;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * LAN casting without Google Play Services: mDNS (_googlecast._tcp.) + SSDP discovery for
 * Chromecast and DLNA MediaRenderer devices, DLNA AVTransport SOAP control, and a minimal Cast v2
 * (TLS + protobuf) client for Chromecast / Android TV with Chromecast built in.
 */
final class NativeCast {
  private static final String SSDP_ADDR = "239.255.255.250";
  private static final int SSDP_PORT = 1900;
  private static final String GOOGLECAST_MDNS_TYPE = "_googlecast._tcp.";
  private static final int DEFAULT_CAST_PORT = 8009;
  private static final long DISCOVER_WINDOW_MS = 1800L;
  private static final String[] SEARCH_TARGETS = {
    "urn:dial-multiscreen-org:service:dial:1",
    "urn:schemas-upnp-org:device:MediaRenderer:1",
    "urn:schemas-upnp-org:service:AVTransport:1"
  };
  private static final String NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
  private static final String NS_HEARTBEAT = "urn:x-cast:com.google.cast.tp.heartbeat";
  private static final String NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";
  private static final String NS_MEDIA = "urn:x-cast:com.google.cast.media";
  private static final String DEFAULT_MEDIA_RECEIVER = "CC1AD845";
  private static final int SSDP_MAX_LOCATIONS = 48;
  private static final ExecutorService SSDP_DESCRIBE_EXEC = LocalProxyServer.createDaemonPool(
      4, 6, 32, "EasyPlaySsdpDesc", new ThreadPoolExecutor.DiscardPolicy());
  private static final ConcurrentHashMap<String, JSONObject> KNOWN = new ConcurrentHashMap<>();
  private static final Pattern LOCATION_HEADER_RE = Pattern.compile("(?im)^LOCATION:\\s*(\\S+)");
  private static final Pattern SERVICE_RE = Pattern.compile("<service>(.*?)</service>", Pattern.DOTALL | Pattern.CASE_INSENSITIVE);
  private static final Pattern FRIENDLY_NAME_RE = Pattern.compile("<friendlyName>([^<]*)</friendlyName>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MODEL_NAME_RE = Pattern.compile("<modelName>([^<]*)</modelName>", Pattern.CASE_INSENSITIVE);
  private static final Pattern MANUFACTURER_RE = Pattern.compile("<manufacturer>([^<]*)</manufacturer>", Pattern.CASE_INSENSITIVE);
  private static final Pattern CONTROL_URL_RE = Pattern.compile("<controlURL>([^<]*)</controlURL>", Pattern.CASE_INSENSITIVE);
  private static volatile SSLSocketFactory cachedCastSocketFactory;

  private NativeCast() {}

  static String discoverJson(Context context) {
    final List<JSONObject> mdnsDevices = Collections.synchronizedList(new ArrayList<>());
    final Map<String, JSONObject> ssdpFound = Collections.synchronizedMap(new LinkedHashMap<>());
    final Set<String> seenLocations = new HashSet<>();
    final List<Future<?>> describeFutures = new ArrayList<>();
    DatagramSocket sock = null;
    WifiManager.MulticastLock lock = null;
    MdnsCastScan mdnsScan = null;
    try {
      if (context != null) {
        WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wm != null) {
          lock = wm.createMulticastLock("easyplay-cast");
          lock.setReferenceCounted(false);
          lock.acquire();
        }
      }
    } catch (Exception ignored) { /* permission not granted: SSDP/NSD still often works */ }

    final long startAt = System.currentTimeMillis();
    final long deadline = startAt + DISCOVER_WINDOW_MS;
    try {
      mdnsScan = startMdnsCastDiscovery(context, mdnsDevices);
      sock = new DatagramSocket();
      sock.setBroadcast(true);
      long resendAt = startAt + 600L;
      sendSearches(sock);
      byte[] buf = new byte[4096];
      while (System.currentTimeMillis() < deadline) {
        if (System.currentTimeMillis() >= resendAt) {
          sendSearches(sock);
          resendAt = Long.MAX_VALUE;
        }
        try {
          long remaining = deadline - System.currentTimeMillis();
          if (remaining <= 0) break;
          sock.setSoTimeout((int) Math.min(200L, remaining));
          DatagramPacket p = new DatagramPacket(buf, buf.length);
          sock.receive(p);
          String text = new String(p.getData(), p.getOffset(), p.getLength(), StandardCharsets.UTF_8);
          String location = matchGroup1(LOCATION_HEADER_RE, text);
          if (location == null) continue;
          String locLower = location.toLowerCase(Locale.US);
          if (!locLower.startsWith("http://") && !locLower.startsWith("https://")) continue;
          if (seenLocations.size() < SSDP_MAX_LOCATIONS && seenLocations.add(location)) {
            final String ssdpSnap = text;
            try {
              describeFutures.add(SSDP_DESCRIBE_EXEC.submit(() -> describeLocation(location, ssdpSnap, ssdpFound)));
            } catch (Exception ignored) {}
          }
        } catch (SocketTimeoutException ignored) {
          // keep listening until deadline
        } catch (Exception ignored) {
          // ignore malformed packet
        }
      }
    } catch (Exception ignored) {
      long rem = deadline - System.currentTimeMillis();
      if (rem > 0 && mdnsScan != null) {
        try { Thread.sleep(Math.min(rem, DISCOVER_WINDOW_MS)); }
        catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
      }
    } finally {
      if (mdnsScan != null) mdnsScan.stop();
      if (sock != null) {
        try { sock.close(); } catch (Exception ignored) {}
      }
      if (lock != null) {
        try { if (lock.isHeld()) lock.release(); } catch (Exception ignored) {}
      }
    }
    long waitDeadline = System.currentTimeMillis() + 500L;
    for (Future<?> f : describeFutures) {
      if (f == null || f.isDone()) continue;
      long rem = waitDeadline - System.currentTimeMillis();
      if (rem <= 0L) {
        f.cancel(true);
        continue;
      }
      try {
        f.get(rem, TimeUnit.MILLISECONDS);
      } catch (Exception ignored) {
        f.cancel(true);
      }
    }
    List<JSONObject> mdnsSnapshot;
    synchronized (mdnsDevices) {
      mdnsSnapshot = new ArrayList<>(mdnsDevices);
    }
    List<JSONObject> ssdpSnapshot;
    synchronized (ssdpFound) {
      ssdpSnapshot = new ArrayList<>(ssdpFound.values());
    }
    List<JSONObject> merged = mergeDiscoveredDevices(mdnsSnapshot, ssdpSnapshot);
    JSONArray out = new JSONArray();
    for (JSONObject d : merged) {
      out.put(d);
      String id = d.optString("id", "");
      if (!id.isEmpty()) KNOWN.put(id, d);
    }
    return out.toString();
  }

  private static final class MdnsCastScan {
    final NsdManager nsd;
    final AtomicBoolean listenerRegistered = new AtomicBoolean(false);
    final AtomicBoolean stopped = new AtomicBoolean(false);
    final AtomicBoolean resolving = new AtomicBoolean(false);
    final ConcurrentLinkedQueue<NsdServiceInfo> resolveQueue = new ConcurrentLinkedQueue<>();
    final Set<String> queuedNames = Collections.synchronizedSet(new HashSet<>());
    final List<JSONObject> outDevices;
    NsdManager.DiscoveryListener listener;

    MdnsCastScan(NsdManager nsd, List<JSONObject> outDevices) {
      this.nsd = nsd;
      this.outDevices = outDevices;
    }

    void start() {
      listener = new NsdManager.DiscoveryListener() {
        @Override public void onDiscoveryStarted(String regType) {}

        @Override public void onServiceFound(NsdServiceInfo serviceInfo) {
          if (stopped.get() || serviceInfo == null) return;
          String type = serviceInfo.getServiceType();
          String name = serviceInfo.getServiceName();
          if (type == null || !type.contains("_googlecast._tcp") || name == null || name.trim().isEmpty()) return;
          if (queuedNames.size() >= 32 || !queuedNames.add(name)) return;
          resolveQueue.offer(serviceInfo);
          drainResolveQueue();
        }

        @Override public void onServiceLost(NsdServiceInfo serviceInfo) {}

        @Override public void onDiscoveryStopped(String serviceType) {
          listenerRegistered.set(false);
        }

        @Override public void onStartDiscoveryFailed(String serviceType, int errorCode) {
          listenerRegistered.set(false);
          stopped.set(true);
        }

        @Override public void onStopDiscoveryFailed(String serviceType, int errorCode) {
          listenerRegistered.set(false);
        }
      };
      nsd.discoverServices(GOOGLECAST_MDNS_TYPE, NsdManager.PROTOCOL_DNS_SD, listener);
      listenerRegistered.set(true);
    }

    @SuppressWarnings("deprecation")
    private void drainResolveQueue() {
      if (stopped.get() || !resolving.compareAndSet(false, true)) return;
      NsdServiceInfo next = resolveQueue.poll();
      if (next == null) {
        resolving.set(false);
        return;
      }
      try {
        nsd.resolveService(next, new NsdManager.ResolveListener() {
          @Override public void onResolveFailed(NsdServiceInfo serviceInfo, int errorCode) {
            resolving.set(false);
            if (!stopped.get()) drainResolveQueue();
          }

          @Override public void onServiceResolved(NsdServiceInfo resolved) {
            try {
              if (!stopped.get() && resolved != null) {
                InetAddress addr = pickBestCastAddress(resolved);
                if (addr != null && !ProxySsrfGuard.isDisallowedAddress(addr)) {
                  String host = addr.getHostAddress();
                  if (host != null && !host.isEmpty()) {
                    int zoneIdx = host.indexOf('%');
                    if (zoneIdx > 0) host = host.substring(0, zoneIdx);
                    int port = resolved.getPort();
                    int castPort = (port > 0 && port <= 65535) ? port : DEFAULT_CAST_PORT;
                    Map<String, byte[]> attrs = Build.VERSION.SDK_INT >= 21 ? resolved.getAttributes() : null;
                    String friendly = parseCastFriendlyName(attrs, resolved.getServiceName());
                    JSONObject dev = buildChromecastDevice(host, castPort, friendly);
                    if (dev != null) outDevices.add(dev);
                  }
                }
              }
            } catch (Exception ignored) {
            } finally {
              resolving.set(false);
              if (!stopped.get()) drainResolveQueue();
            }
          }
        });
      } catch (Exception ignored) {
        resolving.set(false);
        if (!stopped.get()) drainResolveQueue();
      }
    }

    void stop() {
      stopped.set(true);
      resolveQueue.clear();
      if (listenerRegistered.compareAndSet(true, false) && nsd != null && listener != null) {
        try { nsd.stopServiceDiscovery(listener); } catch (Exception ignored) {}
      }
    }
  }

  private static MdnsCastScan startMdnsCastDiscovery(Context context, List<JSONObject> mdnsDevices) {
    if (context == null) return null;
    try {
      NsdManager nsd = (NsdManager) context.getApplicationContext().getSystemService(Context.NSD_SERVICE);
      if (nsd == null) return null;
      MdnsCastScan scan = new MdnsCastScan(nsd, mdnsDevices);
      scan.start();
      return scan;
    } catch (Exception ignored) {
      return null;
    }
  }

  @SuppressWarnings("deprecation")
  private static InetAddress pickBestCastAddress(NsdServiceInfo resolved) {
    if (resolved == null) return null;
    if (Build.VERSION.SDK_INT >= 34) {
      try {
        List<InetAddress> addrs = resolved.getHostAddresses();
        if (addrs != null) {
          InetAddress v6 = null;
          for (InetAddress a : addrs) {
            if (a == null || ProxySsrfGuard.isDisallowedAddress(a)) continue;
            if (a instanceof Inet4Address) return a;
            if (v6 == null) v6 = a;
          }
          if (v6 != null) return v6;
        }
      } catch (Exception ignored) {}
    }
    return resolved.getHost();
  }

  static String parseCastFriendlyName(Map<String, byte[]> txtAttrs, String fallbackServiceName) {
    if (txtAttrs != null) {
      for (String key : new String[] {"fn", "md"}) {
        byte[] raw = txtAttrs.get(key);
        if (raw != null && raw.length > 0) {
          String s = new String(raw, StandardCharsets.UTF_8).trim();
          if (!s.isEmpty()) return s;
        }
      }
    }
    if (fallbackServiceName != null && !fallbackServiceName.trim().isEmpty()) {
      return fallbackServiceName.trim();
    }
    return "Chromecast";
  }

  static JSONObject buildChromecastDevice(String host, int port, String name) {
    if (host == null || host.trim().isEmpty()) return null;
    String cleanHost = stripPort(host.trim());
    if (cleanHost.isEmpty()) return null;
    int validPort = (port > 0 && port <= 65535) ? port : DEFAULT_CAST_PORT;
    String cleanName = (name != null && !name.trim().isEmpty()) ? name.trim() : "Chromecast";
    String id = validPort == DEFAULT_CAST_PORT ? cleanHost : (cleanHost + ":" + validPort);
    try {
      return new JSONObject()
          .put("id", id)
          .put("kind", "chromecast")
          .put("name", cleanName)
          .put("host", cleanHost)
          .put("port", validPort);
    } catch (Exception ignored) {
      return null;
    }
  }

  private static boolean isGenericCastName(String name, String host) {
    if (name == null) return true;
    String n = name.trim();
    return n.isEmpty() || "chromecast".equalsIgnoreCase(n) || "google cast".equalsIgnoreCase(n) || n.equalsIgnoreCase(host);
  }

  static List<JSONObject> mergeDiscoveredDevices(List<JSONObject> mdnsDevices, List<JSONObject> ssdpDevices) {
    Map<String, JSONObject> merged = new LinkedHashMap<>();
    List<JSONObject> all = new ArrayList<>();
    if (mdnsDevices != null) all.addAll(mdnsDevices);
    if (ssdpDevices != null) all.addAll(ssdpDevices);
    for (JSONObject dev : all) {
      if (dev == null) continue;
      String kind = dev.optString("kind", "dlna").trim().toLowerCase(Locale.US);
      String host = stripPort(dev.optString("host", ""));
      if ("chromecast".equals(kind)) {
        if (host.isEmpty()) continue;
        int port = dev.optInt("port", DEFAULT_CAST_PORT);
        int validPort = (port > 0 && port <= 65535) ? port : DEFAULT_CAST_PORT;
        String key = validPort == DEFAULT_CAST_PORT
            ? ("cc:" + host.toLowerCase(Locale.US))
            : ("cc:" + host.toLowerCase(Locale.US) + ":" + validPort);
        JSONObject existing = merged.get(key);
        if (existing == null) {
          JSONObject normalized = buildChromecastDevice(host, validPort, dev.optString("name", ""));
          if (normalized != null) merged.put(key, normalized);
        } else {
          String existingName = existing.optString("name", "");
          String incomingName = dev.optString("name", "").trim();
          if (isGenericCastName(existingName, host) && !isGenericCastName(incomingName, host)) {
            try { existing.put("name", incomingName); } catch (Exception ignored) {}
          }
          if (existing.optInt("port", 0) <= 0) {
            try { existing.put("port", validPort); } catch (Exception ignored) {}
          }
        }
      } else {
        String controlUrl = dev.optString("controlUrl", "").trim();
        if (controlUrl.isEmpty()) continue;
        String key = "dlna:" + controlUrl;
        if (!merged.containsKey(key)) {
          try {
            JSONObject copy = new JSONObject(dev.toString());
            if (!copy.has("id") || copy.optString("id", "").isEmpty()) copy.put("id", controlUrl);
            copy.put("kind", "dlna");
            merged.put(key, copy);
          } catch (Exception ignored) {}
        }
      }
    }
    return new ArrayList<>(merged.values());
  }

  private static void sendSearches(DatagramSocket sock) {
    for (String st : SEARCH_TARGETS) {
      String msg = "M-SEARCH * HTTP/1.1\r\n"
          + "HOST: " + SSDP_ADDR + ":" + SSDP_PORT + "\r\n"
          + "MAN: \"ssdp:discover\"\r\n"
          + "MX: 2\r\n"
          + "ST: " + st + "\r\n\r\n";
      byte[] data = msg.getBytes(StandardCharsets.UTF_8);
      try {
        sock.send(new DatagramPacket(data, data.length, new InetSocketAddress(SSDP_ADDR, SSDP_PORT)));
      } catch (Exception ignored) { /* closed */ }
    }
  }

  private static void describeLocation(String location, String ssdpText, Map<String, JSONObject> found) {
    try {
      ProxySsrfGuard.validateUpstreamTarget(location, 0);
      URL locUrl = new URL(location);
      String hostOnly = locUrl.getHost();
      int port = locUrl.getPort() > 0 ? locUrl.getPort() : ("https".equalsIgnoreCase(locUrl.getProtocol()) ? 443 : 80);
      String xml = fetchText(location, 1200);
      String dd = xml == null ? "" : xml;
      String name = matchGroup1(FRIENDLY_NAME_RE, dd);
      String model = matchGroup1(MODEL_NAME_RE, dd);
      String manufacturer = matchGroup1(MANUFACTURER_RE, dd);
      String combined = (model + " " + manufacturer + " " + dd).toLowerCase(Locale.US);
      String controlUrl = findAvTransportControlUrl(dd, location);
      boolean dialOn8008 = port == 8008 && (ssdpText.toLowerCase(Locale.US).contains("dial")
          || dd.toLowerCase(Locale.US).contains("dial-multiscreen-org"));
      boolean otherBrand = manufacturer.toLowerCase(Locale.US).contains("samsung")
          || manufacturer.toLowerCase(Locale.US).contains("lg electronics")
          || manufacturer.toLowerCase(Locale.US).contains("philips")
          || manufacturer.toLowerCase(Locale.US).contains("hisense")
          || manufacturer.toLowerCase(Locale.US).contains("panasonic");
      boolean googleCast = combined.contains("chromecast") || combined.contains("google cast")
          || combined.contains("google inc") || combined.contains("google llc")
          || (dialOn8008 && (controlUrl == null || !otherBrand));
      if (googleCast) {
        JSONObject dev = new JSONObject();
        dev.put("id", hostOnly);
        dev.put("kind", "chromecast");
        dev.put("name", name == null || name.isEmpty() ? (model == null || model.isEmpty() ? "Chromecast" : model) : name);
        dev.put("host", hostOnly);
        found.put("cc:" + hostOnly, dev);
      }
      if (controlUrl != null && !controlUrl.isEmpty()) {
        JSONObject dev = new JSONObject();
        dev.put("id", controlUrl);
        dev.put("kind", "dlna");
        dev.put("name", name == null || name.isEmpty() ? "DLNA device" : name);
        dev.put("host", hostOnly);
        dev.put("controlUrl", controlUrl);
        found.put("dlna:" + controlUrl, dev);
      }
      if (dd.isEmpty() && port == 8008 && ssdpText.toLowerCase(Locale.US).contains("dial")) {
        // Description fetch failed but DIAL on 8008: likely a Chromecast-family device.
        JSONObject dev = new JSONObject();
        dev.put("id", hostOnly);
        dev.put("kind", "chromecast");
        dev.put("name", "Chromecast");
        dev.put("host", hostOnly);
        found.put("cc:" + hostOnly, dev);
      }
    } catch (Exception ignored) { /* skip unparseable device */ }
  }

  private static String findAvTransportControlUrl(String xml, String location) {
    if (xml == null || xml.isEmpty()) return null;
    try {
      Matcher m = SERVICE_RE.matcher(xml);
      while (m.find()) {
        String block = m.group(1);
        if (!block.toLowerCase(Locale.US).contains("avtransport")) continue;
        String ctrl = matchGroup1(CONTROL_URL_RE, block);
        if (ctrl == null || ctrl.isEmpty()) continue;
        String resolved = new URL(new URL(location), ctrl).toString();
        ProxySsrfGuard.validateUpstreamTarget(resolved, 0);
        return resolved;
      }
    } catch (Exception ignored) { /* ignore */ }
    return null;
  }

  static String castFromPayload(String payloadJson) {
    JSONObject out = new JSONObject();
    try {
      JSONObject payload = new JSONObject(payloadJson);
      JSONObject device = payload.optJSONObject("device");
      String url = payload.optString("url", "");
      String title = payload.optString("title", "easyPLAY");
      String type = payload.optString("type", "unknown");
      if (device == null || url.isEmpty()) return errorJson(out, "device and url required");
      String kind = device.optString("kind", "dlna");
      String id = device.optString("id", "");
      if ("chromecast".equals(kind)) {
        String host = stripPort(device.optString("host", ""));
        int port = device.optInt("port", 0);
        JSONObject known = KNOWN.get(id);
        if (host.isEmpty() && known != null) host = stripPort(known.optString("host", ""));
        if (port <= 0 && known != null) port = known.optInt("port", 0);
        if (host.isEmpty() && id.startsWith("http")) host = stripPort(new URL(id).getHost());
        if (host.isEmpty()) return errorJson(out, "Missing Chromecast address");
        int castPort = (port > 0 && port <= 65535) ? port : DEFAULT_CAST_PORT;
        boolean live = "mpegts".equalsIgnoreCase(type) || "ts".equalsIgnoreCase(type);
        return castChromecast(host, castPort, url, title, contentTypeFor(type), live).toString();
      }
      String controlUrl = device.optString("controlUrl", "");
      JSONObject known = KNOWN.get(id);
      if (controlUrl.isEmpty() && known != null) controlUrl = known.optString("controlUrl", "");
      if (controlUrl.isEmpty()) return errorJson(out, "Device has no AVTransport control URL");
      return castDlna(controlUrl, url, title, contentTypeFor(type)).toString();
    } catch (Exception e) {
      return errorJson(out, e.getMessage() == null ? "Cast failed" : e.getMessage());
    }
  }

  private static String errorJson(JSONObject out, String msg) {
    try {
      out.put("ok", false);
      out.put("error", msg == null ? "Cast failed" : msg);
    } catch (Exception ignored) {}
    return out.toString();
  }

  private static String contentTypeFor(String type) {
    String t = type == null ? "" : type.toLowerCase(Locale.US);
    if ("hls".equals(t) || "m3u8".equals(t)) return "application/vnd.apple.mpegurl";
    if ("dash".equals(t) || "mpd".equals(t)) return "application/dash+xml";
    if ("webm".equals(t)) return "video/webm";
    if ("mpegts".equals(t) || "ts".equals(t)) return "video/mp2t";
    if ("mkv".equals(t)) return "video/x-matroska";
    return "video/mp4";
  }

  static String stripPort(String hostPort) {
    if (hostPort == null) return "";
    String h = hostPort.trim();
    if (h.startsWith("[")) {
      int close = h.indexOf(']');
      return close > 0 ? h.substring(1, close) : h;
    }
    int first = h.indexOf(':');
    return (first >= 0 && first == h.lastIndexOf(':')) ? h.substring(0, first) : h;
  }

  private static String xmlEscape(String s) {
    if (s == null) return "";
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
  }

  private static JSONObject castDlna(String controlUrl, String url, String title, String ct) throws Exception {
    ProxySsrfGuard.validateUpstreamTarget(controlUrl, 0);
    String itemXml = "<DIDL-Lite xmlns:dc=\"http://purl.org/dc/elements/1.1/\" "
        + "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\" "
        + "xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\">"
        + "<item id=\"easyplay\"><dc:title>" + xmlEscape(title) + "</dc:title>"
        + "<upnp:class>object.item.videoItem</upnp:class>"
        + "<res protocolInfo=\"http-get:*:" + ct + ":*\">" + xmlEscape(url) + "</res></item></DIDL-Lite>";
    String soap = "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" "
        + "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>%s</s:Body></s:Envelope>";
    String setBody = "<u:SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
        + "<InstanceID>0</InstanceID><CurrentURI>" + xmlEscape(url) + "</CurrentURI>"
        + "<CurrentURIMetaData>" + xmlEscape(itemXml) + "</CurrentURIMetaData></u:SetAVTransportURI>";
    String playBody = "<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
        + "<InstanceID>0</InstanceID><Speed>1</Speed></u:Play>";
    soapPost(controlUrl, "SetAVTransportURI", String.format(soap, setBody));
    soapPost(controlUrl, "Play", String.format(soap, playBody));
    JSONObject ok = new JSONObject();
    ok.put("ok", true);
    return ok;
  }

  private static void soapPost(String controlUrl, String action, String body) throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(controlUrl).openConnection();
    c.setRequestMethod("POST");
    c.setConnectTimeout(8000);
    c.setReadTimeout(10000);
    c.setDoOutput(true);
    c.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
    c.setRequestProperty("SOAPACTION", "\"urn:schemas-upnp-org:service:AVTransport:1#" + action + "\"");
    byte[] data = body.getBytes(StandardCharsets.UTF_8);
    c.setFixedLengthStreamingMode(data.length);
    try {
      try (OutputStream o = c.getOutputStream()) { o.write(data); }
      int code = c.getResponseCode();
      InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
      if (in != null) {
        try (InputStream s = in) { byte[] b = new byte[2048]; while (s.read(b) > 0) { /* drain */ } }
      }
      if (code >= 400) throw new IOException(action + " HTTP " + code);
    } finally {
      c.disconnect();
    }
  }

  private static SSLSocketFactory castSocketFactory() throws Exception {
    SSLSocketFactory existing = cachedCastSocketFactory;
    if (existing != null) return existing;
    SSLContext sc = SSLContext.getInstance("TLS");
    sc.init(null, new TrustManager[]{ new X509TrustManager() {
      public void checkClientTrusted(X509Certificate[] chain, String authType) {}
      public void checkServerTrusted(X509Certificate[] chain, String authType) {}
      public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }}, new SecureRandom());
    SSLSocketFactory created = sc.getSocketFactory();
    cachedCastSocketFactory = created;
    return created;
  }

  private static JSONObject castChromecast(final String host, final int port, final String url, final String title, final String ct, final boolean live) throws Exception {
    ProxySsrfGuard.validateResolvedHost(host);
    SSLSocketFactory f = castSocketFactory();
    final SSLSocket sock = (SSLSocket) f.createSocket();
    sock.connect(new InetSocketAddress(host, port), 6000);
    sock.setSoTimeout(6000);
    sock.startHandshake();
    final InputStream in = sock.getInputStream();
    final OutputStream out = sock.getOutputStream();
    final Object lock = new Object();
    final String[] transportId = { null };
    final boolean[] loaded = { false };
    final String[] error = { null };
    Thread reader = new Thread(() -> {
      try {
        while (true) {
          int len = readInt(in);
          if (len <= 0 || len > 1024 * 1024) break;
          byte[] data = readFully(in, len);
          DecodedCastMessage msg = decodeCastMessage(data);
          String payload = msg != null ? msg.payload : null;
          if (payload == null || payload.isEmpty()) continue;
          String foundTid = null;
          try {
            JSONObject o = new JSONObject(payload);
            String type = o.optString("type", "");
            if ("PING".equals(type)) {
              sendPongReply(msg, out);
            } else if ("RECEIVER_STATUS".equals(type)) {
              JSONObject status = o.optJSONObject("status");
              JSONArray apps = status != null ? status.optJSONArray("applications") : null;
              if (apps != null) {
                for (int i = 0; i < apps.length(); i++) {
                  JSONObject app = apps.optJSONObject(i);
                  if (app == null) continue;
                  if (DEFAULT_MEDIA_RECEIVER.equals(app.optString("appId", ""))) {
                    foundTid = app.optString("transportId", "");
                    break;
                  }
                }
              }
            } else if ("MEDIA_STATUS".equals(type)) {
              JSONArray st = o.optJSONArray("status");
              String idle = (st != null && st.length() > 0 && st.optJSONObject(0) != null)
                  ? st.optJSONObject(0).optString("idleReason", "") : "";
              if ("ERROR".equals(idle) || "CANCELLED".equals(idle) || "INTERRUPTED".equals(idle)) {
                synchronized (lock) { error[0] = "Chromecast could not play this stream (" + idle + ")"; lock.notifyAll(); }
              } else if (st != null && st.length() > 0) {
                synchronized (lock) { loaded[0] = true; lock.notifyAll(); }
              }
            } else if ("LAUNCH_ERROR".equals(type) || "INVALID_REQUEST".equals(type)
                || "LOAD_FAILED".equals(type) || "LOAD_CANCELLED".equals(type)) {
              synchronized (lock) { error[0] = "Chromecast: " + type; lock.notifyAll(); }
            }
          } catch (Exception ignored) { /* not JSON */ }
          if (foundTid != null && !foundTid.isEmpty()) {
            synchronized (lock) { transportId[0] = foundTid; lock.notifyAll(); }
          }
        }
      } catch (Exception e) {
        synchronized (lock) {
          if (error[0] == null && !loaded[0]) error[0] = "Chromecast connection closed";
          lock.notifyAll();
        }
      }
    }, "easyplay-castv2-reader");
    reader.setDaemon(true);
    reader.start();
    try {
      sendCastMessage(out, "sender-0", "receiver-0", NS_CONNECTION, "{\"type\":\"CONNECT\"}");
      sendCastMessage(out, "sender-0", "receiver-0", NS_RECEIVER,
          "{\"type\":\"LAUNCH\",\"appId\":\"" + DEFAULT_MEDIA_RECEIVER + "\",\"requestId\":1}");
      synchronized (lock) {
        long end = System.currentTimeMillis() + 7000L;
        while (transportId[0] == null && error[0] == null) {
          long rem = end - System.currentTimeMillis();
          if (rem <= 0) break;
          lock.wait(rem);
        }
      }
      if (error[0] != null) throw new IOException(error[0]);
      if (transportId[0] == null) throw new IOException("Chromecast did not start its media receiver");
      String tid = transportId[0];
      sendCastMessage(out, "sender-0", tid, NS_CONNECTION, "{\"type\":\"CONNECT\"}");
      JSONObject media = new JSONObject();
      media.put("contentId", url);
      media.put("contentType", ct);
      media.put("streamType", live ? "LIVE" : "BUFFERED");
      JSONObject md = new JSONObject();
      md.put("metadataType", 0);
      md.put("title", title);
      media.put("metadata", md);
      JSONObject load = new JSONObject();
      load.put("type", "LOAD");
      load.put("requestId", 2);
      load.put("media", media);
      load.put("autoplay", true);
      sendCastMessage(out, "sender-0", tid, NS_MEDIA, load.toString());
      synchronized (lock) {
        long end = System.currentTimeMillis() + 6000L;
        while (!loaded[0] && error[0] == null) {
          long rem = end - System.currentTimeMillis();
          if (rem <= 0) break;
          lock.wait(rem);
        }
      }
      if (error[0] != null) throw new IOException(error[0]);
      if (!loaded[0]) throw new IOException("Chromecast did not confirm playback");
      JSONObject ok = new JSONObject();
      ok.put("ok", true);
      return ok;
    } finally {
      try { sock.close(); } catch (Exception ignored) {}
    }
  }

  static final class DecodedCastMessage {
    final String sourceId;
    final String destId;
    final String namespace;
    final String payload;
    DecodedCastMessage(String sourceId, String destId, String namespace, String payload) {
      this.sourceId = sourceId;
      this.destId = destId;
      this.namespace = namespace;
      this.payload = payload;
    }
  }

  static void sendPongReply(DecodedCastMessage msg, OutputStream out) {
    if (out == null) return;
    String pongSrc = (msg != null && msg.destId != null && !msg.destId.isEmpty() && !"*".equals(msg.destId))
        ? msg.destId : "sender-0";
    String pongDst = (msg != null && msg.sourceId != null && !msg.sourceId.isEmpty())
        ? msg.sourceId : "receiver-0";
    String pongNs = (msg != null && msg.namespace != null && !msg.namespace.isEmpty())
        ? msg.namespace : NS_HEARTBEAT;
    try {
      sendCastMessage(out, pongSrc, pongDst, pongNs, "{\"type\":\"PONG\"}");
    } catch (IOException ignored) {}
  }

  static byte[] encodeCastMessage(String source, String dest, String ns, String payload) throws IOException {
    ByteArrayOutputStream body = new ByteArrayOutputStream();
    writeVarintField(body, 1, 0);
    writeStringField(body, 2, source);
    writeStringField(body, 3, dest);
    writeStringField(body, 4, ns);
    writeVarintField(body, 5, 0);
    writeStringField(body, 6, payload);
    return body.toByteArray();
  }

  private static void sendCastMessage(OutputStream out, String source, String dest, String ns, String payload) throws IOException {
    byte[] b = encodeCastMessage(source, dest, ns, payload);
    byte[] frame = new byte[4 + b.length];
    int n = b.length;
    frame[0] = (byte) (n >>> 24);
    frame[1] = (byte) (n >>> 16);
    frame[2] = (byte) (n >>> 8);
    frame[3] = (byte) n;
    System.arraycopy(b, 0, frame, 4, b.length);
    synchronized (out) {
      out.write(frame);
      out.flush();
    }
  }

  private static void writeVarintField(ByteArrayOutputStream out, int field, int value) {
    out.write(((field << 3) | 0) & 0xFF);
    writeVarint(out, value);
  }

  private static void writeStringField(ByteArrayOutputStream out, int field, String value) throws IOException {
    if (value == null) value = "";
    out.write(((field << 3) | 2) & 0xFF);
    byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
    writeVarint(out, bytes.length);
    out.write(bytes);
  }

  private static void writeVarint(ByteArrayOutputStream out, int value) {
    long v = value & 0xFFFFFFFFL;
    while ((v & ~0x7FL) != 0L) {
      out.write((int) ((v & 0x7F) | 0x80));
      v >>>= 7;
    }
    out.write((int) v);
  }

  static DecodedCastMessage decodeCastMessage(byte[] data) {
    if (data == null) return null;
    int[] pos = { 0 };
    String sourceId = null, destId = null, ns = null, payload = null;
    while (pos[0] < data.length) {
      long tag = readVarint(data, pos);
      int field = (int) (tag >>> 3);
      int wire = (int) (tag & 7);
      if (wire == 0) {
        readVarint(data, pos);
      } else if (wire == 2) {
        long len = readVarint(data, pos);
        if (len < 0 || pos[0] + len > data.length) break;
        int l = (int) len;
        if (field == 2) sourceId = new String(data, pos[0], l, StandardCharsets.UTF_8);
        else if (field == 3) destId = new String(data, pos[0], l, StandardCharsets.UTF_8);
        else if (field == 4) ns = new String(data, pos[0], l, StandardCharsets.UTF_8);
        else if (field == 6) payload = new String(data, pos[0], l, StandardCharsets.UTF_8);
        pos[0] += l;
      } else if (wire == 5) {
        pos[0] += 4;
      } else if (wire == 1) {
        pos[0] += 8;
      } else {
        break;
      }
    }
    return new DecodedCastMessage(sourceId, destId, ns, payload);
  }

  static String decodeCastPayload(byte[] data) {
    DecodedCastMessage msg = decodeCastMessage(data);
    return msg != null ? msg.payload : null;
  }

  private static long readVarint(byte[] b, int[] pos) {
    long result = 0;
    int shift = 0;
    while (pos[0] < b.length && shift < 64) {
      int x = b[pos[0]++] & 0xFF;
      result |= (long) (x & 0x7F) << shift;
      if ((x & 0x80) == 0) break;
      shift += 7;
    }
    return result;
  }

  private static int readInt(InputStream in) throws IOException {
    byte[] h = readFully(in, 4);
    return ((h[0] & 0xFF) << 24) | ((h[1] & 0xFF) << 16) | ((h[2] & 0xFF) << 8) | (h[3] & 0xFF);
  }

  private static byte[] readFully(InputStream in, int len) throws IOException {
    byte[] buf = new byte[len];
    int off = 0;
    while (off < len) {
      int r = in.read(buf, off, len - off);
      if (r < 0) throw new IOException("connection closed");
      off += r;
    }
    return buf;
  }

  private static String fetchText(String url, int timeoutMs) {
    HttpURLConnection c = null;
    try {
      c = (HttpURLConnection) new URL(url).openConnection();
      c.setConnectTimeout(timeoutMs);
      c.setReadTimeout(timeoutMs);
      c.setInstanceFollowRedirects(false);
      c.setRequestProperty("User-Agent", "easyPLAY/Android Cast");
      if (c.getResponseCode() != 200) return null;
      try (InputStream in = c.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
        byte[] b = new byte[8192];
        int r;
        while ((r = in.read(b)) > 0) {
          bos.write(b, 0, r);
          if (bos.size() > 512 * 1024) break;
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
      }
    } catch (Exception e) {
      return null;
    } finally {
      if (c != null) c.disconnect();
    }
  }

  private static String matchGroup1(Pattern p, String text) {
    if (text == null || p == null) return null;
    Matcher m = p.matcher(text);
    return m.find() ? m.group(1).trim() : null;
  }
}
