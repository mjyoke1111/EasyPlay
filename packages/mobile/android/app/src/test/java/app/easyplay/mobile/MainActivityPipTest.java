package app.easyplay.mobile;

import static org.junit.Assert.*;

import android.content.pm.ActivityInfo;
import androidx.media3.common.util.UnstableApi;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

@UnstableApi
public class MainActivityPipTest {

  @Test
  public void shouldPauseOnPipExitDistinguishesDismissFromExpand() {
    // Not exiting PiP -> never pause via PiP exit helper
    assertFalse(MainActivity.shouldPauseOnPipExit(false, false, true, false));
    assertFalse(MainActivity.shouldPauseOnPipExit(false, false, false, false));

    // User tapped Expand / returned to in-app player -> keep playing
    assertFalse(MainActivity.shouldPauseOnPipExit(true, true, false, true));
    assertFalse(MainActivity.shouldPauseOnPipExit(false, true, false, true));

    // Transient focus while not stopped & not yet resumed -> do not prematurely pause
    assertFalse(MainActivity.shouldPauseOnPipExit(true, false, false, true));

    // User dismissed PiP (X / swipe away) -> onStop fired without onResume -> pause
    assertTrue(MainActivity.shouldPauseOnPipExit(false, false, true, true));
    assertTrue(MainActivity.shouldPauseOnPipExit(true, false, true, true));

    // User dismissed PiP and Activity lost window focus without resuming -> pause
    assertTrue(MainActivity.shouldPauseOnPipExit(false, false, false, true));
  }

  @Test
  public void shouldEnableAutoPipDisablesDuringSiteOverlayAndCustomView() {
    assertTrue(MainActivity.shouldEnableAutoPip(true, false, false, false));
    assertFalse(MainActivity.shouldEnableAutoPip(true, false, true, false));
    assertFalse(MainActivity.shouldEnableAutoPip(true, false, false, true));
    assertFalse(MainActivity.shouldEnableAutoPip(true, true, false, false));
    assertFalse(MainActivity.shouldEnableAutoPip(false, false, false, false));
  }

  @Test
  public void orientationAndCutoutHelpersEnforcePiPAndTvSafety() {
    assertEquals(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE, MainActivity.resolveRequestedOrientation("landscape"));
    assertEquals(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE, MainActivity.resolveRequestedOrientation("LANDSCAPE"));
    assertEquals(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT, MainActivity.resolveRequestedOrientation("portrait"));
    assertEquals(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED, MainActivity.resolveRequestedOrientation("auto"));
    assertEquals(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED, MainActivity.resolveRequestedOrientation(null));

    assertTrue(MainActivity.shouldAllowOrientationChange(false, true, false, false));
    assertFalse(MainActivity.shouldAllowOrientationChange(true, true, false, false));
    assertFalse(MainActivity.shouldAllowOrientationChange(false, false, false, false));
    assertFalse(MainActivity.shouldAllowOrientationChange(false, true, true, false));
    assertFalse(MainActivity.shouldAllowOrientationChange(false, true, false, true));

    assertTrue(MainActivity.shouldUpdateCutoutMode(0, true, 1, 0));
    assertFalse(MainActivity.shouldUpdateCutoutMode(1, true, 1, 0));
    assertTrue(MainActivity.shouldUpdateCutoutMode(1, false, 1, 0));
    assertFalse(MainActivity.shouldUpdateCutoutMode(0, false, 1, 0));
  }

  @Test
  public void manifestDeclaresFullscreenConfigChangesAndForegroundServiceTypes() throws Exception {
    File f = new File("src/main/AndroidManifest.xml");
    if (!f.exists()) f = new File("app/src/main/AndroidManifest.xml");
    if (!f.exists()) f = new File("packages/mobile/android/app/src/main/AndroidManifest.xml");
    assertTrue("AndroidManifest.xml must be readable from test cwd", f.exists());
    String xml = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
    assertTrue("configChanges must declare mcc", xml.contains("mcc"));
    assertTrue("configChanges must declare mnc", xml.contains("mnc"));
    assertTrue("configChanges must declare orientation", xml.contains("orientation"));
    assertTrue("configChanges must declare screenSize", xml.contains("screenSize"));
    assertTrue("configChanges must declare smallestScreenSize", xml.contains("smallestScreenSize"));
    assertTrue("configChanges must declare screenLayout", xml.contains("screenLayout"));
    assertTrue("configChanges must declare fontWeightAdjustment", xml.contains("fontWeightAdjustment"));
    assertTrue("configChanges must declare density", xml.contains("density"));
    assertTrue("configChanges must declare colorMode", xml.contains("colorMode"));
    assertTrue("configChanges must declare touchscreen", xml.contains("touchscreen"));
    assertTrue("configChanges must declare grammaticalGender", xml.contains("grammaticalGender"));
    assertTrue("Service must declare mediaPlayback|dataSync", xml.contains("android:foregroundServiceType=\"mediaPlayback|dataSync\""));
  }
}
