package app.easyplay.mobile;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlaybackException;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.mediacodec.MediaCodecDecoderException;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecRenderer;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;
import java.util.Locale;

/**
 * Dolby Vision track, codec tag, decoder, and renderer-error detection helpers for NativeExoPlayer.
 */
@UnstableApi
final class ExoDolbyVisionGuard {
  private ExoDolbyVisionGuard() {}

  static boolean isDolbyVisionMimeType(String mimeType) {
    if (mimeType == null || mimeType.isEmpty()) return false;
    String lower = mimeType.toLowerCase(Locale.US);
    return MimeTypes.VIDEO_DOLBY_VISION.equals(lower)
        || "video/hevcdv".equals(lower)
        || "video/dv_hevc".equals(lower);
  }

  static boolean isDolbyVisionVideoDecoder(MediaCodecInfo info) {
    if (info == null) return false;
    if (isDolbyVisionMimeType(info.mimeType) || isDolbyVisionMimeType(info.codecMimeType)) {
      return true;
    }
    if (info.mimeType != null && MimeTypes.isAudio(info.mimeType)) {
      return false;
    }
    String name = info.name != null ? info.name.toLowerCase(Locale.US) : "";
    return name.contains("dolby.vision")
        || name.contains("dolbyvision")
        || name.contains("dolby_vision")
        || name.contains("hevcdv")
        || name.contains("dv_hevc")
        || name.contains(".dv.");
  }

  static boolean hasDolbyVisionCodecTag(String codecs) {
    if (codecs == null || codecs.isEmpty()) return false;
    String[] parts = codecs.split(",");
    for (String raw : parts) {
      String tok = raw.trim().toLowerCase(Locale.US);
      if (tok.startsWith("dvhe") || tok.startsWith("dvh1")
          || tok.startsWith("dvav") || tok.startsWith("dva1")
          || tok.startsWith("dav1") || tok.contains("dolby-vision")
          || tok.contains("dolby_vision")) {
        return true;
      }
    }
    return false;
  }

  static boolean isDolbyVisionFormat(Format format) {
    if (format == null) return false;
    return isDolbyVisionMimeType(format.sampleMimeType)
        || isDolbyVisionMimeType(format.containerMimeType)
        || hasDolbyVisionCodecTag(format.codecs);
  }

  static boolean hasDolbyVisionVideoTrack(ExoPlayer exo) {
    if (exo == null) return false;
    if (isDolbyVisionFormat(exo.getVideoFormat())) return true;
    Tracks tracks = exo.getCurrentTracks();
    if (tracks == null) return false;
    boolean hasSelectedVideo = false;
    for (Tracks.Group g : tracks.getGroups()) {
      if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
      for (int i = 0; i < g.length; i++) {
        if (g.isTrackSelected(i)) {
          hasSelectedVideo = true;
          if (isDolbyVisionFormat(g.getTrackFormat(i))) return true;
        }
      }
    }
    if (!hasSelectedVideo) {
      for (Tracks.Group g : tracks.getGroups()) {
        if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
        for (int i = 0; i < g.length; i++) {
          if (isDolbyVisionFormat(g.getTrackFormat(i))) return true;
        }
      }
    }
    return false;
  }

  static boolean isDolbyVisionDecoderError(PlaybackException error, ExoPlayer exo, Format lastVideoInputFormat) {
    if (error == null) return false;
    boolean isVideoRendererOrDecoderErr = false;
    boolean isDolbyVisionRelated = false;

    if (error instanceof ExoPlaybackException) {
      ExoPlaybackException exoErr = (ExoPlaybackException) error;
      if (exoErr.type == ExoPlaybackException.TYPE_RENDERER) {
        String rName = exoErr.rendererName != null ? exoErr.rendererName.toLowerCase(Locale.US) : "";
        if (rName.contains("audio")) return false;
        if (rName.contains("video")
            || (exoErr.rendererFormat != null && MimeTypes.isVideo(exoErr.rendererFormat.sampleMimeType))) {
          isVideoRendererOrDecoderErr = true;
        }
        if (isDolbyVisionFormat(exoErr.rendererFormat)) isDolbyVisionRelated = true;
      }
    }

    int code = error.errorCode;
    boolean isDecoderCode = code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
        || code == PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED
        || code == PlaybackException.ERROR_CODE_DECODING_FAILED
        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES
        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED;

    Throwable cur = error;
    int depth = 0;
    while (cur != null && depth++ < 10) {
      if (cur instanceof MediaCodecRenderer.DecoderInitializationException) {
        MediaCodecRenderer.DecoderInitializationException die =
            (MediaCodecRenderer.DecoderInitializationException) cur;
        if (die.mimeType != null && MimeTypes.isAudio(die.mimeType)) return false;
        if (die.mimeType == null || MimeTypes.isVideo(die.mimeType)) isVideoRendererOrDecoderErr = true;
        if (isDolbyVisionMimeType(die.mimeType) || isDolbyVisionVideoDecoder(die.codecInfo)) isDolbyVisionRelated = true;
      } else if (cur instanceof MediaCodecDecoderException) {
        MediaCodecDecoderException mde = (MediaCodecDecoderException) cur;
        if (mde.codecInfo != null && mde.codecInfo.mimeType != null && MimeTypes.isAudio(mde.codecInfo.mimeType)) {
          return false;
        }
        isVideoRendererOrDecoderErr = true;
        if (isDolbyVisionVideoDecoder(mde.codecInfo)) isDolbyVisionRelated = true;
      } else if (cur instanceof MediaCodecUtil.DecoderQueryException) {
        isVideoRendererOrDecoderErr = true;
      }

      String msg = cur.getMessage();
      if (msg != null) {
        String lowerMsg = msg.toLowerCase(Locale.US);
        if (lowerMsg.contains("mediacodecaudiorenderer")) return false;
        if (lowerMsg.contains("mediacodecvideorenderer")) isVideoRendererOrDecoderErr = true;
        if (lowerMsg.contains("dolby-vision") || lowerMsg.contains("dolby_vision")
            || lowerMsg.contains("hevcdv") || lowerMsg.contains("dv_hevc")
            || lowerMsg.contains("dvhe") || lowerMsg.contains("dvh1")) {
          isDolbyVisionRelated = true;
        }
      }
      cur = cur.getCause();
    }

    if (!isVideoRendererOrDecoderErr && !isDecoderCode) return false;
    if (!isDolbyVisionRelated) {
      isDolbyVisionRelated = isDolbyVisionFormat(lastVideoInputFormat) || hasDolbyVisionVideoTrack(exo);
    }
    return isDolbyVisionRelated;
  }
}
