package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class NativeSiteEngineTest {
  @Rule
  public final TemporaryFolder tmpFolder = new TemporaryFolder();

  @Test
  public void shouldBlockNavigationUrlGuardsSchemesInternalHostsAndAdsOnApi22AndUp() throws Exception {
    File cache = tmpFolder.newFile("site-adblock.txt");
    try (FileOutputStream fos = new FileOutputStream(cache)) {
      fos.write("custom-popup.example\n".getBytes(StandardCharsets.UTF_8));
    }
    NativeAdBlocker blocker = new NativeAdBlocker(cache);
    try {
      // Non-HTTP(S) schemes must always be blocked
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl(null, null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("file:///etc/passwd", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("content://com.android.providers/data", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("javascript:alert(1)", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("vbscript:msgbox(1)", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("intent://scan/#Intent;end", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("data:text/html,<h1>hi</h1>", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("mailto:test@example.com", null, blocker));

      // Loopback / internal SSRF hosts must be blocked
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("http://127.0.0.1:8085/api/health", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("http://localhost:8080/admin", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("http://169.254.169.254/latest/meta-data/", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("http://[::1]/secret", null, blocker));

      // Built-in AD_HOSTS, NativeAdBlocker domains, and anti-devtools URLs must be blocked
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("https://ads.doubleclick.net/clk", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("https://go.custom-popup.example/pop", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("https://cdn.site.example/js/disable-devtool.min.js", null, blocker));
      assertTrue(NativeSiteEngine.shouldBlockNavigationUrl("https://cdn.site.example/devtools-detector.js", null, blocker));

      // Normal public streaming pages must be allowed
      assertFalse(NativeSiteEngine.shouldBlockNavigationUrl("https://movies.example.org/watch/123", null, blocker));
      assertFalse(NativeSiteEngine.shouldBlockNavigationUrl("http://embed.stream-host.net/e/abc?s=1", "embed.stream-host.net", blocker));
    } finally {
      blocker.destroy();
    }
  }

  @Test
  public void classifyHostProbeAndScoreCandidateMetricsEnforceSpeedAndChallengeFastFail() {
    JSONObject ok = NativeSiteEngine.classifyHostProbe(200, 140L, "<html><body>Watch now</body></html>");
    assertTrue(ok.optBoolean("ok"));
    assertFalse(ok.optBoolean("challenged"));
    assertEquals(140L, ok.optLong("ms"));

    JSONObject cfStatus = NativeSiteEngine.classifyHostProbe(403, 95L, "Forbidden");
    assertFalse(cfStatus.optBoolean("ok"));
    assertTrue(cfStatus.optBoolean("challenged"));

    JSONObject cfHtml = NativeSiteEngine.classifyHostProbe(200, 180L, "<html><title>Just a moment...</title><body>cf-challenge</body></html>");
    assertFalse(cfHtml.optBoolean("ok"));
    assertTrue(cfHtml.optBoolean("challenged"));

    JSONObject err500 = NativeSiteEngine.classifyHostProbe(500, 210L, "Internal Error");
    assertFalse(err500.optBoolean("ok"));
    assertFalse(err500.optBoolean("challenged"));

    assertTrue(NativeSiteEngine.shouldFastFailHttpStatus(403));
    assertTrue(NativeSiteEngine.shouldFastFailHttpStatus(404));
    assertTrue(NativeSiteEngine.shouldFastFailHttpStatus(503));
    assertFalse(NativeSiteEngine.shouldFastFailHttpStatus(200));
    assertFalse(NativeSiteEngine.shouldFastFailHttpStatus(302));

    // Higher quality dominates; within same quality tier, fast HTTP beats slow browser
    long score4k = NativeSiteEngine.scoreCandidateMetrics("hls", "browser", 2160, 1800L, 0);
    long score1080FastHttp = NativeSiteEngine.scoreCandidateMetrics("hls", "http", 1080, 220L, 0);
    long score1080SlowBrowser = NativeSiteEngine.scoreCandidateMetrics("hls", "browser", 1080, 6200L, 0);
    assertTrue(score4k > score1080FastHttp);
    assertTrue(score1080FastHttp > score1080SlowBrowser);

    // When maxQuality=1080 caps 4K, faster 1080p HTTP wins over slower 2160p browser
    long capped4kSlow = NativeSiteEngine.scoreCandidateMetrics("hls", "browser", 2160, 4200L, 1080);
    long capped1080Fast = NativeSiteEngine.scoreCandidateMetrics("hls", "http", 1080, 220L, 1080);
    assertTrue(capped1080Fast > capped4kSlow);
  }

  @Test
  public void autoPlayJsIncludesEarlySniffHooksModalDismissPlayAndSeasonEpisodeSelection() {
    String js = NativeSiteEngine.AUTO_PLAY_JS;
    // Early fetch / XHR / HTMLMediaElement / atob hooks
    assertTrue(js.contains("__epHookInstalled"));
    assertTrue(js.contains("window.fetch"));
    assertTrue(js.contains("XMLHttpRequest.prototype.open"));
    assertTrue(js.contains("HTMLMediaElement.prototype"));
    assertTrue(js.contains("window.atob"));
    assertTrue(js.contains("#EXTM3U"));
    assertTrue(js.contains("<MPD"));
    assertTrue(js.contains("onManifest"));

    // Onboarding / nag dismissal & Play click markers
    assertTrue(js.contains(".modal-close"));
    assertTrue(js.contains(".skip-btn"));
    assertTrue(js.contains("got it"));
    assertTrue(js.contains("dismiss"));
    assertTrue(js.contains("watch("));
    assertTrue(js.contains("stream("));

    // Series overview season/episode selection markers
    assertTrue(js.contains("__epTargetSeason"));
    assertTrue(js.contains("__epTargetEpisode"));
    assertTrue(js.contains("data-episode"));

    String s1e1 = NativeSiteEngine.buildAutoPlayJs(1, 1);
    assertTrue(s1e1.startsWith("(function(){window.__epTargetSeason=1;window.__epTargetEpisode=1;})();"));
    assertTrue(s1e1.contains("__epHookInstalled"));

    String s2e5 = NativeSiteEngine.buildAutoPlayJs(2, 5);
    assertTrue(s2e5.contains("window.__epTargetSeason=2;window.__epTargetEpisode=5;"));

    assertEquals(NativeSiteEngine.AUTO_PLAY_JS, NativeSiteEngine.buildAutoPlayJs(0, 0));
  }

  @Test
  public void browseQueueAndNextSiteIndexHandleMultiHostAndSingleHost() throws Exception {
    JSONObject meta = new JSONObject().put("sites", new JSONArray()
        .put(new JSONObject().put("url", "https://site-a.example/watch/1").put("host", "site-a.example"))
        .put(new JSONObject().put("url", "http://127.0.0.1:8080/ssrf").put("host", "127.0.0.1"))
        .put(new JSONObject().put("url", "https://site-b.example/watch/1").put("host", "site-b.example")));
    List<NativeSiteEngine.SiteSpec> fallback = Arrays.asList(
        new NativeSiteEngine.SiteSpec("https://site-b.example/watch/1", "site-b.example", false, false, false),
        new NativeSiteEngine.SiteSpec("https://site-c.example/watch/1", "site-c.example", false, true, false));

    List<NativeSiteEngine.SiteSpec> queue = NativeSiteEngine.buildBrowseSiteQueue(meta, fallback);
    assertEquals(3, queue.size());
    assertEquals("https://site-a.example/watch/1", queue.get(0).url);
    assertEquals("https://site-b.example/watch/1", queue.get(1).url);
    assertEquals("https://site-c.example/watch/1", queue.get(2).url);

    List<String> urls = Arrays.asList(queue.get(0).url, queue.get(1).url, queue.get(2).url);
    assertEquals(0, NativeSiteEngine.selectInitialSiteIndex(urls, "https://site-a.example/watch/1"));
    assertEquals(1, NativeSiteEngine.selectNextSiteIndex(urls, "https://site-a.example/watch/1", 0));
    assertEquals(2, NativeSiteEngine.selectNextSiteIndex(urls, "https://site-b.example/watch/1", 1));
    assertEquals(0, NativeSiteEngine.selectNextSiteIndex(urls, "https://site-c.example/watch/1", 2));

    assertEquals(-1, NativeSiteEngine.selectNextSiteIndex(
        Collections.singletonList("https://only.example/watch"), "https://only.example/watch", 0));
    assertEquals(-1, NativeSiteEngine.selectNextSiteIndex(Collections.emptyList(), "https://only.example/watch", -1));
  }

  @Test
  public void analyzeManifestProbeExtractsHlsAndDashQualityAndRejectsHtml() {
    String hlsMaster = "#EXTM3U\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n"
        + "720.m3u8\n"
        + "#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n"
        + "4k.m3u8\n";
    LocalProxyServer.ProbeResult hls = LocalProxyServer.analyzeManifestProbe(
        "https://cdn.example.com/playlist/master", "application/vnd.apple.mpegurl", hlsMaster, 45L, true);
    assertNotNull(hls);
    assertTrue(hls.ok);
    assertEquals("hls", hls.type);
    assertEquals(2160, hls.height);
    assertEquals("4K", hls.qualityLabel);
    assertEquals(hlsMaster, hls.manifestText);

    String dashMpd = "<?xml version=\"1.0\"?><MPD><Period><AdaptationSet>"
        + "<Representation width=\"1920\" height=\"1080\" bandwidth=\"5000000\"/>"
        + "</AdaptationSet></Period></MPD>";
    LocalProxyServer.ProbeResult dash = LocalProxyServer.analyzeManifestProbe(
        "https://cdn.example.com/manifest.mpd", "application/dash+xml", dashMpd, 60L, true);
    assertNotNull(dash);
    assertTrue(dash.ok);
    assertEquals("dash", dash.type);
    assertEquals(1080, dash.height);
    assertEquals("1080p", dash.qualityLabel);

    assertNull(LocalProxyServer.analyzeManifestProbe(
        "https://site.example.com/watch", "text/html", "<html><body>Hi</body></html>", 10L, false));
  }

  @Test
  public void isMediaCandidateDetectsProxiedHlsAndInteractiveAutoPlayDoesNotMute() {
    assertTrue(NativeSiteEngine.isMediaCandidate("https://proxy.example.com/m3u8-proxy?url=https%3A%2F%2Fcdn%2Fmaster", "proxy.example.com"));
    assertTrue(NativeSiteEngine.isMediaCandidate("https://cdn.example.com/hls-proxy/item/index.txt?token=abc", "cdn.example.com"));
    assertTrue(NativeSiteEngine.isMediaCandidate("https://edge.example.com/hls/720/playlist.txt", "edge.example.com"));
    assertTrue(NativeSiteEngine.isMediaCandidate("https://edge.example.com/stream?format=m3u8&v=1", "edge.example.com"));
    assertTrue(NativeSiteEngine.isMediaCandidate("https://edge.example.com/fetch?u=https://vid/a%2em3u8", "edge.example.com"));

    String interactiveJs = NativeSiteEngine.buildAutoPlayJs(1, 2, true);
    assertTrue(interactiveJs.contains("window.__epInteractive=true;"));
    assertTrue(interactiveJs.contains("if(!window.__epInteractive)v.muted=true;"));
    String silentRaceJs = NativeSiteEngine.buildAutoPlayJs(1, 2, false);
    assertTrue(!silentRaceJs.contains("window.__epInteractive=true;"));

    int[] landscape = NativeExoPlayer.clampViewportInsets(1920, 1080, 0, 356, 0, 0);
    assertEquals(0, landscape[0]);
    assertEquals(356, landscape[1]);
    assertEquals(0, landscape[2]);
    assertEquals(0, landscape[3]);

    int[] extreme = NativeExoPlayer.clampViewportInsets(400, 300, 200, 350, 200, 200);
    assertTrue(400 - extreme[1] - extreme[3] >= 120);
    assertTrue(300 - extreme[0] - extreme[2] >= 120);
  }
}
