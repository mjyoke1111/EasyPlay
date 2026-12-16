package app.easyplay.mobile;

import android.media.audiofx.DynamicsProcessing;
import android.os.Build;
import java.util.Locale;

/**
 * Pure EQ/DSP curve math and isolated API 28+ DynamicsProcessing wrapper for NativeExoPlayer.
 * Keeping DynamicsProcessing symbols out of NativeExoPlayer prevents VerifyError on API 22-27.
 */
final class ExoAudioDsp {
  static final float[] EQ_CUTOFFS_HZ = {100f, 300f, 1200f, 3400f, 16000f};
  static final float[] MBC_CUTOFFS_HZ = {300f, 3400f, 16000f};

  private ExoAudioDsp() {}

  static String normalizeEqPreset(String raw) {
    if (raw == null) return "flat";
    String p = raw.trim().toLowerCase(Locale.US);
    if ("cinema".equals(p) || "dialogue".equals(p) || "night".equals(p)
        || "bass".equals(p) || "anime".equals(p) || "flat".equals(p) || "custom".equals(p)) {
      return p;
    }
    return "flat";
  }

  static float clampGainDb(double val) {
    if (!Double.isFinite(val)) return 0.0f;
    return (float) Math.max(-12.0d, Math.min(12.0d, val));
  }

  static float[] presetEqGains(String preset) {
    if ("cinema".equals(preset)) return new float[] {3.5f, 1.5f, 0.0f, 1.5f, 2.5f};
    if ("dialogue".equals(preset)) return new float[] {-2.0f, -1.0f, 4.0f, 4.5f, 1.0f};
    if ("night".equals(preset)) return new float[] {-4.0f, -2.0f, 2.5f, 3.0f, -1.5f};
    if ("bass".equals(preset)) return new float[] {5.5f, 3.5f, 0.0f, 0.5f, 1.0f};
    if ("anime".equals(preset)) return new float[] {2.0f, 0.0f, 2.5f, 3.5f, 3.0f};
    return new float[] {0.0f, 0.0f, 0.0f, 0.0f, 0.0f};
  }

  static int resolveDspChannelCount(int rawChannelCount) {
    if (rawChannelCount <= 0) return 2;
    return Math.min(8, rawChannelCount);
  }

  static final class AudioDspApi28 {
    private AudioDspApi28() {}

    static Object create(int audioSessionId, int channelCount) {
      if (Build.VERSION.SDK_INT < 28) return null;
      int desiredChannels = resolveDspChannelCount(channelCount);
      Object primary = createWithChannels(audioSessionId, desiredChannels);
      if (primary != null) return primary;
      if (desiredChannels == 1) {
        return createWithChannels(audioSessionId, 2);
      }
      return null;
    }

    private static Object createWithChannels(int audioSessionId, int channels) {
      try {
        DynamicsProcessing.Config cfg = new DynamicsProcessing.Config.Builder(
            DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
            channels,
            false, 0,
            true, MBC_CUTOFFS_HZ.length,
            true, EQ_CUTOFFS_HZ.length,
            true
        ).build();
        return new DynamicsProcessing(0, audioSessionId, cfg);
      } catch (Throwable ignored) {
        return null;
      }
    }

    static boolean configure(Object handle, float[] eqGains, boolean nightMode, boolean dialogueBoost) {
      if (Build.VERSION.SDK_INT < 28 || !(handle instanceof DynamicsProcessing)) return false;
      try {
        DynamicsProcessing dp = (DynamicsProcessing) handle;
        DynamicsProcessing.Eq eq = new DynamicsProcessing.Eq(true, true, EQ_CUTOFFS_HZ.length);
        boolean anyPositiveGain = false;
        for (int i = 0; i < EQ_CUTOFFS_HZ.length; i++) {
          float g = (eqGains != null && i < eqGains.length) ? clampGainDb(eqGains[i]) : 0f;
          if (g > 0.25f) anyPositiveGain = true;
          eq.setBand(i, new DynamicsProcessing.EqBand(true, EQ_CUTOFFS_HZ[i], g));
        }
        dp.setPostEqAllChannelsTo(eq);

        DynamicsProcessing.Mbc mbc = new DynamicsProcessing.Mbc(true, nightMode, MBC_CUTOFFS_HZ.length);
        for (int i = 0; i < MBC_CUTOFFS_HZ.length; i++) {
          float threshold = i == 0 ? -26.0f : (i == 1 ? -22.0f : -24.0f);
          float ratio = i == 0 ? 5.0f : 4.0f;
          float postGain = i == 1 ? 4.5f : 2.0f;
          mbc.setBand(i, new DynamicsProcessing.MbcBand(
              nightMode, MBC_CUTOFFS_HZ[i], 5.0f, 120.0f, ratio, threshold, 6.0f,
              -90.0f, 1.0f, 0.0f, postGain));
        }
        dp.setMbcAllChannelsTo(mbc);

        boolean limiterEnabled = nightMode || dialogueBoost || anyPositiveGain;
        float limThresh = nightMode ? -6.0f : -1.0f;
        float limRatio = nightMode ? 8.0f : 6.0f;
        float limPost = nightMode ? 3.0f : 0.0f;
        DynamicsProcessing.Limiter limiter = new DynamicsProcessing.Limiter(
            true, limiterEnabled, 0, 2.0f, 80.0f, limRatio, limThresh, limPost);
        dp.setLimiterAllChannelsTo(limiter);
        dp.setEnabled(true);
        return true;
      } catch (Throwable ignored) {
        return false;
      }
    }

    static void release(Object handle) {
      if (Build.VERSION.SDK_INT < 28 || !(handle instanceof DynamicsProcessing)) return;
      DynamicsProcessing dp = (DynamicsProcessing) handle;
      try {
        dp.setEnabled(false);
      } catch (Throwable ignored) {}
      try {
        dp.release();
      } catch (Throwable ignored) {}
    }
  }
}
