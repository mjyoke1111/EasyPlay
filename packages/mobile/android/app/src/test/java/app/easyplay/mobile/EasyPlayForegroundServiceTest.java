package app.easyplay.mobile;

import static org.junit.Assert.*;

import android.content.pm.ServiceInfo;
import org.junit.Test;

public class EasyPlayForegroundServiceTest {

  @Test
  public void resolveStartStrategyRespectsPendingFgsAndForegroundState() {
    // Nothing active + no service + no pending FGS -> NOOP
    assertEquals(
        EasyPlayForegroundService.StartStrategy.NOOP,
        EasyPlayForegroundService.resolveStartStrategy(false, false, true, false, false, 34));

    // Nothing active + service running + no pending FGS -> direct stopService
    assertEquals(
        EasyPlayForegroundService.StartStrategy.STOP_DIRECT,
        EasyPlayForegroundService.resolveStartStrategy(false, false, true, true, false, 34));

    // CRITICAL: Nothing active + pending startForegroundService() -> MUST route STOP_VIA_INTENT
    // so onStartCommand promotes to startForeground() before stopSelfCompat(), preventing the 5s watchdog crash.
    assertEquals(
        EasyPlayForegroundService.StartStrategy.STOP_VIA_INTENT,
        EasyPlayForegroundService.resolveStartStrategy(false, false, true, true, true, 34));
    assertEquals(
        EasyPlayForegroundService.StartStrategy.STOP_VIA_INTENT,
        EasyPlayForegroundService.resolveStartStrategy(false, false, false, false, true, 34));

    // Active while app is in foreground or below API 26 -> regular startService (no FGS churn)
    assertEquals(
        EasyPlayForegroundService.StartStrategy.START_REGULAR,
        EasyPlayForegroundService.resolveStartStrategy(true, false, true, false, false, 34));
    assertEquals(
        EasyPlayForegroundService.StartStrategy.START_REGULAR,
        EasyPlayForegroundService.resolveStartStrategy(false, true, false, false, false, 24));

    // Active while app is backgrounded on API 26+ -> foreground start
    assertEquals(
        EasyPlayForegroundService.StartStrategy.START_FOREGROUND,
        EasyPlayForegroundService.resolveStartStrategy(true, false, false, false, false, 34));
    assertEquals(
        EasyPlayForegroundService.StartStrategy.START_FOREGROUND,
        EasyPlayForegroundService.resolveStartStrategy(false, true, false, true, false, 26));
  }

  @Test
  public void resolveForegroundTypeMaskAlwaysProducesValidNonZeroBitmask() {
    assertEquals(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
        EasyPlayForegroundService.resolveForegroundTypeMask(true, false));
    assertEquals(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        EasyPlayForegroundService.resolveForegroundTypeMask(false, true));
    assertEquals(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK | ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        EasyPlayForegroundService.resolveForegroundTypeMask(true, true));
    // Fallback when neither flag is set must never return 0 on Android 14
    assertEquals(
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
        EasyPlayForegroundService.resolveForegroundTypeMask(false, false));
  }

  @Test
  public void resolveNotificationSmallIconFallsBackToNonZeroSystemPlayIcon() {
    int customIcon = R.drawable.ic_stat_easyplay;
    assertTrue("ic_stat_easyplay resource id must be non-zero", customIcon != 0);
    assertEquals(customIcon, EasyPlayForegroundService.resolveNotificationSmallIcon(customIcon));
    assertEquals(
        android.R.drawable.ic_media_play,
        EasyPlayForegroundService.resolveNotificationSmallIcon(0));
  }
}
