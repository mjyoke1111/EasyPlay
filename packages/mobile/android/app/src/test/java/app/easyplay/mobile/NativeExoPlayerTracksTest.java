package app.easyplay.mobile;

import static org.junit.Assert.*;

import androidx.media3.common.PlaybackException;
import androidx.media3.common.util.UnstableApi;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

@UnstableApi
public class NativeExoPlayerTracksTest {

  @Test
  public void normalizeAndResolveTrackDisplayNamesHandleIsoCodesLabelsAndUndefined() {
    assertEquals("", NativeExoPlayer.normalizeTrackLanguage(null));
    assertEquals("", NativeExoPlayer.normalizeTrackLanguage("  "));
    assertEquals("", NativeExoPlayer.normalizeTrackLanguage("und"));
    assertEquals("", NativeExoPlayer.normalizeTrackLanguage("UNKNOWN"));
    assertEquals("", NativeExoPlayer.normalizeTrackLanguage("zxx"));
    assertEquals("en", NativeExoPlayer.normalizeTrackLanguage(" en "));

    assertEquals("Director Commentary",
        NativeExoPlayer.resolveTrackDisplayName(" Director Commentary ", "en", "Audio", 1));
    assertEquals("English",
        NativeExoPlayer.resolveTrackDisplayName("", "en", "Audio", 1));
    assertEquals("English",
        NativeExoPlayer.resolveTrackDisplayName("und", "eng", "Audio", 1));
    assertEquals("Japanese",
        NativeExoPlayer.resolveTrackDisplayName(null, "ja", "Subtitle", 2));
    assertEquals("Audio 3",
        NativeExoPlayer.resolveTrackDisplayName("", "und", "Audio", 3));
    assertEquals("Subtitle 2",
        NativeExoPlayer.resolveTrackDisplayName(null, null, "Subtitle", 2));
  }

  @Test
  public void formatQualityLabelAndTrackJsonBuildersProduceExpectedContract() throws Exception {
    assertEquals("4K", NativeExoPlayer.formatQualityLabel(2160, 12_000_000));
    assertEquals("1080p", NativeExoPlayer.formatQualityLabel(1080, 5_000_000));
    assertEquals("720p", NativeExoPlayer.formatQualityLabel(720, 2_200_000));
    assertEquals("1500 kbps", NativeExoPlayer.formatQualityLabel(0, 1_500_000));
    assertEquals("Auto", NativeExoPlayer.formatQualityLabel(0, 0));

    JSONArray levels = new JSONArray()
        .put(NativeExoPlayer.buildLevelJson(0, 3840, 2160, 14_000_000, 23.976f, false))
        .put(NativeExoPlayer.buildLevelJson(1, 1920, 1080, 5_000_000, 24.0f, true));

    JSONArray audios = new JSONArray()
        .put(NativeExoPlayer.buildTrackEntryJson(0, "English", "en", "audio/eac3", "ec-3", 6, true))
        .put(NativeExoPlayer.buildTrackEntryJson(1, "Japanese", "ja", "audio/mp4a-latm", "mp4a.40.2", 2, false));

    JSONArray subs = new JSONArray()
        .put(NativeExoPlayer.buildTrackEntryJson(0, "English (SDH)", "en", "text/vtt", "", 0, true));

    JSONObject payload = NativeExoPlayer.buildTracksPayloadJson(levels, 1, audios, 0, subs, 0);
    assertEquals("tracks", payload.getString("kind"));
    assertEquals(1, payload.getInt("currentLevel"));
    assertEquals(0, payload.getInt("selectedAudio"));
    assertEquals(0, payload.getInt("selectedSubtitle"));

    JSONObject lvl0 = payload.getJSONArray("levels").getJSONObject(0);
    assertEquals(2160, lvl0.getInt("height"));
    assertEquals("4K", lvl0.getString("label"));
    assertEquals(24, lvl0.getInt("frameRate"));
    assertFalse(lvl0.getBoolean("selected"));

    JSONObject aud0 = payload.getJSONArray("audioTracks").getJSONObject(0);
    assertEquals("English", aud0.getString("name"));
    assertEquals("en", aud0.getString("lang"));
    assertEquals("audio/eac3", aud0.getString("codec"));
    assertEquals("ec-3", aud0.getString("codecs"));
    assertEquals(6, aud0.getInt("channels"));
    assertTrue(aud0.getBoolean("selected"));
  }

  @Test
  public void resolveMediaMimeTypeAndProxyParamExtractorHandleDisguisedStreamsSafely() {
    String proxiedDisguised =
        "http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fvideo.png&ref=https%3A%2F%2Fref.example%2Fbad.m3u8";
    assertEquals("https://cdn.example.com/video.png",
        NativeExoPlayer.extractDecodedProxyUrlParam(proxiedDisguised));

    // When streamType is null/empty, ref=.m3u8 in outer proxy query must NOT misclassify an MP4/direct URL
    String proxiedMp4WithM3u8Ref =
        "http://127.0.0.1:9000/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fmovie.mp4&ref=https%3A%2F%2Fref.example%2Ffake.m3u8";
    assertNull(NativeExoPlayer.resolveMediaMimeType(proxiedMp4WithM3u8Ref, ""));

    // Explicit streamType overrides disguised extensions (.png/.jpg)
    assertEquals(androidx.media3.common.MimeTypes.APPLICATION_M3U8,
        NativeExoPlayer.resolveMediaMimeType(proxiedDisguised, "hls"));
    assertEquals(androidx.media3.common.MimeTypes.APPLICATION_MPD,
        NativeExoPlayer.resolveMediaMimeType("https://cdn.example.com/stream.bin", "dash"));
    assertNull(NativeExoPlayer.resolveMediaMimeType("https://cdn.example.com/file.m3u8", "mp4"));
  }

  @Test
  public void sanitizeHttpHeadersForUrlStripsHeadersForLoopbackProxy() {
    String headersJson = "{\"Origin\":\"https://embed.example\",\"Referer\":\"https://embed.example/\",\"Cookie\":\"sid=1\",\"User-Agent\":\"CustomUA\"}";

    Map<String, String> loopbackProxy = NativeExoPlayer.sanitizeHttpHeadersForUrl(
        "http://127.0.0.1:41234/api/proxy?url=https%3A%2F%2Fcdn.example%2Fmaster.m3u8&origin=https%3A%2F%2Fembed.example",
        headersJson);
    assertTrue("Expected empty headers for loopback proxy URL", loopbackProxy.isEmpty());

    Map<String, String> localhostDl = NativeExoPlayer.sanitizeHttpHeadersForUrl(
        "http://localhost:8085/api/downloads/1/file",
        headersJson);
    assertTrue("Expected empty headers for localhost URL", localhostDl.isEmpty());

    Map<String, String> directExternal = NativeExoPlayer.sanitizeHttpHeadersForUrl(
        "https://cdn.example.com/master.m3u8",
        headersJson);
    assertEquals("https://embed.example", directExternal.get("Origin"));
    assertEquals("https://embed.example/", directExternal.get("Referer"));
    assertEquals("sid=1", directExternal.get("Cookie"));
  }

  @Test
  public void proxiedPlaybackWithSanitizedHeadersPassesLocalProxyOriginGuard() throws Exception {
    LocalProxyServer server = new LocalProxyServer();
    server.start();
    try {
      int port = server.getPort();
      String proxyUrl = "http://127.0.0.1:" + port + "/api/proxy?url=not-a-url&origin=https%3A%2F%2Fembed.example";
      String upstreamHeadersJson = "{\"Origin\":\"https://embed.example\",\"Referer\":\"https://embed.example/\"}";

      // Unsanitized upstream Origin triggers 403 Forbidden on LocalProxyServer
      Map<String, String> raw = NativeExoPlayer.parseHeaders(upstreamHeadersJson);
      String unsanitizedResp = sendProxyGet(port, "/api/proxy?url=not-a-url&origin=https%3A%2F%2Fembed.example", raw);
      assertTrue("Expected 403 when upstream Origin is leaked to LocalProxyServer, got: " + unsanitizedResp,
          unsanitizedResp.startsWith("HTTP/1.1 403"));

      // Sanitized headers omit upstream Origin/Referer -> passes LocalProxyServer trust check cleanly (400 invalid url, NOT 403)
      Map<String, String> sanitized = NativeExoPlayer.sanitizeHttpHeadersForUrl(proxyUrl, upstreamHeadersJson);
      String sanitizedResp = sendProxyGet(port, "/api/proxy?url=not-a-url&origin=https%3A%2F%2Fembed.example", sanitized);
      assertFalse("Sanitized ExoPlayer loopback request must NEVER hit 403 Forbidden, got: " + sanitizedResp,
          sanitizedResp.startsWith("HTTP/1.1 403"));
      assertTrue("Expected 400 URL validation response after passing origin guard, got: " + sanitizedResp,
          sanitizedResp.startsWith("HTTP/1.1 400"));
    } finally {
      server.stop();
    }
  }

  @Test
  public void surfaceRecoveryTriggersOnceForConfigChangeVideoOrSurfaceErrors() {
    long tCfg = 100_000L;

    // Outside 4.5s window or already retried or uninitialized -> false
    assertFalse(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        true, tCfg + 500L, tCfg, PlaybackException.ERROR_CODE_DECODING_FAILED, ""));
    assertFalse(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 500L, 0L, PlaybackException.ERROR_CODE_DECODING_FAILED, ""));
    assertFalse(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 4_600L, tCfg, PlaybackException.ERROR_CODE_DECODING_FAILED, ""));

    // Decoder/frame-processor Media3 codes inside window -> true
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_000L, tCfg, PlaybackException.ERROR_CODE_DECODING_FAILED, ""));
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_000L, tCfg, PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, ""));
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_000L, tCfg, PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED, ""));
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_000L, tCfg, PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED, ""));
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_000L, tCfg, PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED, ""));

    // Message-matched surface/texture/codec inside window -> true
    assertTrue(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 1_200L, tCfg, PlaybackException.ERROR_CODE_UNSPECIFIED, "Abandoned TextureView surface"));

    // Unrelated IO/network error -> false
    assertFalse(NativeExoPlayer.shouldAttemptSurfaceRecovery(
        false, tCfg + 500L, tCfg, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, "Connection reset"));
  }

  private static String sendProxyGet(int port, String pathAndQuery, Map<String, String> headers) throws Exception {
    try (Socket s = new Socket("127.0.0.1", port)) {
      s.setSoTimeout(3_000);
      StringBuilder req = new StringBuilder();
      req.append("GET ").append(pathAndQuery).append(" HTTP/1.1\r\n");
      req.append("Host: 127.0.0.1:").append(port).append("\r\n");
      for (Map.Entry<String, String> e : headers.entrySet()) {
        req.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
      }
      req.append("Connection: close\r\n\r\n");
      OutputStream out = s.getOutputStream();
      out.write(req.toString().getBytes(StandardCharsets.US_ASCII));
      out.flush();
      InputStream in = s.getInputStream();
      ByteArrayOutputStream resp = new ByteArrayOutputStream();
      byte[] buf = new byte[2048];
      int n;
      while ((n = in.read(buf)) != -1) {
        resp.write(buf, 0, n);
      }
      return new String(resp.toByteArray(), StandardCharsets.UTF_8);
    }
  }
}
