package app.easyplay.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class AppUpdaterTest {
  @Test
  public void comparesSemanticVersionsNumerically() {
    assertTrue(AppUpdater.compareVersions("3.4.2", "3.4.1") > 0);
    assertTrue(AppUpdater.compareVersions("v3.4.10", "3.4.9") > 0);
    assertTrue(AppUpdater.compareVersions("3.4.1", "3.5.0") < 0);
    assertEquals(0, AppUpdater.compareVersions("v3.4.1", "3.4.1"));
    assertEquals(0, AppUpdater.compareVersions("3.4", "3.4.0"));
    assertEquals(0, AppUpdater.compareVersions("3.4.1-beta", "3.4.1"));
  }

  @Test
  public void explainsUpdateCheckFailuresInsteadOfStayingSilent() {
    assertTrue(AppUpdater.describeFailure(new Exception("HTTP 403")).contains("rate limit"));
    assertTrue(AppUpdater.describeFailure(new Exception("HTTP 404")).contains("Release not found"));
    assertTrue(AppUpdater.describeFailure(new java.net.UnknownHostException("api.github.com")).contains("No internet"));
    assertTrue(AppUpdater.describeFailure(new java.net.SocketTimeoutException()).contains("timed out"));
    assertEquals("Update check failed", AppUpdater.describeFailure(new Exception()));
  }

  @Test
  public void stripsTagPrefix() {
    assertEquals("3.4.2", AppUpdater.stripV("v3.4.2"));
    assertEquals("3.4.2", AppUpdater.stripV(" 3.4.2 "));
    assertEquals("", AppUpdater.stripV(null));
  }

  @Test
  public void extractsTagFromReleaseRedirectUrl() {
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.1"));
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/V3.8.1"));
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/3.8.1"));
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.1/"));
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.1?utm_source=app&ref=1"));
    assertEquals("3.8.2-rc1", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.2-rc1/?foo=bar#assets"));
    assertEquals("3.8.1", AppUpdater.extractTagFromReleaseUrl("/mjyoke1111/EasyPlay/releases/tag/v3.8.1"));
  }

  @Test
  public void rejectsInvalidOrNonTagReleaseUrls() {
    assertEquals("", AppUpdater.extractTagFromReleaseUrl(null));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl(""));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("   "));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/latest"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("not-a-url"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("http://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.1"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8.1/extra"));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/.."));
    assertEquals("", AppUpdater.extractTagFromReleaseUrl("https://github.com/mjyoke1111/EasyPlay/releases/tag/v3.8..1"));
  }

  @Test
  public void usesFiveMinuteIntervalAndExposesCheckSoonForceOverload() throws Exception {
    assertEquals(5L * 60L * 1000L, AppUpdater.CHECK_INTERVAL_MS);
    assertNotNull(AppUpdater.class.getDeclaredMethod("checkSoon", long.class));
    assertNotNull(AppUpdater.class.getDeclaredMethod("checkSoon", long.class, boolean.class));
  }

  @Test
  public void shouldSkipCheckHonorsFiveMinuteWindowAndNeverLocksOutUnstampedFailures() {
    long now = 10_000_000L;
    // Unstamped lastCheck (0L, e.g. cold boot or prior network error) never throttles
    assertFalse(AppUpdater.shouldSkipCheck(0L, now, false));
    assertFalse(AppUpdater.shouldSkipCheck(0L, now, true));

    // Within 5m after a successful HTTP response: passive checks throttle, forced checks bypass
    long recent = now - (2L * 60L * 1000L);
    assertTrue(AppUpdater.shouldSkipCheck(recent, now, false));
    assertFalse(AppUpdater.shouldSkipCheck(recent, now, true));

    // At or past 5m: passive check runs again
    long expired = now - AppUpdater.CHECK_INTERVAL_MS;
    assertFalse(AppUpdater.shouldSkipCheck(expired, now, false));

    // Clock rollback never locks out checks
    assertFalse(AppUpdater.shouldSkipCheck(now + 60_000L, now, false));
  }

  @Test
  public void shouldSuppressSkippedVersionHonorsSkipUntilStrictlyNewerVersionAppears() {
    assertTrue(AppUpdater.shouldSuppressSkippedVersion("3.9.0", "3.9.0"));
    assertTrue(AppUpdater.shouldSuppressSkippedVersion("v3.9.0", "3.9.0"));
    assertTrue(AppUpdater.shouldSuppressSkippedVersion("3.8.9", "3.9.0"));
    assertFalse(AppUpdater.shouldSuppressSkippedVersion("3.9.1", "3.9.0"));
    assertFalse(AppUpdater.shouldSuppressSkippedVersion("3.9.0", ""));
    assertFalse(AppUpdater.shouldSuppressSkippedVersion("3.9.0", null));
  }
}
