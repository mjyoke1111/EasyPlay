package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.Deflater;
import org.junit.Test;

public class LocalProxyServerTest {

  @Test
  public void findTsSyncOffsetSkipsFakeImagePrefix() {
    byte[] prefix = new byte[] {(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x47, 0x01};
    byte[] buf = new byte[prefix.length + 188 * 4];
    System.arraycopy(prefix, 0, buf, 0, prefix.length);
    for (int p = 0; p < 4; p++) buf[prefix.length + p * 188] = 0x47;
    assertEquals(prefix.length, LocalProxyServer.findTsSyncOffset(buf, LocalProxyServer.TS_SYNC_SCAN_BYTES));
    byte[] clean = new byte[188 * 3];
    for (int p = 0; p < 3; p++) clean[p * 188] = 0x47;
    assertEquals(0, LocalProxyServer.findTsSyncOffset(clean, LocalProxyServer.TS_SYNC_SCAN_BYTES));
    assertEquals(-1, LocalProxyServer.findTsSyncOffset("<html>not a segment</html>".getBytes(StandardCharsets.UTF_8), 1024));
  }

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

    String multiMaster = "#EXTM3U\n"
        + "#EXT-X-INDEPENDENT-SEGMENTS\n"
        + "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"ES\",URI=\"audio_es.m3u8\"\n"
        + "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"EN\",DEFAULT=YES,URI=\"audio_en.m3u8\"\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n"
        + "360p.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n"
        + "1080p.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x1600\n"
        + "4k.m3u8\n";
    String sortedMaster = LocalProxyServer.sortHlsMasterHighestFirst(multiMaster);
    int idx4k = sortedMaster.indexOf("4k.m3u8");
    int idx1080 = sortedMaster.indexOf("1080p.m3u8");
    int idx360 = sortedMaster.indexOf("360p.m3u8");
    assertTrue("Expected 4K variant first", idx4k > 0 && idx4k < idx1080 && idx1080 < idx360);
    assertEquals(
        "https://cdn.example.com/hls/audio_en.m3u8",
        LocalProxyServer.pickDefaultHlsAudioUrl(multiMaster, "https://cdn.example.com/hls/master.m3u8"));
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

  @Test
  public void octetStreamAndEmptyContentTypeNonManifestSegmentsStreamAndCache() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      String baseUrl = server.getBaseUrl();
      String ua = "TestUA";
      String playlistUrl = "https://cdn.test.invalid/hls/vod.m3u8";
      String seg0Url = "https://cdn.test.invalid/hls/seg0.ts";
      String seg1Url = "https://cdn.test.invalid/hls/seg1.ts";
      String vodPlaylist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n"
          + "#EXTINF:6.0,\nseg0.ts\n#EXTINF:6.0,\nseg1.ts\n#EXT-X-ENDLIST\n";
      server.rewriteAndCacheHls(
          vodPlaylist, playlistUrl, baseUrl, baseUrl + "\0" + LocalProxyServer.segKeyOf(playlistUrl, ua, "", "", ""),
          200, ua, "", "", "", true);

      // Build binary MPEG-TS payload larger than the 1024-byte sniff window
      byte[] tsPayload = new byte[188 * 12];
      for (int i = 0; i < tsPayload.length; i += 188) {
        tsPayload[i] = 0x47;
        tsPayload[i + 1] = (byte) ((i / 188) + 1);
      }

      // 1) application/octet-stream non-manifest segment must stream intact AND populate segCache
      String seg0Key = LocalProxyServer.segKeyOf(seg0Url, ua, "", "", "");
      ByteArrayOutputStream out0 = new ByteArrayOutputStream();
      LocalProxyServer.StreamConnection conn0 = new LocalProxyServer.StreamConnection(
          null, new ByteArrayInputStream(tsPayload), 200, "application/octet-stream", null, "bytes", tsPayload.length, seg0Url);
      server.handleStreamConnection(
          "GET", seg0Url, ua, "", "", "", null, baseUrl, seg0Key, baseUrl + "\0" + seg0Key, conn0, out0);
      byte[] rawResp0 = out0.toByteArray();
      int bodyStart0 = findHttpBodyOffset(rawResp0);
      assertTrue("Expected HTTP header separator", bodyStart0 > 0);
      byte[] body0 = new byte[rawResp0.length - bodyStart0];
      System.arraycopy(rawResp0, bodyStart0, body0, 0, body0.length);
      assertArrayEquals(tsPayload, body0);

      LocalProxyServer.SegEntry cached0 = server.getSegCache(seg0Key);
      assertNotNull("Expected application/octet-stream VOD segment to be cached via streamConnAndCache", cached0);
      assertArrayEquals(tsPayload, cached0.body);

      // 2) Empty Content-Type non-manifest segment must also stream intact AND populate segCache
      String seg1Key = LocalProxyServer.segKeyOf(seg1Url, ua, "", "", "");
      ByteArrayOutputStream out1 = new ByteArrayOutputStream();
      LocalProxyServer.StreamConnection conn1 = new LocalProxyServer.StreamConnection(
          null, new ByteArrayInputStream(tsPayload), 200, "", null, "bytes", tsPayload.length, seg1Url);
      server.handleStreamConnection(
          "GET", seg1Url, ua, "", "", "", null, baseUrl, seg1Key, baseUrl + "\0" + seg1Key, conn1, out1);
      LocalProxyServer.SegEntry cached1 = server.getSegCache(seg1Key);
      assertNotNull("Expected empty Content-Type VOD segment to be cached via streamConnAndCache", cached1);
      assertArrayEquals(tsPayload, cached1.body);

      // 3) Manifest disguised as application/octet-stream must still be detected and rewritten as HLS
      String disguisedUrl = "https://cdn.test.invalid/stream/playlist";
      String disguisedKey = LocalProxyServer.segKeyOf(disguisedUrl, ua, "", "", "");
      byte[] manifestBytes = vodPlaylist.getBytes(StandardCharsets.UTF_8);
      ByteArrayOutputStream outM = new ByteArrayOutputStream();
      LocalProxyServer.StreamConnection connM = new LocalProxyServer.StreamConnection(
          null, new ByteArrayInputStream(manifestBytes), 200, "application/octet-stream", null, "bytes", manifestBytes.length, disguisedUrl);
      server.handleStreamConnection(
          "GET", disguisedUrl, ua, "", "", "", null, baseUrl, disguisedKey, baseUrl + "\0" + disguisedKey, connM, outM);
      String respM = new String(outM.toByteArray(), StandardCharsets.UTF_8);
      assertTrue(respM.contains("application/vnd.apple.mpegurl"));
      assertTrue(respM.contains("/api/proxy?url="));

      // 4) Upstream 200 ignoring client Range or omitting Content-Length must emit Accept-Ranges: none
      assertEquals("none", LocalProxyServer.resolveAcceptRanges(200, "bytes=100-200", null, null, 5000L));
      assertEquals("none", LocalProxyServer.resolveAcceptRanges(200, null, null, null, -1L));
      assertEquals("none", LocalProxyServer.resolveAcceptRanges(200, null, "none", null, 5000L));
      assertEquals("bytes", LocalProxyServer.resolveAcceptRanges(206, "bytes=0-99", null, "bytes 0-99/5000", 100L));
      assertEquals("bytes", LocalProxyServer.resolveAcceptRanges(200, null, "bytes", null, 5000L));

      // 5) Binary MP4 whose query string contains ".m3u8" must stream intact (not fail 502 manifest too large)
      byte[] mp4Payload = new byte[2048];
      mp4Payload[4] = 'f'; mp4Payload[5] = 't'; mp4Payload[6] = 'y'; mp4Payload[7] = 'p';
      String trickyMp4Url = "https://cdn.test.invalid/video.mp4?ref=master.m3u8";
      String trickyKey = LocalProxyServer.segKeyOf(trickyMp4Url, ua, "", "", "");
      ByteArrayOutputStream outMp4 = new ByteArrayOutputStream();
      LocalProxyServer.StreamConnection connMp4 = new LocalProxyServer.StreamConnection(
          null, new ByteArrayInputStream(mp4Payload), 200, "application/octet-stream", null, null, mp4Payload.length, trickyMp4Url);
      server.handleStreamConnection(
          "GET", trickyMp4Url, ua, "", "", "", "bytes=0-2047", baseUrl, trickyKey, baseUrl + "\0" + trickyKey, connMp4, outMp4);
      byte[] rawMp4 = outMp4.toByteArray();
      String hdrMp4 = new String(rawMp4, 0, findHttpBodyOffset(rawMp4), StandardCharsets.US_ASCII);
      assertTrue("Expected 200 response for tricky MP4", hdrMp4.startsWith("HTTP/1.1 200 OK"));
      assertTrue("Expected Accept-Ranges: none when 200 ignored Range", hdrMp4.contains("Accept-Ranges: none\r\n"));
      byte[] bodyMp4 = new byte[rawMp4.length - findHttpBodyOffset(rawMp4)];
      System.arraycopy(rawMp4, findHttpBodyOffset(rawMp4), bodyMp4, 0, bodyMp4.length);
      assertArrayEquals(mp4Payload, bodyMp4);
    } finally {
      server.stop();
    }
  }

  @Test
  public void sortMpdHighestFirstAndExtractDashPrimeUrlsPrefer4kAndAudio() {
    String mpd =
        "<?xml version=\"1.0\"?>\n"
        + "<MPD type=\"static\"><Period>\n"
        + "  <AdaptationSet mimeType=\"video/mp4\">\n"
        + "    <SegmentTemplate initialization=\"init-$RepresentationID$.m4s\" media=\"seg-$RepresentationID$-$Number$.m4s\" startNumber=\"1\" />\n"
        + "    <Representation id=\"v480\" width=\"854\" height=\"480\" bandwidth=\"1200000\" />\n"
        + "    <Representation id=\"v1080\" width=\"1920\" height=\"1080\" bandwidth=\"5000000\" />\n"
        + "    <Representation id=\"v2160\" width=\"3840\" height=\"2160\" bandwidth=\"18000000\" />\n"
        + "  </AdaptationSet>\n"
        + "  <AdaptationSet mimeType=\"audio/mp4\">\n"
        + "    <SegmentTemplate initialization=\"init-$RepresentationID$.m4s\" media=\"seg-$RepresentationID$-$Number$.m4s\" startNumber=\"1\" />\n"
        + "    <Representation id=\"a128\" bandwidth=\"128000\" />\n"
        + "  </AdaptationSet>\n"
        + "</Period></MPD>";

    String sorted = LocalProxyServer.sortMpdHighestFirst(mpd);
    assertTrue(sorted.indexOf("id=\"v2160\"") < sorted.indexOf("id=\"v1080\""));
    assertTrue(sorted.indexOf("id=\"v1080\"") < sorted.indexOf("id=\"v480\""));

    java.util.List<String> primed = LocalProxyServer.extractDashPrimeUrls(mpd, "https://cdn.example.com/dash/movie.mpd");
    assertEquals(4, primed.size());
    assertEquals("https://cdn.example.com/dash/init-v2160.m4s", primed.get(0));
    assertEquals("https://cdn.example.com/dash/seg-v2160-1.m4s", primed.get(1));
    assertEquals("https://cdn.example.com/dash/init-a128.m4s", primed.get(2));
    assertEquals("https://cdn.example.com/dash/seg-a128-1.m4s", primed.get(3));
  }

  @Test
  public void looksManifestAndAnalyzeManifestProbeHandleDisguisedHevc4kAndVodDuration() {
    assertEquals(1440, ManifestRewriter.normalizeHeight(2560, 1080));
    assertEquals(2160, ManifestRewriter.normalizeHeight(3840, 1600));

    assertTrue(LocalProxyServer.looksManifest("https://edge.example.com/stream/master.txt?tok=1"));
    assertTrue(LocalProxyServer.looksManifest("https://edge.example.com/hls/720/playlist.txt"));
    assertTrue(LocalProxyServer.looksManifest("https://edge.example.com/play?format=hls"));
    assertTrue(LocalProxyServer.looksManifest("https://edge.example.com/play?type=hls"));
    assertFalse(LocalProxyServer.looksManifest("https://edge.example.com/hls/seg001.ts"));

    String hevcMaster = "#EXTM3U\n"
        + "#ext-x-stream-inf:AVERAGE-BANDWIDTH=6100000,CODECS=\"hvc1.1.6.L153.B0\"\n"
        + "uhd/prog.m3u8\n";
    LocalProxyServer.ProbeResult hls = LocalProxyServer.analyzeManifestProbe(
        "https://cdn.example.com/v/master.txt", "text/plain", hevcMaster, 25L, true);
    assertNotNull(hls);
    assertTrue(hls.isMaster);
    assertEquals(2160, hls.height);
    assertEquals("https://cdn.example.com/v/uhd/prog.m3u8", hls.bestVariantUrl);

    String shortVodMpd = "<?xml version=\"1.0\"?><MPD type=\"static\" mediaPresentationDuration=\"PT1M30S\">"
        + "<Period><AdaptationSet><Representation width=\"3840\" height=\"1600\" bandwidth=\"12000000\"/></AdaptationSet></Period></MPD>";
    LocalProxyServer.ProbeResult mpd = LocalProxyServer.analyzeManifestProbe(
        "https://cdn.example.com/trailer.mpd", "application/dash+xml", shortVodMpd, 20L, false);
    assertNotNull(mpd);
    assertTrue(mpd.isVod);
    assertEquals(2160, mpd.height);
    assertTrue(Math.abs(mpd.totalDurationSec - 90.0) < 0.01);
  }

  @Test
  public void probeStreamQualityEnforcesVodDurationAndMp4BytesOnlyWhenEnforced() throws Exception {
    LocalProxyServer.ProbeFetcher mockFetcher = (url, headers, readLimit, timeoutMs) -> {
      if (url.endsWith("/master.m3u8")) {
        byte[] body = ("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x1600\n/child90s.m3u8\n")
            .getBytes(StandardCharsets.UTF_8);
        return new LocalProxyServer.HttpResult(
            200, "application/vnd.apple.mpegurl", url, body, 5L, "", body.length);
      }
      if (url.endsWith("/child90s.m3u8")) {
        byte[] body = ("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:45.0,\n/s0.ts\n#EXTINF:45.0,\n/s1.ts\n#EXT-X-ENDLIST\n")
            .getBytes(StandardCharsets.UTF_8);
        return new LocalProxyServer.HttpResult(
            200, "application/vnd.apple.mpegurl", url, body, 5L, "", body.length);
      }
      if (url.endsWith("/tiny.mp4")) {
        return new LocalProxyServer.HttpResult(
            206, "video/mp4", url, new byte[] { 0 }, 5L, "bytes 0-0/2097152", 1L);
      }
      if (url.endsWith("/feature.mp4")) {
        return new LocalProxyServer.HttpResult(
            206, "video/mp4", url, new byte[] { 0 }, 5L, "bytes 0-0/2147483648", 1L);
      }
      return new LocalProxyServer.HttpResult(404, "text/plain", url, new byte[0], 5L, "", 0L);
    };

    // 1. Non-loopback URLs automatically enforce VOD duration and MP4 byte-size gates
    LocalProxyServer.ProbeResult remoteShortReject = LocalProxyServer.probeStreamQuality(
        "https://cdn.example.com/master.m3u8", Collections.emptyMap(), 4000, "movie", false, mockFetcher);
    assertFalse(remoteShortReject.ok);
    assertTrue(remoteShortReject.trailerRejected);

    LocalProxyServer.ProbeResult tinyMp4Reject = LocalProxyServer.probeStreamQuality(
        "https://cdn.example.com/tiny.mp4", Collections.emptyMap(), 4000, "movie", false, mockFetcher);
    assertFalse(tinyMp4Reject.ok);
    assertTrue(tinyMp4Reject.trailerRejected);

    LocalProxyServer.ProbeResult featureMp4Ok = LocalProxyServer.probeStreamQuality(
        "https://cdn.example.com/feature.mp4", Collections.emptyMap(), 4000, "movie", false, mockFetcher);
    assertTrue(featureMp4Ok.ok);
    assertFalse(featureMp4Ok.trailerRejected);

    // 2. Loopback URLs bypass duration gate unless enforceMinDuration=true
    LocalProxyServer.ProbeResult loopOk = LocalProxyServer.probeStreamQuality(
        "http://127.0.0.1:8085/master.m3u8", Collections.emptyMap(), 4000, "movie", false, mockFetcher);
    assertTrue(loopOk.ok);
    assertEquals(2160, loopOk.height);

    LocalProxyServer.ProbeResult loopEnforcedReject = LocalProxyServer.probeStreamQuality(
        "http://127.0.0.1:8085/master.m3u8", Collections.emptyMap(), 4000, "movie", true, mockFetcher);
    assertFalse(loopEnforcedReject.ok);
    assertTrue(loopEnforcedReject.trailerRejected);

    // 3. Production SSRF guard still strictly blocks loopback URLs
    LocalProxyServer.ProbeResult ssrfBlocked = LocalProxyServer.probeStreamQuality(
        "http://127.0.0.1:8085/master.m3u8", Collections.emptyMap());
    assertFalse(ssrfBlocked.ok);
    assertFalse(ssrfBlocked.trailerRejected);
  }

  @Test
  public void fmp4BoxesAreRecognizedAsBinaryMediaAndPngTsRequiresThreeValidPackets() {
    String[] boxNames = {"ftyp", "styp", "moov", "moof", "sidx", "mdat", "emsg", "prft", "free"};
    for (String box : boxNames) {
      byte[] hdr = new byte[] {
          0x00, 0x00, 0x00, 0x20,
          (byte) box.charAt(0), (byte) box.charAt(1), (byte) box.charAt(2), (byte) box.charAt(3),
          0x00, 0x00, 0x00, 0x01
      };
      assertTrue("Expected binary media recognition for box " + box, LocalProxyServer.isBinaryMediaMagic(hdr));
      assertNull("Must not strip non-image fMP4 box " + box,
          PngTsUnpacker.unpackDisguisedImageTs(hdr, false, false, true));
    }

    // Two TS packets are NOT enough; requires >= 3 valid packets
    byte[] twoPackets = new byte[12 + 188 * 2];
    twoPackets[0] = (byte) 0xFF; twoPackets[1] = (byte) 0xD8; twoPackets[2] = (byte) 0xFF;
    twoPackets[12] = 0x47;
    twoPackets[12 + 188] = 0x47;
    assertEquals(-1, PngTsUnpacker.findTsSyncOffset(twoPackets, PngTsUnpacker.TS_SYNC_SCAN_BYTES));

    // Three packets with TEI=1 or TSC!=0 must be rejected
    byte[] badBits = new byte[12 + 188 * 3];
    badBits[0] = (byte) 0xFF; badBits[1] = (byte) 0xD8; badBits[2] = (byte) 0xFF;
    for (int p = 0; p < 3; p++) badBits[12 + p * 188] = 0x47;
    badBits[12 + 1] = (byte) 0x80; // TEI bit set
    assertEquals(-1, PngTsUnpacker.findTsSyncOffset(badBits, PngTsUnpacker.TS_SYNC_SCAN_BYTES));

    badBits[12 + 1] = 0x00;
    badBits[12 + 3] = 0x40; // scrambling control bits != 0
    assertEquals(-1, PngTsUnpacker.findTsSyncOffset(badBits, PngTsUnpacker.TS_SYNC_SCAN_BYTES));

    // Three valid disguised JPEG + TS packets unpack cleanly when unencrypted, NEVER when encrypted
    byte[] goodDisguised = new byte[12 + 188 * 3];
    goodDisguised[0] = (byte) 0xFF; goodDisguised[1] = (byte) 0xD8; goodDisguised[2] = (byte) 0xFF;
    for (int p = 0; p < 3; p++) goodDisguised[12 + p * 188] = 0x47;
    byte[] unpacked = PngTsUnpacker.unpackDisguisedImageTs(goodDisguised, true, false, true);
    assertNotNull(unpacked);
    assertEquals(188 * 3, unpacked.length);
    assertEquals(0x47, unpacked[0] & 0xFF);

    assertNull("Encrypted segments must never have fake sync prefixes stripped",
        PngTsUnpacker.unpackDisguisedImageTs(goodDisguised, true, true, true));
  }

  @Test
  public void manifestRewriterSkipsSpecialUrisTracksNestedBaseUrlAndIgnoresAverageBandwidth() {
    String hlsMaster = "#EXTM3U\n"
        + "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"g\",URI=\"skd://fairplay-key\"\n"
        + "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9500000,BANDWIDTH=1200000,RESOLUTION=1280x720\n"
        + "720p/index.m3u8\n"
        + "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4800000,BANDWIDTH=5500000,RESOLUTION=1920x1080\n"
        + "1080p/index.m3u8\n";
    assertEquals(
        "https://cdn.example.com/v/1080p/index.m3u8",
        ManifestRewriter.pickBestHlsVariantUrl(hlsMaster, "https://cdn.example.com/v/master.m3u8"));

    String hlsMedia = "#EXTM3U\n"
        + "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://fairplay/123\"\n"
        + "#EXT-X-MAP:URI=\"data:application/octet-stream;base64,AAAA\"\n"
        + "#EXTINF:6.0,\n"
        + "urn:uuid:12345678-1234-1234-1234-123456789abc\n"
        + "#EXTINF:6.0,\n"
        + "http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fseg0.ts\n"
        + "#EXTINF:6.0,\n"
        + "seg1.ts\n";
    String rewrittenHls = LocalProxyServer.rewriteM3u8(
        hlsMedia, "https://cdn.example.com/hls/index.m3u8", "http://127.0.0.1:9000", "", "", "", "");
    assertTrue(rewrittenHls.contains("URI=\"skd://fairplay/123\""));
    assertTrue(rewrittenHls.contains("URI=\"data:application/octet-stream;base64,AAAA\""));
    assertTrue(rewrittenHls.contains("\nurn:uuid:12345678-1234-1234-1234-123456789abc\n"));
    assertTrue(rewrittenHls.contains("\nhttp://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fseg0.ts\n"));
    assertTrue(rewrittenHls.contains("http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fseg1.ts"));

    String multiBaseMpd = "<MPD>"
        + "<BaseURL>https://dash.example.com/root/</BaseURL>"
        + "<Period id=\"1\">"
        + "<BaseURL>p1/</BaseURL>"
        + "<AdaptationSet mimeType=\"video/mp4\">"
        + "<BaseURL>video/</BaseURL>"
        + "<Representation id=\"v1080\" bandwidth=\"5000000\">"
        + "<BaseURL>1080/</BaseURL>"
        + "<SegmentTemplate initialization=\"init.mp4\" media=\"seg-$Number$.m4s\"/>"
        + "</Representation>"
        + "</AdaptationSet>"
        + "<AdaptationSet mimeType=\"audio/mp4\">"
        + "<BaseURL>audio/</BaseURL>"
        + "<SegmentTemplate initialization=\"init.mp4\" media=\"aud-$Number$.m4s\"/>"
        + "</AdaptationSet>"
        + "</Period>"
        + "</MPD>";
    String rewrittenMpd = ManifestRewriter.rewriteMpd(
        multiBaseMpd, "https://dash.example.com/manifest.mpd", "http://127.0.0.1:9000", "UA", "", "", "");
    assertTrue(rewrittenMpd.contains("https%3A%2F%2Fdash.example.com%2Froot%2Fp1%2Fvideo%2F1080%2Finit.mp4"));
    assertTrue(rewrittenMpd.contains("https%3A%2F%2Fdash.example.com%2Froot%2Fp1%2Faudio%2Finit.mp4"));
    assertFalse("Video <BaseURL> must not leak into subsequent audio AdaptationSet",
        rewrittenMpd.contains("video%2Faudio"));

    java.util.List<String> primeUrls = ManifestRewriter.extractDashPrimeUrls(
        multiBaseMpd, "https://dash.example.com/manifest.mpd");
    assertTrue(primeUrls.contains("https://dash.example.com/root/p1/video/1080/init.mp4"));
    assertTrue(primeUrls.contains("https://dash.example.com/root/p1/audio/init.mp4"));
  }

  @Test
  public void liveServerKeepAliveLanSelfLoopBlockAndSsrf403Contract() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      int port = server.getPort();
      server.setLanBindEnabled(true);
      assertTrue(server.isLanExposed());
      String lanBase = server.getLanBaseUrl();
      assertTrue(lanBase.startsWith("http://"));
      int lanPort = Integer.parseInt(lanBase.substring(lanBase.lastIndexOf(':') + 1));
      assertTrue(lanPort > 0);

      // Both loopback listen port and LAN bind port must block self-proxy loops
      try {
        ProxySsrfGuard.validateUpstreamTarget("http://192.168.1.50:" + lanPort + "/api/health", port, lanPort);
        fail("Expected LAN self-port loop to throw BlockedUrlException");
      } catch (LocalProxyServer.BlockedUrlException expected) {
        // pass
      }

      // HTTP/1.1 persistent keep-alive: reuse single Socket across two sequential GET /api/health calls
      try (Socket sock = new Socket("127.0.0.1", port)) {
        sock.setSoTimeout(5_000);
        OutputStream out = sock.getOutputStream();
        java.io.BufferedInputStream in = new java.io.BufferedInputStream(sock.getInputStream());

        for (int reqIdx = 0; reqIdx < 2; reqIdx++) {
          String connHdr = (reqIdx == 0) ? "keep-alive" : "close";
          String req = "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: " + connHdr + "\r\n\r\n";
          out.write(req.getBytes(StandardCharsets.US_ASCII));
          out.flush();

          ByteArrayOutputStream hdrBuf = new ByteArrayOutputStream();
          int prev3 = 0, prev2 = 0, prev1 = 0, b;
          while ((b = in.read()) != -1) {
            hdrBuf.write(b);
            if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && b == '\n') break;
            prev3 = prev2; prev2 = prev1; prev1 = b;
          }
          String hdrStr = new String(hdrBuf.toByteArray(), StandardCharsets.US_ASCII);
          assertTrue("Expected HTTP 200 on request " + reqIdx + ", got: " + hdrStr, hdrStr.startsWith("HTTP/1.1 200"));
          int contentLen = -1;
          for (String line : hdrStr.split("\r\n")) {
            if (line.regionMatches(true, 0, "Content-Length:", 0, 15)) {
              contentLen = Integer.parseInt(line.substring(15).trim());
            }
          }
          assertTrue("Expected Content-Length header on keep-alive response", contentLen > 0);
          byte[] body = new byte[contentLen];
          int read = 0;
          while (read < contentLen) {
            int n = in.read(body, read, contentLen - read);
            if (n < 0) break;
            read += n;
          }
          assertEquals(contentLen, read);
          assertTrue(new String(body, StandardCharsets.UTF_8).contains("\"ok\":true"));
        }
      }

      // Preserve emulator SSRF HTTP 403 contract
      String imdsResp = sendRawHttpGet(port, "/api/proxy?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F");
      assertTrue("Expected HTTP 403 for 169.254.169.254 SSRF check, got: " + imdsResp, imdsResp.startsWith("HTTP/1.1 403"));
    } finally {
      server.stop();
    }
  }

  @Test
  public void capacitorWebViewCrossSiteLoopbackHeadersAllowedWhileAttackersBlocked() throws Exception {
    // 1. Unit checks for isTrustedLocalRequest: Capacitor Android WebView loads UI on http://localhost
    //    while LocalProxyServer runs on http://127.0.0.1:<port>, so Chromium sends Sec-Fetch-Site: cross-site.
    Map<String, String> webviewFetch = new LinkedHashMap<>();
    webviewFetch.put("host", "127.0.0.1:8080");
    webviewFetch.put("origin", "http://localhost");
    webviewFetch.put("sec-fetch-site", "cross-site");
    webviewFetch.put("referer", "http://localhost/");
    assertTrue(LocalProxyServer.isTrustedLocalRequest(webviewFetch));

    Map<String, String> webviewMedia = new LinkedHashMap<>();
    webviewMedia.put("host", "127.0.0.1:8080");
    webviewMedia.put("sec-fetch-site", "cross-site");
    webviewMedia.put("referer", "http://localhost/title/movie/tt0133093");
    assertTrue(LocalProxyServer.isTrustedLocalRequest(webviewMedia));

    Map<String, String> capScheme = new LinkedHashMap<>();
    capScheme.put("host", "127.0.0.1:8080");
    capScheme.put("origin", "capacitor://localhost");
    capScheme.put("sec-fetch-site", "cross-site");
    assertTrue(LocalProxyServer.isTrustedLocalRequest(capScheme));

    Map<String, String> evilOrigin = new LinkedHashMap<>();
    evilOrigin.put("host", "127.0.0.1:8080");
    evilOrigin.put("origin", "https://evil.example");
    evilOrigin.put("sec-fetch-site", "cross-site");
    assertFalse(LocalProxyServer.isTrustedLocalRequest(evilOrigin));

    Map<String, String> bareCrossSite = new LinkedHashMap<>();
    bareCrossSite.put("host", "127.0.0.1:8080");
    bareCrossSite.put("sec-fetch-site", "cross-site");
    assertFalse(LocalProxyServer.isTrustedLocalRequest(bareCrossSite));

    Map<String, String> evilReferer = new LinkedHashMap<>();
    evilReferer.put("host", "127.0.0.1:8080");
    evilReferer.put("sec-fetch-site", "cross-site");
    evilReferer.put("referer", "https://evil.example/");
    assertFalse(LocalProxyServer.isTrustedLocalRequest(evilReferer));

    Map<String, String> dnsRebind = new LinkedHashMap<>();
    dnsRebind.put("host", "rebind.evil.example:8080");
    dnsRebind.put("origin", "http://localhost");
    assertFalse(LocalProxyServer.isTrustedLocalRequest(dnsRebind));

    // 2. Live server checks for /api/fetch & /api/proxy with Chromium cross-site loopback headers
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      int port = server.getPort();

      String optsResp = sendRawHttpRequest(port,
          "OPTIONS /api/fetch?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmeta%2Fmovie%2Ftt0133093.json HTTP/1.1\r\n"
              + "Host: 127.0.0.1:" + port + "\r\n"
              + "Origin: http://localhost\r\n"
              + "Referer: http://localhost/\r\n"
              + "Sec-Fetch-Site: cross-site\r\n"
              + "Connection: close\r\n\r\n");
      assertTrue("Expected 204 for Capacitor OPTIONS /api/fetch, got: " + optsResp, optsResp.startsWith("HTTP/1.1 204"));
      assertTrue(optsResp.contains("Access-Control-Allow-Origin: http://localhost"));
      assertTrue(optsResp.contains("Access-Control-Allow-Private-Network: true"));

      // Invalid URL checks that request passed isTrustedLocalRequest (returns 400 invalid url, NOT 403)
      String fetchResp = sendRawHttpRequest(port,
          "GET /api/fetch?url=not-a-url HTTP/1.1\r\n"
              + "Host: 127.0.0.1:" + port + "\r\n"
              + "Origin: http://localhost\r\n"
              + "Referer: http://localhost/\r\n"
              + "Sec-Fetch-Site: cross-site\r\n"
              + "Connection: close\r\n\r\n");
      assertTrue("Expected 400 (passed trust check) for Capacitor GET /api/fetch, got: " + fetchResp,
          fetchResp.startsWith("HTTP/1.1 400"));
      assertTrue(fetchResp.contains("Access-Control-Allow-Origin: http://localhost"));
      assertTrue(fetchResp.contains("Access-Control-Allow-Private-Network: true"));

      String mediaResp = sendRawHttpRequest(port,
          "GET /api/proxy?url=not-a-url HTTP/1.1\r\n"
              + "Host: 127.0.0.1:" + port + "\r\n"
              + "Referer: http://localhost/\r\n"
              + "Sec-Fetch-Site: cross-site\r\n"
              + "Connection: close\r\n\r\n");
      assertTrue("Expected 400 (passed trust check) for Capacitor GET /api/proxy without Origin, got: " + mediaResp,
          mediaResp.startsWith("HTTP/1.1 400"));

      String evilFetch = sendRawHttpRequest(port,
          "GET /api/fetch?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmeta%2Fmovie%2Ftt0133093.json HTTP/1.1\r\n"
              + "Host: 127.0.0.1:" + port + "\r\n"
              + "Origin: https://evil.example\r\n"
              + "Sec-Fetch-Site: cross-site\r\n"
              + "Connection: close\r\n\r\n");
      assertTrue("Expected 403 for untrusted Origin on /api/fetch, got: " + evilFetch,
          evilFetch.startsWith("HTTP/1.1 403"));

      String noRefFetch = sendRawHttpRequest(port,
          "GET /api/fetch?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmeta%2Fmovie%2Ftt0133093.json HTTP/1.1\r\n"
              + "Host: 127.0.0.1:" + port + "\r\n"
              + "Sec-Fetch-Site: cross-site\r\n"
              + "Connection: close\r\n\r\n");
      assertTrue("Expected 403 for anonymous cross-site /api/fetch, got: " + noRefFetch,
          noRefFetch.startsWith("HTTP/1.1 403"));
    } finally {
      server.stop();
    }
  }

  @Test
  public void keepAliveSocketsDoNotStarveConcurrentRequests() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    List<Socket> idleSockets = new ArrayList<>();
    try {
      int port = server.getPort();
      byte[] healthReq = ("GET /api/health HTTP/1.1\r\n"
          + "Host: 127.0.0.1:" + port + "\r\n"
          + "Connection: keep-alive\r\n\r\n").getBytes(StandardCharsets.US_ASCII);
      // Open 16 persistent keep-alive sockets (exceeds old 8-core LinkedBlockingQueue threshold)
      // and keep every socket open while a 17th request executes.
      for (int i = 0; i < 16; i++) {
        Socket s = new Socket("127.0.0.1", port);
        s.setSoTimeout(3_000);
        idleSockets.add(s);
        OutputStream out = s.getOutputStream();
        out.write(healthReq);
        out.flush();
        String resp = readSingleHttpResponse(s.getInputStream(), false);
        assertTrue("Idle keep-alive socket #" + i + " failed: " + resp,
            resp.startsWith("HTTP/1.1 200") && resp.contains("\"ok\":true"));
      }

      long t0Ns = System.nanoTime();
      String burstResp = sendRawHttpGet(port, "/api/health");
      long elapsedMs = (System.nanoTime() - t0Ns) / 1_000_000L;
      assertTrue("Expected 200 on 17th concurrent request, got: " + burstResp,
          burstResp.startsWith("HTTP/1.1 200") && burstResp.contains("\"ok\":true"));
      assertTrue("Expected 17th request under 2000ms without keep-alive queueing, took " + elapsedMs + "ms",
          elapsedMs < 2_000L);
    } finally {
      for (Socket s : idleSockets) {
        try { s.close(); } catch (Exception ignored) {}
      }
      server.stop();
    }
  }

  @Test
  public void headRequestsDoNotCorruptKeepAliveFraming() throws Exception {
    byte[] payload = "0123456789".getBytes(StandardCharsets.US_ASCII);
    ByteArrayOutputStream rangedHead = new ByteArrayOutputStream();
    LocalProxyServer.writeRangedPayload(rangedHead, "HEAD", payload, "video/mp2t", "bytes=0-3", true);
    byte[] rangedBytes = rangedHead.toByteArray();
    String rangedStr = new String(rangedBytes, StandardCharsets.US_ASCII);
    assertTrue("Expected 206 Partial Content on ranged HEAD, got: " + rangedStr,
        rangedStr.startsWith("HTTP/1.1 206"));
    assertTrue(rangedStr.contains("Content-Length: 4\r\n"));
    assertEquals("HEAD response must write zero body bytes after CRLFCRLF",
        rangedBytes.length, findHttpBodyOffset(rangedBytes));

    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try (Socket s = new Socket("127.0.0.1", server.getPort())) {
      s.setSoTimeout(3_000);
      int port = server.getPort();
      OutputStream out = s.getOutputStream();
      InputStream in = s.getInputStream();

      String headReq = "HEAD /api/health HTTP/1.1\r\n"
          + "Host: 127.0.0.1:" + port + "\r\n"
          + "Connection: keep-alive\r\n\r\n";
      out.write(headReq.getBytes(StandardCharsets.US_ASCII));
      out.flush();
      String headResp = readSingleHttpResponse(in, true);
      assertTrue("Expected 200 on pipelined HEAD, got: " + headResp,
          headResp.startsWith("HTTP/1.1 200"));

      String getReq = "GET /api/health HTTP/1.1\r\n"
          + "Host: 127.0.0.1:" + port + "\r\n"
          + "Connection: close\r\n\r\n";
      out.write(getReq.getBytes(StandardCharsets.US_ASCII));
      out.flush();
      String getResp = readSingleHttpResponse(in, false);
      assertTrue("Subsequent GET on keep-alive socket corrupted: " + getResp,
          getResp.startsWith("HTTP/1.1 200") && getResp.contains("\"ok\":true"));
    } finally {
      server.stop();
    }
  }

  @Test
  public void probeStreamQualityDoesNotRejectTruncatedLongVodPlaylist() throws Exception {
    final StringBuilder childSb = new StringBuilder(196 * 1024);
    childSb.append("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:10\n");
    String pad = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    int idx = 0;
    while (childSb.length() < (192 * 1024 + 256)) {
      if (idx < 10) {
        childSb.append("#EXTINF:10.0,\nhttps://cdn.example.com/seg").append(idx).append(".ts?p=").append(pad).append('\n');
      } else {
        childSb.append("#EXT-X-BYTERANGE:1024@0\nhttps://cdn.example.com/seg_").append(idx).append(".ts?p=").append(pad).append('\n');
      }
      idx++;
    }
    final byte[] truncatedChildBytes = childSb.toString().getBytes(StandardCharsets.UTF_8);

    LocalProxyServer.ProbeFetcher fetcher = (url, headers, readLimit, timeoutMs) -> {
      if (url.endsWith("/master.m3u8")) {
        byte[] master = ("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\n/long_truncated_vod.m3u8\n")
            .getBytes(StandardCharsets.UTF_8);
        return new LocalProxyServer.HttpResult(
            200, "application/vnd.apple.mpegurl", url, master, 5L, "", master.length);
      }
      if (url.endsWith("/long_truncated_vod.m3u8")) {
        byte[] sliced = new byte[Math.min(readLimit, truncatedChildBytes.length)];
        System.arraycopy(truncatedChildBytes, 0, sliced, 0, sliced.length);
        return new LocalProxyServer.HttpResult(
            200, "application/vnd.apple.mpegurl", url, sliced, 5L, "", truncatedChildBytes.length);
      }
      return new LocalProxyServer.HttpResult(404, "text/plain", url, new byte[0], 5L, "", 0L);
    };

    LocalProxyServer.ProbeResult probe = LocalProxyServer.probeStreamQuality(
        "https://cdn.example.com/master.m3u8", Collections.emptyMap(), 4000, "movie", true, fetcher);
    assertTrue("Truncated long VOD playlist without #EXT-X-ENDLIST must not be rejected as trailer", probe.ok);
    assertFalse(probe.trailerRejected);
  }

  @Test
  public void masterPlaylistWithNullRefAndOriginDoesNotThrowNpeInPrewarmAndMpdMultiSetPicks4k() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      String master = "#EXTM3U\n"
          + "#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\n"
          + "1080.m3u8\n"
          + "#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n"
          + "2160.m3u8\n";
      String masterUrl = "https://cdn.test.invalid/master/index.m3u8";
      String ua = "TestUA";
      byte[] rewritten = server.rewriteAndCacheHls(
          master, masterUrl, server.getBaseUrl(),
          server.getBaseUrl() + "\0" + LocalProxyServer.segKeyOf(masterUrl, ua, null, null, null),
          200, ua, null, null, null, true);
      String text = new String(rewritten, StandardCharsets.UTF_8);
      assertTrue(text.indexOf("2160.m3u8") < text.indexOf("1080.m3u8"));
    } finally {
      server.stop();
    }

    String multiSetMpd = "<MPD type='static'><Period>"
        + "<AdaptationSet mimeType='video/mp4'>"
        + "<SegmentTemplate initialization='init-$RepresentationID$.m4s' media='seg-$RepresentationID$-$Number$.m4s' startNumber='1'/>"
        + "<Representation id='avc1080' width='1920' height='1080' bandwidth='5000000'/>"
        + "</AdaptationSet>"
        + "<AdaptationSet mimeType='video/mp4'>"
        + "<SegmentTemplate initialization='init-$RepresentationID$.m4s' media='seg-$RepresentationID$-$Number$.m4s' startNumber='1'/>"
        + "<Representation id='hevc2160' width='3840' height='2160' bandwidth='14000000'/>"
        + "</AdaptationSet>"
        + "<AdaptationSet mimeType='audio/mp4'>"
        + "<SegmentTemplate initialization='init-$RepresentationID$.m4s' media='seg-$RepresentationID$-$Number$.m4s' startNumber='1'/>"
        + "<Representation id='a128' bandwidth='128000'/>"
        + "</AdaptationSet></Period></MPD>";
    String sortedMpd = ManifestRewriter.sortMpdHighestFirst(multiSetMpd);
    assertTrue(sortedMpd.indexOf("hevc2160") < sortedMpd.indexOf("avc1080"));
    List<String> primed = ManifestRewriter.extractDashPrimeUrls(multiSetMpd, "https://cdn.example.com/dash/m.mpd");
    assertEquals(4, primed.size());
    assertEquals("https://cdn.example.com/dash/init-hevc2160.m4s", primed.get(0));
    assertEquals("https://cdn.example.com/dash/seg-hevc2160-1.m4s", primed.get(1));

    String noResHls = "#EXTM3U\n"
        + "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6100000,CODECS=\"hvc1.1.6.L153.B0\"\n"
        + "uhd.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=3000000\n"
        + "hd.m3u8\n";
    assertEquals("https://cdn.example.com/hls/uhd.m3u8",
        ManifestRewriter.pickBestHlsVariantUrl(noResHls, "https://cdn.example.com/hls/master.m3u8"));
    String sortedNoRes = ManifestRewriter.sortHlsMasterHighestFirst(noResHls);
    assertTrue(sortedNoRes.indexOf("uhd.m3u8") < sortedNoRes.indexOf("hd.m3u8"));
  }

  private static String readSingleHttpResponse(InputStream in, boolean isHead) throws Exception {
    ByteArrayOutputStream headerBuf = new ByteArrayOutputStream(256);
    int matched = 0;
    int b;
    while ((b = in.read()) != -1) {
      headerBuf.write(b);
      if ((matched == 0 && b == '\r') || (matched == 1 && b == '\n')
          || (matched == 2 && b == '\r') || (matched == 3 && b == '\n')) {
        matched++;
        if (matched == 4) break;
      } else {
        matched = (b == '\r') ? 1 : 0;
      }
    }
    String headersStr = new String(headerBuf.toByteArray(), StandardCharsets.US_ASCII);
    if (isHead) return headersStr;
    int contentLen = -1;
    for (String line : headersStr.split("\r\n")) {
      if (line.toLowerCase(java.util.Locale.US).startsWith("content-length:")) {
        contentLen = Integer.parseInt(line.substring("content-length:".length()).trim());
      }
    }
    ByteArrayOutputStream bodyBuf = new ByteArrayOutputStream(Math.max(0, contentLen));
    if (contentLen > 0) {
      byte[] buf = new byte[Math.min(contentLen, 4096)];
      int rem = contentLen;
      while (rem > 0) {
        int n = in.read(buf, 0, Math.min(buf.length, rem));
        if (n == -1) break;
        bodyBuf.write(buf, 0, n);
        rem -= n;
      }
    }
    return headersStr + new String(bodyBuf.toByteArray(), StandardCharsets.UTF_8);
  }

  private static String sendRawHttpRequest(int port, String rawReq) throws Exception {
    try (Socket s = new Socket("127.0.0.1", port)) {
      s.setSoTimeout(5_000);
      OutputStream out = s.getOutputStream();
      out.write(rawReq.getBytes(StandardCharsets.US_ASCII));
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

  private static int findHttpBodyOffset(byte[] raw) {
    for (int i = 0; i + 3 < raw.length; i++) {
      if (raw[i] == '\r' && raw[i + 1] == '\n' && raw[i + 2] == '\r' && raw[i + 3] == '\n') {
        return i + 4;
      }
    }
    return -1;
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
