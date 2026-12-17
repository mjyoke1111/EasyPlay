package app.easyplay.mobile;

import static org.junit.Assert.*;

import androidx.media3.common.util.UnstableApi;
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
}
