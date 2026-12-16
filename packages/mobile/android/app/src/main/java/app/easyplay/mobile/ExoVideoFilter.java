package app.easyplay.mobile;

import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.RenderEffect;
import android.os.Build;
import android.view.TextureView;
import org.json.JSONObject;

/**
 * Hardware-composited GPU picture filter for ExoPlayer's TextureView.
 * Uses RenderEffect (API 31+, isolated inner class to prevent VerifyError on API 22-30)
 * and hardware layer ColorMatrixColorFilter on API 22-30, with 0% overhead when identity.
 */
final class ExoVideoFilter {

  static final class Params {
    static final Params IDENTITY = new Params(100, 100, 100, 100, 0, 0, 0);

    final int brightness; // 20..200 (100 default)
    final int contrast;   // 20..200 (100 default)
    final int saturation; // 0..200 (100 default)
    final int gamma;      // 50..200 (100 default)
    final int warmth;     // -40..40 (0 default)
    final int hue;        // -180..180 (0 default)
    final int sharpen;    // 0..100 (0 default, reserved)

    Params(int brightness, int contrast, int saturation, int gamma, int warmth, int hue, int sharpen) {
      this.brightness = clampInt(brightness, 20, 200);
      this.contrast = clampInt(contrast, 20, 200);
      this.saturation = clampInt(saturation, 0, 200);
      this.gamma = clampInt(gamma, 50, 200);
      this.warmth = clampInt(warmth, -40, 40);
      this.hue = clampInt(hue, -180, 180);
      this.sharpen = clampInt(sharpen, 0, 100);
    }

    boolean isIdentity() {
      return brightness == 100
          && contrast == 100
          && saturation == 100
          && gamma == 100
          && warmth == 0
          && hue == 0;
    }
  }

  private ExoVideoFilter() {}

  static int clampInt(int v, int lo, int hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  static Params fromJson(String json) {
    if (json == null) return Params.IDENTITY;
    String trimmed = json.trim();
    if (trimmed.isEmpty() || !trimmed.startsWith("{")) return Params.IDENTITY;
    try {
      JSONObject obj = new JSONObject(trimmed);
      int b = optIntFinite(obj, "brightness", 100);
      int c = optIntFinite(obj, "contrast", 100);
      int s = optIntFinite(obj, "saturation", 100);
      int g = optIntFinite(obj, "gamma", 100);
      int w = optIntFinite(obj, "warmth", 0);
      int h = optIntFinite(obj, "hue", 0);
      int sh = optIntFinite(obj, "sharpen", 0);
      return new Params(b, c, s, g, w, h, sh);
    } catch (Exception ignored) {
      return Params.IDENTITY;
    }
  }

  private static int optIntFinite(JSONObject obj, String key, int fallback) {
    if (!obj.has(key) || obj.isNull(key)) return fallback;
    double val = obj.optDouble(key, Double.NaN);
    return Double.isFinite(val) ? (int) Math.round(val) : fallback;
  }

  static float[] identityMatrix() {
    return new float[] {
        1f, 0f, 0f, 0f, 0f,
        0f, 1f, 0f, 0f, 0f,
        0f, 0f, 1f, 0f, 0f,
        0f, 0f, 0f, 1f, 0f
    };
  }

  /** Multiplies two 4x5 ColorMatrix arrays: out = a * b. */
  static float[] multiplyMatrices(float[] a, float[] b) {
    float[] out = new float[20];
    for (int row = 0; row < 4; row++) {
      int r = row * 5;
      for (int col = 0; col < 4; col++) {
        out[r + col] = a[r] * b[col]
            + a[r + 1] * b[5 + col]
            + a[r + 2] * b[10 + col]
            + a[r + 3] * b[15 + col];
      }
      out[r + 4] = a[r] * b[4]
          + a[r + 1] * b[9]
          + a[r + 2] * b[14]
          + a[r + 3] * b[19]
          + a[r + 4];
    }
    return out;
  }

  static float[] buildColorMatrix(Params p) {
    if (p == null || p.isIdentity()) return identityMatrix();
    float[] m = identityMatrix();

    if (p.saturation != 100) {
      float s = p.saturation / 100f;
      float inv = 1f - s;
      float rW = 0.2126f * inv;
      float gW = 0.7152f * inv;
      float bW = 0.0722f * inv;
      m = multiplyMatrices(new float[] {
          rW + s, gW,     bW,     0f, 0f,
          rW,     gW + s, bW,     0f, 0f,
          rW,     gW,     bW + s, 0f, 0f,
          0f,     0f,     0f,     1f, 0f
      }, m);
    }

    float effHue = p.hue + (p.warmth < 0 ? (p.warmth * 0.45f) : 0f);
    if (Math.abs(effHue) > 0.01f) {
      double rad = Math.toRadians(effHue);
      float cos = (float) Math.cos(rad);
      float sin = (float) Math.sin(rad);
      m = multiplyMatrices(new float[] {
          0.213f + cos * 0.787f - sin * 0.213f,
          0.715f - cos * 0.715f - sin * 0.715f,
          0.072f - cos * 0.072f + sin * 0.928f,
          0f, 0f,
          0.213f - cos * 0.213f + sin * 0.143f,
          0.715f + cos * 0.285f + sin * 0.140f,
          0.072f - cos * 0.072f - sin * 0.283f,
          0f, 0f,
          0.213f - cos * 0.213f - sin * 0.787f,
          0.715f - cos * 0.715f + sin * 0.715f,
          0.072f + cos * 0.928f + sin * 0.072f,
          0f, 0f,
          0f, 0f, 0f, 1f, 0f
      }, m);
    }

    if (p.warmth != 0) {
      float w = p.warmth;
      float rScale = w > 0 ? (1f + 0.004f * w) : (1f + 0.003f * w);
      float gScale = w > 0 ? (1f + 0.001f * w) : 1f;
      float bScale = w > 0 ? Math.max(0.55f, 1f - 0.006f * w) : (1f - 0.004f * w);
      m = multiplyMatrices(new float[] {
          rScale, 0f,     0f,     0f, 0f,
          0f,     gScale, 0f,     0f, 0f,
          0f,     0f,     bScale, 0f, 0f,
          0f,     0f,     0f,     1f, 0f
      }, m);
    }

    if (p.gamma != 100) {
      float dg = (p.gamma - 100f) / 100f;
      float scale = clampFloat(1f - dg * 0.08f, 0.75f, 1.35f);
      float offset = clampFloat(dg * 18f, -24f, 24f);
      m = multiplyMatrices(new float[] {
          scale, 0f,    0f,    0f, offset,
          0f,    scale, 0f,    0f, offset,
          0f,    0f,    scale, 0f, offset,
          0f,    0f,    0f,    1f, 0f
      }, m);
    }

    if (p.contrast != 100) {
      float c = p.contrast / 100f;
      float t = 127.5f * (1f - c);
      m = multiplyMatrices(new float[] {
          c,  0f, 0f, 0f, t,
          0f, c,  0f, 0f, t,
          0f, 0f, c,  0f, t,
          0f, 0f, 0f, 1f, 0f
      }, m);
    }

    if (p.brightness != 100) {
      float b = p.brightness / 100f;
      m = multiplyMatrices(new float[] {
          b,  0f, 0f, 0f, 0f,
          0f, b,  0f, 0f, 0f,
          0f, 0f, b,  0f, 0f,
          0f, 0f, 0f, 1f, 0f
      }, m);
    }

    return m;
  }

  private static float clampFloat(float v, float lo, float hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  static void applyTo(TextureView view, Params p) {
    if (view == null) return;
    if (p == null || p.isIdentity()) {
      if (Build.VERSION.SDK_INT >= 31) {
        VideoFilterApi31.clear(view);
      }
      try { view.setLayerPaint(null); } catch (Throwable ignored) {}
      view.invalidate();
      return;
    }
    ColorMatrixColorFilter filter = new ColorMatrixColorFilter(buildColorMatrix(p));
    if (Build.VERSION.SDK_INT >= 31) {
      try { view.setLayerPaint(null); } catch (Throwable ignored) {}
      VideoFilterApi31.apply(view, filter);
    } else {
      Paint paint = new Paint();
      paint.setColorFilter(filter);
      try { view.setLayerPaint(paint); } catch (Throwable ignored) {}
    }
    view.invalidate();
  }

  private static final class VideoFilterApi31 {
    private VideoFilterApi31() {}

    static void apply(TextureView view, ColorMatrixColorFilter filter) {
      if (Build.VERSION.SDK_INT < 31) return;
      try {
        view.setRenderEffect(RenderEffect.createColorFilterEffect(filter));
      } catch (Throwable ignored) {}
    }

    static void clear(TextureView view) {
      if (Build.VERSION.SDK_INT < 31) return;
      try {
        view.setRenderEffect(null);
      } catch (Throwable ignored) {}
    }
  }
}
