package app.easyplay.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Lightweight Android foreground service keeping active media playback, offline downloads,
 * and LAN proxy/cast sessions alive without external Play Services dependencies.
 */
public final class EasyPlayForegroundService extends Service {
  private static final String CHANNEL_ID = "easyplay_foreground";
  private static final int NOTIF_ID = 4910;
  private static final String EXTRA_MEDIA = "media";
  private static final String EXTRA_DATA_SYNC = "dataSync";

  static void sync(Context context, boolean mediaActive, boolean dataSyncActive) {
    if (context == null) return;
    Context appCtx = context.getApplicationContext();
    try {
      if (!mediaActive && !dataSyncActive) {
        appCtx.stopService(new Intent(appCtx, EasyPlayForegroundService.class));
        return;
      }
      Intent intent = new Intent(appCtx, EasyPlayForegroundService.class)
          .putExtra(EXTRA_MEDIA, mediaActive)
          .putExtra(EXTRA_DATA_SYNC, dataSyncActive);
      if (Build.VERSION.SDK_INT >= 26) {
        appCtx.startForegroundService(intent);
      } else {
        appCtx.startService(intent);
      }
    } catch (Exception ignored) {
      // Android 12+ restricts background FGS starts when activity is backgrounded
    }
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    boolean media = intent != null && intent.getBooleanExtra(EXTRA_MEDIA, false);
    boolean dataSync = intent != null && intent.getBooleanExtra(EXTRA_DATA_SYNC, false);
    if (!media && !dataSync) {
      stopSelfCompat();
      return START_NOT_STICKY;
    }
    ensureChannel();
    Notification notif = buildNotification(media, dataSync);
    try {
      if (Build.VERSION.SDK_INT >= 29) {
        int typeMask = 0;
        if (media) typeMask |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        if (dataSync) typeMask |= ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
        if (typeMask == 0) typeMask = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
        startForeground(NOTIF_ID, notif, typeMask);
      } else {
        startForeground(NOTIF_ID, notif);
      }
    } catch (Exception ignored) {
      stopSelfCompat();
    }
    return START_NOT_STICKY;
  }

  @Override
  @SuppressWarnings("deprecation")
  public void onDestroy() {
    try {
      if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
      else stopForeground(true);
    } catch (Exception ignored) {}
    super.onDestroy();
  }

  @SuppressWarnings("deprecation")
  private void stopSelfCompat() {
    try {
      if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
      else stopForeground(true);
    } catch (Exception ignored) {}
    stopSelf();
  }

  private void ensureChannel() {
    if (Build.VERSION.SDK_INT < 26) return;
    try {
      NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
      if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
        NotificationChannel ch = new NotificationChannel(
            CHANNEL_ID, "easyPLAY Playback & Sync", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
      }
    } catch (Exception ignored) {}
  }

  @SuppressWarnings("deprecation")
  private Notification buildNotification(boolean media, boolean dataSync) {
    String text = media && dataSync
        ? "Playback and transfers active"
        : (media ? "Playback active" : "Downloads / LAN sharing active");
    Intent launch = new Intent(this, MainActivity.class)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
    PendingIntent pi = PendingIntent.getActivity(this, 0, launch, piFlags);
    Notification.Builder b = Build.VERSION.SDK_INT >= 26
        ? new Notification.Builder(this, CHANNEL_ID)
        : new Notification.Builder(this);
    int icon = getApplicationInfo() != null && getApplicationInfo().icon != 0
        ? getApplicationInfo().icon
        : android.R.drawable.ic_media_play;
    return b.setContentTitle("easyPLAY")
        .setContentText(text)
        .setSmallIcon(icon)
        .setOngoing(true)
        .setContentIntent(pi)
        .build();
  }
}
