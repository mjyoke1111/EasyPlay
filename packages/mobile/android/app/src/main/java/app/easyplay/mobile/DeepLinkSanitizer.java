package app.easyplay.mobile;

import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Pure-JVM deep-link sanitizer shared by Android MainActivity (tested via JUnit 4).
 * Matches Desktop's sanitizeDeepLink rules for easyplay://, stremio://, and nuvio:// links.
 */
final class DeepLinkSanitizer {
  private static final Pattern CTRL_RE = Pattern.compile("[\\u0000-\\u001f\\u007f-\\u009f]");
  private static final Pattern TRAVERSAL_RE = Pattern.compile("(?i)(?:^|[\\\\/])\\.\\.(?:$|[\\\\/])|%2e%2e");
  private static final Pattern BAD_SCHEME_RE = Pattern.compile("(?i)^\\s*(?:javascript|data|vbscript|file|blob|about):");

  private DeepLinkSanitizer() {}

  static boolean isBlockedAddonHost(String rawHost) {
    if (rawHost == null) return true;
    String h = rawHost.trim().toLowerCase(Locale.ROOT);
    if (h.startsWith("[") && h.endsWith("]") && h.length() >= 2) {
      h = h.substring(1, h.length() - 1);
    }
    while (h.endsWith(".")) h = h.substring(0, h.length() - 1);
    if (h.isEmpty()) return true;
    if (ProxySsrfGuard.isBlockedHostname(h)) return true;
    if (h.endsWith(".local") || h.endsWith(".internal")) return true;
    if (h.indexOf(':') >= 0 && (h.startsWith("fc") || h.startsWith("fd"))) {
      return true;
    }
    return false;
  }

  private static String encodeQueryValue(String value) {
    try {
      return URLEncoder.encode(value, StandardCharsets.UTF_8.name())
          .replace("+", "%20")
          .replace("%7E", "~");
    } catch (Exception e) {
      return "";
    }
  }

  static String sanitize(String raw) {
    if (raw == null) return "";
    String trimmed = raw.trim();
    if (trimmed.isEmpty() || trimmed.length() > 1024) return "";
    if (CTRL_RE.matcher(trimmed).find() || TRAVERSAL_RE.matcher(trimmed).find()) return "";

    int colon = trimmed.indexOf(':');
    if (colon <= 0) return "";
    String scheme = trimmed.substring(0, colon).toLowerCase(Locale.ROOT);

    if ("stremio".equals(scheme) || "nuvio".equals(scheme)) {
      if (!trimmed.regionMatches(true, 0, scheme + "://", 0, scheme.length() + 3)) return "";
      String rest = trimmed.substring(scheme.length() + 3);
      while (rest.startsWith("/")) rest = rest.substring(1);
      if (rest.isEmpty() || rest.length() > 512) return "";
      String httpsTarget = (rest.regionMatches(true, 0, "http://", 0, 7)
          || rest.regionMatches(true, 0, "https://", 0, 8))
          ? rest : ("https://" + rest);
      URI parsed;
      try {
        parsed = URI.create(httpsTarget).normalize();
      } catch (Exception e) {
        return "";
      }
      String pScheme = parsed.getScheme() == null ? "" : parsed.getScheme().toLowerCase(Locale.ROOT);
      if (!"https".equals(pScheme) && !"http".equals(pScheme)) return "";
      if (parsed.getRawUserInfo() != null && !parsed.getRawUserInfo().isEmpty()) return "";
      if (isBlockedAddonHost(parsed.getHost())) return "";
      String normalized = parsed.toASCIIString();
      if (normalized.length() > 512 || TRAVERSAL_RE.matcher(normalized).find()) return "";
      String encoded = encodeQueryValue(normalized);
      return encoded.isEmpty() ? "" : ("easyplay://import?url=" + encoded);
    }

    if (!"easyplay".equals(scheme)) return "";
    URI parsed;
    try {
      parsed = URI.create(trimmed);
    } catch (Exception e) {
      return "";
    }
    if (parsed.getRawUserInfo() != null && !parsed.getRawUserInfo().isEmpty()) return "";
    String frag = parsed.getRawFragment();
    if (frag != null && containsBadScheme(frag)) return "";
    String query = parsed.getRawQuery();
    if (query != null && !query.isEmpty()) {
      boolean isImportLink = "import".equalsIgnoreCase(parsed.getAuthority())
          || "/import".equalsIgnoreCase(parsed.getPath());
      for (String pair : query.split("&")) {
        int eq = pair.indexOf('=');
        String k = eq >= 0 ? pair.substring(0, eq) : pair;
        String v = eq >= 0 ? pair.substring(eq + 1) : pair;
        if (v.length() > 512 || k.length() > 128 || containsBadScheme(k) || containsBadScheme(v)) return "";
        String kDecoded = decodeQueryComponent(k);
        if (isImportLink && "url".equalsIgnoreCase(kDecoded)) {
          String decodedUrl = decodeQueryComponent(v);
          if (decodedUrl.isEmpty() || containsBadScheme(decodedUrl) || TRAVERSAL_RE.matcher(decodedUrl).find()) {
            return "";
          }
          URI importTarget;
          try {
            importTarget = URI.create(decodedUrl).normalize();
          } catch (Exception e) {
            return "";
          }
          String tScheme = importTarget.getScheme() == null ? "" : importTarget.getScheme().toLowerCase(Locale.ROOT);
          if (!"https".equals(tScheme) && !"http".equals(tScheme)) return "";
          if (importTarget.getRawUserInfo() != null && !importTarget.getRawUserInfo().isEmpty()) return "";
          if (isBlockedAddonHost(importTarget.getHost())) return "";
        }
      }
    }
    return trimmed;
  }

  private static String decodeQueryComponent(String raw) {
    if (raw == null || raw.isEmpty()) return "";
    try {
      return URLDecoder.decode(raw, StandardCharsets.UTF_8.name()).trim();
    } catch (Exception e) {
      return "";
    }
  }

  /** Decode percent-encoding before checking for dangerous URL schemes (javascript%3A...). */
  private static boolean containsBadScheme(String raw) {
    if (raw == null || raw.isEmpty()) return false;
    String once = raw;
    try { once = URLDecoder.decode(raw, StandardCharsets.UTF_8.name()); } catch (Exception ignored) { /* malformed encoding */ }
    String twice = once;
    try { twice = URLDecoder.decode(once, StandardCharsets.UTF_8.name()); } catch (Exception ignored) { /* malformed encoding */ }
    if (CTRL_RE.matcher(once).find() || CTRL_RE.matcher(twice).find()) return true;
    return BAD_SCHEME_RE.matcher(raw).find()
        || BAD_SCHEME_RE.matcher(once).find()
        || BAD_SCHEME_RE.matcher(twice).find();
  }
}
