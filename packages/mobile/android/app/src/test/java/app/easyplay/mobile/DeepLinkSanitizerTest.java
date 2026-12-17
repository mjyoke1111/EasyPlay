package app.easyplay.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class DeepLinkSanitizerTest {

  @Test
  public void acceptsValidEasyPlayStremioAndNuvioLinks() {
    assertEquals(
        "easyplay://title/movie/tt0133093",
        DeepLinkSanitizer.sanitize("easyplay://title/movie/tt0133093"));
    assertEquals(
        "easyplay://import?url=https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json",
        DeepLinkSanitizer.sanitize("stremio://torrentio.strem.fun/manifest.json"));
    assertEquals(
        "easyplay://import?url=https%3A%2F%2Fraw.githubusercontent.com%2Forg%2Fnuvio-repo%2Fmain%2Fmanifest.json",
        DeepLinkSanitizer.sanitize("nuvio://raw.githubusercontent.com/org/nuvio-repo/main/manifest.json"));
  }

  @Test
  public void rejectsSsrfCredentialsTraversalAndDangerousSchemes() {
    String[] bad = new String[] {
      "",
      "javascript:alert(1)",
      "stremio://",
      "nuvio://",
      "stremio://127.0.0.1:8085/manifest.json",
      "nuvio://localhost:8085/providers.json",
      "stremio://169.254.169.254/latest/meta-data/",
      "nuvio://[::1]/manifest.json",
      "stremio://user:pass@addon.example.com/manifest.json",
      "nuvio://user:pass@repo.example.com/providers.json",
      "stremio://addon.example.com/../../etc/passwd",
      "nuvio://addon.example.com/%2e%2e/secret",
      "easyplay://import?url=javascript:alert(1)",
      "easyplay://home#javascript:alert(1)",
      "easyplay://title/movie/tt1\n23"
    };
    for (String link : bad) {
      assertEquals("Expected rejected link: " + link, "", DeepLinkSanitizer.sanitize(link));
    }
  }

  @Test
  public void allowsFcAndFdDomainPrefixesWhileBlockingIpv6UlaAndSsrfImportQuery() {
    assertEquals(
        "easyplay://import?url=https%3A%2F%2Ffcdn.example%2Fmanifest.json",
        DeepLinkSanitizer.sanitize("stremio://fcdn.example/manifest.json"));
    assertEquals(
        "easyplay://import?url=https%3A%2F%2Ffdroid.org%2Frepo%2Fmanifest.json",
        DeepLinkSanitizer.sanitize("nuvio://fdroid.org/repo/manifest.json"));
    assertEquals(
        "easyplay://import?url=https%3A%2F%2Ffcdn.example%2Fmanifest.json",
        DeepLinkSanitizer.sanitize("easyplay://import?url=https%3A%2F%2Ffcdn.example%2Fmanifest.json"));

    assertEquals("", DeepLinkSanitizer.sanitize("stremio://[fd00::1]/manifest.json"));
    assertEquals("", DeepLinkSanitizer.sanitize("nuvio://[fc00::1]/providers.json"));
    assertEquals("", DeepLinkSanitizer.sanitize("easyplay://import?url=http%3A%2F%2F127.0.0.1%3A8080%2Fmanifest.json"));
    assertEquals("", DeepLinkSanitizer.sanitize("easyplay://import?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F"));
    assertEquals("", DeepLinkSanitizer.sanitize("easyplay://import?url=http%3A%2F%2F%5Bfd00%3A%3A1%5D%2Fmanifest.json"));
  }
}
