package app.easyplay.mobile;

import static org.junit.Assert.*;

import androidx.media3.common.util.UnstableApi;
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
}
