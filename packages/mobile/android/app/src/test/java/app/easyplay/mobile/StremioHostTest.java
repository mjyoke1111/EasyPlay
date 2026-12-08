package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class StremioHostTest {

  @Test
  public void parseConfigHandlesValidBase64UrlOversizedBadCharsAndInvalidJson() {
    String raw = "{\"mode\":\"direct\",\"maxQuality\":1080,\"pin\":\"4321\"}";
    String validToken = Base64.getUrlEncoder().withoutPadding().encodeToString(raw.getBytes(StandardCharsets.UTF_8));
    JSONObject cfg = StremioHost.parseConfig(validToken);
    assertEquals("direct", cfg.optString("mode"));
    assertEquals(1080, cfg.optInt("maxQuality"));
    assertEquals("4321", cfg.optString("pin"));

    assertEquals(0, StremioHost.parseConfig(null).length());
    assertEquals(0, StremioHost.parseConfig("").length());

    StringBuilder oversized = new StringBuilder(2100);
    for (int i = 0; i < 2100; i++) oversized.append('a');
    assertEquals(0, StremioHost.parseConfig(oversized.toString()).length());

    assertEquals(0, StremioHost.parseConfig("bad!token@chars").length());
    assertEquals(0, StremioHost.parseConfig("has space").length());

    String nonJsonToken = Base64.getUrlEncoder().withoutPadding().encodeToString("not-json".getBytes(StandardCharsets.UTF_8));
    assertEquals(0, StremioHost.parseConfig(nonJsonToken).length());

    String arrayToken = Base64.getUrlEncoder().withoutPadding().encodeToString("[1,2,3]".getBytes(StandardCharsets.UTF_8));
    assertEquals(0, StremioHost.parseConfig(arrayToken).length());
  }

  @Test
  public void manifestReflectsVersionAndConfigToken() throws Exception {
    StremioHost defaultHost = new StremioHost(null, null);
    JSONObject def = new JSONObject(defaultHost.manifest("http://127.0.0.1:8080", ""));
    assertEquals("org.easyplay.addon", def.getString("id"));
    assertEquals("3.4.1", def.getString("version"));
    assertEquals("easyPLAY", def.getString("name"));
    assertEquals(1, def.getJSONArray("resources").length());
    assertEquals("stream", def.getJSONArray("resources").getString(0));

    String cfgToken = Base64.getUrlEncoder().withoutPadding().encodeToString(
        "{\"mode\":\"direct\",\"maxQuality\":1080}".getBytes(StandardCharsets.UTF_8));
    JSONObject configured = new JSONObject(defaultHost.manifest("http://127.0.0.1:8080", cfgToken));
    assertTrue(configured.getString("name").contains("(Direct)"));
    assertTrue(configured.getString("name").contains("1080p"));
  }

  @Test
  public void configureHtmlEscapesXssPayloads() {
    StremioHost host = new StremioHost("3.2.0", null);
    String xssBase = "http://127.0.0.1:8080/</script><svg onload=1>\"'";
    String html = host.configureHtml(xssBase, "");
    assertFalse("Raw <svg tag must be escaped", html.contains("<svg onload=1>"));
    assertTrue(html.contains("&lt;/script&gt;&lt;svg onload=1&gt;&quot;&#39;"));

    String badTokenHtml = host.configureHtml("http://127.0.0.1:8080", "\"><script>alert(1)</script>");
    assertFalse(badTokenHtml.contains("<script>alert(1)</script>"));
    assertTrue(badTokenHtml.contains("http://127.0.0.1:8080/stremio/manifest.json"));
  }

  @Test
  public void parseStreamIdParsesImdbTmdbAndRejectsInvalid() {
    StremioHost.ParsedStreamId movieImdb = StremioHost.parseStreamId("movie", "tt0133093.json");
    assertNotNull(movieImdb);
    assertEquals("tt0133093", movieImdb.imdb);
    assertEquals("", movieImdb.tmdb);

    StremioHost.ParsedStreamId seriesImdb = StremioHost.parseStreamId("series", "tt0903747:2:5.json");
    assertNotNull(seriesImdb);
    assertEquals("tt0903747", seriesImdb.imdb);
    assertEquals(2, seriesImdb.season);
    assertEquals(5, seriesImdb.episode);

    StremioHost.ParsedStreamId movieTmdb = StremioHost.parseStreamId("movie", "tmdb:550");
    assertNotNull(movieTmdb);
    assertEquals("550", movieTmdb.tmdb);

    StremioHost.ParsedStreamId seriesTmdb = StremioHost.parseStreamId("series", "tmdb%3A1396%3A3%3A7.json");
    assertNotNull(seriesTmdb);
    assertEquals("1396", seriesTmdb.tmdb);
    assertEquals(3, seriesTmdb.season);
    assertEquals(7, seriesTmdb.episode);

    assertNull(StremioHost.parseStreamId("channel", "tt0133093"));
    assertNull(StremioHost.parseStreamId("movie", "tmdb:abc"));
    assertNull(StremioHost.parseStreamId("movie", "invalid-id"));

    StremioHost host = new StremioHost("3.2.0", (t, im, tm, s, e, sites, b, mq) -> "{\"ok\":false}");
    assertEquals("{\"streams\":[]}", host.streams("http://127.0.0.1:8080", "", "movie", "invalid-id"));
  }

  @Test
  public void toStremioStreamsBucketsFiltersDedupesAndRejectsNonHttp() throws Exception {
    assertEquals(2160, StremioHost.normalizeQualityBucket(2160));
    assertEquals(1080, StremioHost.normalizeQualityBucket(1080));
    assertEquals(720, StremioHost.normalizeQualityBucket(720));
    assertEquals(480, StremioHost.normalizeQualityBucket(480));
    assertEquals(360, StremioHost.normalizeQualityBucket(240));

    JSONObject race = new JSONObject()
        .put("ok", true)
        .put("winner", new JSONObject()
            .put("url", "https://cdn.example.com/1080.m3u8")
            .put("qualityHeight", 1080)
            .put("host", "www.example.com")
            .put("ttfbMs", 150)
            .put("via", "http")
            .put("type", "hls")
            .put("subtitles", new JSONArray()
                .put(new JSONObject().put("url", "https://cdn.example.com/en.vtt").put("lang", "eng"))
                .put(new JSONObject().put("url", "javascript:alert(1)").put("lang", "bad"))))
        .put("backups", new JSONArray()
            // Duplicate URL — should be deduplicated
            .put(new JSONObject().put("url", "https://cdn.example.com/1080.m3u8").put("qualityHeight", 1080))
            // 4K stream — should be filtered out by maxQuality=1080
            .put(new JSONObject().put("url", "https://cdn.example.com/4k.m3u8").put("qualityHeight", 2160))
            // Non-HTTP stream — must be rejected
            .put(new JSONObject().put("url", "file:///etc/passwd").put("qualityHeight", 720))
            .put(new JSONObject().put("url", "javascript:alert(1)").put("qualityHeight", 720))
            // Valid 720p backup with referer (forces proxy even in direct mode)
            .put(new JSONObject()
                .put("url", "https://backup.example.com/720.mp4")
                .put("qualityHeight", 720)
                .put("type", "mp4")
                .put("headers", new JSONObject().put("referer", "https://site.example/"))));

    StremioHost host = new StremioHost("3.2.0", null);
    JSONObject cfg = new JSONObject()
        .put("mode", "direct")
        .put("maxQuality", 1080);
    JSONObject result = new JSONObject(host.toStremioStreams("http://127.0.0.1:9000", race.toString(), cfg));
    JSONArray streams = result.getJSONArray("streams");

    assertEquals(2, streams.length());
    // First stream has no ref/cookie and mode=direct -> direct URL
    assertEquals("https://cdn.example.com/1080.m3u8", streams.getJSONObject(0).getString("url"));
    assertEquals(1, streams.getJSONObject(0).getJSONArray("subtitles").length());
    assertEquals("https://cdn.example.com/en.vtt", streams.getJSONObject(0).getJSONArray("subtitles").getJSONObject(0).getString("url"));
    // Second stream has referer -> proxied even in direct mode
    assertTrue(streams.getJSONObject(1).getString("url").startsWith("http://127.0.0.1:9000/api/proxy?url="));

    // onlyQualities=[720] keeps only the 720p stream
    JSONObject only720Cfg = new JSONObject().put("onlyQualities", new JSONArray().put(720));
    JSONObject only720 = new JSONObject(host.toStremioStreams("http://127.0.0.1:9000", race.toString(), only720Cfg));
    assertEquals(1, only720.getJSONArray("streams").length());
    assertTrue(only720.getJSONArray("streams").getJSONObject(0).getString("name").startsWith("▶ easyPLAY\n"));
    assertTrue(only720.getJSONArray("streams").getJSONObject(0).getString("name").contains("720p"));
  }

  @Test
  public void buildSitesFromTableResolvesImdbAndSkipsUnresolvedPlaceholders() throws Exception {
    JSONObject table = new JSONObject()
        .put("imdb-site.example", new JSONObject()
            .put("stable", true)
            .put("movie", "/embed/movie/{imdb}")
            .put("episode", "/embed/tv/{imdb}/{season}/{episode}"))
        .put("tmdb-site.example", new JSONObject()
            .put("movie", "/movie/{tmdb}")
            .put("episode", "/tv/{tmdb}/{season}/{episode}"))
        .put("anilist-site.example", new JSONObject()
            .put("movie", "/anime/{anilist}")
            .put("episode", "/anime/{anilist}/{episode}/{audio}"))
        .put("mal-site.example", new JSONObject()
            .put("movie", "/mal/{mal}")
            .put("episode", "/mal/{mal}/{episode}"));

    JSONArray movieSites = StremioHost.buildSitesFromTable(table, "tt0133093", "603", "movie", 1, 1, 10);
    assertEquals(2, movieSites.length());
    assertEquals("https://imdb-site.example/embed/movie/tt0133093", movieSites.getJSONObject(0).getString("url"));
    assertEquals("https://tmdb-site.example/movie/603", movieSites.getJSONObject(1).getString("url"));

    JSONArray seriesSites = StremioHost.buildSitesFromTable(table, "tt0903747", "1396", "series", 2, 5, 10);
    assertEquals(2, seriesSites.length());
    assertEquals("https://imdb-site.example/embed/tv/tt0903747/2/5", seriesSites.getJSONObject(0).getString("url"));
    assertEquals("https://tmdb-site.example/tv/1396/2/5", seriesSites.getJSONObject(1).getString("url"));

    // When imdb is missing, {imdb} template must be skipped instead of emitting empty/literal placeholder
    JSONArray tmdbOnlySites = StremioHost.buildSitesFromTable(table, "", "603", "movie", 1, 1, 10);
    assertEquals(1, tmdbOnlySites.length());
    assertEquals("https://tmdb-site.example/movie/603", tmdbOnlySites.getJSONObject(0).getString("url"));
  }

  @Test
  public void isExcludedInterfaceFiltersVirtualCellularAndVpnInterfaces() {
    assertTrue(StremioHost.isExcludedInterface("tun0"));
    assertTrue(StremioHost.isExcludedInterface("docker0"));
    assertTrue(StremioHost.isExcludedInterface("rmnet0"));
    assertTrue(StremioHost.isExcludedInterface("lo"));
    assertTrue(StremioHost.isExcludedInterface("wg0"));
    assertTrue(StremioHost.isExcludedInterface("utun3"));
    assertTrue(StremioHost.isExcludedInterface("veth1234"));
    assertTrue(StremioHost.isExcludedInterface("br-abc123"));

    assertFalse(StremioHost.isExcludedInterface("wlan0"));
    assertFalse(StremioHost.isExcludedInterface("eth0"));
    assertFalse(StremioHost.isExcludedInterface("en0"));
    assertFalse(StremioHost.isExcludedInterface(""));
    assertFalse(StremioHost.isExcludedInterface(null));
  }
}
