package app.easyplay.mobile;

import android.content.Context;
import android.net.wifi.WifiManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * LAN casting without Google Play Services: SSDP discovery for DLNA MediaRenderers and
 * Chromecast devices, DLNA AVTransport SOAP control, and a minimal Cast v2 (TLS + protobuf)
 * client for Chromecast / Android TV with Chromecast built in.
 */
final class NativeCast {
  private static final String SSDP_ADDR = "239.255.255.250";
  private static final int SSDP_PORT = 1900;
  private static final String[] SEARCH_TARGETS = {
    "urn:dial-multiscreen-org:service:dial:1",
    "urn:schemas-upnp-org:device:MediaRenderer:1",
    "urn:schemas-upnp-org:service:AVTransport:1"
  };
  private static final String NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
  private static final String NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";
  private static final String NS_MEDIA = "urn:x-cast:com.google.cast.media";
  private static final String DEFAULT_MEDIA_RECEIVER = "CC1AD845";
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
    Map<String, JSONObject> found = new LinkedHashMap<>();
    DatagramSocket sock = null;
    WifiManager.MulticastLock lock = null;
    try {
      if (context != null) {
        WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wm != null) {
          lock = wm.createMulticastLock("easyplay-cast");
          lock.setReferenceCounted(false);
          lock.acquire();
        }
      }
    } catch (Exception ignored) { /* permission not granted: SSDP still often works */ }
    try {
      sock = new DatagramSocket();
      sock.setBroadcast(true);
      final long deadline = System.currentTimeMillis() + 2600L;
      long resendAt = System.currentTimeMillis() + 750L;
      sendSearches(sock);
      byte[] buf = new byte[4096];
      while (System.currentTimeMillis() < deadline) {
        if (System.currentTimeMillis() >= resendAt) {
          sendSearches(sock);
          resendAt = Long.MAX_VALUE;
        }
        try {
          sock.setSoTimeout(250);
          DatagramPacket p = new DatagramPacket(buf, buf.length);
          sock.receive(p);
          String text = new String(p.getData(), p.getOffset(), p.getLength(), StandardCharsets.UTF_8);
          String location = matchGroup1(LOCATION_HEADER_RE, text);
          if (location == null) continue;
          String locLower = location.toLowerCase(Locale.US);
          if (!locLower.startsWith("http://") && !locLower.startsWith("https://")) continue;
          describeLocation(location, text, found);
        } catch (SocketTimeoutException ignored) {
          // keep listening until deadline
        } catch (Exception ignored) {
          // ignore malformed packet
        }
      }
    } catch (Exception ignored) {
      // no Wi-Fi / socket failure -> empty list
    } finally {
      if (sock != null) {
        try { sock.close(); } catch (Exception ignored) {}
      }
      if (lock != null) {
        try { if (lock.isHeld()) lock.release(); } catch (Exception ignored) {}
      }
    }
    JSONArray out = new JSONArray();
    for (JSONObject d : found.values()) {
      out.put(d);
      KNOWN.put(d.optString("id", ""), d);
    }
    return out.toString();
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
      String xml = fetchText(location, 3500);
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
        JSONObject known = KNOWN.get(id);
        if (host.isEmpty() && known != null) host = stripPort(known.optString("host", ""));
        if (host.isEmpty() && id.startsWith("http")) host = stripPort(new URL(id).getHost());
        if (host.isEmpty()) return errorJson(out, "Missing Chromecast address");
        boolean live = "mpegts".equalsIgnoreCase(type) || "ts".equalsIgnoreCase(type);
        return castChromecast(host, url, title, contentTypeFor(type), live).toString();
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

  private static String stripPort(String hostPort) {
    if (hostPort == null) return "";
    String h = hostPort.trim();
    if (h.startsWith("[")) {
      int close = h.indexOf(']');
      return close > 0 ? h.substring(1, close) : h;
    }
    int c = h.indexOf(':');
    return c >= 0 ? h.substring(0, c) : h;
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

  private static JSONObject castChromecast(final String host, final String url, final String title, final String ct, final boolean live) throws Exception {
    ProxySsrfGuard.validateResolvedHost(host);
    SSLSocketFactory f = castSocketFactory();
    final SSLSocket sock = (SSLSocket) f.createSocket();
    sock.connect(new InetSocketAddress(host, 8009), 6000);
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
          String payload = decodeCastPayload(data);
          if (payload == null || payload.isEmpty()) continue;
          String foundTid = null;
          try {
            JSONObject o = new JSONObject(payload);
            String type = o.optString("type", "");
            if ("RECEIVER_STATUS".equals(type)) {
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

  private static void sendCastMessage(OutputStream out, String source, String dest, String ns, String payload) throws IOException {
    ByteArrayOutputStream body = new ByteArrayOutputStream();
    writeStringField(body, 2, source);
    writeStringField(body, 3, dest);
    writeStringField(body, 4, ns);
    writeStringField(body, 6, payload);
    byte[] b = body.toByteArray();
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

  private static String decodeCastPayload(byte[] data) {
    int[] pos = { 0 };
    String payload = null;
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
        if (field == 6) payload = new String(data, pos[0], l, StandardCharsets.UTF_8);
        pos[0] += l;
      } else if (wire == 5) {
        pos[0] += 4;
      } else if (wire == 1) {
        pos[0] += 8;
      } else {
        break;
      }
    }
    return payload;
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
