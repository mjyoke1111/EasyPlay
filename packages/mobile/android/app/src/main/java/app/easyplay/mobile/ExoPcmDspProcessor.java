package app.easyplay.mobile;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

/**
 * Universal Media3 PCM Audio DSP Processor running across all Android API levels (22-36):
 * 5-Band RBJ Biquad EQ (60 / 230 / 910 / 3600 / 14000 Hz) + Dialogue Voice Clarity
 * + Night Mode Envelope Compressor + Mono Downmix + 400% Volume Boost with C1-continuous
 * soft-knee limiter + frame-aligned 0..5000 ms audio sync delay ring buffer.
 *
 * Non-PCM compressed encodings (AC3, E-AC3, Atmos, DTS) throw UnhandledAudioFormatException
 * so hardware HDMI bitstream passthrough stays completely untouched.
 */
@UnstableApi
final class ExoPcmDspProcessor extends BaseAudioProcessor {
  static final float[] EQ_CENTER_HZ = {60f, 230f, 910f, 3600f, 14000f};
  private static final int MAX_CHANNELS = 8;
  private static final int NIGHT_BLOCK_FRAMES = 32;
  private static final float LIMITER_THRESHOLD = 0.85f;
  private static final float LIMITER_HEADROOM = 1.0f - LIMITER_THRESHOLD;

  static final class Config {
    final int boostPct;
    final boolean dialogueBoost;
    final boolean nightMode;
    final boolean mono;
    final float[] eqGains;
    final int delayMs;
    final boolean bypass;
    final boolean anyPositiveEq;
    final int version;

    Config(
        int boostPct,
        boolean dialogueBoost,
        boolean nightMode,
        boolean mono,
        float[] eqGains,
        int delayMs,
        int version) {
      this.boostPct = Math.max(100, Math.min(400, boostPct));
      this.dialogueBoost = dialogueBoost;
      this.nightMode = nightMode;
      this.mono = mono;
      this.eqGains = new float[EQ_CENTER_HZ.length];
      boolean posEq = false;
      boolean anyEq = false;
      if (eqGains != null) {
        int n = Math.min(eqGains.length, EQ_CENTER_HZ.length);
        for (int i = 0; i < n; i++) {
          float g = Float.isFinite(eqGains[i]) ? Math.max(-12f, Math.min(12f, eqGains[i])) : 0f;
          this.eqGains[i] = g;
          if (Math.abs(g) > 0.05f) anyEq = true;
          if (g > 0.25f) posEq = true;
        }
      }
      this.delayMs = Math.max(0, Math.min(5000, delayMs));
      this.anyPositiveEq = posEq;
      this.bypass = this.boostPct == 100
          && !dialogueBoost
          && !nightMode
          && !mono
          && this.delayMs == 0
          && !anyEq;
      this.version = version;
    }
  }

  private static final class Biquad {
    float b0 = 1f, b1 = 0f, b2 = 0f, a1 = 0f, a2 = 0f;
    boolean active = false;
    final float[] z1 = new float[MAX_CHANNELS];
    final float[] z2 = new float[MAX_CHANNELS];

    void resetState() {
      Arrays.fill(z1, 0f);
      Arrays.fill(z2, 0f);
    }

    void setBypass() {
      active = false;
      b0 = 1f;
      b1 = 0f;
      b2 = 0f;
      a1 = 0f;
      a2 = 0f;
      resetState();
    }

    void setHighPass(double sampleRate, double freqHz, double q) {
      if (sampleRate <= 0d || freqHz <= 0d || freqHz >= sampleRate * 0.48d) {
        setBypass();
        return;
      }
      double w0 = 2.0d * Math.PI * freqHz / sampleRate;
      double cosW = Math.cos(w0);
      double alpha = Math.sin(w0) / (2.0d * q);
      double a0 = 1.0d + alpha;
      b0 = (float) (((1.0d + cosW) * 0.5d) / a0);
      b1 = (float) (-(1.0d + cosW) / a0);
      b2 = b0;
      a1 = (float) ((-2.0d * cosW) / a0);
      a2 = (float) ((1.0d - alpha) / a0);
      active = true;
    }

    void setPeaking(double sampleRate, double freqHz, double q, double gainDb) {
      if (Math.abs(gainDb) <= 0.05d || sampleRate <= 0d || freqHz >= sampleRate * 0.49d) {
        setBypass();
        return;
      }
      double a = Math.pow(10.0d, gainDb / 40.0d);
      double w0 = 2.0d * Math.PI * freqHz / sampleRate;
      double cosW = Math.cos(w0);
      double alpha = Math.sin(w0) / (2.0d * q);
      double a0 = 1.0d + alpha / a;
      b0 = (float) ((1.0d + alpha * a) / a0);
      b1 = (float) ((-2.0d * cosW) / a0);
      b2 = (float) ((1.0d - alpha * a) / a0);
      a1 = (float) ((-2.0d * cosW) / a0);
      a2 = (float) ((1.0d - alpha / a) / a0);
      active = true;
    }

    void setLowShelf(double sampleRate, double freqHz, double gainDb) {
      if (Math.abs(gainDb) <= 0.05d || sampleRate <= 0d) {
        setBypass();
        return;
      }
      double a = Math.pow(10.0d, gainDb / 40.0d);
      double w0 = 2.0d * Math.PI * freqHz / sampleRate;
      double cosW = Math.cos(w0);
      double sqrtA2Alpha = 2.0d * Math.sqrt(a) * (Math.sin(w0) / Math.sqrt(2.0d));
      double a0 = (a + 1.0d) + (a - 1.0d) * cosW + sqrtA2Alpha;
      b0 = (float) ((a * ((a + 1.0d) - (a - 1.0d) * cosW + sqrtA2Alpha)) / a0);
      b1 = (float) ((2.0d * a * ((a - 1.0d) - (a + 1.0d) * cosW)) / a0);
      b2 = (float) ((a * ((a + 1.0d) - (a - 1.0d) * cosW - sqrtA2Alpha)) / a0);
      a1 = (float) ((-2.0d * ((a - 1.0d) + (a + 1.0d) * cosW)) / a0);
      a2 = (float) (((a + 1.0d) + (a - 1.0d) * cosW - sqrtA2Alpha) / a0);
      active = true;
    }

    void setHighShelf(double sampleRate, double freqHz, double gainDb) {
      if (Math.abs(gainDb) <= 0.05d || sampleRate <= 0d || freqHz >= sampleRate * 0.49d) {
        setBypass();
        return;
      }
      double a = Math.pow(10.0d, gainDb / 40.0d);
      double w0 = 2.0d * Math.PI * freqHz / sampleRate;
      double cosW = Math.cos(w0);
      double sqrtA2Alpha = 2.0d * Math.sqrt(a) * (Math.sin(w0) / Math.sqrt(2.0d));
      double a0 = (a + 1.0d) - (a - 1.0d) * cosW + sqrtA2Alpha;
      b0 = (float) ((a * ((a + 1.0d) + (a - 1.0d) * cosW + sqrtA2Alpha)) / a0);
      b1 = (float) ((-2.0d * a * ((a - 1.0d) + (a + 1.0d) * cosW)) / a0);
      b2 = (float) ((a * ((a + 1.0d) + (a - 1.0d) * cosW - sqrtA2Alpha)) / a0);
      a1 = (float) ((2.0d * ((a - 1.0d) - (a + 1.0d) * cosW)) / a0);
      a2 = (float) (((a + 1.0d) - (a - 1.0d) * cosW - sqrtA2Alpha) / a0);
      active = true;
    }

    float process(float x, int ch) {
      if (!active) return x;
      float y = b0 * x + z1[ch];
      float nz1 = b1 * x - a1 * y + z2[ch];
      float nz2 = b2 * x - a2 * y;
      z1[ch] = Math.abs(nz1) < 1e-18f ? 0f : nz1;
      z2[ch] = Math.abs(nz2) < 1e-18f ? 0f : nz2;
      return y;
    }
  }

  private volatile Config config = new Config(100, false, false, false, null, 0, 0);
  private volatile boolean formatActive;
  private int configCounter = 1;
  private int appliedVersion = -1;
  private int appliedSampleRate = -1;
  private int appliedChannels = -1;

  private final Biquad[] eqBiquads = new Biquad[EQ_CENTER_HZ.length];
  private final Biquad voiceHp = new Biquad();
  private final Biquad voicePresence = new Biquad();
  private final Biquad voiceClarity = new Biquad();

  private float nightEnv = 0f;
  private float[] scratchSamples = new float[0];
  private float[] delayRing = new float[0];
  private int delayRingLen = 0;
  private int delayWriteIdx = 0;

  ExoPcmDspProcessor() {
    for (int i = 0; i < eqBiquads.length; i++) {
      eqBiquads[i] = new Biquad();
    }
  }

  synchronized void updateConfig(
      int boostPct,
      boolean dialogueBoost,
      boolean nightMode,
      boolean mono,
      float[] eqGains,
      int delayMs) {
    config = new Config(boostPct, dialogueBoost, nightMode, mono, eqGains, delayMs, ++configCounter);
  }

  boolean isFormatActive() {
    return formatActive && isActive();
  }

  Config getConfigSnapshot() {
    return config;
  }

  @Override
  protected AudioFormat onConfigure(AudioFormat inputAudioFormat) throws UnhandledAudioFormatException {
    if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT
        && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT) {
      formatActive = false;
      throw new UnhandledAudioFormatException(inputAudioFormat);
    }
    if (inputAudioFormat.channelCount <= 0 || inputAudioFormat.channelCount > MAX_CHANNELS) {
      formatActive = false;
      throw new UnhandledAudioFormatException(inputAudioFormat);
    }
    formatActive = true;
    appliedVersion = -1;
    return inputAudioFormat;
  }

  /** C1-continuous soft-knee limiter: unity up to 0.85, smooth tanh knee asymptotic to 1.0. */
  static float softLimit(float s) {
    float abs = Math.abs(s);
    if (abs <= LIMITER_THRESHOLD) return s;
    float shaped = (float) (LIMITER_THRESHOLD
        + LIMITER_HEADROOM * Math.tanh((abs - LIMITER_THRESHOLD) / LIMITER_HEADROOM));
    if (shaped > 1.0f) shaped = 1.0f;
    return s < 0f ? -shaped : shaped;
  }

  private void resetFilterStates() {
    for (Biquad b : eqBiquads) b.resetState();
    voiceHp.resetState();
    voicePresence.resetState();
    voiceClarity.resetState();
    nightEnv = 0f;
  }

  private void ensureFiltersUpdated(Config cfg, int sampleRate, int channels) {
    int wantDelayFrames = cfg.delayMs > 0 && sampleRate > 0 && channels > 0
        ? (int) Math.min(5L * sampleRate, Math.round(((double) cfg.delayMs * sampleRate) / 1000.0d))
        : 0;
    int wantDelaySamples = wantDelayFrames * channels;
    if (appliedVersion == cfg.version && appliedSampleRate == sampleRate
        && appliedChannels == channels && wantDelaySamples == delayRingLen) {
      return;
    }
    appliedVersion = cfg.version;
    appliedSampleRate = sampleRate;
    appliedChannels = channels;
    if (cfg.bypass) {
      for (Biquad b : eqBiquads) b.setBypass();
      voiceHp.setBypass();
      voicePresence.setBypass();
      voiceClarity.setBypass();
      nightEnv = 0f;
    } else {
      for (int i = 0; i < EQ_CENTER_HZ.length; i++) {
        double g = cfg.eqGains[i];
        if (i == 0) eqBiquads[i].setLowShelf(sampleRate, EQ_CENTER_HZ[i], g);
        else if (i == EQ_CENTER_HZ.length - 1) eqBiquads[i].setHighShelf(sampleRate, EQ_CENTER_HZ[i], g);
        else eqBiquads[i].setPeaking(sampleRate, EQ_CENTER_HZ[i], 1.1d, g);
      }
      if (cfg.dialogueBoost) {
        voiceHp.setHighPass(sampleRate, 160.0d, 0.707d);
        voicePresence.setPeaking(sampleRate, 1400.0d, 0.85d, 4.5d);
        voiceClarity.setPeaking(sampleRate, 3000.0d, 1.1d, 5.5d);
      } else {
        voiceHp.setBypass();
        voicePresence.setBypass();
        voiceClarity.setBypass();
      }
      if (!cfg.nightMode) {
        nightEnv = 0f;
      }
    }
    if (wantDelaySamples == 0) {
      delayRingLen = 0;
      delayWriteIdx = 0;
      delayRing = new float[0];
    } else if (wantDelaySamples != delayRingLen) {
      delayRing = new float[wantDelaySamples];
      delayRingLen = wantDelaySamples;
      delayWriteIdx = 0;
    }
  }

  /**
   * Pure-Java DSP processing kernel (shared between Media3 queueInput and JVM unit tests).
   * Modifies {@code samples} in place for {@code frameCount * channels} interleaved values.
   */
  void processFloatFrames(float[] samples, int frameCount, int channels, int sampleRate) {
    if (frameCount <= 0 || channels <= 0 || channels > MAX_CHANNELS || sampleRate <= 0) return;
    Config cfg = config;
    ensureFiltersUpdated(cfg, sampleRate, channels);
    if (cfg.bypass && delayRingLen == 0) return;

    boolean anyEq = false;
    for (Biquad b : eqBiquads) {
      if (b.active) { anyEq = true; break; }
    }
    boolean doVoice = cfg.dialogueBoost;
    float gain = cfg.boostPct / 100f;
    boolean doNight = cfg.nightMode;
    boolean doLimiter = cfg.boostPct > 100 || cfg.nightMode || cfg.dialogueBoost || cfg.anyPositiveEq;
    int ringLen = delayRingLen;
    float[] ring = delayRing;

    if (!doNight) {
      for (int f = 0; f < frameCount; f++) {
        int base = f * channels;
        filterAndDownmixFrame(samples, base, channels, anyEq, doVoice, cfg.mono);
        applyGainLimitDelayFrame(samples, base, channels, gain, doLimiter, ring, ringLen);
      }
      return;
    }

    float nightAttack32 = (float) Math.exp(-(double) NIGHT_BLOCK_FRAMES / (0.004d * sampleRate));
    float nightRelease32 = (float) Math.exp(-(double) NIGHT_BLOCK_FRAMES / (0.180d * sampleRate));

    for (int blkStart = 0; blkStart < frameCount; blkStart += NIGHT_BLOCK_FRAMES) {
      int blkEnd = Math.min(frameCount, blkStart + NIGHT_BLOCK_FRAMES);
      int blkFrames = blkEnd - blkStart;
      float blockPeak = 0f;
      for (int f = blkStart; f < blkEnd; f++) {
        int base = f * channels;
        float fp = filterAndDownmixFrame(samples, base, channels, anyEq, doVoice, cfg.mono);
        if (fp > blockPeak) blockPeak = fp;
      }

      float atk = blkFrames == NIGHT_BLOCK_FRAMES
          ? nightAttack32
          : (float) Math.exp(-(double) blkFrames / (0.004d * sampleRate));
      float rel = blkFrames == NIGHT_BLOCK_FRAMES
          ? nightRelease32
          : (float) Math.exp(-(double) blkFrames / (0.180d * sampleRate));
      float coeff = blockPeak > nightEnv ? atk : rel;
      nightEnv = coeff * nightEnv + (1f - coeff) * blockPeak;
      // Threshold -26 dB (~0.0501), ratio 6:1, makeup 1.32x computed at 32-frame block rate
      float nightScale = 1.32f;
      if (nightEnv > 0.0501f) {
        float dbOver = (float) (20.0d * Math.log10(nightEnv / 0.0501d));
        float dbReduced = dbOver * (5.0f / 6.0f);
        nightScale *= (float) Math.pow(10.0d, -dbReduced / 20.0d);
      }
      float compGain = gain * nightScale;

      for (int f = blkStart; f < blkEnd; f++) {
        int base = f * channels;
        applyGainLimitDelayFrame(samples, base, channels, compGain, doLimiter, ring, ringLen);
      }
    }
  }

  private float filterAndDownmixFrame(
      float[] samples, int base, int channels, boolean anyEq, boolean doVoice, boolean mono) {
    float framePeak = 0f;
    for (int ch = 0; ch < channels; ch++) {
      float s = samples[base + ch];
      if (anyEq) {
        for (Biquad b : eqBiquads) {
          if (b.active) s = b.process(s, ch);
        }
      }
      if (doVoice) {
        s = voiceHp.process(s, ch);
        s = voicePresence.process(s, ch);
        s = voiceClarity.process(s, ch);
      }
      samples[base + ch] = s;
      float absS = Math.abs(s);
      if (absS > framePeak) framePeak = absS;
    }
    if (mono && channels > 1) {
      float sum = 0f;
      for (int ch = 0; ch < channels; ch++) sum += samples[base + ch];
      float avg = sum / channels;
      for (int ch = 0; ch < channels; ch++) samples[base + ch] = avg;
      framePeak = Math.abs(avg);
    }
    return framePeak;
  }

  private void applyGainLimitDelayFrame(
      float[] samples, int base, int channels, float compGain, boolean doLimiter, float[] ring, int ringLen) {
    for (int ch = 0; ch < channels; ch++) {
      float s = samples[base + ch] * compGain;
      if (doLimiter) {
        s = softLimit(s);
      } else if (s > 1f) {
        s = 1f;
      } else if (s < -1f) {
        s = -1f;
      }
      if (ringLen > 0) {
        float delayed = ring[delayWriteIdx];
        ring[delayWriteIdx] = s;
        delayWriteIdx++;
        if (delayWriteIdx >= ringLen) delayWriteIdx = 0;
        s = delayed;
      }
      samples[base + ch] = s;
    }
  }

  @Override
  public void queueInput(ByteBuffer inputBuffer) {
    int remaining = inputBuffer.remaining();
    if (remaining <= 0) return;

    Config cfg = config;
    int channels = inputAudioFormat.channelCount;
    int sampleRate = inputAudioFormat.sampleRate;
    int encoding = inputAudioFormat.encoding;
    int bytesPerSample = encoding == C.ENCODING_PCM_FLOAT ? 4 : 2;
    int totalSamples = remaining / bytesPerSample;
    int frameCount = channels > 0 ? (totalSamples / channels) : 0;
    if (frameCount <= 0) return;
    int usedBytes = frameCount * channels * bytesPerSample;

    if (cfg.bypass) {
      if (delayRingLen > 0) {
        delayRingLen = 0;
        delayWriteIdx = 0;
        delayRing = new float[0];
      }
      if (appliedVersion != cfg.version) {
        resetFilterStates();
        appliedVersion = cfg.version;
      }
      ByteBuffer out = replaceOutputBuffer(usedBytes);
      int prevLimit = inputBuffer.limit();
      inputBuffer.limit(inputBuffer.position() + usedBytes);
      out.put(inputBuffer);
      inputBuffer.limit(prevLimit);
      out.flip();
      return;
    }

    int needed = frameCount * channels;
    if (scratchSamples.length < needed) {
      scratchSamples = new float[needed];
    }
    ByteOrder origOrder = inputBuffer.order();
    inputBuffer.order(ByteOrder.LITTLE_ENDIAN);
    if (encoding == C.ENCODING_PCM_FLOAT) {
      for (int i = 0; i < needed; i++) {
        scratchSamples[i] = inputBuffer.getFloat();
      }
    } else {
      for (int i = 0; i < needed; i++) {
        scratchSamples[i] = inputBuffer.getShort() / 32768.0f;
      }
    }
    inputBuffer.order(origOrder);

    processFloatFrames(scratchSamples, frameCount, channels, sampleRate);

    ByteBuffer out = replaceOutputBuffer(usedBytes);
    out.order(ByteOrder.LITTLE_ENDIAN);
    if (encoding == C.ENCODING_PCM_FLOAT) {
      for (int i = 0; i < needed; i++) {
        out.putFloat(scratchSamples[i]);
      }
    } else {
      for (int i = 0; i < needed; i++) {
        float clamped = Math.max(-1f, Math.min(1f, scratchSamples[i]));
        out.putShort((short) Math.round(clamped * 32767.0f));
      }
    }
    out.flip();
  }

  @Override
  protected void onFlush() {
    resetFilterStates();
    if (delayRing.length > 0) Arrays.fill(delayRing, 0f);
    delayWriteIdx = 0;
  }

  @Override
  protected void onReset() {
    formatActive = false;
    onFlush();
    delayRing = new float[0];
    delayRingLen = 0;
    scratchSamples = new float[0];
  }
}
