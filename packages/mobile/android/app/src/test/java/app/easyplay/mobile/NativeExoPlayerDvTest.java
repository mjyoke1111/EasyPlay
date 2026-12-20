package app.easyplay.mobile;

import static org.junit.Assert.*;

import android.os.Bundle;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import java.util.Map;
import org.junit.Test;

@UnstableApi
public class NativeExoPlayerDvTest {

  @Test
  public void isDolbyVisionMimeTypeDetectsAllDvVariants() {
    assertTrue(NativeExoPlayer.isDolbyVisionMimeType(MimeTypes.VIDEO_DOLBY_VISION));
    assertTrue(NativeExoPlayer.isDolbyVisionMimeType("VIDEO/DOLBY-VISION"));
    assertTrue(NativeExoPlayer.isDolbyVisionMimeType("video/hevcdv"));
    assertTrue(NativeExoPlayer.isDolbyVisionMimeType("video/dv_hevc"));

    assertFalse(NativeExoPlayer.isDolbyVisionMimeType(MimeTypes.VIDEO_H265));
    assertFalse(NativeExoPlayer.isDolbyVisionMimeType(MimeTypes.VIDEO_H264));
    assertFalse(NativeExoPlayer.isDolbyVisionMimeType(MimeTypes.AUDIO_E_AC3_JOC));
    assertFalse(NativeExoPlayer.isDolbyVisionMimeType(""));
    assertFalse(NativeExoPlayer.isDolbyVisionMimeType(null));
  }

  @Test
  public void hasDolbyVisionCodecTagMatchesDvProfilesOnly() {
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dvhe.08.06"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dvh1.05.06"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dvav.09.01"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dva1.09.01"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dav1.10.01"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("mp4a.40.2, dvh1.08.06"));
    assertTrue(NativeExoPlayer.hasDolbyVisionCodecTag("dolby-vision"));

    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag("hev1.2.4.L153.B0"));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag("hvc1.1.6.L120.90"));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag("av01.0.08M.08"));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag("avc1.640028, mp4a.40.2"));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag("ec-3"));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag(""));
    assertFalse(NativeExoPlayer.hasDolbyVisionCodecTag(null));
  }

  @Test
  public void isDolbyVisionVideoDecoderBlocksDvVideoButNeverDolbyAtmosAudio() {
    MediaCodecInfo dvByMime = MediaCodecInfo.newInstance(
        "c2.vendor.dv.decoder", MimeTypes.VIDEO_DOLBY_VISION, MimeTypes.VIDEO_DOLBY_VISION,
        null, true, false, true, false, false);
    MediaCodecInfo dvByName = MediaCodecInfo.newInstance(
        "OMX.amlogic.hevcdv.decoder", MimeTypes.VIDEO_H265, MimeTypes.VIDEO_H265,
        null, true, false, true, false, false);
    MediaCodecInfo standardHevc = MediaCodecInfo.newInstance(
        "c2.android.hevc.decoder", MimeTypes.VIDEO_H265, MimeTypes.VIDEO_H265,
        null, false, true, false, false, false);
    MediaCodecInfo dolbyAtmosAudio = MediaCodecInfo.newInstance(
        "c2.dolby.vision.atmos.audio", MimeTypes.AUDIO_E_AC3_JOC, MimeTypes.AUDIO_E_AC3_JOC,
        null, false, false, true, false, false);

    assertTrue(NativeExoPlayer.isDolbyVisionVideoDecoder(dvByMime));
    assertTrue(NativeExoPlayer.isDolbyVisionVideoDecoder(dvByName));
    assertFalse(NativeExoPlayer.isDolbyVisionVideoDecoder(standardHevc));
    assertFalse(NativeExoPlayer.isDolbyVisionVideoDecoder(dolbyAtmosAudio));
    assertFalse(NativeExoPlayer.isDolbyVisionVideoDecoder(null));
  }

  @Test
  public void isDolbyVisionFormatAndDecoderErrorDetection() {
    Format dvFormat = new Format.Builder()
        .setSampleMimeType(MimeTypes.VIDEO_H265)
        .setCodecs("dvhe.08.06")
        .build();
    Format hevcFormat = new Format.Builder()
        .setSampleMimeType(MimeTypes.VIDEO_H265)
        .setCodecs("hev1.2.4.L153.B0")
        .build();
    assertTrue(NativeExoPlayer.isDolbyVisionFormat(dvFormat));
    assertFalse(NativeExoPlayer.isDolbyVisionFormat(hevcFormat));
    assertFalse(NativeExoPlayer.isDolbyVisionFormat(null));

    NativeExoPlayer player = new NativeExoPlayer(null, null);
    PlaybackException dvVideoErr = new PlaybackException(
        "MediaCodecVideoRenderer init failed for video/dolby-vision",
        null,
        PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        new Bundle());
    PlaybackException atmosAudioErr = new PlaybackException(
        "MediaCodecAudioRenderer error: dolby-vision",
        null,
        PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        new Bundle());
    PlaybackException httpErr = new PlaybackException(
        "HTTP 502 Bad Gateway",
        null,
        PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
        new Bundle());

    assertTrue(player.isDolbyVisionDecoderError(dvVideoErr, null));
    assertFalse(player.isDolbyVisionDecoderError(atmosAudioErr, null));
    assertFalse(player.isDolbyVisionDecoderError(httpErr, null));
    assertFalse(player.isDolbyVisionDecoderError(null, null));
  }

  @Test
  public void eqPresetNormalizationGainClampingAndCurves() {
    assertEquals("cinema", NativeExoPlayer.normalizeEqPreset("  CINEMA "));
    assertEquals("dialogue", NativeExoPlayer.normalizeEqPreset("Dialogue"));
    assertEquals("night", NativeExoPlayer.normalizeEqPreset("night"));
    assertEquals("bass", NativeExoPlayer.normalizeEqPreset("bass"));
    assertEquals("anime", NativeExoPlayer.normalizeEqPreset("anime"));
    assertEquals("flat", NativeExoPlayer.normalizeEqPreset("flat"));
    assertEquals("custom", NativeExoPlayer.normalizeEqPreset("custom"));
    assertEquals("flat", NativeExoPlayer.normalizeEqPreset("unknown"));
    assertEquals("flat", NativeExoPlayer.normalizeEqPreset(null));

    assertEquals(0.0f, NativeExoPlayer.clampGainDb(Double.NaN), 0.0001f);
    assertEquals(0.0f, NativeExoPlayer.clampGainDb(Double.POSITIVE_INFINITY), 0.0001f);
    assertEquals(0.0f, NativeExoPlayer.clampGainDb(Double.NEGATIVE_INFINITY), 0.0001f);
    assertEquals(12.0f, NativeExoPlayer.clampGainDb(99.0d), 0.0001f);
    assertEquals(-12.0f, NativeExoPlayer.clampGainDb(-99.0d), 0.0001f);
    assertEquals(3.5f, NativeExoPlayer.clampGainDb(3.5d), 0.0001f);

    assertArrayEquals(new float[] {3.5f, 1.5f, 0.0f, 1.5f, 2.5f}, NativeExoPlayer.presetEqGains("cinema"), 0.0001f);
    assertArrayEquals(new float[] {-2.0f, -1.0f, 4.0f, 4.5f, 1.0f}, NativeExoPlayer.presetEqGains("dialogue"), 0.0001f);
    assertArrayEquals(new float[] {-4.0f, -2.0f, 2.5f, 3.0f, -1.5f}, NativeExoPlayer.presetEqGains("night"), 0.0001f);
    assertArrayEquals(new float[] {5.5f, 3.5f, 0.0f, 0.5f, 1.0f}, NativeExoPlayer.presetEqGains("bass"), 0.0001f);
    assertArrayEquals(new float[] {2.0f, 0.0f, 2.5f, 3.5f, 3.0f}, NativeExoPlayer.presetEqGains("anime"), 0.0001f);
    assertArrayEquals(new float[] {0.0f, 0.0f, 0.0f, 0.0f, 0.0f}, NativeExoPlayer.presetEqGains("flat"), 0.0001f);
  }

  @Test
  public void parseHeadersHandlesValidEmptyAndMalformedJson() {
    Map<String, String> parsed = NativeExoPlayer.parseHeaders(
        "{\"Referer\":\" https://example.com/ \",\"User-Agent\":\"EasyPlay/3.2\",\"Empty\":\"   \"}");
    assertEquals(2, parsed.size());
    assertEquals("https://example.com/", parsed.get("Referer"));
    assertEquals("EasyPlay/3.2", parsed.get("User-Agent"));
    assertFalse(parsed.containsKey("Empty"));

    assertTrue(NativeExoPlayer.parseHeaders(null).isEmpty());
    assertTrue(NativeExoPlayer.parseHeaders("   ").isEmpty());
    assertTrue(NativeExoPlayer.parseHeaders("{bad json").isEmpty());
  }

  @Test
  public void resolveDspChannelCountClampsInvalidMonoStereoAndSurround() {
    assertEquals(2, NativeExoPlayer.resolveDspChannelCount(-1));
    assertEquals(2, NativeExoPlayer.resolveDspChannelCount(0));
    assertEquals(1, NativeExoPlayer.resolveDspChannelCount(1));
    assertEquals(2, NativeExoPlayer.resolveDspChannelCount(2));
    assertEquals(6, NativeExoPlayer.resolveDspChannelCount(6));
    assertEquals(8, NativeExoPlayer.resolveDspChannelCount(8));
    assertEquals(8, NativeExoPlayer.resolveDspChannelCount(12));
  }

  @Test
  public void initialSurfaceAndFirstFrameStateStartsClean() {
    NativeExoPlayer player = new NativeExoPlayer(null, null);
    assertNull(player.getTextureViewForTest());
    assertNull(player.getShutterViewForTest());
    assertFalse(player.hasRenderedFirstFrameForTest());
  }
}
