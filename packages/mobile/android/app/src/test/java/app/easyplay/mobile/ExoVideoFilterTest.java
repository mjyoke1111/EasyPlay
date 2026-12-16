package app.easyplay.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class ExoVideoFilterTest {

  @Test
  public void identityDetectionAndIdentityMatrixWorkCleanly() {
    ExoVideoFilter.Params def = ExoVideoFilter.fromJson(null);
    assertTrue(def.isIdentity());
    assertTrue(ExoVideoFilter.fromJson("bad json").isIdentity());
    assertArrayEquals(ExoVideoFilter.identityMatrix(), ExoVideoFilter.buildColorMatrix(def), 0.0001f);
  }

  @Test
  public void fromJsonClampsAllFieldsSafely() {
    ExoVideoFilter.Params p = ExoVideoFilter.fromJson(
        "{\"brightness\":999,\"contrast\":5,\"saturation\":250,\"gamma\":10,\"warmth\":99,\"hue\":-999,\"sharpen\":150}");
    assertEquals(200, p.brightness);
    assertEquals(20, p.contrast);
    assertEquals(200, p.saturation);
    assertEquals(50, p.gamma);
    assertEquals(40, p.warmth);
    assertEquals(-180, p.hue);
    assertEquals(100, p.sharpen);
    assertFalse(p.isIdentity());
  }

  @Test
  public void brightnessAndContrastProduceExpectedMatrixScaleAndPivot() {
    ExoVideoFilter.Params bright = new ExoVideoFilter.Params(150, 100, 100, 100, 0, 0, 0);
    float[] mb = ExoVideoFilter.buildColorMatrix(bright);
    assertEquals(1.5f, mb[0], 0.0001f);
    assertEquals(1.5f, mb[6], 0.0001f);
    assertEquals(1.5f, mb[12], 0.0001f);
    assertEquals(0.0f, mb[4], 0.0001f);

    ExoVideoFilter.Params con = new ExoVideoFilter.Params(100, 120, 100, 100, 0, 0, 0);
    float[] mc = ExoVideoFilter.buildColorMatrix(con);
    assertEquals(1.2f, mc[0], 0.0001f);
    assertEquals(127.5f * -0.2f, mc[4], 0.01f);
  }

  @Test
  public void zeroSaturationCollapsesToRec709GrayscaleAndHuePreservesGray() {
    ExoVideoFilter.Params bw = new ExoVideoFilter.Params(100, 100, 0, 100, 0, 90, 0);
    float[] m = ExoVideoFilter.buildColorMatrix(bw);
    // Any color transforms to uniform R==G==B luma and row sum = 1
    assertEquals(m[0] + m[1] + m[2], 1.0f, 0.001f);
    float rOut = m[0] * 200f + m[1] * 80f + m[2] * 40f;
    float gOut = m[5] * 200f + m[6] * 80f + m[7] * 40f;
    float bOut = m[10] * 200f + m[11] * 80f + m[12] * 40f;
    assertEquals(rOut, gOut, 0.01f);
    assertEquals(gOut, bOut, 0.01f);
  }

  @Test
  public void warmthShiftsRedAndBlueChannelsInOppositeDirections() {
    ExoVideoFilter.Params warm = new ExoVideoFilter.Params(100, 100, 100, 100, 30, 0, 0);
    float[] mw = ExoVideoFilter.buildColorMatrix(warm);
    assertTrue(mw[0] > mw[12]);

    ExoVideoFilter.Params cool = new ExoVideoFilter.Params(100, 100, 100, 100, -30, 0, 0);
    float[] mc = ExoVideoFilter.buildColorMatrix(cool);
    assertTrue(mc[12] > mc[0]);
  }
}
