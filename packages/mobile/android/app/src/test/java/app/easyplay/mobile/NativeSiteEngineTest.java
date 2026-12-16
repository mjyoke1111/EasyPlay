package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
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
  }
}
