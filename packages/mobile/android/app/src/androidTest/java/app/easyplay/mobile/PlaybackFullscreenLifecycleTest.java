package app.easyplay.mobile;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.os.SystemClock;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.FrameLayout;
import androidx.lifecycle.Lifecycle;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.test.core.app.ActivityScenario;
import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.AfterClass;
import org.junit.BeforeClass;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Real-OS Android Instrumentation tests running inside MainActivity on an Android emulator.
 * Covers real ExoPlayer MP4/HLS playback, >5s foreground-service watchdog soak, rapid
 * landscape/fullscreen transitions without Activity recreation, WebChrome CustomView
 * reparenting, WebView JS bridge calls, and Activity pause/resume lifecycle stability.
 */
@UnstableApi
@RunWith(AndroidJUnit4.class)
public class PlaybackFullscreenLifecycleTest {

  private interface Condition {
    boolean test() throws Exception;
  }

  private static LoopbackMediaServer mediaServer;

  @BeforeClass
  public static void startMediaServer() throws Exception {
    Context testCtx = InstrumentationRegistry.getInstrumentation().getContext();
    mediaServer = new LoopbackMediaServer(testCtx);
    mediaServer.start();
    assertNotNull("sample.mp4 asset missing from androidTest APK", mediaServer.readAssetBytes("test_media/sample.mp4"));
    assertNotNull("index.m3u8 asset missing from androidTest APK", mediaServer.readAssetBytes("test_media/index.m3u8"));
  }

  @AfterClass
  public static void stopMediaServer() {
    if (mediaServer != null) {
      mediaServer.close();
      mediaServer = null;
    }
  }

  @Test
  public void playbackAndForegroundServiceSoakOverWatchdogWindow() throws Exception {
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      AtomicReference<NativeExoPlayer> exoRef = new AtomicReference<>();
      waitUntil(10_000, () -> {
        scenario.onActivity(a -> exoRef.set(a.getExoPlayerForTest()));
        return exoRef.get() != null;
      });

      final String mp4Url = mediaServer.urlFor("sample.mp4");
      final boolean[] loaded = { false };
      scenario.onActivity(a -> loaded[0] = a.getExoPlayerForTest().load(mp4Url, "{}", 0.0, false, "mp4"));
      assertTrue("NativeExoPlayer.load must accept loopback test MP4", loaded[0]);

      waitUntil(15_000, () -> {
        final boolean[] ready = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          int st = ep.getPlaybackStateForTest();
          ready[0] = ep.isActive() && (ep.isPlaying() || st == Player.STATE_READY || st == Player.STATE_ENDED);
        });
        return ready[0];
      });

      // Exceed Android's 5,000ms ForegroundServiceDidNotStartInTimeException watchdog window
      SystemClock.sleep(6_500);

      scenario.onActivity(a -> {
        assertFalse("MainActivity must stay alive through 6.5s playback soak", a.isFinishing());
        assertFalse("MainActivity must not be destroyed during soak", a.isDestroyed());
        NativeExoPlayer ep = a.getExoPlayerForTest();
        assertNotNull(ep);
        assertTrue("NativeExoPlayer must stay active through 6.5s soak", ep.isActive());
        ep.stop();
      });
      SystemClock.sleep(400);
    }
  }

  @Test
  public void rapidPlayPauseAndForegroundServiceSyncStressDoesNotCrash() throws Exception {
    Context appCtx = ApplicationProvider.getApplicationContext();
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      final String hlsUrl = mediaServer.urlFor("index.m3u8");
      waitUntil(10_000, () -> {
        final boolean[] ok = { false };
        scenario.onActivity(a -> ok[0] = a.getExoPlayerForTest() != null);
        return ok[0];
      });

      scenario.onActivity(a -> assertTrue(a.getExoPlayerForTest().load(hlsUrl, "{}", 0.0, false, "hls")));
      waitUntil(15_000, () -> {
        final boolean[] ready = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          int st = ep.getPlaybackStateForTest();
          ready[0] = ep.isActive() && (st == Player.STATE_READY || st == Player.STATE_ENDED || ep.isPlaying());
        });
        return ready[0];
      });

      // Stress rapid play/pause cycles (exercising 300ms FGS stop debounce)
      for (int i = 0; i < 10; i++) {
        final boolean doPlay = (i % 2) == 1;
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          if (ep != null) {
            if (doPlay) ep.play();
            else ep.pause();
          }
        });
        SystemClock.sleep(80);
      }

      // Direct pending-FGS start-then-immediate-stop stress (exact Android 12+ watchdog race)
      EasyPlayForegroundService.sync(appCtx, true, false, false);
      EasyPlayForegroundService.sync(appCtx, false, false, false);
      SystemClock.sleep(5_600);

      scenario.onActivity(a -> {
        assertFalse(a.isFinishing());
        assertFalse(a.isDestroyed());
        NativeExoPlayer ep = a.getExoPlayerForTest();
        if (ep != null) ep.stop();
      });
    }
  }

  @Test
  public void fullscreenLandscapeTransitionAndRapidToggleKeepSameActivityInstance() throws Exception {
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      AtomicReference<MainActivity> initialRef = new AtomicReference<>();
      waitUntil(10_000, () -> {
        scenario.onActivity(a -> {
          if (a.getExoPlayerForTest() != null && a.getCurrentWebViewForTest() != null) {
            initialRef.compareAndSet(null, a);
          }
        });
        return initialRef.get() != null;
      });

      final String mp4Url = mediaServer.urlFor("sample.mp4");
      scenario.onActivity(a -> assertTrue(a.getExoPlayerForTest().load(mp4Url, "{}", 0.0, false, "mp4")));
      AtomicReference<String> waitDiag = new AtomicReference<>("unpolled");
      waitUntil(20_000, () -> {
        final boolean[] active = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          int st = ep != null ? ep.getPlaybackStateForTest() : Player.STATE_IDLE;
          boolean sameActivity = initialRef.get() == a;
          boolean epActive = ep != null && ep.isActive();
          boolean hasTv = ep != null && ep.getTextureViewForTest() != null;
          boolean playing = ep != null && ep.isPlaying();
          waitDiag.set("sameActivity=" + sameActivity + " active=" + epActive + " hasTv=" + hasTv + " playing=" + playing + " state=" + st);
          active[0] = epActive && hasTv && (playing || st == Player.STATE_READY || st == Player.STATE_ENDED);
        });
        return active[0];
      }, waitDiag);

      // Enter landscape fullscreen
      scenario.onActivity(a -> {
        a.invokeSetImmersiveForTest(true);
        a.invokeSetOrientationForTest("landscape");
      });

      waitUntil(4_000, () -> {
        final boolean[] landscapeReady = { false };
        scenario.onActivity(a -> {
          boolean reqOk = a.getRequestedOrientation() == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
          boolean cfgOk = a.getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
          landscapeReady[0] = reqOk || cfgOk;
        });
        return landscapeReady[0];
      });

      // Rapid 5x fullscreen + orientation toggling must NOT recreate MainActivity or break TextureView cutout
      for (int i = 0; i < 5; i++) {
        final boolean enter = (i % 2) == 0;
        scenario.onActivity(a -> {
          a.invokeSetImmersiveForTest(enter);
          a.invokeSetOrientationForTest(enter ? "landscape" : "auto");
        });
        SystemClock.sleep(180);
      }

      scenario.onActivity(a -> {
        assertSame("Fullscreen orientation change must NOT recreate MainActivity", initialRef.get(), a);
        NativeExoPlayer ep = a.getExoPlayerForTest();
        assertNotNull(ep);
        assertTrue(ep.isActive());
        TextureView tv = ep.getTextureViewForTest();
        assertNotNull(tv);
        assertEquals(View.VISIBLE, tv.getVisibility());
        assertTrue("TextureView must be attached", tv.isAttachedToWindow());
        View backdrop = ep.getBackdropForTest();
        assertNotNull(backdrop);
        assertEquals(View.VISIBLE, backdrop.getVisibility());
        WebView wv = a.getCurrentWebViewForTest();
        assertNotNull(wv);
        assertTrue(wv.isAttachedToWindow());

        a.invokeSetOrientationForTest("auto");
        a.invokeSetImmersiveForTest(false);
        ep.stop();
      });
    }
  }

  @Test
  public void webChromeCustomViewShowHideAndReparentingDoNotCrash() throws Exception {
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      AtomicBoolean hiddenCalled = new AtomicBoolean(false);
      WebChromeClient.CustomViewCallback cb = new WebChromeClient.CustomViewCallback() {
        @Override
        public void onCustomViewHidden() {
          hiddenCalled.set(true);
        }
      };

      scenario.onActivity(a -> {
        View v1 = new View(a);
        a.invokeShowCustomViewForTest(v1, cb);
      });
      waitUntil(3_000, () -> {
        final boolean[] shown = { false };
        scenario.onActivity(a -> {
          View cv = a.getCustomViewForTest();
          shown[0] = cv != null && cv.getParent() != null;
        });
        return shown[0];
      });

      // Pass a View that already has a parent (must detach instead of throwing IllegalStateException)
      scenario.onActivity(a -> {
        FrameLayout oldParent = new FrameLayout(a);
        View v2 = new View(a);
        oldParent.addView(v2);
        a.invokeShowCustomViewForTest(v2, null);
      });
      waitUntil(3_000, () -> {
        final boolean[] replaced = { false };
        scenario.onActivity(a -> replaced[0] = a.getCustomViewForTest() != null && hiddenCalled.get());
        return replaced[0];
      });

      scenario.onActivity(MainActivity::invokeHideCustomViewForTest);
      waitUntil(3_000, () -> {
        final boolean[] cleared = { false };
        scenario.onActivity(a -> cleared[0] = a.getCustomViewForTest() == null);
        return cleared[0];
      });
    }
  }

  @Test
  public void sequentialPlaybackReplacesTextureViewAndClearsShutter() throws Exception {
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      waitUntil(10_000, () -> {
        final boolean[] ready = { false };
        scenario.onActivity(a -> ready[0] = a.getExoPlayerForTest() != null);
        return ready[0];
      });

      final String mp4Url = mediaServer.urlFor("sample.mp4");
      final String hlsUrl = mediaServer.urlFor("index.m3u8");

      // Play Content A (MP4)
      scenario.onActivity(a -> assertTrue(a.getExoPlayerForTest().load(mp4Url, "{}", 0.0, false, "mp4")));
      AtomicReference<TextureView> tv1Ref = new AtomicReference<>();
      AtomicReference<String> diag1 = new AtomicReference<>("unpolled");
      waitUntil(20_000, () -> {
        final boolean[] ok = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          TextureView tv = ep != null ? ep.getTextureViewForTest() : null;
          View shutter = ep != null ? ep.getShutterViewForTest() : null;
          diag1.set("active=" + (ep != null && ep.isActive())
              + " tv=" + (tv != null)
              + " attached=" + (tv != null && tv.isAttachedToWindow())
              + " ff=" + (ep != null && ep.hasRenderedFirstFrameForTest())
              + " shutterVis=" + (shutter != null ? shutter.getVisibility() : -1));
          if (ep != null && ep.isActive() && tv != null && tv.isAttachedToWindow()
              && ep.hasRenderedFirstFrameForTest() && shutter != null && shutter.getVisibility() == View.GONE) {
            tv1Ref.set(tv);
            ok[0] = true;
          }
        });
        return ok[0];
      }, diag1);

      // Close Content A via stop() -> TextureView must detach, playing must clear, and shutter must return to VISIBLE
      scenario.onActivity(a -> a.getExoPlayerForTest().stop());
      AtomicReference<String> diagStop = new AtomicReference<>("unpolled");
      waitUntil(5_000, () -> {
        final boolean[] cleared = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          View shutter = ep != null ? ep.getShutterViewForTest() : null;
          View backdrop = ep != null ? ep.getBackdropForTest() : null;
          TextureView tv1 = tv1Ref.get();
          diagStop.set("playing=" + (ep != null && ep.isPlaying())
              + " tvNull=" + (ep != null && ep.getTextureViewForTest() == null)
              + " tv1Detached=" + (tv1 == null || !tv1.isAttachedToWindow())
              + " shutterVis=" + (shutter != null ? shutter.getVisibility() : -1)
              + " backdropVis=" + (backdrop != null ? backdrop.getVisibility() : -1));
          cleared[0] = ep != null && !ep.isPlaying() && ep.getTextureViewForTest() == null
              && (tv1 == null || !tv1.isAttachedToWindow())
              && shutter != null && shutter.getVisibility() == View.VISIBLE
              && backdrop != null && backdrop.getVisibility() == View.GONE;
        });
        return cleared[0];
      }, diagStop);

      // Play Content B (HLS) -> must attach a brand-new TextureView instance and lift shutter on first frame
      scenario.onActivity(a -> assertTrue(a.getExoPlayerForTest().load(hlsUrl, "{}", 0.0, false, "hls")));
      AtomicReference<TextureView> tv2Ref = new AtomicReference<>();
      AtomicReference<String> diag2 = new AtomicReference<>("unpolled");
      waitUntil(20_000, () -> {
        final boolean[] ok = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          TextureView tv = ep != null ? ep.getTextureViewForTest() : null;
          View shutter = ep != null ? ep.getShutterViewForTest() : null;
          diag2.set("active=" + (ep != null && ep.isActive())
              + " tv=" + (tv != null)
              + " attached=" + (tv != null && tv.isAttachedToWindow())
              + " ff=" + (ep != null && ep.hasRenderedFirstFrameForTest())
              + " shutterVis=" + (shutter != null ? shutter.getVisibility() : -1));
          if (ep != null && ep.isActive() && tv != null && tv.isAttachedToWindow()
              && ep.hasRenderedFirstFrameForTest() && shutter != null && shutter.getVisibility() == View.GONE) {
            tv2Ref.set(tv);
            ok[0] = true;
          }
        });
        return ok[0];
      }, diag2);
      scenario.onActivity(a -> {
        assertNotSame("Second playback must use a fresh TextureView", tv1Ref.get(), tv2Ref.get());
        assertEquals(View.VISIBLE, tv2Ref.get().getVisibility());
      });

      // Direct reload to Content C (MP4) WITHOUT calling stop() -> must still replace TextureView cleanly
      scenario.onActivity(a -> assertTrue(a.getExoPlayerForTest().load(mp4Url, "{}", 0.0, false, "mp4")));
      AtomicReference<TextureView> tv3Ref = new AtomicReference<>();
      AtomicReference<String> diag3 = new AtomicReference<>("unpolled");
      waitUntil(20_000, () -> {
        final boolean[] ok = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          TextureView tv = ep != null ? ep.getTextureViewForTest() : null;
          View shutter = ep != null ? ep.getShutterViewForTest() : null;
          diag3.set("active=" + (ep != null && ep.isActive())
              + " newTv=" + (tv != null && tv != tv2Ref.get())
              + " attached=" + (tv != null && tv.isAttachedToWindow())
              + " ff=" + (ep != null && ep.hasRenderedFirstFrameForTest())
              + " shutterVis=" + (shutter != null ? shutter.getVisibility() : -1));
          if (ep != null && ep.isActive() && tv != null && tv != tv2Ref.get()
              && tv.isAttachedToWindow() && ep.hasRenderedFirstFrameForTest()
              && shutter != null && shutter.getVisibility() == View.GONE) {
            tv3Ref.set(tv);
            ok[0] = true;
          }
        });
        return ok[0];
      }, diag3);
      scenario.onActivity(a -> {
        assertNotSame("Direct reload must use a fresh TextureView", tv2Ref.get(), tv3Ref.get());
        assertFalse("Previous TextureView must be detached", tv2Ref.get().isAttachedToWindow());
        assertTrue(tv3Ref.get().isAttachedToWindow());
        assertEquals(View.VISIBLE, tv3Ref.get().getVisibility());
        a.getExoPlayerForTest().stop();
      });
      AtomicReference<String> diagFinal = new AtomicReference<>("unpolled");
      waitUntil(5_000, () -> {
        final boolean[] cleared = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          diagFinal.set("playing=" + (ep != null && ep.isPlaying())
              + " tvNull=" + (ep != null && ep.getTextureViewForTest() == null));
          cleared[0] = ep != null && !ep.isPlaying() && ep.getTextureViewForTest() == null;
        });
        return cleared[0];
      }, diagFinal);
    }
  }

  @Test
  public void webViewBridgeFullscreenAndActivityLifecyclePauseResume() throws Exception {
    try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
      waitUntil(12_000, () -> hasNativeBridge(scenario));

      final String hlsUrl = mediaServer.urlFor("index.m3u8").replace("'", "\\'");
      final String jsStart =
          "window.EasyPlayNative.exoLoadWithType('" + hlsUrl + "', '{}', 0, false, 'hls');"
              + "window.EasyPlayNative.setImmersive(true);"
              + "window.EasyPlayNative.setOrientation('landscape');";
      evalJsBlocking(scenario, jsStart);

      waitUntil(8_000, () -> {
        final boolean[] active = { false };
        scenario.onActivity(a -> {
          NativeExoPlayer ep = a.getExoPlayerForTest();
          active[0] = ep != null && ep.isActive();
        });
        return active[0];
      });

      // Background/pause simulation then resume back to RESUMED
      scenario.moveToState(Lifecycle.State.STARTED);
      SystemClock.sleep(800);
      scenario.moveToState(Lifecycle.State.RESUMED);
      SystemClock.sleep(500);

      evalJsBlocking(
          scenario,
          "window.EasyPlayNative.setOrientation('auto');"
              + "window.EasyPlayNative.setImmersive(false);"
              + "window.EasyPlayNative.exoStop();");

      scenario.onActivity(a -> {
        assertFalse(a.isFinishing());
        assertFalse(a.isDestroyed());
      });
    }
  }

  private static boolean hasNativeBridge(ActivityScenario<MainActivity> scenario) {
    String res = evalJsBlocking(scenario, "typeof window.EasyPlayNative === 'object' && typeof window.EasyPlayNative.exoLoadWithType === 'function'");
    return "true".equals(res);
  }

  private static String evalJsBlocking(ActivityScenario<MainActivity> scenario, String script) {
    CountDownLatch latch = new CountDownLatch(1);
    AtomicReference<String> out = new AtomicReference<>("");
    scenario.onActivity(a -> {
      WebView wv = a.getCurrentWebViewForTest();
      if (wv == null) {
        latch.countDown();
        return;
      }
      wv.evaluateJavascript(script, val -> {
        out.set(val == null ? "" : val);
        latch.countDown();
      });
    });
    try {
      latch.await(5, TimeUnit.SECONDS);
    } catch (InterruptedException ignored) {}
    return out.get();
  }

  private static void waitUntil(long timeoutMs, Condition cond) throws Exception {
    waitUntil(timeoutMs, cond, null);
  }

  private static void waitUntil(long timeoutMs, Condition cond, AtomicReference<String> diagRef) throws Exception {
    long deadline = SystemClock.uptimeMillis() + timeoutMs;
    Exception lastErr = null;
    while (SystemClock.uptimeMillis() < deadline) {
      try {
        if (cond.test()) return;
      } catch (Exception e) {
        lastErr = e;
      }
      SystemClock.sleep(100);
    }
    if (lastErr != null) throw lastErr;
    String extra = diagRef != null && diagRef.get() != null ? " (" + diagRef.get() + ")" : "";
    fail("Condition not met within " + timeoutMs + "ms" + extra);
  }

  /** Minimal loopback HTTP/1.1 asset server with Range (206) support for ExoPlayer tests. */
  private static final class LoopbackMediaServer implements AutoCloseable {
    private final Context ctx;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private volatile boolean closed = false;
    private ServerSocket socket;
    private int port;

    LoopbackMediaServer(Context ctx) {
      this.ctx = ctx;
    }

    void start() throws IOException {
      socket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
      socket.setSoTimeout(500);
      port = socket.getLocalPort();
      Thread acceptThread = new Thread(() -> {
        while (!closed && !socket.isClosed()) {
          try {
            Socket client = socket.accept();
            pool.execute(() -> handleClient(client));
          } catch (SocketTimeoutException ignored) {
          } catch (IOException ignored) {
            break;
          }
        }
      }, "test-media-loopback");
      acceptThread.setDaemon(true);
      acceptThread.start();
    }

    String urlFor(String relName) {
      return "http://127.0.0.1:" + port + "/" + relName;
    }

    private void handleClient(Socket client) {
      try (Socket s = client) {
        s.setSoTimeout(4_000);
        InputStream in = s.getInputStream();
        OutputStream out = s.getOutputStream();

        ByteArrayOutputStream hdrBuf = new ByteArrayOutputStream();
        int b;
        int match = 0;
        while ((b = in.read()) != -1) {
          hdrBuf.write(b);
          if ((match == 0 || match == 2) && b == '\r') match++;
          else if ((match == 1 || match == 3) && b == '\n') match++;
          else match = (b == '\r') ? 1 : 0;
          if (match == 4 || hdrBuf.size() > 16_384) break;
        }
        String raw = new String(hdrBuf.toByteArray(), StandardCharsets.US_ASCII);
        String[] lines = raw.split("\r\n");
        if (lines.length == 0) return;
        String[] parts = lines[0].split(" ");
        if (parts.length < 2) return;
        String method = parts[0].toUpperCase(Locale.US);
        String reqPath = parts[1];
        int q = reqPath.indexOf('?');
        if (q >= 0) reqPath = reqPath.substring(0, q);
        if (reqPath.startsWith("/")) reqPath = reqPath.substring(1);
        if (reqPath.contains("..") || reqPath.isEmpty()) {
          out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
          return;
        }

        byte[] data = readAssetBytes("test_media/" + reqPath);
        if (data == null) {
          out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
          return;
        }

        String rangeHdr = null;
        for (int i = 1; i < lines.length; i++) {
          int c = lines[i].indexOf(':');
          if (c > 0 && "range".equalsIgnoreCase(lines[i].substring(0, c).trim())) {
            rangeHdr = lines[i].substring(c + 1).trim();
          }
        }

        long start = 0;
        long end = data.length - 1;
        boolean partial = false;
        if (rangeHdr != null && rangeHdr.startsWith("bytes=")) {
          String spec = rangeHdr.substring(6).trim();
          int dash = spec.indexOf('-');
          if (dash >= 0) {
            String left = spec.substring(0, dash).trim();
            String right = spec.substring(dash + 1).trim();
            if (!left.isEmpty()) start = Long.parseLong(left);
            if (!right.isEmpty()) end = Long.parseLong(right);
            if (start < 0) start = 0;
            if (end >= data.length) end = data.length - 1;
            if (start <= end) partial = true;
          }
        }
        int len = (int) (end - start + 1);
        String ct = reqPath.endsWith(".m3u8")
            ? "application/vnd.apple.mpegurl"
            : reqPath.endsWith(".ts")
                ? "video/mp2t"
                : "video/mp4";

        StringBuilder resp = new StringBuilder();
        resp.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        resp.append("Content-Type: ").append(ct).append("\r\n");
        resp.append("Accept-Ranges: bytes\r\n");
        resp.append("Content-Length: ").append(len).append("\r\n");
        if (partial) {
          resp.append("Content-Range: bytes ").append(start).append("-").append(end).append("/").append(data.length).append("\r\n");
        }
        resp.append("Connection: close\r\n\r\n");
        out.write(resp.toString().getBytes(StandardCharsets.US_ASCII));
        if (!"HEAD".equals(method) && len > 0) {
          out.write(data, (int) start, len);
        }
        out.flush();
      } catch (Exception ignored) {}
    }

    byte[] readAssetBytes(String assetPath) {
      try (InputStream is = ctx.getAssets().open(assetPath);
          ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
        byte[] buf = new byte[16_384];
        int n;
        while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
        return bos.toByteArray();
      } catch (IOException e) {
        return null;
      }
    }

    @Override
    public void close() {
      closed = true;
      if (socket != null) {
        try { socket.close(); } catch (IOException ignored) {}
      }
      pool.shutdownNow();
    }
  }
}
