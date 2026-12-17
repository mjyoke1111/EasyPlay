package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class NativeAdBlockerTest {
  @Rule
  public final TemporaryFolder tmpFolder = new TemporaryFolder();

  @Test
  public void extractHostFastHandlesStandardIpv6UserinfoPortsAndMalformed() {
    assertEquals("cdn.example.com", NativeAdBlocker.extractHostFast("https://cdn.example.com/hls/master.m3u8"));
    assertEquals("::1", NativeAdBlocker.extractHostFast("http://[::1]:8080/api/health"));
    assertEquals("2001:db8::1", NativeAdBlocker.extractHostFast("https://[2001:db8::1]/watch?v=1"));
    assertEquals("stream.example.org", NativeAdBlocker.extractHostFast("https://user:pass@stream.example.org:8443/live?a=1#frag"));
    assertEquals("192.168.1.50", NativeAdBlocker.extractHostFast("http://192.168.1.50:8085/stream"));
    assertEquals("host.test", NativeAdBlocker.extractHostFast("https://host.test?foo=bar"));
    assertEquals("host.test", NativeAdBlocker.extractHostFast("https://host.test#section"));
    assertEquals("", NativeAdBlocker.extractHostFast(null));
    assertEquals("", NativeAdBlocker.extractHostFast(""));
    assertEquals("", NativeAdBlocker.extractHostFast("not-a-url"));
    assertEquals("", NativeAdBlocker.extractHostFast("http://"));
    assertEquals("", NativeAdBlocker.extractHostFast("http://[unclosed/path"));
    assertEquals("", NativeAdBlocker.extractHostFast("http://user@/path"));
  }

  @Test
  public void normalizeAsciiHostLowercasesTrimsAndPreservesIdentityWhenClean() {
    String clean = "cdn.example.com";
    assertSame(clean, NativeAdBlocker.normalizeAsciiHost(clean));
    assertEquals("ads.doubleclick.net", NativeAdBlocker.normalizeAsciiHost("  .ADS.DoubleClick.NET. \t"));
    assertEquals("sub.host-1.io", NativeAdBlocker.normalizeAsciiHost("SUB.Host-1.IO"));
    assertEquals("", NativeAdBlocker.normalizeAsciiHost("   "));
    assertEquals("", NativeAdBlocker.normalizeAsciiHost("..."));
  }

  @Test
  public void matchesDomainSetFastWalksSubdomainsAndRejectsPartialSuffixes() {
    Set<String> set = new HashSet<>(Arrays.asList("doubleclick.net", "ads.example.org", "localhost"));

    assertTrue(NativeAdBlocker.matchesDomainSetFast("doubleclick.net", set));
    assertTrue(NativeAdBlocker.matchesDomainSetFast("a.b.c.ad.doubleclick.net", set));
    assertTrue(NativeAdBlocker.matchesDomainSetFast("SUB.DoubleClick.NET.", set));
    assertTrue(NativeAdBlocker.matchesDomainSetFast("tracker.ads.example.org", set));
    assertTrue(NativeAdBlocker.matchesDomainSetFast("LOCALHOST", set));

    assertFalse(NativeAdBlocker.matchesDomainSetFast("example.org", set));
    assertFalse(NativeAdBlocker.matchesDomainSetFast("notdoubleclick.net", set));
    assertFalse(NativeAdBlocker.matchesDomainSetFast("myads.example.org", set));
    assertFalse(NativeAdBlocker.matchesDomainSetFast("", set));
    assertFalse(NativeAdBlocker.matchesDomainSetFast(null, set));
    assertFalse(NativeAdBlocker.matchesDomainSetFast("doubleclick.net", Collections.emptySet()));
  }

  @Test
  public void parseDomainBytesSkipsCommentsBlankLinesAndEnforcesLimit() {
    String raw = "# HaGeZi blocklist header\n"
        + "\n"
        + "   # indented comment\n"
        + "  AdServer.Example.COM.  \r\n"
        + "tracker.test\n"
        + "popups.invalid\n"
        + "overflow.example\n";
    Set<String> into = new HashSet<>();
    NativeAdBlocker.parseDomainBytes(raw.getBytes(StandardCharsets.UTF_8), into, 2);

    assertEquals(2, into.size());
    assertTrue(into.contains("adserver.example.com"));
    assertTrue(into.contains("tracker.test"));
    assertFalse(into.contains("popups.invalid"));
    assertFalse(into.contains("overflow.example"));
  }

  @Test
  public void testConstructorLoadsCacheFileWithoutNetworkRefresh() throws Exception {
    File cache = tmpFolder.newFile("adblock-test.txt");
    try (FileOutputStream fos = new FileOutputStream(cache)) {
      fos.write("# test domains\ncustom-ad.example\nTRACKER.LOCAL.TEST\n".getBytes(StandardCharsets.UTF_8));
    }

    NativeAdBlocker blocker = new NativeAdBlocker(cache);
    try {
      assertTrue(blocker.size() >= 2);
      assertTrue(blocker.isBlocked("doubleclick.net"));
      assertTrue(blocker.isBlocked("sub.custom-ad.example"));
      assertTrue(blocker.isBlockedUrl("https://cdn.tracker.local.test/pixel.gif"));
      assertFalse(blocker.isBlockedUrl("https://video.clean-cdn.example/master.m3u8"));
      assertFalse(blocker.triggerRefresh());
    } finally {
      blocker.destroy();
    }
  }

  @Test
  public void compactSortedHashLookupPreservesExactSubdomainAndCaseParityWithDeduplication() throws Exception {
    File cache = tmpFolder.newFile("adblock-compact.txt");
    try (FileOutputStream fos = new FileOutputStream(cache)) {
      fos.write((
          "# comment\n"
          + "  AdNet.Example.  \n"
          + ".adnet.example\n"
          + "DOUBLECLICK.NET\n"
          + "sub.tracker-two.org\n"
          + "Tracker-One.IO.\n").getBytes(StandardCharsets.UTF_8));
    }
    NativeAdBlocker baseline = new NativeAdBlocker((File) null);
    NativeAdBlocker blocker = new NativeAdBlocker(cache);
    try {
      // Built-in host count + 3 new unique domains (adnet.example, sub.tracker-two.org, tracker-one.io), deduplicated
      assertEquals(baseline.size() + 3, blocker.size());
      assertTrue(blocker.isBlocked("adnet.example"));
      assertTrue(blocker.isBlocked("CDN.AdNet.Example."));
      assertTrue(blocker.isBlocked("deep.nested.tracker-one.io"));
      assertTrue(blocker.isBlocked("sub.tracker-two.org"));
      assertTrue(blocker.isBlocked("a.sub.tracker-two.org"));
      assertTrue(blocker.isBlockedUrl("HTTPS://px.adnet.example:8443/pixel.png?a=1"));

      // Partial labels and parent domains of more-specific rules must NOT false-positive
      assertFalse(blocker.isBlocked("notadnet.example"));
      assertFalse(blocker.isBlocked("tracker-two.org"));
      assertFalse(blocker.isBlocked("clean-tracker-one.io"));
      assertFalse(blocker.isBlockedUrl("https://video.example.org/playlist.m3u8"));
    } finally {
      blocker.destroy();
    }
  }
}
