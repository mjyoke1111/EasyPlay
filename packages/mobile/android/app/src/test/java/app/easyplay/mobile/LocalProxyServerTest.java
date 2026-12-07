package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.Deflater;
import org.junit.Test;

public class LocalProxyServerTest {

  @Test
  public void isBlockedHostnameCoversSsrfTargetsWithoutFalsePositives() {
    String[] blocked = {
        null, "", "   ",
        "localhost", "sub.localhost", "LOCALHOST.",
        "127.0.0.1", "127.255.0.1",
        "0.0.0.0", "0", "0.1.2.3",
        "169.254.169.254",
        "::", "::1", "[::1]", "0:0:0:0:0:0:0:1",
        "fd00:ec2::254", "[fd00:ec2::254]",
        "fe80::1", "[fe80::1%eth0]", "fe90::1", "fea0::1234", "febf::ffff",
        "64:ff9b::169.254.169.254", "[64:ff9b::169.254.169.254]",
        "[::ffff:169.254.169.254]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]",
        "metadata.google.internal", "sub.metadata.google.internal",
        "metadata.goog", "metadata", "instance-data"
    };
    for (String host : blocked) {
      assertTrue("Expected blocked host: " + host, LocalProxyServer.isBlockedHostname(host));
    }

    String[] allowed = {
        "example.com", "cdn.february.com", "fe9.example.org", "192.168.1.20", "8.8.8.8"
    };
    for (String host : allowed) {
      assertFalse("Expected allowed host: " + host, LocalProxyServer.isBlockedHostname(host));
    }
  }

  @Test
  public void isDisallowedAddressBlocksIpv4AndIpv6SsrfRanges() throws Exception {
    assertTrue(LocalProxyServer.isDisallowedAddress(null));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("127.0.0.1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("127.99.88.77")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("0.0.0.0")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("0.42.1.1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("169.254.169.254")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("224.0.0.1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("240.0.0.1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("::1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("::")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("::ffff:169.254.169.254")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("::ffff:127.0.0.1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("fd00:ec2::254")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("fe80::1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("fe90::1")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("febf::abcd")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("64:ff9b::169.254.169.254")));
    assertTrue(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("2002:a9fe:a9fe::1")));

    assertFalse(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("8.8.8.8")));
    assertFalse(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("192.168.1.50")));
    assertFalse(LocalProxyServer.isDisallowedAddress(InetAddress.getByName("2606:4700:4700::1111")));
  }

  @Test
  public void validateUpstreamTargetRejectsMalformedNonHttpAndSsrfUrls() {
    String[] invalidUrls = {
        null,
        "https://example.com/a\r\nX-Injected: 1",
        "https://example.com/a\nfoo",
        "https://example.com/a\0bar",
        "file:///etc/passwd",
        "ftp://example.com/video.mp4",
        "javascript:alert(1)",
        "http://127.0.0.1:8080/secret",
        "http://0.0.0.0/secret",
        "http://169.254.169.254/latest/meta-data/",
        "http://224.0.0.1/mcast",
        "http://[::1]/secret",
        "http://[::ffff:169.254.169.254]/meta",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[fe90::1]/linklocal",
        "http://[64:ff9b::169.254.169.254]/nat64"
    };
    for (String url : invalidUrls) {
      try {
        LocalProxyServer.validateUpstreamTarget(url);
        fail("Expected BlockedUrlException for: " + url);
      } catch (LocalProxyServer.BlockedUrlException expected) {
        // pass
      } catch (Exception other) {
        fail("Expected BlockedUrlException for " + url + ", got " + other);
      }
    }
  }

  @Test
  public void stripSensitiveHeadersOnCrossHostAndSchemeDowngrade() {
    Map<String, String> sameHost = new LinkedHashMap<>();
    sameHost.put("Cookie", "sid=abc");
    sameHost.put("Authorization", "Bearer tok");
    sameHost.put("User-Agent", "UA");
    LocalProxyServer.stripSensitiveHeadersOnCrossHost(sameHost, "https://cdn.a.test/1", "https://cdn.a.test/2");
    assertEquals("sid=abc", sameHost.get("Cookie"));
    assertEquals("Bearer tok", sameHost.get("Authorization"));

    Map<String, String> crossHost = new LinkedHashMap<>(sameHost);
    crossHost.put("Proxy-Authorization", "Basic xyz");
    LocalProxyServer.stripSensitiveHeadersOnCrossHost(crossHost, "https://cdn.a.test/1", "https://cdn.b.test/2");
    assertFalse(crossHost.containsKey("Cookie"));
    assertFalse(crossHost.containsKey("Authorization"));
    assertFalse(crossHost.containsKey("Proxy-Authorization"));
    assertEquals("UA", crossHost.get("User-Agent"));

    Map<String, String> downgrade = new LinkedHashMap<>(sameHost);
    LocalProxyServer.stripSensitiveHeadersOnCrossHost(downgrade, "https://cdn.a.test/1", "http://cdn.a.test/2");
    assertFalse(downgrade.containsKey("Cookie"));
    assertFalse(downgrade.containsKey("Authorization"));
  }

  @Test
  public void parseByteRangeHandlesValidClampedSuffixAndInvalidInputs() {
    assertArrayEquals(new int[] {0, 99}, LocalProxyServer.parseByteRange("bytes=0-99", 1000));
    assertArrayEquals(new int[] {500, 999}, LocalProxyServer.parseByteRange("bytes=500-", 1000));
    assertArrayEquals(new int[] {900, 999}, LocalProxyServer.parseByteRange("bytes=-100", 1000));
    assertArrayEquals(new int[] {500, 999}, LocalProxyServer.parseByteRange("bytes=500-5000", 1000));
    assertNull(LocalProxyServer.parseByteRange("bytes=999-100", 1000));
    assertNull(LocalProxyServer.parseByteRange("bytes=1000-1200", 1000));
    assertNull(LocalProxyServer.parseByteRange("bytes=-0", 1000));
    assertNull(LocalProxyServer.parseByteRange("items=0-5", 1000));
    assertNull(LocalProxyServer.parseByteRange(null, 1000));
  }

  @Test
  public void sanitizeHelpersAndTrustedLocalOrigin() {
    assertEquals("val  clean", LocalProxyServer.sanitizeHeaderValue(" val\r\nclean\0 "));
    assertEquals("", LocalProxyServer.sanitizeHeaderValue(null));

    assertEquals("127.0.0.1:8085", LocalProxyServer.sanitizeHostHeader("127.0.0.1:8085"));
    assertEquals("[::1]:8085", LocalProxyServer.sanitizeHostHeader("[::1]:8085"));
    assertEquals("", LocalProxyServer.sanitizeHostHeader("evil.com\r\nX: 1"));
    assertEquals("", LocalProxyServer.sanitizeHostHeader("bad host/path"));

    assertEquals("http://localhost:8080", LocalProxyServer.resolveTrustedLocalOrigin("http://localhost:8080"));
    assertEquals("http://127.0.0.1:5173", LocalProxyServer.resolveTrustedLocalOrigin("http://127.0.0.1:5173"));
    assertEquals("capacitor://localhost", LocalProxyServer.resolveTrustedLocalOrigin("capacitor://localhost"));
    assertNull(LocalProxyServer.resolveTrustedLocalOrigin("https://evil.example"));
    assertNull(LocalProxyServer.resolveTrustedLocalOrigin("http://localhost.evil.example"));
    assertNull(LocalProxyServer.resolveTrustedLocalOrigin(null));
  }

  @Test
  public void rewriteM3u8RewriteMpdAndPickBestHlsVariant() {
    String m3u8 = "#EXTM3U\n"
        + "#EXT-X-VERSION:3\n"
        + "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n"
        + "#EXTINF:6.0,\n"
        + "seg1.ts\n"
        + "#EXTINF:6.0,\n"
        + "https://other.cdn.example/seg2.ts\n"
        + "http://127.0.0.1:9000/api/proxy?url=already\n";
    String rewritten = LocalProxyServer.rewriteM3u8(
        m3u8, "https://video.example.com/hls/index.m3u8", "http://127.0.0.1:9000",
        "TestUA", "https://ref.example/", "https://ref.example", "tok=1");
    assertTrue(rewritten.contains("URI=\"http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fvideo.example.com%2Fhls%2Fkey.bin"));
    assertTrue(rewritten.contains("seg1.ts&ua=TestUA&ref=https%3A%2F%2Fref.example%2F&origin=https%3A%2F%2Fref.example&ck=tok%3D1"));
    assertTrue(rewritten.contains("https%3A%2F%2Fother.cdn.example%2Fseg2.ts&ua=TestUA&ref=https%3A%2F%2Fref.example%2F&origin=https%3A%2F%2Fref.example\n"));
    assertTrue(rewritten.contains("http://127.0.0.1:9000/api/proxy?url=already\n"));

    String mpd = "<MPD><BaseURL>https://dash.example.com/v/</BaseURL>"
        + "<SegmentTemplate initialization=\"init.mp4\" media=\"chunk-$Number$.m4s\"/></MPD>";
    String rewrittenMpd = LocalProxyServer.rewriteMpd(
        mpd, "https://dash.example.com/manifest.mpd", "http://127.0.0.1:9000", "UA", "", "", "");
    assertTrue(rewrittenMpd.contains("initialization=\"http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fdash.example.com%2Fv%2Finit.mp4&amp;ua=UA\""));
    assertTrue(rewrittenMpd.contains("chunk-$Number$.m4s&amp;ua=UA\""));

    String master = "#EXTM3U\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n"
        + "720p/index.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080\n"
        + "1080p/index.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080\n"
        + "1080p_hq/index.m3u8\n";
    assertEquals(
        "https://cdn.example.com/hls/1080p_hq/index.m3u8",
        LocalProxyServer.pickBestHlsVariantUrl(master, "https://cdn.example.com/hls/master.m3u8"));
  }

  @Test
  public void unpackPngTsRejectsMultiCompressedItxtBomb() throws Exception {
    ByteArrayOutputStream png = new ByteArrayOutputStream();
    png.write(new byte[] {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A});
    byte[] compressedPayload = deflateBytes("AAAA".getBytes(StandardCharsets.UTF_8));
    for (int i = 0; i < 65; i++) {
      ByteArrayOutputStream chunk = new ByteArrayOutputStream();
      chunk.write(("k" + i).getBytes(StandardCharsets.ISO_8859_1));
      chunk.write(0); // keyword null terminator
      chunk.write(1); // compression flag = 1 (zlib)
      chunk.write(0); // compression method
      chunk.write(0); // language tag terminator
      chunk.write(0); // translated keyword terminator
      chunk.write(compressedPayload);
      byte[] data = chunk.toByteArray();
      DataOutputStream dos = new DataOutputStream(png);
      dos.writeInt(data.length);
      dos.write("iTXt".getBytes(StandardCharsets.ISO_8859_1));
      dos.write(data);
      dos.writeInt(0); // dummy CRC
    }
    assertNull(LocalProxyServer.unpackPngTs(png.toByteArray()));
  }

  @Test
  public void liveLoopbackServerHealthAndSsrfRejections() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      int port = server.getPort();
      assertTrue(port > 0);
      assertFalse(server.isLanExposed());
      assertEquals("", server.getLanBaseUrl());
      assertEquals("http://127.0.0.1:" + port, server.getBaseUrl());

      // Self-port loop blocked directly by validateUpstreamTarget
      try {
        LocalProxyServer.validateUpstreamTarget("http://8.8.8.8:" + port + "/loop");
        fail("Expected self-port loop to be blocked");
      } catch (LocalProxyServer.BlockedUrlException expected) {
        // pass
      }

      String health = sendRawHttpGet(port, "/api/health");
      assertTrue("Expected 200 on /api/health, got: " + health, health.startsWith("HTTP/1.1 200"));
      assertTrue(health.contains("\"ok\":true"));

      String fetchSsrf = sendRawHttpGet(port, "/api/fetch?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data");
      assertTrue("Expected 403 on /api/fetch SSRF, got: " + fetchSsrf, fetchSsrf.startsWith("HTTP/1.1 403"));

      String proxySsrf = sendRawHttpGet(port, "/api/proxy?url=http%3A%2F%2F127.0.0.1%3A" + port + "%2Fapi%2Fhealth");
      assertTrue("Expected 403 on /api/proxy SSRF, got: " + proxySsrf, proxySsrf.startsWith("HTTP/1.1 403"));

      String proxyNat64 = sendRawHttpGet(port, "/api/proxy?url=http%3A%2F%2F%5B64%3Aff9b%3A%3A169.254.169.254%5D%2Fmeta");
      assertTrue("Expected 403 on /api/proxy NAT64 SSRF, got: " + proxyNat64, proxyNat64.startsWith("HTTP/1.1 403"));
    } finally {
      server.stop();
    }
  }

  private static byte[] deflateBytes(byte[] raw) {
    Deflater def = new Deflater();
    def.setInput(raw);
    def.finish();
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buf = new byte[256];
    while (!def.finished()) {
      int n = def.deflate(buf);
      if (n > 0) out.write(buf, 0, n);
    }
    def.end();
    return out.toByteArray();
  }

  private static String sendRawHttpGet(int port, String path) throws Exception {
    try (Socket s = new Socket("127.0.0.1", port)) {
      s.setSoTimeout(5_000);
      OutputStream out = s.getOutputStream();
      String req = "GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n";
      out.write(req.getBytes(StandardCharsets.US_ASCII));
      out.flush();
      InputStream in = s.getInputStream();
      ByteArrayOutputStream resp = new ByteArrayOutputStream();
      byte[] buf = new byte[4096];
      int n;
      while ((n = in.read(buf)) != -1) {
        resp.write(buf, 0, n);
      }
      return new String(resp.toByteArray(), StandardCharsets.UTF_8);
    }
  }
}
