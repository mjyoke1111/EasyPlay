package app.easyplay.mobile;

import java.io.IOException;
import java.net.InetAddress;
import java.net.MalformedURLException;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Shared SSRF, header-sanitization, and URL helpers for LocalProxyServer and NativeCast.
 * Blocks loopback, link-local, cloud IMDS, multicast, and self-proxy ports while allowing
 * RFC1918 LAN targets (used by LAN IPTV/DLNA/Chromecast discovery).
 */
final class ProxySsrfGuard {
  private static final Pattern SAFE_HOST_RE = Pattern.compile("^[A-Za-z0-9.\\-:\\[\\]]{1,255}$");
  private static final Pattern TRUSTED_LOCAL_ORIGIN_RE = Pattern.compile(
      "^(?:https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d{1,5})?|(?:capacitor|ionic)://localhost)$",
      Pattern.CASE_INSENSITIVE);
  private static final long DNS_SAFETY_CACHE_TTL_MS = 60_000L;
  private static final int DNS_SAFETY_CACHE_MAX = 256;
  private static final ConcurrentHashMap<String, Long> DNS_SAFE_CACHE = new ConcurrentHashMap<>();

  private ProxySsrfGuard() {}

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
      if (r0 == 0xFE && (r1 & 0xC0) == 0x80) return true;
      if (r0 == 0xFF) return true;
      boolean zeroFirst10 = true;
      for (int i = 0; i < 10; i++) {
        if (raw[i] != 0) { zeroFirst10 = false; break; }
      }
      if (zeroFirst10 && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
        return isDisallowedIpv4Bytes(raw, 12);
      }
      if (zeroFirst10 && raw[10] == 0 && raw[11] == 0) {
        if (raw[12] == 0 && raw[13] == 0 && raw[14] == 0 && (raw[15] == 0 || raw[15] == 1)) {
          return true;
        }
        return isDisallowedIpv4Bytes(raw, 12);
      }
      if (r0 == 0xFD && r1 == 0 && (raw[2] & 0xFF) == 0x0E && (raw[3] & 0xFF) == 0xC2) {
        return true;
      }
      if (r0 == 0x00 && r1 == 0x64 && (raw[2] & 0xFF) == 0xFF && (raw[3] & 0xFF) == 0x9B) {
        boolean nat64WellKnown = true;
        for (int i = 4; i < 12; i++) {
          if (raw[i] != 0) { nat64WellKnown = false; break; }
        }
        if (nat64WellKnown || (raw[4] == 0 && (raw[5] & 0xFF) == 1)) {
          return true;
        }
      }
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
    if (zoneIdx >= 0) h = h.substring(0, zoneIdx);
    while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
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
      if (h.length() >= 5 && h.charAt(0) == 'f' && h.charAt(1) == 'e'
          && (h.charAt(2) == '8' || h.charAt(2) == '9' || h.charAt(2) == 'a' || h.charAt(2) == 'b')
          && isHexDigit(h.charAt(3)) && h.charAt(4) == ':') {
        return true;
      }
    }
    return false;
  }

  private static String normalizeHostForDns(String rawHost) {
    if (rawHost == null) return "";
    String h = rawHost.trim().toLowerCase(Locale.US);
    if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
      h = h.substring(1, h.length() - 1);
    }
    int zoneIdx = h.indexOf('%');
    if (zoneIdx >= 0) h = h.substring(0, zoneIdx);
    while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
    return h;
  }

  private static boolean isNumericIpLiteral(String normHost) {
    if (normHost.isEmpty()) return false;
    if (normHost.indexOf(':') >= 0) return true;
    boolean hasDot = false;
    for (int i = 0; i < normHost.length(); i++) {
      char c = normHost.charAt(i);
      if (c == '.') hasDot = true;
      else if (c < '0' || c > '9') return false;
    }
    return hasDot;
  }

  static void validateResolvedHost(String host) throws IOException {
    if (host == null || host.trim().isEmpty()) {
      throw new LocalProxyServer.BlockedUrlException("Missing target host");
    }
    if (isBlockedHostname(host)) {
      throw new LocalProxyServer.BlockedUrlException("Blocked disallowed host");
    }
    String normHost = normalizeHostForDns(host);
    if (normHost.isEmpty()) {
      throw new LocalProxyServer.BlockedUrlException("Missing target host");
    }
    boolean literal = isNumericIpLiteral(normHost);
    long now = System.currentTimeMillis();
    if (!literal) {
      Long safeUntil = DNS_SAFE_CACHE.get(normHost);
      if (safeUntil != null && safeUntil > now) {
        return;
      }
    }
    InetAddress[] addrs = InetAddress.getAllByName(normHost);
    if (addrs == null || addrs.length == 0) throw new IOException("Unresolvable target host");
    for (InetAddress a : addrs) {
      if (isDisallowedAddress(a)) {
        DNS_SAFE_CACHE.remove(normHost);
        throw new LocalProxyServer.BlockedUrlException("Blocked disallowed IP");
      }
    }
    if (!literal) {
      if (DNS_SAFE_CACHE.size() >= DNS_SAFETY_CACHE_MAX) DNS_SAFE_CACHE.clear();
      DNS_SAFE_CACHE.put(normHost, now + DNS_SAFETY_CACHE_TTL_MS);
    }
  }

  private static boolean hasBackslashInAuthority(String rawUrl) {
    int schemeEnd = rawUrl.indexOf("://");
    if (schemeEnd < 0) return false;
    int start = schemeEnd + 3;
    for (int i = start; i < rawUrl.length(); i++) {
      char c = rawUrl.charAt(i);
      if (c == '/' || c == '?' || c == '#') return false;
      if (c == '\\') return true;
    }
    return false;
  }

  static void validateUpstreamTarget(String rawUrl, int selfPort) throws IOException {
    validateUpstreamTarget(rawUrl, selfPort, 0);
  }

  static void validateUpstreamTarget(String rawUrl, int selfPort, int lanPort) throws IOException {
    if (rawUrl == null || rawUrl.indexOf('\r') >= 0 || rawUrl.indexOf('\n') >= 0
        || rawUrl.indexOf('\0') >= 0 || hasBackslashInAuthority(rawUrl)) {
      throw new LocalProxyServer.BlockedUrlException("Blocked malformed upstream URL");
    }
    URL parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (MalformedURLException e) {
      throw new LocalProxyServer.BlockedUrlException("Blocked invalid upstream URL");
    }
    String proto = parsed.getProtocol();
    if (!"http".equalsIgnoreCase(proto) && !"https".equalsIgnoreCase(proto)) {
      throw new LocalProxyServer.BlockedUrlException("Blocked non-HTTP upstream scheme");
    }
    String host = parsed.getHost();
    if (host == null || host.trim().isEmpty()) throw new LocalProxyServer.BlockedUrlException("Missing upstream host");
    if (isBlockedHostname(host)) throw new LocalProxyServer.BlockedUrlException("Blocked disallowed upstream host");
    int targetPort = parsed.getPort() > 0 ? parsed.getPort() : ("https".equalsIgnoreCase(proto) ? 443 : 80);
    if ((selfPort > 0 && targetPort == selfPort) || (lanPort > 0 && targetPort == lanPort)) {
      throw new LocalProxyServer.BlockedUrlException("Blocked self-proxy port");
    }
    validateResolvedHost(host);
  }

  static boolean isPrefetchUrlSafeBeforeEnqueue(String rawUrl, int selfPort) {
    return isPrefetchUrlSafeBeforeEnqueue(rawUrl, selfPort, 0);
  }

  static boolean isPrefetchUrlSafeBeforeEnqueue(String rawUrl, int selfPort, int lanPort) {
    if (rawUrl == null || rawUrl.indexOf('\r') >= 0 || rawUrl.indexOf('\n') >= 0
        || rawUrl.indexOf('\0') >= 0 || hasBackslashInAuthority(rawUrl)) {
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
      if (selfPort > 0 && targetPort == selfPort) return false;
      if (lanPort > 0 && targetPort == lanPort) return false;
      return true;
    } catch (MalformedURLException ignored) {
      return false;
    }
  }

  static boolean isLoopbackHostHeader(String hostHeader) {
    if (hostHeader == null || hostHeader.trim().isEmpty()) return true;
    String clean = sanitizeHostHeader(hostHeader);
    if (clean.isEmpty()) return false;
    String h = clean.toLowerCase(Locale.US);
    if (h.startsWith("[")) {
      int close = h.indexOf(']');
      if (close <= 1) return false;
      h = h.substring(1, close);
    } else {
      int first = h.indexOf(':');
      if (first >= 0 && first == h.lastIndexOf(':')) {
        h = h.substring(0, first);
      }
    }
    return "localhost".equals(h) || h.endsWith(".localhost")
        || "127.0.0.1".equals(h) || h.startsWith("127.")
        || "::1".equals(h) || "0:0:0:0:0:0:0:1".equals(h)
        || "::ffff:127.0.0.1".equals(h);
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

  static String originOf(String url) {
    if (!notEmpty(url)) return "";
    try {
      URI u = URI.create(url);
      return (u.getScheme() != null && u.getAuthority() != null) ? (u.getScheme() + "://" + u.getAuthority()) : "";
    } catch (Exception ignored) {
      return "";
    }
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

  static String sameHostCookie(String targetUrl, String baseHost, String ck) {
    if (!notEmpty(ck) || !notEmpty(baseHost)) return "";
    String h = hostOf(targetUrl);
    return (!h.isEmpty() && (h.equals(baseHost) || h.endsWith("." + baseHost) || baseHost.endsWith("." + h))) ? ck : "";
  }

  static String resolveRelUrl(String rel, String base) {
    try { return new URL(new URL(base), rel).toString(); } catch (Exception e) { return rel; }
  }

  static String resolveRelUrl(String rel, URL baseObj, String fallbackBase) {
    if (baseObj != null) {
      try { return new URL(baseObj, rel).toString(); } catch (Exception e) { return rel; }
    }
    return resolveRelUrl(rel, fallbackBase);
  }

  static String urlEnc(String s) {
    try { return URLEncoder.encode(s, "UTF-8"); } catch (Exception e) { return s; }
  }

  static boolean notEmpty(String s) { return s != null && !s.trim().isEmpty(); }
  static boolean isHttpUrl(String u) { return notEmpty(u) && (u.regionMatches(true, 0, "http://", 0, 7) || u.regionMatches(true, 0, "https://", 0, 8)); }
  static String sanitizeHeaderValue(String val) { return val == null ? "" : val.replace('\r', ' ').replace('\n', ' ').replace('\0', ' ').trim(); }
  static String sanitizeHostHeader(String h) { if (h == null) return ""; String t = h.trim(); return SAFE_HOST_RE.matcher(t).matches() ? t : ""; }
  static String resolveTrustedLocalOrigin(String o) { if (o == null) return null; String t = o.trim(); return TRUSTED_LOCAL_ORIGIN_RE.matcher(t).matches() ? t : null; }
}
