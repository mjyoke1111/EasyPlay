package app.easyplay.mobile;

import static org.junit.Assert.*;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import org.junit.Test;

@UnstableApi
public class ExoPcmDspProcessorTest {

  @Test
  public void compressedAudioThrowsUnhandledFormatSoPassthroughStaysIntact() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    AudioProcessor.AudioFormat ac3 = new AudioProcessor.AudioFormat(48000, 6, C.ENCODING_AC3);
    try {
      proc.configure(ac3);
      fail("Expected UnhandledAudioFormatException for compressed AC3");
    } catch (AudioProcessor.UnhandledAudioFormatException expected) {
      assertFalse(proc.isFormatActive());
    }
  }

  @Test
  public void bypassModePassesPcm16BitExactWithoutModification() throws Exception {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    proc.configure(new AudioProcessor.AudioFormat(48000, 2, C.ENCODING_PCM_16BIT));
    proc.flush();
    assertTrue(proc.isFormatActive());

    short[] inSamples = {1000, -2000, 12345, -23456};
    ByteBuffer inBuf = ByteBuffer.allocateDirect(inSamples.length * 2).order(ByteOrder.LITTLE_ENDIAN);
    for (short s : inSamples) inBuf.putShort(s);
    inBuf.flip();

    proc.queueInput(inBuf);
    ByteBuffer outBuf = proc.getOutput();
    outBuf.order(ByteOrder.LITTLE_ENDIAN);
    assertEquals(inSamples.length * 2, outBuf.remaining());
    for (short expected : inSamples) {
      assertEquals(expected, outBuf.getShort());
    }
  }

  @Test
  public void boost400PercentAmplifiesQuietAudioAndSoftClipsLoudPeaksWithinBounds() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    proc.updateConfig(400, false, false, false, null, 0);

    // Quiet signal (0.1 -> 0.4)
    float[] quiet = {0.1f, -0.1f};
    proc.processFloatFrames(quiet, 1, 2, 48000);
    assertEquals(0.4f, quiet[0], 0.001f);
    assertEquals(-0.4f, quiet[1], 0.001f);

    // Hot signal (0.7 * 4 = 2.8 -> soft-clipped via tanh < 1.0, never overflows)
    float[] hot = {0.7f, -0.7f};
    proc.processFloatFrames(hot, 1, 2, 48000);
    assertTrue(hot[0] > 0.9f && hot[0] <= 1.0f);
    assertTrue(hot[1] < -0.9f && hot[1] >= -1.0f);
  }

  @Test
  public void monoDownmixAveragesStereoChannelsEvenly() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    proc.updateConfig(100, false, false, true, null, 0);
    float[] stereo = {0.6f, -0.2f, 0.4f, 0.0f};
    proc.processFloatFrames(stereo, 2, 2, 48000);
    assertEquals(0.2f, stereo[0], 0.001f);
    assertEquals(0.2f, stereo[1], 0.001f);
    assertEquals(0.2f, stereo[2], 0.001f);
    assertEquals(0.2f, stereo[3], 0.001f);
  }

  @Test
  public void delayRingBufferOffsetsAudioByExactSampleCount() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    // 1000 Hz sample rate, 1 channel, 50 ms delay => 50 samples delay
    proc.updateConfig(100, false, false, false, null, 50);
    float[] buf = new float[80];
    buf[0] = 0.5f;
    proc.processFloatFrames(buf, 80, 1, 1000);
    assertEquals(0.0f, buf[0], 0.0001f);
    assertEquals(0.0f, buf[49], 0.0001f);
    assertEquals(0.5f, buf[50], 0.0001f);
    assertEquals(0.0f, buf[51], 0.0001f);
  }

  @Test
  public void fiveBandEqBoostsTargetBassFrequencyWithoutDistortingZero() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    proc.updateConfig(100, false, false, false, new float[] {9.0f, 0f, 0f, 0f, 0f}, 0);
    int sr = 48000;
    int n = 4096;
    float[] sine60 = new float[n];
    double rmsIn = 0.0;
    for (int i = 0; i < n; i++) {
      float v = 0.1f * (float) Math.sin(2.0d * Math.PI * 60.0d * i / sr);
      sine60[i] = v;
      if (i > n / 2) rmsIn += v * v;
    }
    proc.processFloatFrames(sine60, n, 1, sr);
    double rmsOut = 0.0;
    for (int i = n / 2 + 1; i < n; i++) {
      rmsOut += sine60[i] * sine60[i];
    }
    assertTrue("Expected 60 Hz lowshelf boost to increase RMS", rmsOut > rmsIn * 1.5d);
  }

  @Test
  public void stereoDelayRingPreservesFrameAlignmentAndChannels() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    int sr = 44100;
    int delayMs = 17;
    int wantFrames = Math.round(sr * (delayMs / 1000.0f));
    proc.updateConfig(100, false, false, false, null, delayMs);

    int totalFrames = wantFrames + 8;
    float[] stereo = new float[totalFrames * 2];
    stereo[0] = 0.5f;   // L channel impulse at frame 0
    stereo[1] = -0.25f; // R channel impulse at frame 0
    proc.processFloatFrames(stereo, totalFrames, 2, sr);

    for (int f = 0; f < wantFrames; f++) {
      assertEquals(0.0f, stereo[f * 2], 0.0001f);
      assertEquals(0.0f, stereo[f * 2 + 1], 0.0001f);
    }
    assertEquals("Left channel must stay on L slot", 0.5f, stereo[wantFrames * 2], 0.0001f);
    assertEquals("Right channel must stay on R slot", -0.25f, stereo[wantFrames * 2 + 1], 0.0001f);
  }

  @Test
  public void softLimiterTransitionIsSmoothAtThresholdAndNightModeProcesses32FrameBlocks() {
    ExoPcmDspProcessor proc = new ExoPcmDspProcessor();
    proc.updateConfig(200, false, false, false, null, 0);

    // At 200% gain: input 0.425 -> pre-limit 0.85 (threshold), 0.426 -> 0.852 (just into soft-knee)
    float[] pair = {0.425f, 0.426f, -0.425f, -0.426f};
    proc.processFloatFrames(pair, 2, 2, 48000);
    assertEquals(0.85f, pair[0], 0.0002f);
    assertTrue("C1 continuity around threshold 0.85", pair[1] > pair[0] && pair[1] - pair[0] < 0.005f);
    assertEquals(-0.85f, pair[2], 0.0002f);
    assertTrue(pair[3] < pair[2] && pair[2] - pair[3] < 0.005f);

    // Night mode + dialogue boost across multiple 32-frame blocks + bypass state reset
    proc.updateConfig(100, true, true, false, new float[] {6f, 0f, 0f, 0f, 0f}, 0);
    float[] block = new float[96 * 2];
    for (int i = 0; i < block.length; i++) block[i] = 0.02f;
    proc.processFloatFrames(block, 96, 2, 48000);
    for (float s : block) {
      assertFalse(Float.isNaN(s) || Float.isInfinite(s));
      assertTrue(Math.abs(s) <= 1.0f);
    }

    // Bypass resets filter states and passes zeros cleanly
    proc.updateConfig(100, false, false, false, null, 0);
    float[] zeros = new float[32 * 2];
    proc.processFloatFrames(zeros, 32, 2, 48000);
    for (float z : zeros) assertEquals(0.0f, z, 1e-6f);
  }
}
