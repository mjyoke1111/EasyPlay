package app.easyplay.mobile;

import android.app.*;
import android.content.*;
import android.content.pm.*;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.media.*;
import android.net.Uri;
import android.net.nsd.*;
import android.net.wifi.WifiManager;
import android.os.*;
import android.util.DisplayMetrics;
import android.util.Rational;
import android.view.*;
import android.webkit.*;
import android.widget.FrameLayout;
import androidx.annotation.OptIn;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.media3.common.util.UnstableApi;
import com.getcapacitor.*;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.json.JSONArray;
import org.json.JSONObject;

@OptIn(markerClass = UnstableApi.class)
public class MainActivity extends BridgeActivity {
  private static final String NSD_SERVICE_TYPE = "_easyplay._tcp.";
  private static final int NSD_QUEUE_MAX = 32;
  private static final int DISCOVERED_SERVERS_MAX = 64;
  private static final long NSD_RESOLVE_TIMEOUT_MS = 4_000L;
  private static final String ACTION_PIP_CONTROL = "app.easyplay.mobile.PIP_CONTROL";
  private static final String EXTRA_PIP_CMD = "cmd";
  private static final int PIP_CMD_REWIND = 1;
  private static final int PIP_CMD_TOGGLE = 2;
  private static final int PIP_CMD_FORWARD = 3;

  private static final class DiscoveredServer {
    final String name, host, url;
    final int port;
    DiscoveredServer(String name, String host, int port, String url) {
      this.name = name; this.host = host; this.port = port; this.url = url;
    }
  }

  private static final class PendingMediaRequest {
    final PermissionRequest request;
    final String[] resources;

    PendingMediaRequest(PermissionRequest request, String[] resources) {
      this.request = request;
      this.resources = resources;
    }
  }

  private static final int REQ_MEDIA_PERMISSIONS = 4901;
  private static volatile long lastRendererRecreateAtMs = 0L;
  private boolean nativeBridgeAdded, chromeClientInstalled, webViewListenerInstalled;
  private Runnable pendingRepaintTask;
  private Runnable pendingForegroundSyncTask;
  private volatile boolean lastAutoPipState = true;
  private volatile boolean lastSyncedPlaybackActive = false;
  private final Object mediaPermissionLock = new Object();
  private final List<PendingMediaRequest> pendingMediaPermissionRequests = new ArrayList<>();
  private final Set<String> inFlightMediaPermissions = new LinkedHashSet<>();
  private boolean mediaPermissionRequestInFlight = false;
  private volatile LocalProxyServer proxyServer;
  private volatile NativeSiteEngine siteEngine;
  private volatile StremioHost stremioHost;
  private volatile NativeExoPlayer exoPlayer;
  private volatile NativeAdBlocker adBlocker;
  private volatile NativeDownloader nativeDownloader;
  private volatile boolean playbackActive, lastLightBars, keepScreenOnRequested, immersiveRequested;
  private volatile boolean autoPipEnabled = true;
  private volatile boolean avoidDolbyVisionRequested;
  private volatile boolean wasInPipMode = false;
  private volatile boolean activityStopped = false;
  private volatile boolean activityResumed = false;
  private volatile boolean pipExitPendingPause = false;
  private volatile String pendingDeepLink;
  private volatile int pipAspectW = 16, pipAspectH = 9;
  private Runnable pipDismissCheckTask;

  private final Handler mainHandler = new Handler(Looper.getMainLooper());
  private final Object audioFocusLock = new Object();
  private final Object receiverLock = new Object();
  private final Object wifiLockGuard = new Object();
  private volatile AudioManager audioManager;
  private volatile Object audioFocusRequest;
  private volatile boolean audioFocusHeld, noisyReceiverRegistered, pipReceiverRegistered;
  private WifiManager.WifiLock lanWifiLock;

  private final Object nsdLock = new Object();
  private volatile NsdManager nsdManager;
  private volatile NsdManager.DiscoveryListener nsdDiscoveryListener;
  private volatile boolean nsdDiscoveryActive, nsdDiscoveryStarting;
  private final ConcurrentHashMap<String, DiscoveredServer> discoveredServers = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, String> nsdServiceKeys = new ConcurrentHashMap<>();
  private final ConcurrentLinkedQueue<NsdServiceInfo> nsdResolveQueue = new ConcurrentLinkedQueue<>();
  private final Set<String> nsdQueuedNames = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
  private final AtomicBoolean nsdResolving = new AtomicBoolean(false);
  private final AtomicLong nsdResolveGen = new AtomicLong(0L);
  private volatile Runnable nsdResolveTimeoutTask;
  private final ExecutorService castExecutor = LocalProxyServer.createDaemonPool(
      1, 3, 16, "EasyPlayCast", new ThreadPoolExecutor.DiscardPolicy());

  private View customView;
  private FrameLayout customViewContainer;
  private WebChromeClient.CustomViewCallback customViewCallback;

  private final AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = focusChange -> {
    NativeExoPlayer ep = exoPlayer;
    if (ep != null && ep.isVoiceChatActive()) {
      synchronized (audioFocusLock) { audioFocusHeld = false; }
      ep.setAudioDucked(false);
      return;
    }
    if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
      synchronized (audioFocusLock) { audioFocusHeld = false; }
      if (ep != null && ep.isActive()) {
        return;
      }
      if (ep != null) ep.setAudioDucked(false);
      dispatchPauseToWebView();
    } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
      if (ep != null && ep.isActive()) ep.setAudioDucked(true);
      else evalJs("window.dispatchEvent(new CustomEvent('easyplay:duck',{detail:true}))");
    } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
      if (ep != null && ep.isActive()) ep.setAudioDucked(false);
      else evalJs("window.dispatchEvent(new CustomEvent('easyplay:duck',{detail:false}))");
    }
  };

  private final BroadcastReceiver noisyAudioReceiver = new BroadcastReceiver() {
    @Override public void onReceive(Context context, Intent intent) {
      if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
        dispatchPauseToWebView();
      }
    }
  };

  private final BroadcastReceiver pipControlReceiver = new BroadcastReceiver() {
    @Override public void onReceive(Context context, Intent intent) {
      if (intent == null || !ACTION_PIP_CONTROL.equals(intent.getAction())) return;
      int cmd = intent.getIntExtra(EXTRA_PIP_CMD, 0);
      NativeExoPlayer ep = exoPlayer;
      boolean exoActive = ep != null && ep.isActive();
      if (cmd == PIP_CMD_REWIND) {
        if (exoActive) ep.seekBy(-10.0d);
        else evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'seek',value:-10}}))");
      } else if (cmd == PIP_CMD_FORWARD) {
        if (exoActive) ep.seekBy(10.0d);
        else evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'seek',value:10}}))");
      } else if (cmd == PIP_CMD_TOGGLE) {
        boolean nextPlaying;
        if (exoActive) {
          nextPlaying = !ep.isPlaying();
          if (nextPlaying) ep.play(); else ep.pause();
        } else {
          nextPlaying = !playbackActive;
          evalJs("window.dispatchEvent(new CustomEvent('easyplay:remote',{detail:{action:'"
              + (nextPlaying ? "play" : "pause") + "'}}))");
        }
        playbackActive = nextPlaying;
        updatePipParamsAsync();
      }
    }
  };

  private boolean isAlive() { return !isFinishing() && !isDestroyed(); }

  private WebView currentWebView() {
    Bridge b = getBridge();
    return b != null ? b.getWebView() : null;
  }

  private void evalJs(final String js) {
    if (!isAlive()) return;
    runQuietly(() -> {
      WebView webView = currentWebView();
      if (webView != null) {
        webView.post(() -> { if (isAlive()) runQuietly(() -> webView.evaluateJavascript(js, null)); });
      }
    });
  }

  private void runUiSafe(final Runnable action) {
    runOnUiThread(() -> { if (isAlive()) runQuietly(action); });
  }

  private static void runQuietly(Runnable action) {
    try { action.run(); } catch (Exception | LinkageError | AssertionError ignored) {}
  }

  private void dispatchPauseToWebView() {
    NativeExoPlayer ep = exoPlayer;
    if (ep != null) ep.pause();
    evalJs("window.dispatchEvent(new CustomEvent('easyplay:pause'))");
  }

  private void registerNoisyAudioReceiver() {
    synchronized (receiverLock) {
      if (noisyReceiverRegistered) return;
      try {
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        ContextCompat.registerReceiver(this, noisyAudioReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        noisyReceiverRegistered = true;
      } catch (Exception ignored) {
        noisyReceiverRegistered = false;
      }
    }
  }

  private void unregisterNoisyAudioReceiver() {
    synchronized (receiverLock) {
      if (!noisyReceiverRegistered) return;
      noisyReceiverRegistered = false;
      runQuietly(() -> unregisterReceiver(noisyAudioReceiver));
    }
  }

  private void registerPipControlReceiver() {
    if (Build.VERSION.SDK_INT < 26) return;
    synchronized (receiverLock) {
      if (pipReceiverRegistered) return;
      try {
        IntentFilter filter = new IntentFilter(ACTION_PIP_CONTROL);
        ContextCompat.registerReceiver(this, pipControlReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        pipReceiverRegistered = true;
      } catch (Exception ignored) {
        pipReceiverRegistered = false;
      }
    }
  }

  private void unregisterPipControlReceiver() {
    synchronized (receiverLock) {
      if (!pipReceiverRegistered) return;
      pipReceiverRegistered = false;
      runQuietly(() -> unregisterReceiver(pipControlReceiver));
    }
  }

  @SuppressWarnings("deprecation")
  private void requestPlaybackAudioFocus() {
    NativeExoPlayer ep = exoPlayer;
    if (ep != null && ep.isVoiceChatActive()) return;
    synchronized (audioFocusLock) {
      try {
        AudioManager am = audioManager;
        if (am == null) { am = (AudioManager) getSystemService(Context.AUDIO_SERVICE); audioManager = am; }
        if (am == null || audioFocusHeld) return;
        int result;
        if (Build.VERSION.SDK_INT >= 26) {
          AudioAttributes attrs = new AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build();
          AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
              .setAudioAttributes(attrs).setAcceptsDelayedFocusGain(false).setWillPauseWhenDucked(false)
              .setOnAudioFocusChangeListener(audioFocusChangeListener, mainHandler).build();
          audioFocusRequest = req;
          result = am.requestAudioFocus(req);
        } else {
          result = am.requestAudioFocus(audioFocusChangeListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
        audioFocusHeld = (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
      } catch (Exception ignored) {
        audioFocusHeld = false;
      }
    }
  }

  @SuppressWarnings("deprecation")
  void abandonPlaybackAudioFocus() {
    synchronized (audioFocusLock) {
      try {
        AudioManager am = audioManager;
        Object reqObj = audioFocusRequest;
        audioFocusRequest = null;
        if (am != null && audioFocusHeld) {
          if (Build.VERSION.SDK_INT >= 26 && reqObj instanceof AudioFocusRequest) {
            am.abandonAudioFocusRequest((AudioFocusRequest) reqObj);
          } else {
            am.abandonAudioFocus(audioFocusChangeListener);
          }
        }
      } catch (Exception ignored) {
      } finally {
        audioFocusHeld = false;
      }
    }
  }

  private void startNsdDiscovery() {
    if (!isAlive()) return;
    synchronized (nsdLock) {
      if (nsdDiscoveryActive || nsdDiscoveryStarting) return;
      try {
        NsdManager mgr = nsdManager != null ? nsdManager : (NsdManager) getSystemService(Context.NSD_SERVICE);
        if (mgr == null) return;
        final NsdManager activeMgr = mgr;
        nsdManager = activeMgr;
        nsdDiscoveryStarting = true;
        NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
          @Override public void onDiscoveryStarted(String regType) {
            synchronized (nsdLock) { nsdDiscoveryStarting = false; nsdDiscoveryActive = true; }
          }

          @Override public void onServiceFound(NsdServiceInfo serviceInfo) {
            if (serviceInfo == null) return;
            String type = serviceInfo.getServiceType();
            String svcName = serviceInfo.getServiceName();
            if (type == null || !type.contains("_easyplay._tcp") || svcName == null || svcName.trim().isEmpty()) return;
            if (nsdResolveQueue.size() >= NSD_QUEUE_MAX || !nsdQueuedNames.add(svcName)) return;
            nsdResolveQueue.offer(serviceInfo);
            drainNsdResolveQueue();
          }

          @Override public void onServiceLost(NsdServiceInfo serviceInfo) {
            String svcName = serviceInfo != null ? serviceInfo.getServiceName() : null;
            if (svcName == null) return;
            nsdQueuedNames.remove(svcName);
            String key = nsdServiceKeys.remove(svcName);
            if (key != null) discoveredServers.remove(key);
          }

          @Override public void onDiscoveryStopped(String serviceType) {
            synchronized (nsdLock) { nsdDiscoveryStarting = false; nsdDiscoveryActive = false; }
          }

          @Override public void onStartDiscoveryFailed(String serviceType, int errorCode) {
            synchronized (nsdLock) {
              nsdDiscoveryStarting = false;
              nsdDiscoveryActive = false;
              if (nsdDiscoveryListener == this) nsdDiscoveryListener = null;
            }
            runQuietly(() -> activeMgr.stopServiceDiscovery(this));
          }

          @Override public void onStopDiscoveryFailed(String serviceType, int errorCode) {
            synchronized (nsdLock) { nsdDiscoveryStarting = false; nsdDiscoveryActive = false; }
          }
        };
        nsdDiscoveryListener = listener;
        activeMgr.discoverServices(NSD_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener);
      } catch (Exception ignored) {
        nsdDiscoveryStarting = false;
        nsdDiscoveryActive = false;
        nsdDiscoveryListener = null;
      }
    }
  }

  private void clearNsdResolveTimeout() {
    Runnable prev = nsdResolveTimeoutTask;
    nsdResolveTimeoutTask = null;
    if (prev != null) mainHandler.removeCallbacks(prev);
  }

  private void finishNsdResolve(long gen) {
    if (nsdResolveGen.get() == gen) {
      clearNsdResolveTimeout();
      nsdResolving.set(false);
      drainNsdResolveQueue();
    }
  }

  private static boolean isUsableLanAddress(InetAddress a) {
    return a != null && !a.isLoopbackAddress() && !a.isLinkLocalAddress()
        && !a.isAnyLocalAddress() && !a.isMulticastAddress();
  }

  @SuppressWarnings("deprecation")
  private static InetAddress pickBestNsdAddress(NsdServiceInfo resolved) {
    if (resolved == null) return null;
    if (Build.VERSION.SDK_INT >= 34) {
      try {
        List<InetAddress> addrs = resolved.getHostAddresses();
        if (addrs != null && !addrs.isEmpty()) {
          InetAddress fallbackV6 = null;
          for (InetAddress a : addrs) {
            if (!isUsableLanAddress(a)) continue;
            if (a instanceof Inet4Address) return a;
            if (fallbackV6 == null) fallbackV6 = a;
          }
          if (fallbackV6 != null) return fallbackV6;
        }
      } catch (Exception ignored) {}
    }
    InetAddress single = resolved.getHost();
    return isUsableLanAddress(single) ? single : null;
  }

  @SuppressWarnings("deprecation")
  private void drainNsdResolveQueue() {
    NsdManager mgr = nsdManager;
    if (mgr == null || !isAlive()) {
      clearNsdResolveTimeout();
      nsdResolveQueue.clear();
      nsdQueuedNames.clear();
      nsdResolving.set(false);
      return;
    }
    if (!nsdResolving.compareAndSet(false, true)) return;
    NsdServiceInfo next = nsdResolveQueue.poll();
    if (next == null) { nsdResolving.set(false); return; }
    String polledName = next.getServiceName();
    if (polledName != null) nsdQueuedNames.remove(polledName);

    final long gen = nsdResolveGen.incrementAndGet();
    final Runnable watchdog = () -> {
      if (nsdResolveGen.get() == gen && nsdResolving.compareAndSet(true, false)) drainNsdResolveQueue();
    };
    clearNsdResolveTimeout();
    nsdResolveTimeoutTask = watchdog;
    mainHandler.postDelayed(watchdog, NSD_RESOLVE_TIMEOUT_MS);

    try {
      mgr.resolveService(next, new NsdManager.ResolveListener() {
        @Override public void onResolveFailed(NsdServiceInfo serviceInfo, int errorCode) { finishNsdResolve(gen); }

        @Override public void onServiceResolved(NsdServiceInfo resolved) {
          try {
            InetAddress addr = pickBestNsdAddress(resolved);
            int port = resolved != null ? resolved.getPort() : 0;
            if (addr != null && port > 0 && port <= 65535) {
              String host = addr.getHostAddress();
              if (host != null && !host.isEmpty()) {
                int zoneIdx = host.indexOf('%');
                if (zoneIdx > 0) host = host.substring(0, zoneIdx);
                String urlHost = (addr instanceof Inet4Address) ? host : "[" + host + "]";
                String svcName = resolved.getServiceName();
                String displayName = (svcName != null && !svcName.trim().isEmpty()) ? svcName.trim() : "easyPLAY (" + host + ")";
                String key = host + ":" + port;
                if (discoveredServers.size() < DISCOVERED_SERVERS_MAX || discoveredServers.containsKey(key)) {
                  discoveredServers.put(key, new DiscoveredServer(displayName, host, port, "http://" + urlHost + ":" + port));
                  if (svcName != null) nsdServiceKeys.put(svcName, key);
                }
              }
            }
          } catch (Exception ignored) {
          } finally {
            finishNsdResolve(gen);
          }
        }
      });
    } catch (Exception ignored) {
      finishNsdResolve(gen);
    }
  }

  private void stopNsdDiscovery() {
    clearNsdResolveTimeout();
    nsdResolveGen.incrementAndGet();
    nsdResolveQueue.clear();
    nsdQueuedNames.clear();
    nsdResolving.set(false);
    NsdManager mgr;
    NsdManager.DiscoveryListener listener;
    synchronized (nsdLock) {
      mgr = nsdManager; listener = nsdDiscoveryListener;
      nsdDiscoveryListener = null; nsdManager = null;
      nsdDiscoveryActive = false; nsdDiscoveryStarting = false;
    }
    if (mgr != null && listener != null) runQuietly(() -> mgr.stopServiceDiscovery(listener));
  }

  private boolean isLowRamDevice() {
    return NativeAdBlocker.detectLowRam(this);
  }

  @SuppressWarnings("deprecation")
  private void applySystemBarAppearance(Window w, boolean lightBars) {
    if (w == null) return;
    if (Build.VERSION.SDK_INT >= 30) {
      WindowInsetsController ic = w.getInsetsController();
      if (ic != null) {
        int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        ic.setSystemBarsAppearance(lightBars ? mask : 0, mask);
      }
    } else if (Build.VERSION.SDK_INT >= 23) {
      View decor = w.getDecorView();
      if (decor != null) {
        int flags = decor.getSystemUiVisibility();
        flags = lightBars ? (flags | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR) : (flags & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        if (Build.VERSION.SDK_INT >= 26) {
          flags = lightBars ? (flags | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR) : (flags & ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
        decor.setSystemUiVisibility(flags);
      }
    }
  }

  @SuppressWarnings("deprecation")
  /**
   * Fullscreen/orientation changes resize the WebView. With a native video texture behind it, the
   * first frame after the resize can be the WebView's own background (a black screen with audio)
   * until something repaints — so nudge the shell and the WebView right after the bars move.
   */
  private void repaintAfterWindowChange() {
    View decor = getWindow() == null ? null : getWindow().getDecorView();
    if (decor != null) {
      runUiSafe(() -> { decor.requestLayout(); decor.invalidate(); });
    }
    NativeExoPlayer ep = exoPlayer;
    final boolean nativeVideo = ep != null && ep.isActive();
    if (ep != null) ep.forceWebViewRepaint();
    WebView wv = currentWebView();
    if (wv != null) {
      runUiSafe(() -> { wv.invalidate(); wv.requestLayout(); });
    }
    // Only mirror the cutout when the native texture is really on screen; otherwise the WebView
    // player needs its opaque shell.
    evalJs("(function(){var d=document.documentElement;d.classList."
        + (nativeVideo ? "add" : "remove") + "('ep-native-exo');"
        + "window.dispatchEvent(new Event('resize'));"
        + "requestAnimationFrame(function(){window.dispatchEvent(new Event('resize'));});})()");
  }

  static int resolveRequestedOrientation(String mode) {
    if ("landscape".equalsIgnoreCase(mode)) return ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
    if ("portrait".equalsIgnoreCase(mode)) return ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
    return ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
  }

  static boolean shouldAllowOrientationChange(
      boolean isTv, boolean alive, boolean inPip, boolean inMultiWindow) {
    return !isTv && alive && !inPip && !inMultiWindow;
  }

  static boolean shouldUpdateCutoutMode(
      int currentMode, boolean active, int shortEdgesConst, int defaultConst) {
    return currentMode != (active ? shortEdgesConst : defaultConst);
  }

  private void scheduleWindowRepaint(long delayMs) {
    Runnable prev = pendingRepaintTask;
    if (prev != null) mainHandler.removeCallbacks(prev);
    Runnable task = () -> {
      pendingRepaintTask = null;
      if (isAlive()) runQuietly(this::repaintAfterWindowChange);
    };
    pendingRepaintTask = task;
    mainHandler.postDelayed(task, Math.max(0L, delayMs));
  }

  private void applyImmersive(boolean active) {
    Window w = getWindow();
    if (w == null || !isAlive()) return;
    if (Build.VERSION.SDK_INT >= 28) {
      runQuietly(() -> {
        WindowManager.LayoutParams lp = w.getAttributes();
        if (lp != null && shouldUpdateCutoutMode(
            lp.layoutInDisplayCutoutMode,
            active,
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES,
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT)) {
          lp.layoutInDisplayCutoutMode = active
              ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
              : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
          w.setAttributes(lp);
        }
      });
    }
    if (Build.VERSION.SDK_INT >= 30) {
      WindowInsetsController ic = w.getInsetsController();
      if (ic != null) {
        int bars = WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars();
        if (active) {
          ic.hide(bars);
          ic.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        } else {
          ic.show(bars);
          applySystemBarAppearance(w, lastLightBars);
        }
      }
    } else {
      View decor = w.getDecorView();
      if (decor != null) {
        if (active) {
          decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
              | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
              | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        } else {
          decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
          applySystemBarAppearance(w, lastLightBars);
        }
      }
    }
    scheduleWindowRepaint(60L);
  }

  private void applyKeepScreenOn(boolean on) {
    Window w = getWindow();
    if (w == null) return;
    if (on) w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    else w.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
  }

  void showSiteCustomView(View view, WebChromeClient.CustomViewCallback callback) {
    runUiSafe(() -> showCustomView(view, callback));
  }

  void hideSiteCustomView() {
    runUiSafe(this::hideCustomView);
  }

  private void showCustomView(View view, WebChromeClient.CustomViewCallback callback) {
    if (view == null || !isAlive()) {
      if (callback != null) runQuietly(callback::onCustomViewHidden);
      return;
    }
    try {
      if (customView != null) hideCustomView();
      ViewGroup root = findViewById(android.R.id.content);
      if (root == null) {
        Window w = getWindow();
        root = (w != null && w.getDecorView() instanceof ViewGroup) ? (ViewGroup) w.getDecorView() : null;
      }
      if (root == null) {
        if (callback != null) runQuietly(callback::onCustomViewHidden);
        return;
      }
      if (view.getParent() instanceof ViewGroup) {
        ((ViewGroup) view.getParent()).removeView(view);
      }
      FrameLayout container = new FrameLayout(this);
      container.setBackgroundColor(Color.BLACK);
      container.setClickable(true);
      container.setFocusable(true);
      FrameLayout.LayoutParams fill = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
      container.addView(view, fill);
      root.addView(container, fill);
      customView = view;
      customViewContainer = container;
      customViewCallback = callback;
      runQuietly(() -> { applyImmersive(true); applyKeepScreenOn(true); });
      updatePipParamsAsync();
      view.requestFocus();
    } catch (Throwable ignored) {
      customView = null;
      customViewContainer = null;
      customViewCallback = null;
      if (callback != null) runQuietly(callback::onCustomViewHidden);
    }
  }

  private boolean hideCustomView() {
    if (customView == null && customViewContainer == null && customViewCallback == null) return false;
    FrameLayout container = customViewContainer;
    WebChromeClient.CustomViewCallback cb = customViewCallback;
    customView = null; customViewContainer = null; customViewCallback = null;
    if (container != null) {
      runQuietly(() -> {
        container.removeAllViews();
        ViewGroup parent = (ViewGroup) container.getParent();
        if (parent != null) parent.removeView(container);
      });
    }
    if (cb != null) runQuietly(cb::onCustomViewHidden);
    if (isAlive()) {
      runQuietly(() -> { applyImmersive(immersiveRequested); applyKeepScreenOn(keepScreenOnRequested); });
      updatePipParamsAsync();
      WebView webView = currentWebView();
      if (webView != null) webView.requestFocus();
    }
    return true;
  }

  @SuppressWarnings("deprecation")
  private String getAppVersionName() {
    try {
      PackageManager pm = getPackageManager();
      PackageInfo pi = Build.VERSION.SDK_INT >= 33
          ? pm.getPackageInfo(getPackageName(), PackageManager.PackageInfoFlags.of(0L))
          : pm.getPackageInfo(getPackageName(), 0);
      String v = pi != null ? pi.versionName : null;
      return (v != null && !v.trim().isEmpty()) ? v.trim() : "3.13.0";
    } catch (Exception e) {
      return "3.13.0";
    }
  }

  private void initNativeWebView(boolean fromOnCreate) {
    Bridge currentBridge = getBridge();
    WebView webView = currentBridge != null ? currentBridge.getWebView() : null;
    if (webView == null) return;
    if (!nativeBridgeAdded) {
      webView.addJavascriptInterface(new EasyPlayNativeBridge(), "EasyPlayNative");
      nativeBridgeAdded = true;
    }
    WebSettings ws = webView.getSettings();
    if (ws != null) {
      ws.setJavaScriptEnabled(true);
      ws.setMediaPlaybackRequiresUserGesture(false);
      ws.setDomStorageEnabled(true);
      if (Build.VERSION.SDK_INT >= 21) ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
      ws.setUseWideViewPort(true);
      ws.setLoadWithOverviewMode(true);
    }
    webView.setFocusable(true);
    webView.setFocusableInTouchMode(true);
    if (fromOnCreate && !chromeClientInstalled) {
      runQuietly(() -> {
        webView.setWebChromeClient(new BridgeWebChromeClient(currentBridge) {
          @Override public void onShowCustomView(View view, CustomViewCallback callback) { showCustomView(view, callback); }
          @Override public void onHideCustomView() { hideCustomView(); }
          @Override public void onPermissionRequest(final PermissionRequest request) {
            if (request == null) return;
            if (!isAlive()) {
              runQuietly(request::deny);
              return;
            }
            mainHandler.post(() -> {
              if (isAlive()) runQuietly(() -> handleWebPermissionRequest(request));
              else runQuietly(request::deny);
            });
          }
          @Override public void onPermissionRequestCanceled(final PermissionRequest request) {
            if (request == null) return;
            synchronized (mediaPermissionLock) {
              for (int i = pendingMediaPermissionRequests.size() - 1; i >= 0; i--) {
                if (pendingMediaPermissionRequests.get(i).request == request) {
                  pendingMediaPermissionRequests.remove(i);
                }
              }
            }
          }
        });
        chromeClientInstalled = true;
      });
    }
    if (!webViewListenerInstalled && currentBridge != null) {
      currentBridge.addWebViewListener(new WebViewListener() {
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
          runUiSafe(() -> {
            if (!isAlive()) return;
            NativeSiteEngine engine = siteEngine;
            if (engine != null && engine.isSiteOpen()) {
              engine.closeSite();
            }
            Bridge b = getBridge();
            WebView cur = b != null ? b.getWebView() : null;
            if (b != null && cur == view) {
              long now = SystemClock.uptimeMillis();
              if (now - lastRendererRecreateAtMs > 10_000L) {
                lastRendererRecreateAtMs = now;
                recreate();
              } else {
                b.reload();
              }
            } else if (cur != null) {
              cur.reload();
            }
          });
          return true;
        }
      });
      webViewListenerInstalled = true;
    }
    LocalProxyServer proxy = proxyServer;
    if (adBlocker == null) {
      NativeAdBlocker ab = new NativeAdBlocker(this);
      adBlocker = ab;
      // Defer 250k-domain disk parse until after WebView paints first frame (builtin hosts block immediately).
      mainHandler.postDelayed(() -> { if (isAlive()) ab.ensureLoaded(); }, 3500L);
    }
    if (nativeDownloader == null) {
      NativeDownloader dl = new NativeDownloader(this);
      dl.setOnActiveStateChangedListener(() -> runUiSafe(this::syncForegroundState));
      nativeDownloader = dl;
    }
    if (siteEngine == null) {
      NativeSiteEngine engine = new NativeSiteEngine(this, webView);
      if (proxy != null) engine.setProxyServer(proxy);
      engine.setAdBlocker(adBlocker);
      engine.setOnSiteOverlayChangedListener(this::updatePipParamsAsync);
      engine.setPlaybackActiveCheck(() -> {
        NativeExoPlayer ep = exoPlayer;
        return ep != null && ep.isActive();
      });
      siteEngine = engine;
    }
    if (exoPlayer == null) {
      NativeExoPlayer ep = new NativeExoPlayer(this, webView);
      ep.setOnPlayingChangedListener(playing -> {
        if (playing == lastSyncedPlaybackActive && playing == playbackActive) return;
        lastSyncedPlaybackActive = playing;
        playbackActive = playing;
        updatePipParamsAsync();
        syncForegroundState();
      });
      if (avoidDolbyVisionRequested) {
        ep.setAvoidDolbyVision(true);
      }
      exoPlayer = ep;
    }
    if (proxy != null) {
      if (stremioHost == null) {
        final NativeSiteEngine engineRef = siteEngine;
        stremioHost = new StremioHost(getAppVersionName(), engineRef::raceBlocking);
      }
      proxy.setStremioHost(stremioHost);
      proxy.setNativeDownloader(nativeDownloader);
    }
    NativeSiteEngine eng = siteEngine;
    if (isTelevision() && customView == null && (eng == null || !eng.isSiteOpen())) {
      webView.requestFocus();
    }
  }

  private void handleDeepLinkIntent(Intent intent) {
    if (intent == null) return;
    Uri data = intent.getData();
    if (data == null) return;
    String sanitized = DeepLinkSanitizer.sanitize(data.toString());
    if (sanitized.isEmpty()) return;
    pendingDeepLink = sanitized;
    dispatchPendingDeepLink(20);
  }

  private void dispatchPendingDeepLink(final int retriesLeft) {
    if (!isAlive()) return;
    runUiSafe(() -> {
      String url = pendingDeepLink;
      if (url == null || url.isEmpty()) return;
      WebView webView = currentWebView();
      String curUrl = webView != null ? webView.getUrl() : null;
      boolean loaded = webView != null && webView.getProgress() >= 100
          && curUrl != null && !curUrl.isEmpty() && !"about:blank".equalsIgnoreCase(curUrl);
      if (!loaded) {
        if (retriesLeft > 0) {
          mainHandler.postDelayed(() -> dispatchPendingDeepLink(retriesLeft - 1), 250L);
          return;
        }
        if (webView == null) return;
      }
      pendingDeepLink = null;
      String quoted = JSONObject.quote(url);
      String js = "(function(u){try{window.__easyplayPendingDeepLink=u;"
          + "window.dispatchEvent(new CustomEvent('easyplay:deeplink',{detail:u}));}catch(e){}})(" + quoted + ");";
      webView.evaluateJavascript(js, null);
    });
  }

  @SuppressWarnings("deprecation")
  private boolean isTelevision() {
    try {
      UiModeManager um = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
      if (um != null && um.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) return true;
      PackageManager pm = getPackageManager();
      if (pm != null && (pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
          || pm.hasSystemFeature(PackageManager.FEATURE_TELEVISION)
          || pm.hasSystemFeature("amazon.hardware.fire_tv"))) {
        return true;
      }
    } catch (Exception ignored) {}
    return false;
  }

  private boolean canUsePip() {
    if (Build.VERSION.SDK_INT < 26 || !isAlive()) return false;
    try {
      PackageManager pm = getPackageManager();
      return pm != null && pm.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    } catch (Exception ignored) {
      return false;
    }
  }

  static boolean shouldEnableAutoPip(
      boolean allowAuto, boolean isTv, boolean hasCustomView, boolean siteOpen) {
    return allowAuto && !isTv && !hasCustomView && !siteOpen;
  }

  private PictureInPictureParams buildPipParams(boolean allowAuto) {
    if (Build.VERSION.SDK_INT < 26) return null;
    NativeExoPlayer ep = exoPlayer;
    int exoW = (ep != null && ep.isActive()) ? ep.getVideoWidth() : 0;
    int exoH = (ep != null && ep.isActive()) ? ep.getVideoHeight() : 0;
    int aw = exoW > 0 && exoH > 0 ? exoW : (pipAspectW > 0 ? pipAspectW : 16);
    int ah = exoW > 0 && exoH > 0 ? exoH : (pipAspectH > 0 ? pipAspectH : 9);
    double ratio = (double) aw / (double) ah;
    if (ratio < 0.42d) { aw = 42; ah = 100; }
    else if (ratio > 2.38d) { aw = 238; ah = 100; }
    PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
        .setAspectRatio(new Rational(aw, ah))
        .setActions(PipApi26.buildActions(this, playbackActive));
    if (Build.VERSION.SDK_INT >= 31) {
      NativeSiteEngine engine = siteEngine;
      boolean siteOpen = engine != null && engine.isSiteOpen();
      builder.setAutoEnterEnabled(shouldEnableAutoPip(allowAuto, isTelevision(), customView != null, siteOpen));
      builder.setSeamlessResizeEnabled(true);
    }
    return builder.build();
  }

  /** One updater per activity so the launch check and the Settings button share state. */
  private volatile AppUpdater appUpdater;
  private AppUpdater updater() {
    AppUpdater u = appUpdater;
    if (u == null) {
      synchronized (this) {
        u = appUpdater;
        if (u == null) {
          u = new AppUpdater(this);
          u.setListener(json -> {
            if (json != null && !json.isEmpty() && isAlive() && currentWebView() != null) {
              evalJs("window.dispatchEvent(new CustomEvent('easyplay:update',{detail:" + json + "}))");
            }
          });
          appUpdater = u;
        }
      }
    }
    return u;
  }

  private void updatePipParamsAsync() {
    if (Build.VERSION.SDK_INT < 26 || !canUsePip()) return;
    runUiSafe(() -> {
      if (Build.VERSION.SDK_INT >= 31 || (Build.VERSION.SDK_INT >= 26 && isInPictureInPictureMode())) {
        PictureInPictureParams params = buildPipParams(playbackActive && autoPipEnabled);
        if (params != null) setPictureInPictureParams(params);
      }
    });
  }

  private static final class PipApi26 {
    static List<RemoteAction> buildActions(Context ctx, boolean playing) {
      List<RemoteAction> actions = new ArrayList<>(3);
      if (Build.VERSION.SDK_INT < 26 || ctx == null) return actions;
      actions.add(makeAction(ctx, PIP_CMD_REWIND, android.R.drawable.ic_media_rew, "Rewind 10s", "Seek backward 10 seconds"));
      actions.add(makeAction(ctx, PIP_CMD_TOGGLE,
          playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
          playing ? "Pause" : "Play",
          playing ? "Pause playback" : "Resume playback"));
      actions.add(makeAction(ctx, PIP_CMD_FORWARD, android.R.drawable.ic_media_ff, "Forward 10s", "Seek forward 10 seconds"));
      return actions;
    }

    private static RemoteAction makeAction(Context ctx, int cmd, int iconRes, String title, String contentDesc) {
      Intent intent = new Intent(ACTION_PIP_CONTROL).setPackage(ctx.getPackageName()).putExtra(EXTRA_PIP_CMD, cmd);
      int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
      PendingIntent pi = PendingIntent.getBroadcast(ctx, cmd, intent, flags);
      return new RemoteAction(Icon.createWithResource(ctx, iconRes), title, contentDesc, pi);
    }
  }

  @SuppressWarnings("deprecation")
  private Display resolveActiveDisplay() {
    if (Build.VERSION.SDK_INT >= 30) {
      try {
        Display d = getDisplay();
        if (d != null) return d;
      } catch (Exception ignored) {}
    }
    WindowManager wm = getWindowManager();
    return wm != null ? wm.getDefaultDisplay() : null;
  }

  @SuppressWarnings("deprecation")
  private static int[] readSupportedHdrTypeCodes(Display display) {
    if (display == null) return new int[0];
    if (Build.VERSION.SDK_INT >= 34) {
      try {
        Display.Mode cur = display.getMode();
        int[] curTypes = cur != null ? cur.getSupportedHdrTypes() : null;
        if (curTypes != null && curTypes.length > 0) return curTypes;
        Display.Mode[] modes = display.getSupportedModes();
        if (modes != null) {
          for (Display.Mode m : modes) {
            int[] mt = m != null ? m.getSupportedHdrTypes() : null;
            if (mt != null && mt.length > 0) return mt;
          }
        }
      } catch (Exception ignored) {}
    }
    if (Build.VERSION.SDK_INT >= 24) {
      try {
        Display.HdrCapabilities caps = display.getHdrCapabilities();
        int[] legacy = caps != null ? caps.getSupportedHdrTypes() : null;
        if (legacy != null) return legacy;
      } catch (Exception ignored) {}
    }
    return new int[0];
  }

  private String buildDisplayCapabilitiesJson() {
    try {
      Display display = resolveActiveDisplay();
      JSONArray hdrTypes = new JSONArray();
      Set<String> seenHdr = new LinkedHashSet<>();
      double maxRefresh = 60.0d;
      int width = 0;
      int height = 0;
      boolean hdr = false;

      if (display != null) {
        if (Build.VERSION.SDK_INT >= 24) {
          for (int t : readSupportedHdrTypeCodes(display)) {
            String label = null;
            if (t == Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION) label = "dolby-vision";
            else if (t == Display.HdrCapabilities.HDR_TYPE_HDR10) label = "hdr10";
            else if (t == Display.HdrCapabilities.HDR_TYPE_HLG) label = "hlg";
            else if (t == Display.HdrCapabilities.HDR_TYPE_HDR10_PLUS) label = "hdr10+";
            if (label != null && seenHdr.add(label)) hdrTypes.put(label);
          }
        }
        hdr = hdrTypes.length() > 0 || (Build.VERSION.SDK_INT >= 26 && display.isHdr());
        if (Build.VERSION.SDK_INT >= 23) {
          Display.Mode cur = display.getMode();
          if (cur != null) {
            width = cur.getPhysicalWidth();
            height = cur.getPhysicalHeight();
            if (cur.getRefreshRate() > 0f) maxRefresh = cur.getRefreshRate();
          }
          Display.Mode[] modes = display.getSupportedModes();
          if (modes != null) {
            for (Display.Mode m : modes) {
              if (m != null && m.getRefreshRate() > maxRefresh) maxRefresh = m.getRefreshRate();
            }
          }
        } else {
          float rr = display.getRefreshRate();
          if (rr > 0f) maxRefresh = rr;
        }
      }
      if (width <= 0 || height <= 0) {
        DisplayMetrics dm = getResources() != null ? getResources().getDisplayMetrics() : null;
        if (dm != null) {
          width = dm.widthPixels;
          height = dm.heightPixels;
        }
      }
      double roundedRefresh = Math.round(maxRefresh * 100.0d) / 100.0d;
      return new JSONObject()
          .put("hdr", hdr)
          .put("hdrTypes", hdrTypes)
          .put("maxRefreshRate", roundedRefresh > 0.0d ? roundedRefresh : 60.0d)
          .put("width", Math.max(0, width))
          .put("height", Math.max(0, height))
          .toString();
    } catch (Exception ignored) {
      return "{\"hdr\":false,\"hdrTypes\":[],\"maxRefreshRate\":60,\"width\":0,\"height\":0}";
    }
  }

  private String stremioManifestUrl(boolean lanOnly) {
    try {
      LocalProxyServer proxy = proxyServer;
      if (proxy != null && stremioHost != null) {
        String lan = proxy.getLanBaseUrl();
        String base = lanOnly ? lan : (lan.isEmpty() ? proxy.getBaseUrl() : lan);
        return base.isEmpty() ? "" : base + "/stremio/manifest.json";
      }
    } catch (Exception ignored) {}
    return "";
  }

  private interface EngineOp { void run(NativeSiteEngine e); }
  private void withEngine(EngineOp op) { runQuietly(() -> { NativeSiteEngine e = siteEngine; if (e != null) op.run(e); }); }

  private void updatePlaybackActive(final boolean active) {
    if (active == lastSyncedPlaybackActive && autoPipEnabled == lastAutoPipState) {
      return;
    }
    lastSyncedPlaybackActive = active;
    lastAutoPipState = autoPipEnabled;
    playbackActive = active;
    NativeExoPlayer ep = exoPlayer;
    boolean exoActive = ep != null && ep.isActive();
    if (active && !exoActive) requestPlaybackAudioFocus();
    else abandonPlaybackAudioFocus();
    updatePipParamsAsync();
    syncForegroundState();
  }

  @SuppressWarnings("deprecation")
  private void syncLanWifiLock(boolean enabled) {
    synchronized (wifiLockGuard) {
      try {
        if (enabled) {
          if (lanWifiLock == null) {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
              WifiManager.WifiLock wl = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "easyplay-lan");
              wl.setReferenceCounted(false);
              lanWifiLock = wl;
            }
          }
          if (lanWifiLock != null && !lanWifiLock.isHeld()) {
            lanWifiLock.acquire();
          }
        } else if (lanWifiLock != null) {
          if (lanWifiLock.isHeld()) lanWifiLock.release();
          lanWifiLock = null;
        }
      } catch (Exception ignored) {}
    }
  }

  private void syncForegroundState() {
    if (!isAlive()) return;
    LocalProxyServer proxy = proxyServer;
    boolean lan = proxy != null && proxy.isLanExposed();
    syncLanWifiLock(lan);
    NativeDownloader dl = nativeDownloader;
    boolean dlActive = dl != null && dl.hasActiveDownloads();
    boolean media = playbackActive;
    boolean dataSync = lan || dlActive;
    boolean inForeground = activityResumed && !activityStopped;
    Runnable prev = pendingForegroundSyncTask;
    if (prev != null) {
      mainHandler.removeCallbacks(prev);
      pendingForegroundSyncTask = null;
    }
    if (media || dataSync) {
      EasyPlayForegroundService.sync(this, media, dataSync, inForeground);
      return;
    }
    Runnable stopTask = () -> {
      pendingForegroundSyncTask = null;
      if (!isAlive()) return;
      LocalProxyServer curProxy = proxyServer;
      boolean curLan = curProxy != null && curProxy.isLanExposed();
      NativeDownloader curDl = nativeDownloader;
      boolean curDlActive = curDl != null && curDl.hasActiveDownloads();
      if (!playbackActive && !curLan && !curDlActive) {
        EasyPlayForegroundService.sync(this, false, false, activityResumed && !activityStopped);
      }
    };
    pendingForegroundSyncTask = stopTask;
    mainHandler.postDelayed(stopTask, 300L);
  }

  private void applyOrientationInternal(final String mode) {
    runUiSafe(() -> {
      boolean inPip = Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode();
      boolean inMultiWin = Build.VERSION.SDK_INT >= 24 && isInMultiWindowMode();
      if (!shouldAllowOrientationChange(isTelevision(), isAlive(), inPip, inMultiWin)) return;
      int target = resolveRequestedOrientation(mode);
      if (getRequestedOrientation() != target) {
        setRequestedOrientation(target);
      }
      scheduleWindowRepaint(120L);
    });
  }

  private class EasyPlayNativeBridge {
    @JavascriptInterface public void setKeepScreenOn(final boolean on) {
      keepScreenOnRequested = on;
      runUiSafe(() -> applyKeepScreenOn(on || customView != null));
    }

    @JavascriptInterface public void setImmersive(final boolean active) {
      immersiveRequested = active;
      runUiSafe(() -> applyImmersive(active || customView != null));
    }

    @JavascriptInterface public void setScreenBrightness(final float level) {
      runUiSafe(() -> {
        Window w = getWindow();
        if (w == null) return;
        WindowManager.LayoutParams lp = w.getAttributes();
        if (lp == null) return;
        lp.screenBrightness = (level < 0f || Float.isNaN(level) || Float.isInfinite(level))
            ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            : Math.max(0.01f, Math.min(1.0f, level));
        w.setAttributes(lp);
      });
    }

    @JavascriptInterface public void setOrientation(final String mode) {
      applyOrientationInternal(mode);
    }

    @JavascriptInterface public boolean enterPictureInPicture() { return enterPictureInPicture(16, 9); }

    @JavascriptInterface public boolean enterPictureInPicture(final int w, final int h) {
      if (!canUsePip()) return false;
      if (w > 0 && h > 0) { pipAspectW = w; pipAspectH = h; }
      runUiSafe(() -> {
        if (Build.VERSION.SDK_INT >= 26 && !isInPictureInPictureMode()) {
          PictureInPictureParams params = buildPipParams(autoPipEnabled && playbackActive);
          if (params != null) enterPictureInPictureMode(params);
        }
      });
      return true;
    }

    @JavascriptInterface public void setPlaybackActive(final boolean active) {
      updatePlaybackActive(active);
    }

    @JavascriptInterface public void setPlaybackActive(final boolean active, final boolean autoPip) {
      if (active) autoPipEnabled = autoPip;
      updatePlaybackActive(active);
    }

    @JavascriptInterface public void setNowPlaying(final String title, final String subtitle, final boolean playing) {
      runQuietly(() -> updatePlaybackActive(playing));
    }

    @JavascriptInterface public String discoverServers() {
      try {
        if (!nsdDiscoveryActive && !nsdDiscoveryStarting) startNsdDiscovery();
        JSONArray arr = new JSONArray();
        for (DiscoveredServer srv : discoveredServers.values()) {
          if (srv == null) continue;
          arr.put(new JSONObject().put("name", srv.name).put("url", srv.url).put("host", srv.host).put("port", srv.port));
        }
        return arr.toString();
      } catch (Exception ignored) {
        return "[]";
      }
    }

    @JavascriptInterface public boolean isTv() { return isTelevision(); }
    @JavascriptInterface public String getStremioAddonUrl() { return stremioManifestUrl(false); }
    @JavascriptInterface public String getStremioLanUrl() { return stremioManifestUrl(true); }
    @JavascriptInterface public boolean isLanProxyEnabled() {
      LocalProxyServer proxy = proxyServer;
      return proxy != null && proxy.isLanExposed();
    }
    @JavascriptInterface public boolean setLanProxyEnabled(final boolean enabled) {
      LocalProxyServer proxy = proxyServer;
      if (proxy == null) return false;
      try {
        proxy.setLanBindEnabled(enabled);
        syncForegroundState();
        return proxy.isLanExposed() == enabled;
      } catch (Exception ignored) {
        return false;
      }
    }
    @JavascriptInterface public boolean hasSiteEngine() { return siteEngine != null; }

    @JavascriptInterface public String getProxyBaseUrl() {
      try { LocalProxyServer proxy = proxyServer; return proxy != null ? proxy.getBaseUrl() : ""; }
      catch (Exception ignored) { return ""; }
    }

    @JavascriptInterface public void raceSites(String reqId, String payloadJson) { withEngine(e -> { if (reqId != null && payloadJson != null) e.raceSites(reqId, payloadJson); }); }
    @JavascriptInterface public void probeHosts(String reqId, String hostsJson) { withEngine(e -> { if (reqId != null && hostsJson != null) e.probeHosts(reqId, hostsJson); }); }
    @JavascriptInterface public void cancelRace(String reqId) { withEngine(e -> { if (reqId != null) e.cancelRace(reqId); }); }
    @JavascriptInterface public void openSite(String url, String title, String metaJson) { withEngine(e -> { if (url != null) e.openSite(url, title, metaJson); }); }
    @JavascriptInterface public void closeSite() { withEngine(NativeSiteEngine::closeSite); }

    @JavascriptInterface public boolean openExternalPlayer(final String url, final String title, final String pkg) {
      return openExternalPlayerWithSubs(url, title, pkg, null);
    }

    @JavascriptInterface public boolean openExternalPlayerWithSubs(final String url, final String title, final String pkg, final String subsJson) {
      if (url == null || (!url.regionMatches(true, 0, "http://", 0, 7)
          && !url.regionMatches(true, 0, "https://", 0, 8))) return false;
      try {
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(Uri.parse(url), "video/*");
        if (title != null && !title.trim().isEmpty()) {
          intent.putExtra("title", title.trim());
          intent.putExtra("name", title.trim());
        }
        if (subsJson != null && !subsJson.trim().isEmpty()) {
          try {
            org.json.JSONArray arr = new org.json.JSONArray(subsJson);
            java.util.ArrayList<Uri> subUris = new java.util.ArrayList<>();
            for (int i = 0; i < arr.length() && subUris.size() < 8; i++) {
              String su = arr.optString(i, "").trim();
              if (su.regionMatches(true, 0, "http://", 0, 7) || su.regionMatches(true, 0, "https://", 0, 8)) {
                subUris.add(Uri.parse(su));
              }
            }
            if (!subUris.isEmpty()) {
              intent.putExtra("subtitles_location", subUris.get(0));
              intent.putExtra("subs", subUris.toArray(new android.os.Parcelable[0]));
            }
          } catch (Exception ignored) {}
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (pkg != null && !pkg.trim().isEmpty()) {
          intent.setPackage(pkg.trim());
          try {
            startActivity(intent);
            return true;
          } catch (Exception ignored) {
            intent.setPackage(null);
          }
        }
        startActivity(Intent.createChooser(intent, "Open with video player"));
        return true;
      } catch (Exception ignored) {
        return false;
      }
    }

    @JavascriptInterface public boolean hasExoPlayer() { return exoPlayer != null; }
    @JavascriptInterface public void exoPrewarm() { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.prewarm(); }
    @JavascriptInterface public void warmSiteEngine() { withEngine(NativeSiteEngine::warmWebView); }
    @JavascriptInterface public void proxyPrewarm(final String url, final String headersJson) {
      LocalProxyServer proxy = proxyServer;
      if (proxy == null || url == null || url.trim().isEmpty()) return;
      Map<String, String> hdrs = new LinkedHashMap<>(4);
      if (headersJson != null && !headersJson.trim().isEmpty()) {
        try {
          org.json.JSONObject obj = new org.json.JSONObject(headersJson);
          java.util.Iterator<String> it = obj.keys();
          int count = 0;
          while (it.hasNext() && count < 8) {
            String k = it.next();
            String v = obj.optString(k, "").trim();
            if (!v.isEmpty()) {
              hdrs.put(k, v);
              count += 1;
            }
          }
        } catch (Exception ignored) {}
      }
      proxy.prewarm(url.trim(), hdrs);
    }
    @JavascriptInterface public boolean exoLoad(String url, String headersJson, double startSec, boolean live) {
      return exoLoad(url, headersJson, startSec, live, null);
    }
    @JavascriptInterface public boolean exoLoadWithType(String url, String headersJson, double startSec, boolean live, String streamType) {
      return exoLoadWithId(url, headersJson, startSec, live, streamType, 0L);
    }
    @JavascriptInterface public boolean exoLoadWithId(String url, String headersJson, double startSec, boolean live, String streamType, long loadId) {
      NativeExoPlayer ep = exoPlayer;
      if (ep == null) return false;
      NativeSiteEngine engine = siteEngine;
      if (engine != null) engine.trimMemoryForPlayback();
      abandonPlaybackAudioFocus();
      return ep.load(url, headersJson, startSec, live, streamType, loadId);
    }
    @JavascriptInterface public boolean exoLoad(String url, String headersJson, double startSec, boolean live, String streamType) {
      return exoLoadWithId(url, headersJson, startSec, live, streamType, 0L);
    }
    @JavascriptInterface public void exoPlay() { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.play(); }
    @JavascriptInterface public void exoPause() { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.pause(); }
    @JavascriptInterface public void exoSeek(double sec) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.seek(sec); }
    @JavascriptInterface public void exoSetSpeed(double speed) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setSpeed(speed); }
    @JavascriptInterface public void exoSetVolume(double vol, int boostPct) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setVolume(vol, boostPct); }
    @JavascriptInterface public void exoSetZoom(String mode) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setZoom(mode); }
    @JavascriptInterface public void exoSetPinch(float scale, float panX, float panY) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setPinch(scale, panX, panY); }
    @JavascriptInterface public void exoSetViewportInsets(int top, int right, int bottom, int left) {
      NativeExoPlayer ep = exoPlayer;
      if (ep != null) ep.setViewportInsets(top, right, bottom, left);
    }
    @JavascriptInterface public void exoSetQuality(int maxHeight, int trackIdx) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setQuality(maxHeight, trackIdx); }
    @JavascriptInterface public void exoSetAudioTrack(int trackIdx) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setAudioTrack(trackIdx); }
    @JavascriptInterface public void exoSetSubtitleTrack(int trackIdx) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setSubtitleTrack(trackIdx); }
    @JavascriptInterface public void exoStop() { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.stop(); }
    @JavascriptInterface public void exoSetAudioDsp(String json) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setAudioDsp(json); }
    @JavascriptInterface public void exoSetVideoFilter(String json) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setVideoFilter(json); }
    @JavascriptInterface public void exoSetFrameRateMatch(boolean enabled) { NativeExoPlayer ep = exoPlayer; if (ep != null) ep.setFrameRateMatch(enabled); }
    @JavascriptInterface public void exoSetVoiceChat(final boolean active) {
      if (active) abandonPlaybackAudioFocus();
      NativeExoPlayer ep = exoPlayer;
      if (ep != null) ep.setVoiceChat(active);
    }
    @JavascriptInterface public void setAvoidDolbyVision(final boolean avoid) {
      avoidDolbyVisionRequested = avoid;
      NativeExoPlayer ep = exoPlayer;
      if (ep != null) ep.setAvoidDolbyVision(avoid);
    }
    @JavascriptInterface public boolean isAvoidDolbyVision() {
      NativeExoPlayer ep = exoPlayer;
      return ep != null ? ep.isAvoidDolbyVision() : avoidDolbyVisionRequested;
    }
    @JavascriptInterface public String exoGetCacheStats() {
      NativeExoPlayer ep = exoPlayer;
      return ep != null ? ep.getCacheStatsJson() : "{\"hits\":0,\"misses\":0,\"cachedBytes\":0}";
    }
    @JavascriptInterface public String getDisplayCapabilities() { return buildDisplayCapabilitiesJson(); }

    /** Force a GitHub release check (Settings → Updates). Returns the JSON status right after starting. */
    @JavascriptInterface public String checkForUpdate() {
      AppUpdater u = updater();
      u.check(true);
      return u.statusJson();
    }

    /** Current updater state: current/latest/available/error/downloaded, for the Settings screen. */
    @JavascriptInterface public String getUpdateStatus() { return updater().statusJson(); }

    /** Install an APK the updater already downloaded and signature-verified. */
    @JavascriptInterface public boolean installUpdate() { return updater().installReady(); }

    /** Start SSDP discovery for DLNA / Chromecast devices; result arrives via window.__epCastScanDone. */
    @JavascriptInterface public void castScan(final String reqId) {
      if (reqId == null || castExecutor.isShutdown()) return;
      try {
        castExecutor.execute(() -> {
          String json = NativeCast.discoverJson(getApplicationContext());
          evalJs("window.__epCastScanDone && window.__epCastScanDone(" + JSONObject.quote(reqId) + "," + json + ")");
        });
      } catch (Exception ignored) {}
    }

    /** Cast a stream URL to a DLNA MediaRenderer or Chromecast; result via window.__epCastDone. */
    @JavascriptInterface public void castTo(final String reqId, final String payloadJson) {
      if (reqId == null || castExecutor.isShutdown()) return;
      try {
        castExecutor.execute(() -> {
          String json = NativeCast.castFromPayload(payloadJson == null ? "{}" : payloadJson);
          evalJs("window.__epCastDone && window.__epCastDone(" + JSONObject.quote(reqId) + "," + json + ")");
        });
      } catch (Exception ignored) {}
    }

    /** Ensure the stream proxy is reachable on the Wi-Fi LAN and return its base URL for casts. */
    @JavascriptInterface public String getCastProxyBase() {
      try {
        LocalProxyServer proxy = proxyServer;
        if (proxy == null) return "";
        if (!proxy.isLanExposed()) proxy.setLanBindEnabled(true);
        syncForegroundState();
        return proxy.getLanBaseUrl();
      } catch (Exception ignored) {
        return "";
      }
    }

    @JavascriptInterface public int getAdblockDomains() {
      NativeAdBlocker ab = adBlocker;
      return ab != null ? ab.size() : 0;
    }
    @JavascriptInterface public boolean refreshAdblock() {
      NativeAdBlocker ab = adBlocker;
      return ab != null && ab.triggerRefresh();
    }

    @JavascriptInterface public boolean hasNativeDownloader() { return nativeDownloader != null; }
    @JavascriptInterface public String downloadList() {
      NativeDownloader dl = nativeDownloader;
      return dl != null ? dl.listJson() : "[]";
    }
    @JavascriptInterface public String downloadAdd(String payloadJson) {
      NativeDownloader dl = nativeDownloader;
      return dl != null ? dl.add(payloadJson) : "{\"error\":\"downloader unavailable\"}";
    }
    @JavascriptInterface public boolean downloadPause(String id) {
      NativeDownloader dl = nativeDownloader;
      return dl != null && dl.pause(id);
    }
    @JavascriptInterface public boolean downloadResume(String id) {
      NativeDownloader dl = nativeDownloader;
      return dl != null && dl.resume(id);
    }
    @JavascriptInterface public boolean downloadRemove(String id, boolean keepFile) {
      NativeDownloader dl = nativeDownloader;
      return dl != null && dl.remove(id, keepFile);
    }
    @JavascriptInterface public String downloadFileUrl(String id) {
      LocalProxyServer proxy = proxyServer;
      if (proxy == null || id == null || id.trim().isEmpty()) return "";
      String base = proxy.getBaseUrl();
      return base.isEmpty() ? "" : (base + "/api/downloads/" + Uri.encode(id.trim()) + "/file");
    }

    @JavascriptInterface
    @SuppressWarnings("deprecation")
    public void setSystemBarColor(final String hex, final boolean lightBars) {
      if (hex == null || hex.trim().isEmpty()) return;
      final String colorStr = hex.trim();
      lastLightBars = lightBars;
      runUiSafe(() -> {
        Window w = getWindow();
        if (w != null && Build.VERSION.SDK_INT >= 21) {
          int c = Color.parseColor(colorStr);
          w.setStatusBarColor(c);
          w.setNavigationBarColor(c);
          applySystemBarAppearance(w, lightBars);
        }
      });
    }
  }

  @Override
  @SuppressWarnings("deprecation")
  protected void onCreate(Bundle savedInstanceState) {
    try {
      LocalProxyServer.setLowRamMode(isLowRamDevice());
      LocalProxyServer server = new LocalProxyServer();
      server.start();
      proxyServer = server;
    } catch (Exception ignored) {
      proxyServer = null;
    }
    super.onCreate(savedInstanceState);
    initNativeWebView(true);
    handleDeepLinkIntent(getIntent());
    registerNoisyAudioReceiver();
    runQuietly(() -> updater().checkSoon(800L, true));
    Window w = getWindow();
    if (w != null && Build.VERSION.SDK_INT >= 21) {
      w.setStatusBarColor(0xFF0E0C13);
      w.setNavigationBarColor(0xFF131019);
      applySystemBarAppearance(w, false);
    }
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    handleDeepLinkIntent(intent);
  }

  static boolean shouldPauseOnPipExit(boolean hasWindowFocus, boolean resumed, boolean stopped, boolean wasInPip) {
    if (!wasInPip || resumed) return false;
    return stopped || !hasWindowFocus;
  }

  private void cancelPipDismissCheck() {
    Runnable prev = pipDismissCheckTask;
    pipDismissCheckTask = null;
    if (prev != null) mainHandler.removeCallbacks(prev);
  }

  private void handlePipDismissed() {
    if (!pipExitPendingPause && !wasInPipMode) return;
    pipExitPendingPause = false;
    wasInPipMode = false;
    cancelPipDismissCheck();
    unregisterPipControlReceiver();
    lastSyncedPlaybackActive = false;
    playbackActive = false;
    NativeExoPlayer ep = exoPlayer;
    if (ep != null) {
      ep.setInPipMode(false);
      ep.pause();
    }
    abandonPlaybackAudioFocus();
    evalJs("(function(){try{"
        + "document.querySelectorAll('video,audio').forEach(function(m){try{m.pause()}catch(e){}});"
        + "window.dispatchEvent(new CustomEvent('easyplay:pip-dismissed',{detail:{dismissed:true}}));"
        + "window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:false}));"
        + "window.dispatchEvent(new CustomEvent('easyplay:pause'));"
        + "}catch(e){}})()");
  }

  @Override
  public void onStart() {
    super.onStart();
    activityStopped = false;
    initNativeWebView(false);
    registerPipControlReceiver();
    mainHandler.postDelayed(() -> {
      if (isAlive() && !nsdDiscoveryActive && !nsdDiscoveryStarting) startNsdDiscovery();
    }, 500L);
    if (pendingDeepLink != null) dispatchPendingDeepLink(12);
  }

  @Override
  public void onResume() {
    super.onResume();
    activityResumed = true;
    activityStopped = false;
    pipExitPendingPause = false;
    cancelPipDismissCheck();
    if (Build.VERSION.SDK_INT >= 24 && !isInPictureInPictureMode()) {
      wasInPipMode = false;
      NativeExoPlayer ep = exoPlayer;
      if (ep != null) ep.setInPipMode(false);
    }
    NativeExoPlayer epResume = exoPlayer;
    if (epResume != null && epResume.isActive()) {
      epResume.onActivityResumed();
    }
    runQuietly(() -> updater().checkSoon(1500L));
  }

  @Override
  public void onPause() {
    super.onPause();
    activityResumed = false;
    if (Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode()) {
      wasInPipMode = true;
    }
  }

  @Override
  public void onStop() {
    super.onStop();
    stopNsdDiscovery();
    if (!isChangingConfigurations()) {
      activityStopped = true;
      activityResumed = false;
    }
    boolean inPip = Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode();
    if (!inPip) {
      if (!isChangingConfigurations() && (pipExitPendingPause || wasInPipMode)) {
        handlePipDismissed();
      } else {
        unregisterPipControlReceiver();
        NativeExoPlayer ep = exoPlayer;
        if (ep != null) ep.pause();
        if (!isChangingConfigurations()) {
          lastSyncedPlaybackActive = false;
          playbackActive = false;
          if (ep == null || !ep.isVoiceChatActive()) {
            evalJs("(function(){try{"
                + "document.querySelectorAll('video,audio').forEach(function(m){try{if(!m.paused)m.pause();}catch(e){}});"
                + "window.dispatchEvent(new CustomEvent('easyplay:pause'));"
                + "}catch(e){}})()");
            NativeSiteEngine engine = siteEngine;
            if (engine != null) engine.pauseSiteMedia();
          }
          abandonPlaybackAudioFocus();
        }
      }
      if (!isChangingConfigurations()) syncForegroundState();
    }
  }

  static boolean isTrustedAppOrigin(String scheme, String host) {
    String s = scheme != null ? scheme.toLowerCase(Locale.US) : "";
    String h = host != null ? host.toLowerCase(Locale.US) : "";
    return ("http".equals(s) || "https".equals(s) || "capacitor".equals(s))
        && ("localhost".equals(h) || "127.0.0.1".equals(h));
  }

  static boolean isTrustedAppOrigin(Uri origin) {
    if (origin == null) return false;
    return isTrustedAppOrigin(origin.getScheme(), origin.getHost());
  }

  static List<String> resolveGrantedMediaResources(
      String[] requestedResources, boolean hasCameraPermission, boolean hasAudioPermission) {
    List<String> granted = new ArrayList<>();
    if (requestedResources == null) return granted;
    for (String res : requestedResources) {
      if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res) && hasCameraPermission) {
        if (!granted.contains(res)) granted.add(res);
      } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res) && hasAudioPermission) {
        if (!granted.contains(res)) granted.add(res);
      }
    }
    return granted;
  }

  private void drainAllPendingMediaRequests(boolean forceDeny) {
    List<PendingMediaRequest> drained;
    synchronized (mediaPermissionLock) {
      drained = new ArrayList<>(pendingMediaPermissionRequests);
      pendingMediaPermissionRequests.clear();
      mediaPermissionRequestInFlight = false;
      inFlightMediaPermissions.clear();
    }
    for (PendingMediaRequest item : drained) {
      if (item == null || item.request == null) continue;
      if (forceDeny) {
        runQuietly(item.request::deny);
      } else {
        boolean hasCamera = ContextCompat.checkSelfPermission(this, android.Manifest.permission.CAMERA)
            == PackageManager.PERMISSION_GRANTED;
        boolean hasAudio = ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO)
            == PackageManager.PERMISSION_GRANTED;
        List<String> granted = resolveGrantedMediaResources(item.resources, hasCamera, hasAudio);
        runQuietly(() -> {
          if (granted.isEmpty()) item.request.deny();
          else item.request.grant(granted.toArray(new String[0]));
        });
      }
    }
  }

  private void handleWebPermissionRequest(final PermissionRequest request) {
    if (!isTrustedAppOrigin(request.getOrigin())) {
      runQuietly(request::deny);
      return;
    }
    String[] raw = request.getResources();
    if (raw == null || raw.length == 0) {
      runQuietly(request::deny);
      return;
    }
    List<String> grantResources = new ArrayList<>();
    List<String> missingAndroidPerms = new ArrayList<>();
    for (String r : raw) {
      if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) {
        if (!grantResources.contains(r)) grantResources.add(r);
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
            && !missingAndroidPerms.contains(android.Manifest.permission.CAMERA)) {
          missingAndroidPerms.add(android.Manifest.permission.CAMERA);
        }
      } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) {
        if (!grantResources.contains(r)) grantResources.add(r);
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
            && !missingAndroidPerms.contains(android.Manifest.permission.RECORD_AUDIO)) {
          missingAndroidPerms.add(android.Manifest.permission.RECORD_AUDIO);
        }
      }
    }
    if (grantResources.isEmpty()) {
      runQuietly(request::deny);
      return;
    }
    if (missingAndroidPerms.isEmpty()) {
      runQuietly(() -> request.grant(grantResources.toArray(new String[0])));
      return;
    }
    boolean shouldRequestPrompt = false;
    synchronized (mediaPermissionLock) {
      pendingMediaPermissionRequests.add(new PendingMediaRequest(request, grantResources.toArray(new String[0])));
      if (!mediaPermissionRequestInFlight) {
        mediaPermissionRequestInFlight = true;
        inFlightMediaPermissions.clear();
        inFlightMediaPermissions.addAll(missingAndroidPerms);
        shouldRequestPrompt = true;
      }
    }
    if (shouldRequestPrompt) {
      try {
        ActivityCompat.requestPermissions(this, missingAndroidPerms.toArray(new String[0]), REQ_MEDIA_PERMISSIONS);
      } catch (Exception ignored) {
        drainAllPendingMediaRequests(true);
      }
    }
  }

  @Override
  @SuppressWarnings("deprecation")
  public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    if (requestCode != REQ_MEDIA_PERMISSIONS) return;
    boolean hasCamera = ContextCompat.checkSelfPermission(this, android.Manifest.permission.CAMERA)
        == PackageManager.PERMISSION_GRANTED;
    boolean hasAudio = ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO)
        == PackageManager.PERMISSION_GRANTED;

    List<PendingMediaRequest> readyToResolve = new ArrayList<>();
    List<String> nextMissingPerms = new ArrayList<>();
    synchronized (mediaPermissionLock) {
      mediaPermissionRequestInFlight = false;
      Set<String> promptedNow = new HashSet<>(inFlightMediaPermissions);
      inFlightMediaPermissions.clear();

      Iterator<PendingMediaRequest> it = pendingMediaPermissionRequests.iterator();
      while (it.hasNext()) {
        PendingMediaRequest item = it.next();
        List<String> neededUnprompted = new ArrayList<>();
        if (item.resources != null) {
          for (String res : item.resources) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                && !hasCamera
                && !promptedNow.contains(android.Manifest.permission.CAMERA)) {
              neededUnprompted.add(android.Manifest.permission.CAMERA);
            } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                && !hasAudio
                && !promptedNow.contains(android.Manifest.permission.RECORD_AUDIO)) {
              neededUnprompted.add(android.Manifest.permission.RECORD_AUDIO);
            }
          }
        }
        if (neededUnprompted.isEmpty()) {
          readyToResolve.add(item);
          it.remove();
        } else {
          for (String p : neededUnprompted) {
            if (!nextMissingPerms.contains(p)) nextMissingPerms.add(p);
          }
        }
      }

      if (!nextMissingPerms.isEmpty()) {
        mediaPermissionRequestInFlight = true;
        inFlightMediaPermissions.addAll(nextMissingPerms);
      }
    }

    for (PendingMediaRequest item : readyToResolve) {
      if (item == null || item.request == null) continue;
      runQuietly(() -> {
        List<String> granted = resolveGrantedMediaResources(item.resources, hasCamera, hasAudio);
        if (granted.isEmpty()) item.request.deny();
        else item.request.grant(granted.toArray(new String[0]));
      });
    }

    if (!nextMissingPerms.isEmpty() && isAlive()) {
      try {
        ActivityCompat.requestPermissions(this, nextMissingPerms.toArray(new String[0]), REQ_MEDIA_PERMISSIONS);
      } catch (Exception ignored) {
        drainAllPendingMediaRequests(true);
      }
    } else if (!nextMissingPerms.isEmpty()) {
      drainAllPendingMediaRequests(true);
    }
  }

  @Override
  public void onDestroy() {
    drainAllPendingMediaRequests(true);
    stopNsdDiscovery();
    unregisterNoisyAudioReceiver();
    unregisterPipControlReceiver();
    cancelPipDismissCheck();
    pendingRepaintTask = null;
    pendingForegroundSyncTask = null;
    abandonPlaybackAudioFocus();
    mainHandler.removeCallbacksAndMessages(null);
    runQuietly(this::hideCustomView);
    runQuietly(() -> {
      WebView webView = currentWebView();
      if (webView != null && nativeBridgeAdded) {
        webView.removeJavascriptInterface("EasyPlayNative");
        nativeBridgeAdded = false;
      }
    });
    NativeExoPlayer ep = exoPlayer; exoPlayer = null;
    if (ep != null) {
      runQuietly(ep::pause);
      runQuietly(ep::destroy);
    }
    NativeDownloader dl = nativeDownloader; nativeDownloader = null;
    if (dl != null) runQuietly(dl::destroy);
    NativeAdBlocker ab = adBlocker; adBlocker = null;
    if (ab != null) runQuietly(ab::destroy);
    NativeSiteEngine engine = siteEngine; siteEngine = null;
    if (engine != null) runQuietly(engine::destroy);
    runQuietly(castExecutor::shutdownNow);
    StremioHost host = stremioHost; stremioHost = null;
    LocalProxyServer proxy = proxyServer; proxyServer = null;
    if (proxy != null) runQuietly(() -> { proxy.setStremioHost(null); proxy.setNativeDownloader(null); });
    if (host != null) runQuietly(host::stop);
    if (proxy != null) runQuietly(proxy::stop);
    runQuietly(() -> syncLanWifiLock(false));
    runQuietly(() -> EasyPlayForegroundService.sync(this, false, false, false));
    AppUpdater u = appUpdater;
    if (u != null) runQuietly(() -> u.setListener(null));
    super.onDestroy();
  }

  @Override
  public boolean dispatchKeyEvent(KeyEvent event) {
    if (event == null) return super.dispatchKeyEvent(event);
    int action = event.getAction(), keyCode = event.getKeyCode();

    if (keyCode == KeyEvent.KEYCODE_BACK && customView != null) {
      if (action == KeyEvent.ACTION_UP) hideCustomView();
      return true;
    }
    if (keyCode == KeyEvent.KEYCODE_BUTTON_B) {
      if (action == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) handleBackNavigation();
      return true;
    }

    NativeSiteEngine engine = siteEngine;
    boolean siteOpen = engine != null && engine.isSiteOpen();
    WebView webView = currentWebView();

    if (!siteOpen && customView == null && webView != null
        && (keyCode == KeyEvent.KEYCODE_DPAD_UP || keyCode == KeyEvent.KEYCODE_DPAD_DOWN
            || keyCode == KeyEvent.KEYCODE_DPAD_LEFT || keyCode == KeyEvent.KEYCODE_DPAD_RIGHT
            || keyCode == KeyEvent.KEYCODE_DPAD_CENTER)
        && !webView.hasFocus()) {
      webView.requestFocus();
    }

    if (!siteOpen && (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP)) {
      String evKey = null;
      int jsCode = 0;
      switch (keyCode) {
        case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: evKey = "MediaPlayPause"; jsCode = 10252; break;
        case KeyEvent.KEYCODE_MEDIA_PLAY: evKey = "MediaPlay"; jsCode = 415; break;
        case KeyEvent.KEYCODE_MEDIA_PAUSE: evKey = "MediaPause"; jsCode = 19; break;
        case KeyEvent.KEYCODE_MEDIA_STOP: evKey = "MediaStop"; jsCode = 413; break;
        case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
        case KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD:
        case KeyEvent.KEYCODE_MEDIA_STEP_FORWARD: evKey = "MediaFastForward"; jsCode = 228; break;
        case KeyEvent.KEYCODE_MEDIA_REWIND:
        case KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD:
        case KeyEvent.KEYCODE_MEDIA_STEP_BACKWARD: evKey = "MediaRewind"; jsCode = 227; break;
        case KeyEvent.KEYCODE_CHANNEL_UP: evKey = "ChannelUp"; jsCode = 427; break;
        case KeyEvent.KEYCODE_CHANNEL_DOWN: evKey = "ChannelDown"; jsCode = 428; break;
        case KeyEvent.KEYCODE_MEDIA_NEXT: evKey = "MediaTrackNext"; jsCode = 425; break;
        case KeyEvent.KEYCODE_MEDIA_PREVIOUS: evKey = "MediaTrackPrevious"; jsCode = 424; break;
        case KeyEvent.KEYCODE_MENU: evKey = "ContextMenu"; jsCode = 93; break;
        case KeyEvent.KEYCODE_CAPTIONS: evKey = "c"; jsCode = 67; break;
        case KeyEvent.KEYCODE_INFO:
        case KeyEvent.KEYCODE_GUIDE: evKey = "i"; jsCode = 73; break;
        default: break;
      }
      if (evKey != null && webView != null && isAlive()) {
        boolean allowRepeat = (jsCode == 228 || jsCode == 227 || jsCode == 427 || jsCode == 428);
        boolean dispatchUp = (jsCode == 228 || jsCode == 227);
        if ((action == KeyEvent.ACTION_DOWN && (allowRepeat || event.getRepeatCount() == 0))
            || (action == KeyEvent.ACTION_UP && dispatchUp)) {
          final WebView targetWv = webView;
          final String finalKey = evKey;
          final int finalCode = jsCode;
          final String type = action == KeyEvent.ACTION_DOWN ? "keydown" : "keyup";
          runQuietly(() -> targetWv.evaluateJavascript("window.dispatchEvent(new KeyboardEvent('" + type + "',{key:'" + finalKey
              + "',keyCode:" + finalCode + ",which:" + finalCode + ",bubbles:true,cancelable:true}))", null));
        }
        return true;
      }
    }
    return super.dispatchKeyEvent(event);
  }

  @Override
  public void onUserLeaveHint() {
    super.onUserLeaveHint();
    NativeSiteEngine engine = siteEngine;
    if (Build.VERSION.SDK_INT >= 26 && Build.VERSION.SDK_INT < 31
        && playbackActive && autoPipEnabled && !isTelevision()
        && canUsePip() && !isInPictureInPictureMode() && isAlive()
        && customView == null && (engine == null || !engine.isSiteOpen())) {
      runQuietly(() -> {
        PictureInPictureParams params = buildPipParams(false);
        if (params != null) enterPictureInPictureMode(params);
      });
    }
  }

  @Override
  public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
    NativeExoPlayer ep = exoPlayer;
    if (ep != null) ep.setInPipMode(isInPictureInPictureMode);
    if (isInPictureInPictureMode) {
      wasInPipMode = true;
      pipExitPendingPause = false;
      cancelPipDismissCheck();
      registerPipControlReceiver();
      evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:true}))");
      return;
    }
    final boolean exitingPip = wasInPipMode;
    wasInPipMode = false;
    unregisterPipControlReceiver();
    evalJs("window.dispatchEvent(new CustomEvent('easyplay:pip',{detail:false}))");
    if (exitingPip && !isFinishing() && !isChangingConfigurations()) {
      pipExitPendingPause = true;
      if (activityStopped && !activityResumed) {
        handlePipDismissed();
      } else {
        cancelPipDismissCheck();
        Runnable check = () -> {
          pipDismissCheckTask = null;
          if (!isAlive() || isChangingConfigurations()) return;
          if (Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode()) return;
          if (shouldPauseOnPipExit(hasWindowFocus(), activityResumed, activityStopped, true)) {
            handlePipDismissed();
          } else {
            pipExitPendingPause = false;
          }
        };
        pipDismissCheckTask = check;
        mainHandler.postDelayed(check, 180L);
      }
    }
  }

  @SuppressWarnings("deprecation")
  private void handleBackNavigation() {
    if (hideCustomView()) return;
    NativeSiteEngine engine = siteEngine;
    if (engine != null && engine.handleBack()) return;
    WebView webView = currentWebView();
    if (webView != null && isAlive()) {
      webView.evaluateJavascript(
          "(function(){try{return !!(window.__epHandleBack&&window.__epHandleBack())}catch(e){return false}})()",
          val -> {
            if (!"true".equals(val) && isAlive()) {
              runOnUiThread(() -> { if (isAlive()) MainActivity.super.onBackPressed(); });
            }
          });
      return;
    }
    super.onBackPressed();
  }

  @Override
  public void onConfigurationChanged(Configuration newConfig) {
    super.onConfigurationChanged(newConfig);
    runQuietly(() -> {
      if (!isAlive()) return;
      if (immersiveRequested || customView != null) {
        applyImmersive(true);
      }
      NativeExoPlayer ep = exoPlayer;
      if (ep != null) {
        ep.onConfigurationChanged();
      }
      scheduleWindowRepaint(80L);
    });
  }

  NativeExoPlayer getExoPlayerForTest() { return exoPlayer; }
  LocalProxyServer getProxyServerForTest() { return proxyServer; }
  WebView getCurrentWebViewForTest() { return currentWebView(); }
  View getCustomViewForTest() { return customView; }
  void invokeShowCustomViewForTest(View view, WebChromeClient.CustomViewCallback cb) {
    runUiSafe(() -> showCustomView(view, cb));
  }
  void invokeHideCustomViewForTest() { runUiSafe(this::hideCustomView); }
  void invokeSetOrientationForTest(String mode) { applyOrientationInternal(mode); }
  void invokeSetImmersiveForTest(boolean active) {
    immersiveRequested = active;
    runUiSafe(() -> applyImmersive(active || customView != null));
  }

  @Override
  @SuppressWarnings("deprecation")
  public void onBackPressed() {
    handleBackNavigation();
  }
}
