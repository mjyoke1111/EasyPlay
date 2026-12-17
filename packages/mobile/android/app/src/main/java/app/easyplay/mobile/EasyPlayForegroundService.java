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
  enum StartStrategy {
    NOOP,
    STOP_DIRECT,
    STOP_VIA_INTENT,
    START_REGULAR,
    START_FOREGROUND
  }

  private static final String CHANNEL_ID = "easyplay_foreground";
  private static final int NOTIF_ID = 4910;
  private static final String ACTION_STOP = "app.easyplay.mobile.STOP_FGS";
  private static final String EXTRA_MEDIA = "media";
  private static final String EXTRA_DATA_SYNC = "dataSync";
  private static final String EXTRA_MUST_FOREGROUND = "mustFg";

  private static final Object SYNC_LOCK = new Object();
  private static volatile boolean serviceRunning = false;
  private static volatile boolean pendingFgsStart = false;

  static StartStrategy resolveStartStrategy(
      boolean mediaActive,
      boolean dataSyncActive,
      boolean appInForeground,
      boolean isRunning,
      boolean hasPendingFgs,
      int sdkInt) {
    if (!mediaActive && !dataSyncActive) {
      if (hasPendingFgs) return StartStrategy.STOP_VIA_INTENT;
      return isRunning ? StartStrategy.STOP_DIRECT : StartStrategy.NOOP;
    }
    if (appInForeground || sdkInt < 26) {
      return StartStrategy.START_REGULAR;
    }
    return StartStrategy.START_FOREGROUND;
  }

  static int resolveForegroundTypeMask(boolean media, boolean dataSync) {
    int typeMask = 0;
    if (media) typeMask |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
    if (dataSync) typeMask |= ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
    return typeMask != 0 ? typeMask : ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
  }

  static int resolveNotificationSmallIcon(int customDrawableRes) {
    return customDrawableRes != 0 ? customDrawableRes : android.R.drawable.ic_media_play;
  }

  static void sync(Context context, boolean mediaActive, boolean dataSyncActive) {
    sync(context, mediaActive, dataSyncActive, false);
  }

  static void sync(Context context, boolean mediaActive, boolean dataSyncActive, boolean appInForeground) {
    if (context == null) return;
    Context appCtx = context.getApplicationContext();
    synchronized (SYNC_LOCK) {
      StartStrategy strategy = resolveStartStrategy(
          mediaActive,
          dataSyncActive,
          appInForeground,
          serviceRunning,
          pendingFgsStart,
          Build.VERSION.SDK_INT);
      if (strategy == StartStrategy.NOOP) {
        return;
      }
      if (strategy == StartStrategy.STOP_DIRECT) {
        pendingFgsStart = false;
        serviceRunning = false;
        try {
          appCtx.stopService(new Intent(appCtx, EasyPlayForegroundService.class));
        } catch (Throwable ignored) {}
        return;
      }
      if (strategy == StartStrategy.STOP_VIA_INTENT) {
        Intent stopIntent = new Intent(appCtx, EasyPlayForegroundService.class)
            .setAction(ACTION_STOP)
            .putExtra(EXTRA_MUST_FOREGROUND, true);
        try {
          if (Build.VERSION.SDK_INT >= 26) {
            appCtx.startForegroundService(stopIntent);
          } else {
            appCtx.startService(stopIntent);
          }
        } catch (Throwable ignored) {
          pendingFgsStart = false;
          serviceRunning = false;
          try {
            appCtx.stopService(new Intent(appCtx, EasyPlayForegroundService.class));
          } catch (Throwable ignored2) {}
        }
        return;
      }

      Intent intent = new Intent(appCtx, EasyPlayForegroundService.class)
          .putExtra(EXTRA_MEDIA, mediaActive)
          .putExtra(EXTRA_DATA_SYNC, dataSyncActive);

      if (strategy == StartStrategy.START_REGULAR) {
        intent.putExtra(EXTRA_MUST_FOREGROUND, false);
        try {
          appCtx.startService(intent);
        } catch (IllegalStateException bgRestricted) {
          if (Build.VERSION.SDK_INT >= 26) {
            try {
              pendingFgsStart = true;
              intent.putExtra(EXTRA_MUST_FOREGROUND, true);
              appCtx.startForegroundService(intent);
            } catch (Throwable ignored) {
              pendingFgsStart = false;
            }
          }
        } catch (Throwable ignored) {}
        return;
      }

      try {
        pendingFgsStart = true;
        intent.putExtra(EXTRA_MUST_FOREGROUND, true);
        if (Build.VERSION.SDK_INT >= 26) {
          appCtx.startForegroundService(intent);
        } else {
          appCtx.startService(intent);
        }
      } catch (Throwable ignored) {
        // Android 12+ restricts background FGS starts when activity is backgrounded
        pendingFgsStart = false;
      }
    }
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    boolean mustFg;
    synchronized (SYNC_LOCK) {
      mustFg = (intent != null && intent.getBooleanExtra(EXTRA_MUST_FOREGROUND, false)) || pendingFgsStart;
      pendingFgsStart = false;
    }
    boolean stopNow = intent != null && ACTION_STOP.equals(intent.getAction());
    boolean media = !stopNow && intent != null && intent.getBooleanExtra(EXTRA_MEDIA, false);
    boolean dataSync = !stopNow && intent != null && intent.getBooleanExtra(EXTRA_DATA_SYNC, false);

    if (mustFg) {
      // Contract: once startForegroundService() was called, ALWAYS promote to foreground before stopping.
      boolean promoted = promoteToForeground(media || !dataSync, dataSync);
      if (stopNow || (!media && !dataSync) || !promoted) {
        stopSelfCompat(startId);
      }
      return START_NOT_STICKY;
    }

    if (stopNow || (!media && !dataSync)) {
      stopSelfCompat(startId);
      return START_NOT_STICKY;
    }

    if (!promoteToForeground(media, dataSync)) {
      stopSelfCompat(startId);
    }
    return START_NOT_STICKY;
  }

  private boolean promoteToForeground(boolean media, boolean dataSync) {
    ensureChannel();
    try {
      Notification notif = buildNotification(media, dataSync);
      if (Build.VERSION.SDK_INT >= 29) {
        int typeMask = resolveForegroundTypeMask(media, dataSync);
        startForeground(NOTIF_ID, notif, typeMask);
      } else {
        startForeground(NOTIF_ID, notif);
      }
      synchronized (SYNC_LOCK) {
        serviceRunning = true;
      }
      return true;
    } catch (Throwable ignored) {
      synchronized (SYNC_LOCK) {
        serviceRunning = false;
      }
      return false;
    }
  }

  @Override
  @SuppressWarnings("deprecation")
  public void onDestroy() {
    synchronized (SYNC_LOCK) {
      serviceRunning = false;
      pendingFgsStart = false;
    }
    try {
      if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
      else stopForeground(true);
    } catch (Throwable ignored) {}
    super.onDestroy();
  }

  @SuppressWarnings("deprecation")
  private void stopSelfCompat(int startId) {
    synchronized (SYNC_LOCK) {
      if (pendingFgsStart) return;
      boolean stopped;
      if (startId > 0) {
        try {
          stopped = stopSelfResult(startId);
        } catch (Throwable ignored) {
          stopped = false;
        }
      } else {
        try {
          stopSelf();
        } catch (Throwable ignored) {}
        stopped = true;
      }
      if (!stopped) return;
      serviceRunning = false;
      pendingFgsStart = false;
    }
    try {
      if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
      else stopForeground(true);
    } catch (Throwable ignored) {}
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
    } catch (Throwable ignored) {}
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
    int icon = resolveNotificationSmallIcon(R.drawable.ic_stat_easyplay);
    return b.setContentTitle("easyPLAY")
        .setContentText(text)
        .setSmallIcon(icon)
        .setOngoing(true)
        .setContentIntent(pi)
        .build();
  }
}
