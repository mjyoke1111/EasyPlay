package app.easyplay.mobile;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.media.audiofx.LoudnessEnhancer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.common.VideoSize;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.text.Cue;
import androidx.media3.common.text.CueGroup;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
import androidx.media3.exoplayer.DecoderReuseEvaluation;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.trackselection.AdaptiveTrackSelection;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.exoplayer.upstream.BandwidthMeter;
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter;
import androidx.media3.ui.AspectRatioFrameLayout;
import java.io.File;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native hardware-accelerated AndroidX Media3 (ExoPlayer) video backend for easyPLAY.
 * Renders directly onto a hardware TextureView behind the transparent Capacitor WebView
 * (avoiding OEM SurfaceView/CoordinatorLayout hole-punch occlusion) with seamless
 * 23.976fps frame-rate matching (API 30+), hardware DynamicsProcessing DSP
 * (Dialogue Boost, Night Mode limiter/MBC, 5-Band Cinema EQ), 96 MB LRU SimpleCache,
 * spatial/surround audio + software decoder fallback, and low-RAM Fire TV tuning.
 */
@UnstableApi
public final class NativeExoPlayer {
  private static final String DEFAULT_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  private static final long EXO_CACHE_MAX_BYTES = 96L * 1024L * 1024L;
  private static final long INITIAL_BITRATE_ESTIMATE_BPS = 60_000_000L;

  private static final class ResettableBandwidthMeter implements BandwidthMeter {
    private final Context context;
    private final List<EventListenerEntry> listeners = new ArrayList<>();
    private volatile DefaultBandwidthMeter delegate;

    private static final class EventListenerEntry {
      final Handler handler;
      final EventListener listener;

      EventListenerEntry(Handler handler, EventListener listener) {
        this.handler = handler;
        this.listener = listener;
      }
    }

    ResettableBandwidthMeter(Context context) {
      this.context = context.getApplicationContext();
      this.delegate = createDelegate();
    }

    private DefaultBandwidthMeter createDelegate() {
      return new DefaultBandwidthMeter.Builder(context)
          .setInitialBitrateEstimate(INITIAL_BITRATE_ESTIMATE_BPS)
          .setResetOnNetworkTypeChange(false)
          .build();
    }

    synchronized void reset() {
      DefaultBandwidthMeter old = delegate;
      DefaultBandwidthMeter fresh = createDelegate();
      for (EventListenerEntry entry : listeners) {
        if (old != null) old.removeEventListener(entry.listener);
        fresh.addEventListener(entry.handler, entry.listener);
      }
      delegate = fresh;
    }

    @Override
    public long getBitrateEstimate() {
      return delegate.getBitrateEstimate();
    }

    @Override
    public long getTimeToFirstByteEstimateUs() {
      return delegate.getTimeToFirstByteEstimateUs();
    }

    @Override
    public TransferListener getTransferListener() {
      return delegate.getTransferListener();
    }

    @Override
    public synchronized void addEventListener(Handler eventHandler, EventListener eventListener) {
      if (eventHandler == null || eventListener == null) return;
      for (EventListenerEntry entry : listeners) {
        if (entry.listener == eventListener) return;
      }
      listeners.add(new EventListenerEntry(eventHandler, eventListener));
      delegate.addEventListener(eventHandler, eventListener);
    }

    @Override
    public synchronized void removeEventListener(EventListener eventListener) {
      for (int i = listeners.size() - 1; i >= 0; i--) {
        if (listeners.get(i).listener == eventListener) {
          listeners.remove(i);
        }
      }
      delegate.removeEventListener(eventListener);
    }
  }

  private static final Object CACHE_LOCK = new Object();
  private static volatile SimpleCache sharedCache;
  private static volatile boolean cacheInitStarted = false;
  private static final AtomicLong cacheHits = new AtomicLong(0L);
  private static final AtomicLong cacheMisses = new AtomicLong(0L);

  public interface OnPlayingChangedListener {
    void onPlayingChanged(boolean playing);
  }

  private static final class TrackRef {
    final Tracks.Group group;
    final int trackIndex;

    TrackRef(Tracks.Group group, int trackIndex) {
      this.group = group;
      this.trackIndex = trackIndex;
    }
  }

  private final Activity activity;
  private final WebView webView;
  private final Handler mainHandler = new Handler(Looper.getMainLooper());
  private final List<TrackRef> videoTrackRefs = new ArrayList<>();
  private final List<TrackRef> audioTrackRefs = new ArrayList<>();
  private final List<TrackRef> textTrackRefs = new ArrayList<>();

  private FrameLayout backdrop;
  private AspectRatioFrameLayout aspectFrame;
  private View shutterView;
  private TextureView textureView;
  private TextureView boundTextureView;
  private ExoPlayer player;
  private DefaultTrackSelector trackSelector;
  private ResettableBandwidthMeter bandwidthMeter;
  private LoudnessEnhancer loudnessEnhancer;
  private int lastAudioSessionId;
  private Object dynamicsProcessing;
  private int lastDspSessionId;
  private int lastDspChannelCount;

  private volatile boolean active;
  private volatile boolean loading;
  private volatile boolean isLive;
  private volatile boolean lastKnownPlaying;
  private volatile boolean renderedFirstFrame;
  private volatile boolean hasVideoTrack;
  private volatile boolean playerUsed;
  private volatile boolean frameRateMatchEnabled = true;
  private volatile boolean avoidDolbyVision;
  private volatile boolean sessionAvoidDolbyVision;
  private volatile boolean dvFallbackRetried;
  private volatile boolean dspDialogueBoost;
  private volatile boolean dspNightMode;
  private volatile boolean dspMono;
  private volatile String dspEqPreset = "flat";
  private volatile float[] dspCustomGains;
  private volatile int dspDelayMs;
  private ExoPcmDspProcessor pcmDspProcessor = new ExoPcmDspProcessor();
  private volatile ExoVideoFilter.Params videoFilterParams = ExoVideoFilter.Params.IDENTITY;
  private volatile String currentZoomMode = "fit";
  private volatile float pinchScale = 1f;
  private volatile float pinchPanX = 0f;
  private volatile float pinchPanY = 0f;
  private volatile int viewportTopDp;
  private volatile int viewportRightDp;
  private volatile int viewportBottomDp;
  private volatile int viewportLeftDp;
  private volatile boolean inPipMode = false;
  private float naturalAspectRatio = 0f;
  private volatile OnPlayingChangedListener playingChangedListener;

  private int currentBoostPct = 100;
  private float currentVolume = 1.0f;
  private volatile boolean audioDucked;
  private volatile boolean voiceChatActive = false;
  private String lastEmittedCueText = "";
  private int videoWidth;
  private int videoHeight;
  private long lastStatsEmitMs;
  private boolean hasEmittedState;
  private boolean lastEmittedPlaying;
  private boolean lastEmittedLive;
  private int lastEmittedPlaybackState = -1;
  private long lastEmittedPosMs = -1L;
  private long lastEmittedDurMs = -1L;
  private long lastEmittedBufferedMs = -1L;
  private boolean lastEmittedFirstFrame;
  private boolean lastEmittedHasVideo;
  private long loadGeneration;
  private final AtomicLong pendingLoadSeq = new AtomicLong(0L);
  private volatile long clientLoadId = 0L;
  private volatile boolean tracksLoaded = false;
  private volatile long prepareStartedAtMs = 0L;
  private int lastTextTrackCount = -1;
  private String lastLoadUrl;
  private String lastLoadHeadersJson;
  private String lastLoadStreamType;
  private boolean lastLoadLive;
  private long lastLoadStartMs;
  private Format lastVideoInputFormat;
  private int requestedVideoTrackIdx = -1;
  private int requestedAudioTrackIdx = -2;
  private int requestedSubtitleTrackIdx = -2;
  private volatile boolean destroyed;
  private volatile long lastConfigChangeAtMs = 0L;
  private volatile boolean surfaceRecoveryRetried = false;

  private final Runnable tickTask = new Runnable() {
    @Override
    public void run() {
      if (!active || destroyed || player == null) return;
      boolean stateEmitted = emitState(true);
      long now = System.currentTimeMillis();
      boolean playingOrBuffering = player.isPlaying() || player.getPlaybackState() == Player.STATE_BUFFERING;
      if ((playingOrBuffering || stateEmitted) && now - lastStatsEmitMs >= 1200L) {
        lastStatsEmitMs = now;
        emitStats();
      }
      mainHandler.postDelayed(this, 350L);
    }
  };

  public NativeExoPlayer(Activity activity, WebView webView) {
    this.activity = activity;
    this.webView = webView;
  }

  public void setOnPlayingChangedListener(OnPlayingChangedListener listener) {
    this.playingChangedListener = listener;
  }

  public boolean isActive() {
    return (active || loading) && !destroyed;
  }

  public boolean isPlaying() {
    return active && !destroyed && lastKnownPlaying;
  }

  private boolean isAlive() {
    return !destroyed && activity != null && !activity.isFinishing() && !activity.isDestroyed();
  }

  private void runOnUi(Runnable action) {
    if (!isAlive()) return;
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try { action.run(); } catch (Exception | LinkageError | AssertionError ignored) {}
    } else {
      mainHandler.post(() -> {
        if (isAlive()) {
          try { action.run(); } catch (Exception | LinkageError | AssertionError ignored) {}
        }
      });
    }
  }

  /** Set/unset the cutout class the shell owns, so a React re-render can't leave an opaque WebView. */
  private void setNativeCutout(final boolean on) {
    if (!isAlive() || webView == null) return;
    final String js = "document.documentElement.classList." + (on ? "add" : "remove") + "('ep-native-exo')";
    runOnUi(() -> {
      if (isAlive() && webView != null) webView.evaluateJavascript(js, null);
    });
  }

  /** Force the WebView to repaint after a window/immersive change so the first fullscreen frame is the video. */
  void forceWebViewRepaint() {
    final boolean transparent = isActive();
    runOnUi(() -> {
      if (webView == null) return;
      webView.setBackgroundColor(transparent ? Color.TRANSPARENT : 0xFF0E0C13);
      webView.invalidate();
      webView.requestLayout();
    });
  }

  private void emitEvent(JSONObject payload) {
    if (!isAlive() || webView == null || payload == null) return;
    long lid = clientLoadId;
    if (lid > 0L && !payload.has("loadId")) {
      try { payload.put("loadId", lid); } catch (Exception ignored) {}
    }
    final String js = "window.dispatchEvent(new CustomEvent('easyplay:exo',{detail:" + payload.toString() + "}))";
    runOnUi(() -> {
      if (isAlive() && webView != null) webView.evaluateJavascript(js, null);
    });
  }

  static boolean isLoopbackMediaUrl(String url) {
    if (url == null || url.isEmpty()) return false;
    try {
      String host = null;
      try {
        host = new java.net.URL(url).getHost();
      } catch (Throwable ignored) {}
      if (host == null || host.isEmpty()) {
        Uri parsed = Uri.parse(url);
        host = parsed != null ? parsed.getHost() : null;
      }
      if (host == null) return false;
      String h = host.toLowerCase(Locale.US);
      return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    } catch (Throwable ignored) {
      return false;
    }
  }

  static Map<String, String> sanitizeHttpHeadersForUrl(String cleanUrl, String headersJson) {
    if (isLoopbackMediaUrl(cleanUrl)) {
      return Collections.emptyMap();
    }
    return parseHeaders(headersJson);
  }

  static int extractHttpResponseStatus(Throwable err) {
    Throwable cur = err;
    for (int depth = 0; cur != null && depth < 8; depth++) {
      if (cur instanceof HttpDataSource.InvalidResponseCodeException) {
        return ((HttpDataSource.InvalidResponseCodeException) cur).responseCode;
      }
      Throwable next = cur.getCause();
      if (next == cur) break;
      cur = next;
    }
    return 0;
  }

  private static void warmCacheAsync(Context context) {
    if (sharedCache != null || cacheInitStarted || context == null) return;
    synchronized (CACHE_LOCK) {
      if (sharedCache != null || cacheInitStarted) return;
      cacheInitStarted = true;
    }
    final Context appCtx = context.getApplicationContext();
    Thread t = new Thread(() -> getOrCreateCache(appCtx), "EasyPlayExoCacheInit");
    t.setDaemon(true);
    t.start();
  }

  private static SimpleCache getOrCreateCache(Context context) {
    SimpleCache existing = sharedCache;
    if (existing != null) return existing;
    if (context == null) return null;
    synchronized (CACHE_LOCK) {
      if (sharedCache != null) return sharedCache;
      StandaloneDatabaseProvider db = null;
      try {
        Context appCtx = context.getApplicationContext();
        File cacheDir = new File(appCtx.getCacheDir(), "exo-cache");
        if (!cacheDir.exists() && !cacheDir.mkdirs() && !cacheDir.isDirectory()) {
          return null;
        }
        LeastRecentlyUsedCacheEvictor evictor = new LeastRecentlyUsedCacheEvictor(EXO_CACHE_MAX_BYTES);
        db = new StandaloneDatabaseProvider(appCtx);
        sharedCache = new SimpleCache(cacheDir, evictor, db);
      } catch (Throwable ignored) {
        if (db != null) {
          try { db.close(); } catch (Throwable ignoredClose) {}
        }
        sharedCache = null;
      }
      return sharedCache;
    }
  }

  public String getCacheStatsJson() {
    try {
      SimpleCache c = sharedCache;
      long cachedBytes = 0L;
      if (c != null) {
        try {
          cachedBytes = Math.max(0L, c.getCacheSpace());
        } catch (Exception ignored) {
          cachedBytes = 0L;
        }
      }
      return new JSONObject()
          .put("hits", Math.max(0L, cacheHits.get()))
          .put("misses", Math.max(0L, cacheMisses.get()))
          .put("cachedBytes", cachedBytes)
          .toString();
    } catch (Exception ignored) {
      return "{\"hits\":0,\"misses\":0,\"cachedBytes\":0}";
    }
  }

  private TextureView attachFreshTextureView() {
    if (aspectFrame == null) return null;
    aspectFrame.removeAllViews();
    TextureView tv = new TextureView(activity);
    tv.setOpaque(true);
    tv.setFocusable(false);
    tv.setClickable(false);
    aspectFrame.addView(tv, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    textureView = tv;
    return tv;
  }

  private void detachAndDiscardTextureView() {
    TextureView tv = textureView;
    textureView = null;
    boundTextureView = null;
    if (tv != null) {
      try { ExoVideoFilter.applyTo(tv, ExoVideoFilter.Params.IDENTITY); } catch (Exception | LinkageError | AssertionError ignored) {}
      try {
        if (tv.getParent() instanceof ViewGroup) {
          ((ViewGroup) tv.getParent()).removeView(tv);
        }
      } catch (Exception ignored) {}
    }
    if (aspectFrame != null) {
      try { aspectFrame.removeAllViews(); } catch (Exception ignored) {}
      try { aspectFrame.setAspectRatio(0f); } catch (Exception ignored) {}
    }
  }

  private void releasePlayerAndSurfaceForReload() {
    releaseAudioDspInternal();
    releaseLoudnessEnhancerInternal();
    boolean wasPlaying = lastKnownPlaying;
    lastKnownPlaying = false;
    ExoPlayer old = player;
    player = null;
    trackSelector = null;
    bandwidthMeter = null;
    boundTextureView = null;
    naturalAspectRatio = 0f;
    if (old != null) {
      try { old.stop(); } catch (Exception ignored) {}
      try { old.clearMediaItems(); } catch (Exception ignored) {}
      try { old.clearVideoSurface(); } catch (Exception ignored) {}
      try { old.release(); } catch (Exception ignored) {}
    }
    detachAndDiscardTextureView();
    playerUsed = false;
    renderedFirstFrame = false;
    hasVideoTrack = false;
    if (shutterView != null) {
      shutterView.setVisibility(View.VISIBLE);
    }
    if (wasPlaying) {
      OnPlayingChangedListener cb = playingChangedListener;
      if (cb != null) {
        try { cb.onPlayingChanged(false); } catch (Exception ignored) {}
      }
    }
  }

  private void ensureSurfaceHierarchy() {
    if (webView == null) return;
    if (!(webView.getParent() instanceof ViewGroup)) return;
    ViewGroup parent = (ViewGroup) webView.getParent();
    if (backdrop != null) {
      if (backdrop.getParent() != parent) {
        if (backdrop.getParent() instanceof ViewGroup) {
          ((ViewGroup) backdrop.getParent()).removeView(backdrop);
        }
        int wvIdx = parent.indexOfChild(webView);
        parent.addView(backdrop, wvIdx >= 0 ? wvIdx : 0, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
      }
      if (shutterView == null && aspectFrame != null) {
        View shutter = new View(activity);
        shutter.setBackgroundColor(Color.BLACK);
        shutter.setVisibility(renderedFirstFrame ? View.GONE : View.VISIBLE);
        shutter.setClickable(false);
        shutter.setFocusable(false);
        backdrop.addView(shutter, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        shutterView = shutter;
      } else if (shutterView != null && shutterView.getParent() != backdrop) {
        if (shutterView.getParent() instanceof ViewGroup) {
          ((ViewGroup) shutterView.getParent()).removeView(shutterView);
        }
        backdrop.addView(shutterView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
      }
      if (textureView == null) {
        attachFreshTextureView();
      }
      return;
    }
    FrameLayout bg = new FrameLayout(activity);
    bg.setBackgroundColor(Color.BLACK);
    bg.setVisibility(View.GONE);
    bg.setClickable(false);
    bg.setFocusable(false);

    AspectRatioFrameLayout ar = new AspectRatioFrameLayout(activity);
    ar.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
    FrameLayout.LayoutParams arLp = new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER);
    bg.addView(ar, arLp);

    View shutter = new View(activity);
    shutter.setBackgroundColor(Color.BLACK);
    shutter.setVisibility(View.VISIBLE);
    shutter.setClickable(false);
    shutter.setFocusable(false);
    bg.addView(shutter, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

    int[] clamped = computeScaledViewportInsets(bg);
    bg.setPadding(clamped[3], clamped[0], clamped[1], clamped[2]);

    int wvIdx = parent.indexOfChild(webView);
    int insertAt = wvIdx >= 0 ? wvIdx : 0;
    parent.addView(bg, insertAt, new ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    backdrop = bg;
    aspectFrame = ar;
    shutterView = shutter;
    attachFreshTextureView();
  }

  private boolean isDolbyVisionAvoidanceActive() {
    return sessionAvoidDolbyVision || dvFallbackRetried;
  }

  static boolean shouldAttemptSurfaceRecovery(
      boolean alreadyRetried,
      long nowMs,
      long lastConfigChangeAtMs,
      int errorCode,
      String errorMessage) {
    if (alreadyRetried || lastConfigChangeAtMs <= 0L) return false;
    long elapsed = nowMs - lastConfigChangeAtMs;
    if (elapsed < 0L || elapsed > 4_500L) return false;
    if (errorCode == PlaybackException.ERROR_CODE_DECODING_FAILED
        || errorCode == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
        || errorCode == PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED
        || errorCode == PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED
        || errorCode == PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED) {
      return true;
    }
    if (errorMessage != null) {
      String lower = errorMessage.toLowerCase(Locale.US);
      return lower.contains("surface") || lower.contains("texture") || lower.contains("codec");
    }
    return false;
  }

  public void onConfigurationChanged() {
    lastConfigChangeAtMs = System.currentTimeMillis();
    runOnUi(() -> {
      if (!active || destroyed || backdrop == null) return;
      int[] clamped = computeScaledViewportInsets(backdrop);
      backdrop.setPadding(clamped[3], clamped[0], clamped[1], clamped[2]);
      try { applyZoomInternal(); } catch (Exception | LinkageError | AssertionError ignored) {}
      if (aspectFrame != null) aspectFrame.requestLayout();
      backdrop.requestLayout();
      if (textureView != null) {
        textureView.requestLayout();
        textureView.invalidate();
      }
      forceWebViewRepaint();
    });
  }

  static boolean isDolbyVisionMimeType(String mimeType) { return ExoDolbyVisionGuard.isDolbyVisionMimeType(mimeType); }
  static boolean isDolbyVisionVideoDecoder(MediaCodecInfo info) { return ExoDolbyVisionGuard.isDolbyVisionVideoDecoder(info); }
  static boolean hasDolbyVisionCodecTag(String codecs) { return ExoDolbyVisionGuard.hasDolbyVisionCodecTag(codecs); }
  static boolean isDolbyVisionFormat(Format format) { return ExoDolbyVisionGuard.isDolbyVisionFormat(format); }
  boolean isDolbyVisionDecoderError(PlaybackException error, ExoPlayer exo) { return ExoDolbyVisionGuard.isDolbyVisionDecoderError(error, exo, lastVideoInputFormat); }

  private DefaultRenderersFactory createRenderersFactory() {
    MediaCodecSelector dvAwareSelector = (mimeType, requiresSecureDecoder, requiresTunnelingDecoder) -> {
      boolean avoidDv = isDolbyVisionAvoidanceActive();
      if (avoidDv && isDolbyVisionMimeType(mimeType)) {
        return Collections.emptyList();
      }
      List<MediaCodecInfo> decoders = MediaCodecSelector.DEFAULT.getDecoderInfos(
          mimeType, requiresSecureDecoder, requiresTunnelingDecoder);
      if (!avoidDv || decoders.isEmpty() || !MimeTypes.isVideo(mimeType)) {
        return decoders;
      }
      List<MediaCodecInfo> filtered = null;
      for (int i = 0; i < decoders.size(); i++) {
        MediaCodecInfo info = decoders.get(i);
        if (isDolbyVisionVideoDecoder(info)) {
          if (filtered == null) {
            filtered = new ArrayList<>(decoders.size());
            for (int j = 0; j < i; j++) {
              filtered.add(decoders.get(j));
            }
          }
        } else if (filtered != null) {
          filtered.add(info);
        }
      }
      if (filtered == null) return decoders;
      return filtered.isEmpty() ? decoders : filtered;
    };
    return new DefaultRenderersFactory(activity) {
      @Override
      protected AudioSink buildAudioSink(
          Context context, boolean enableFloatOutput, boolean enableAudioTrackPlaybackParams) {
        return new DefaultAudioSink.Builder(context)
            .setEnableFloatOutput(enableFloatOutput)
            .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
            .setAudioProcessors(new AudioProcessor[] { pcmDspProcessor })
            .build();
      }
    }
        .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
        .setEnableDecoderFallback(true)
        .setMediaCodecSelector(dvAwareSelector);
  }

  static boolean shouldHandleAudioFocus(boolean voiceChatActive) {
    return !voiceChatActive;
  }

  private AudioAttributes buildMovieAudioAttributes() {
    return new AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .setSpatializationBehavior(C.SPATIALIZATION_BEHAVIOR_AUTO)
        .build();
  }

  private void ensurePlayer() {
    if (player != null) return;
    ensureSurfaceHierarchy();
    if (shutterView != null) shutterView.setVisibility(View.VISIBLE);
    // Allocate a fresh PCM DSP processor per ExoPlayer instance so a slow old.release() cannot reset the new audio sink.
    final ExoPcmDspProcessor freshDsp = new ExoPcmDspProcessor();
    pcmDspProcessor = freshDsp;
    // High initial bitrate estimate (60 Mbps) + fast upward ABR (2.5s vs 10s default) + no viewport cap starts 4K on Frame 1
    bandwidthMeter = new ResettableBandwidthMeter(activity);
    AdaptiveTrackSelection.Factory adaptiveFactory = new AdaptiveTrackSelection.Factory(2_500, 15_000, 15_000, 0.85f);
    trackSelector = new DefaultTrackSelector(activity, adaptiveFactory);
    trackSelector.setParameters(trackSelector.buildUponParameters()
        .clearViewportSizeConstraints()
        .setAllowVideoMixedMimeTypeAdaptiveness(true)
        .setAllowVideoNonSeamlessAdaptiveness(true)
        .setExceedVideoConstraintsIfNecessary(true)
        .build());
    warmCacheAsync(activity);
    DefaultRenderersFactory renderersFactory = createRenderersFactory();
    AudioAttributes attrs = buildMovieAudioAttributes();
    // Fast-start playback thresholds (250ms start / 1.0s rebuffer); scale buffers down on <= 2.2 GB low-RAM devices.
    boolean lowRam = NativeAdBlocker.detectLowRam(activity);
    DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
        .setBufferDurationsMs(lowRam ? 12_000 : 20_000, lowRam ? 25_000 : 50_000, 250, 1_000)
        .setBackBuffer(lowRam ? 4_000 : 12_000, true)
        .setPrioritizeTimeOverSizeThresholds(true)
        .build();
    ExoPlayer exo = new ExoPlayer.Builder(activity, renderersFactory)
        .setLoadControl(loadControl)
        .setTrackSelector(trackSelector)
        .setBandwidthMeter(bandwidthMeter)
        .setAudioAttributes(attrs, shouldHandleAudioFocus(voiceChatActive))
        .build();
    try { exo.setVolume(audioDucked ? (currentVolume * 0.2f) : currentVolume); } catch (Exception | LinkageError | AssertionError ignored) {}
    try { exo.setWakeMode(C.WAKE_MODE_NETWORK); } catch (Exception | LinkageError | AssertionError ignored) {}
    try {
      exo.setVideoChangeFrameRateStrategy(frameRateMatchEnabled
          ? C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS
          : C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF);
    } catch (Exception | LinkageError | AssertionError ignored) {}
    if (textureView != null) {
      try {
        exo.setVideoTextureView(textureView);
        boundTextureView = textureView;
      } catch (Exception | LinkageError | AssertionError ignored) {}
    }
    exo.addListener(new Player.Listener() {
      @Override
      public void onPlaybackStateChanged(int playbackState) {
        if (!active || player != exo) return;
        emitState();
        if (playbackState == Player.STATE_READY) {
          lastLoadStartMs = 0L;
          surfaceRecoveryRetried = false;
          applyBoostInternal(currentBoostPct);
          applyAudioDspInternal();
          emitTracks();
          emitStats();
        }
      }

      @Override
      public void onRenderedFirstFrame() {
        if (!active || destroyed || player != exo) return;
        renderedFirstFrame = true;
        if (shutterView != null) shutterView.setVisibility(View.GONE);
        if (webView != null) {
          webView.setBackgroundColor(Color.TRANSPARENT);
          webView.invalidate();
        }
        if (textureView != null) textureView.invalidate();
        setNativeCutout(true);
        emitState();
      }

      @Override
      public void onIsPlayingChanged(boolean isPlaying) {
        if (player != exo) return;
        lastKnownPlaying = isPlaying;
        OnPlayingChangedListener cb = playingChangedListener;
        if (cb != null) {
          try { cb.onPlayingChanged(isPlaying); } catch (Exception ignored) {}
        }
        if (active) emitState();
      }

      @Override
      public void onTracksChanged(Tracks tracks) {
        if (!active || player != exo) return;
        boolean foundVideo = false;
        int textCount = 0;
        if (tracks != null) {
          for (Tracks.Group g : tracks.getGroups()) {
            if (g == null) continue;
            if (g.getType() == C.TRACK_TYPE_VIDEO && g.length > 0) foundVideo = true;
            if (g.getType() == C.TRACK_TYPE_TEXT) textCount += g.length;
          }
        }
        tracksLoaded = true;
        hasVideoTrack = foundVideo;
        if (requestedSubtitleTrackIdx != -1 && textCount != lastTextTrackCount) {
          requestedAudioTrackIdx = -2;
          requestedSubtitleTrackIdx = -2;
        }
        lastTextTrackCount = textCount;
        emitTracks();
      }

      @Override
      public void onCues(CueGroup cueGroup) {
        if (!active || player != exo) return;
        emitCues(cueGroup);
      }

      @Override
      public void onVideoSizeChanged(VideoSize videoSize) {
        if (player != exo) return;
        if (videoSize == null || videoSize.width <= 0 || videoSize.height <= 0) return;
        videoWidth = videoSize.width;
        videoHeight = videoSize.height;
        float ratio = (videoSize.width * videoSize.pixelWidthHeightRatio) / (float) videoSize.height;
        if (ratio > 0.1f && Float.isFinite(ratio)) {
          naturalAspectRatio = ratio;
          applyZoomInternal();
        }
        if (active) emitStats();
      }

      @Override
      public void onAudioSessionIdChanged(int audioSessionId) {
        if (player != exo) return;
        if (loudnessEnhancer != null && lastAudioSessionId != audioSessionId) {
          releaseLoudnessEnhancerInternal();
        }
        if (dynamicsProcessing != null && lastDspSessionId != audioSessionId) {
          releaseAudioDspInternal();
        }
        if (!active || audioSessionId == C.AUDIO_SESSION_ID_UNSET || audioSessionId == 0) return;
        applyBoostInternal(currentBoostPct, audioSessionId);
        applyAudioDspInternal(audioSessionId);
      }

      @Override
      public void onPlayerError(PlaybackException error) {
        if (!active || destroyed || player != exo) return;
        if (!dvFallbackRetried
            && !isDolbyVisionAvoidanceActive()
            && lastLoadUrl != null
            && isDolbyVisionDecoderError(error, exo)) {
          dvFallbackRetried = true;
          long posMs = lastLoadLive ? 0L : Math.max(0L, exo.getCurrentPosition());
          if (!lastLoadLive && posMs == 0L && lastLoadStartMs > 0L) {
            posMs = lastLoadStartMs;
          }
          final long resumePosMs = posMs;
          final boolean shouldPlay = exo.getPlayWhenReady();
          final long retryGen = loadGeneration;
          try {
            emitEvent(new JSONObject()
                .put("kind", "dvFallback")
                .put("positionMs", resumePosMs)
                .put("avoidDolbyVision", true));
          } catch (Exception ignored) {}
          mainHandler.post(() -> {
            if (!active || destroyed || player != exo || loadGeneration != retryGen || lastLoadUrl == null) return;
            prepareCurrentMedia(resumePosMs, shouldPlay);
          });
          return;
        }
        int errCode = error != null ? error.errorCode : -1;
        String errMsg = error != null ? error.getMessage() : null;
        if (lastLoadUrl != null
            && shouldAttemptSurfaceRecovery(
                surfaceRecoveryRetried, System.currentTimeMillis(), lastConfigChangeAtMs, errCode, errMsg)) {
          surfaceRecoveryRetried = true;
          long posMs = lastLoadLive ? 0L : Math.max(0L, exo.getCurrentPosition());
          if (!lastLoadLive && posMs == 0L && lastLoadStartMs > 0L) {
            posMs = lastLoadStartMs;
          }
          final long resumePosMs = posMs;
          final boolean shouldPlay = exo.getPlayWhenReady();
          final long retryGen = loadGeneration;
          mainHandler.post(() -> {
            if (!active || destroyed || player != exo || loadGeneration != retryGen || lastLoadUrl == null) return;
            prepareCurrentMedia(resumePosMs, shouldPlay);
          });
          return;
        }
        try {
          String msg = error != null && error.getMessage() != null ? error.getMessage() : "Playback error";
          int code = error != null ? error.errorCode : -1;
          int httpStatus = extractHttpResponseStatus(error);
          JSONObject ev = new JSONObject().put("kind", "error").put("code", code).put("message", msg);
          if (httpStatus > 0) ev.put("httpStatus", httpStatus);
          emitEvent(ev);
        } catch (Exception ignored) {}
      }
    });
    exo.addAnalyticsListener(new AnalyticsListener() {
      @Override
      public void onVideoInputFormatChanged(
          EventTime eventTime, Format format, DecoderReuseEvaluation decoderReuseEvaluation) {
        if (active && player == exo && format != null) {
          lastVideoInputFormat = format;
        }
      }

      @Override
      public void onAudioInputFormatChanged(
          EventTime eventTime, Format format, DecoderReuseEvaluation decoderReuseEvaluation) {
        if (active && player == exo && format != null) {
          applyBoostInternal(currentBoostPct);
          applyAudioDspInternal();
        }
      }
    });
    playerUsed = false;
    player = exo;
  }

  public boolean isAvoidDolbyVision() {
    return avoidDolbyVision;
  }

  public void setAvoidDolbyVision(final boolean enabled) {
    avoidDolbyVision = enabled;
    runOnUi(() -> {
      boolean wasActiveAvoid = isDolbyVisionAvoidanceActive();
      sessionAvoidDolbyVision = enabled;
      if (!enabled) {
        dvFallbackRetried = false;
      }
      boolean nowActiveAvoid = isDolbyVisionAvoidanceActive();
      if (wasActiveAvoid != nowActiveAvoid
          && active && player != null && lastLoadUrl != null
          && (ExoDolbyVisionGuard.hasDolbyVisionVideoTrack(player) || isDolbyVisionFormat(lastVideoInputFormat))) {
        long posMs = lastLoadLive ? 0L : Math.max(0L, player.getCurrentPosition());
        boolean shouldPlay = player.getPlayWhenReady();
        loadGeneration++;
        prepareCurrentMedia(posMs, shouldPlay);
      }
    });
  }

  public void setFrameRateMatch(final boolean enabled) {
    frameRateMatchEnabled = enabled;
    runOnUi(() -> {
      if (player != null) {
        player.setVideoChangeFrameRateStrategy(enabled
            ? C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS
            : C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF);
      }
    });
  }

  static String normalizeEqPreset(String raw) { return ExoAudioDsp.normalizeEqPreset(raw); }
  static float clampGainDb(double val) { return ExoAudioDsp.clampGainDb(val); }
  static float[] presetEqGains(String preset) { return ExoAudioDsp.presetEqGains(preset); }
  static int resolveDspChannelCount(int rawChannelCount) { return ExoAudioDsp.resolveDspChannelCount(rawChannelCount); }

  private void syncPcmDspProcessor() {
    float[] custom = dspCustomGains;
    float[] gains = (custom != null && custom.length == ExoPcmDspProcessor.EQ_CENTER_HZ.length)
        ? custom
        : presetEqGains(dspEqPreset);
    pcmDspProcessor.updateConfig(
        currentBoostPct,
        dspDialogueBoost,
        dspNightMode || "night".equals(dspEqPreset),
        dspMono,
        gains,
        dspDelayMs);
  }

  public void setVideoFilter(final String json) {
    final ExoVideoFilter.Params next = ExoVideoFilter.fromJson(json);
    videoFilterParams = next;
    runOnUi(() -> {
      if (textureView != null) ExoVideoFilter.applyTo(textureView, next);
    });
  }

  public void setAudioDsp(final String json) {
    if (json == null || json.length() > 16_384) return;
    String trimmed = json.trim();
    if (trimmed.isEmpty() || !trimmed.startsWith("{")) return;
    int nextBoost = currentBoostPct;
    boolean nextDialogue = dspDialogueBoost;
    boolean nextNight = dspNightMode;
    boolean nextMono = dspMono;
    String nextPreset = dspEqPreset;
    float[] nextCustomGains = dspCustomGains;
    int nextDelay = dspDelayMs;
    try {
      JSONObject obj = new JSONObject(trimmed);
      if (obj.has("boost") && !obj.isNull("boost")) {
        double rawBoost = obj.optDouble("boost", Double.NaN);
        if (Double.isFinite(rawBoost)) {
          nextBoost = (int) Math.round(Math.max(100.0d, Math.min(400.0d, rawBoost)));
        }
      }
      if (obj.has("dialogueBoost") && !obj.isNull("dialogueBoost")) {
        nextDialogue = obj.optBoolean("dialogueBoost", false);
      }
      if (obj.has("nightMode") && !obj.isNull("nightMode")) {
        nextNight = obj.optBoolean("nightMode", false);
      }
      if (obj.has("mono") && !obj.isNull("mono")) {
        nextMono = obj.optBoolean("mono", false);
      }
      if (obj.has("eqPreset")) {
        nextPreset = obj.isNull("eqPreset") ? "flat" : normalizeEqPreset(obj.optString("eqPreset", "flat"));
        if (!obj.has("eqGains")) nextCustomGains = null;
      }
      if (obj.has("eqGains")) {
        if (obj.isNull("eqGains")) {
          nextCustomGains = null;
        } else {
          JSONArray arr = obj.optJSONArray("eqGains");
          if (arr != null && arr.length() > 0) {
            float[] parsed = new float[ExoAudioDsp.EQ_CUTOFFS_HZ.length];
            int count = Math.min(arr.length(), ExoAudioDsp.EQ_CUTOFFS_HZ.length);
            for (int i = 0; i < count; i++) {
              parsed[i] = clampGainDb(arr.optDouble(i, 0.0d));
            }
            nextCustomGains = parsed;
          } else {
            nextCustomGains = null;
          }
        }
      }
      if (obj.has("delayMs") && !obj.isNull("delayMs")) {
        double rawDelay = obj.optDouble("delayMs", Double.NaN);
        if (Double.isFinite(rawDelay)) {
          nextDelay = (int) Math.round(Math.max(-5000.0d, Math.min(5000.0d, rawDelay)));
        }
      }
    } catch (Exception ignored) {
      return;
    }
    currentBoostPct = nextBoost;
    dspDialogueBoost = nextDialogue;
    dspNightMode = nextNight;
    dspMono = nextMono;
    dspEqPreset = nextPreset;
    dspCustomGains = nextCustomGains;
    dspDelayMs = nextDelay;
    syncPcmDspProcessor();
    runOnUi(() -> {
      applyBoostInternal(currentBoostPct);
      applyAudioDspInternal();
    });
  }

  private boolean isAudioDspNeeded() {
    if (dspDialogueBoost || dspNightMode || dspMono || currentBoostPct > 100 || dspDelayMs > 0) return true;
    float[] custom = dspCustomGains;
    if (custom != null) {
      for (float g : custom) {
        if (Float.isFinite(g) && Math.abs(g) > 0.05f) return true;
      }
    }
    String p = dspEqPreset;
    return p != null && !p.isEmpty() && !"flat".equals(p);
  }

  private void releaseAudioDspInternal() {
    Object handle = dynamicsProcessing;
    dynamicsProcessing = null;
    lastDspSessionId = 0;
    lastDspChannelCount = 0;
    if (handle != null && Build.VERSION.SDK_INT >= 28) {
      ExoAudioDsp.AudioDspApi28.release(handle);
    }
  }

  private void applyAudioDspInternal() {
    if (player == null) {
      releaseAudioDspInternal();
      return;
    }
    applyAudioDspInternal(player.getAudioSessionId());
  }

  private void applyAudioDspInternal(int sessionId) {
    if (pcmDspProcessor.isFormatActive()) {
      // Universal Media3 PCM DSP owns EQ, Dialogue, Night, Mono, Limiter, Delay & 400% Boost
      releaseAudioDspInternal();
      return;
    }
    if (Build.VERSION.SDK_INT < 28 || player == null) {
      releaseAudioDspInternal();
      return;
    }
    if (!isAudioDspNeeded()) {
      releaseAudioDspInternal();
      return;
    }
    if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) {
      releaseAudioDspInternal();
      return;
    }
    Format audioFmt = player.getAudioFormat();
    int channelCount = resolveDspChannelCount(audioFmt != null ? audioFmt.channelCount : 2);
    if (dynamicsProcessing != null && (lastDspSessionId != sessionId || lastDspChannelCount != channelCount)) {
      releaseAudioDspInternal();
    }
    if (dynamicsProcessing == null) {
      dynamicsProcessing = ExoAudioDsp.AudioDspApi28.create(sessionId, channelCount);
      if (dynamicsProcessing == null) return;
      lastDspSessionId = sessionId;
      lastDspChannelCount = channelCount;
    }
    float[] custom = dspCustomGains;
    float[] gains = (custom != null && custom.length == ExoAudioDsp.EQ_CUTOFFS_HZ.length)
        ? custom.clone()
        : presetEqGains(dspEqPreset);
    if (dspDialogueBoost) {
      gains[0] -= 1.0f;
      gains[2] += 5.0f;
      gains[3] += 5.0f;
    }
    for (int i = 0; i < gains.length; i++) {
      gains[i] = clampGainDb(gains[i]);
    }
    boolean night = dspNightMode || "night".equals(dspEqPreset);
    if (!ExoAudioDsp.AudioDspApi28.configure(dynamicsProcessing, gains, night, dspDialogueBoost)) {
      releaseAudioDspInternal();
    }
  }

  public boolean load(final String url, final String headersJson, final double startSec, final boolean live) {
    return load(url, headersJson, startSec, live, null, this.avoidDolbyVision);
  }

  public boolean load(
      final String url, final String headersJson, final double startSec, final boolean live, final String streamType) {
    return load(url, headersJson, startSec, live, streamType, this.avoidDolbyVision);
  }

  public boolean load(
      final String url,
      final String headersJson,
      final double startSec,
      final boolean live,
      final boolean avoidDolbyVision) {
    return load(url, headersJson, startSec, live, null, avoidDolbyVision);
  }

  public boolean load(
      final String url,
      final String headersJson,
      final double startSec,
      final boolean live,
      final String streamType,
      final boolean avoidDolbyVision) {
    return load(url, headersJson, startSec, live, streamType, avoidDolbyVision, 0L);
  }

  public boolean load(
      final String url,
      final String headersJson,
      final double startSec,
      final boolean live,
      final String streamType,
      final long loadId) {
    return load(url, headersJson, startSec, live, streamType, this.avoidDolbyVision, loadId);
  }

  public boolean load(
      final String url,
      final String headersJson,
      final double startSec,
      final boolean live,
      final String streamType,
      final boolean avoidDolbyVision,
      final long loadId) {
    if (url == null || url.trim().isEmpty() || !isAlive()) return false;
    final String cleanUrl = url.trim();
    final long mySeq = pendingLoadSeq.incrementAndGet();
    clientLoadId = loadId;
    loading = true;
    runOnUi(() -> {
      if (pendingLoadSeq.get() != mySeq) return;
      loadGeneration++;
      clientLoadId = loadId;
      sessionAvoidDolbyVision = avoidDolbyVision;
      dvFallbackRetried = false;
      surfaceRecoveryRetried = false;
      lastLoadUrl = cleanUrl;
      lastLoadHeadersJson = headersJson;
      lastLoadStreamType = streamType;
      lastLoadLive = live;
      long startMs = (!live && Double.isFinite(startSec) && startSec > 2.0d)
          ? (long) (startSec * 1000.0d)
          : 0L;
      lastLoadStartMs = startMs;
      if (!playerUsed && bandwidthMeter != null) {
        bandwidthMeter.reset();
      }
      prepareCurrentMedia(startMs, true);
    });
    return true;
  }

  static String extractDecodedProxyUrlParam(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty()) return "";
    int qIdx = rawUrl.indexOf('?');
    if (qIdx < 0) return rawUrl;
    String path = rawUrl.substring(0, qIdx).toLowerCase(Locale.US);
    if (!path.endsWith("/api/proxy")) return rawUrl;
    String query = rawUrl.substring(qIdx + 1);
    int hash = query.indexOf('#');
    if (hash >= 0) query = query.substring(0, hash);
    for (String pair : query.split("&")) {
      int eq = pair.indexOf('=');
      if (eq <= 0) continue;
      String key = pair.substring(0, eq);
      if ("url".equalsIgnoreCase(key)) {
        String rawVal = pair.substring(eq + 1);
        try {
          return URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
          return rawVal;
        }
      }
    }
    return rawUrl;
  }

  static String resolveMediaMimeType(String rawUrl, String explicitStreamType) {
    if (explicitStreamType != null) {
      String st = explicitStreamType.trim().toLowerCase(Locale.US);
      if ("hls".equals(st) || "m3u8".equals(st)) return MimeTypes.APPLICATION_M3U8;
      if ("dash".equals(st) || "mpd".equals(st)) return MimeTypes.APPLICATION_MPD;
      if ("mp4".equals(st) || "mkv".equals(st) || "webm".equals(st) || "file".equals(st)) return null;
    }
    String target = extractDecodedProxyUrlParam(rawUrl);
    if (target == null || target.isEmpty()) return null;
    String lower = target.toLowerCase(Locale.US);
    int q = lower.indexOf('?');
    int h = lower.indexOf('#');
    int cut = (q >= 0 && h >= 0) ? Math.min(q, h) : Math.max(q, h);
    String pathOnly = cut >= 0 ? lower.substring(0, cut) : lower;
    if (pathOnly.endsWith(".mp4") || pathOnly.endsWith(".mkv") || pathOnly.endsWith(".webm")
        || pathOnly.endsWith(".m4v") || pathOnly.endsWith(".avi") || pathOnly.endsWith(".mov")) {
      return null;
    }
    if (pathOnly.endsWith(".m3u8") || lower.contains(".m3u8") || lower.contains("mpegurl")
        || pathOnly.endsWith("/master.txt") || pathOnly.endsWith("/playlist.txt") || pathOnly.endsWith("/index.txt")
        || lower.contains("/hls/") || lower.contains("format=hls") || lower.contains("format=m3u8")
        || lower.contains("type=hls")) {
      return MimeTypes.APPLICATION_M3U8;
    }
    if (pathOnly.endsWith(".mpd") || lower.contains(".mpd") || lower.contains("dash+xml")
        || lower.contains("format=dash") || lower.contains("type=dash")) {
      return MimeTypes.APPLICATION_MPD;
    }
    return null;
  }

  private void prepareCurrentMedia(long startPosMs, boolean playWhenReady) {
    if (activity instanceof MainActivity) {
      ((MainActivity) activity).abandonPlaybackAudioFocus();
    }
    if (player != null && playerUsed) {
      releasePlayerAndSurfaceForReload();
    }
    ensurePlayer();
    if (player == null || lastLoadUrl == null) {
      loading = false;
      return;
    }
    final String cleanUrl = lastLoadUrl;
    final String headersJson = lastLoadHeadersJson;
    final boolean live = lastLoadLive;

    active = true;
    loading = false;
    playerUsed = true;
    renderedFirstFrame = false;
    hasVideoTrack = false;
    tracksLoaded = false;
    lastTextTrackCount = -1;
    prepareStartedAtMs = SystemClock.elapsedRealtime();
    isLive = live;
    videoWidth = 0;
    videoHeight = 0;
    naturalAspectRatio = 0f;
    lastStatsEmitMs = 0L;
    hasEmittedState = false;
    lastEmittedCueText = "";
    lastVideoInputFormat = null;
    requestedVideoTrackIdx = -1;
    requestedAudioTrackIdx = -2;
    requestedSubtitleTrackIdx = -2;

    ensureSurfaceHierarchy();
    if (textureView == null) {
      attachFreshTextureView();
    }
    if (textureView != null && boundTextureView != textureView) {
      try {
        player.setVideoTextureView(textureView);
        boundTextureView = textureView;
      } catch (Exception | LinkageError | AssertionError ignored) {}
    }
    setNativeCutout(true);
    syncPcmDspProcessor();
    if (shutterView != null) shutterView.setVisibility(View.VISIBLE);
    if (backdrop != null) backdrop.setVisibility(View.VISIBLE);
    if (textureView != null) {
      textureView.setVisibility(View.VISIBLE);
      textureView.invalidate();
      ExoVideoFilter.applyTo(textureView, videoFilterParams);
    }
    try { applyZoomInternal(); } catch (Exception | LinkageError | AssertionError ignored) {}
    if (webView != null) {
      webView.setBackgroundColor(Color.TRANSPARENT);
      webView.invalidate();
      webView.requestLayout();
    }

    Map<String, String> headers = sanitizeHttpHeadersForUrl(cleanUrl, headersJson);
    String ua = DEFAULT_UA;
    for (Map.Entry<String, String> e : headers.entrySet()) {
      if ("user-agent".equalsIgnoreCase(e.getKey()) && e.getValue() != null && !e.getValue().trim().isEmpty()) {
        ua = e.getValue().trim();
      }
    }
    final TransferListener bwListener = bandwidthMeter != null ? bandwidthMeter.getTransferListener() : null;
    DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
        .setUserAgent(ua)
        .setAllowCrossProtocolRedirects(true)
        .setConnectTimeoutMs(10_000)
        .setReadTimeoutMs(20_000);
    if (!headers.isEmpty()) httpFactory.setDefaultRequestProperties(headers);
    if (bwListener != null) {
      httpFactory.setTransferListener(bwListener);
    }

    DataSource.Factory dataSourceFactory = httpFactory;
    // Skip disk CacheDataSource for loopback URLs (LocalProxyServer already caches in RAM + offline downloads are local files)
    // and never synchronously initialize SimpleCache on the UI thread.
    if (!live && !isLoopbackMediaUrl(cleanUrl)) {
      SimpleCache cache = sharedCache;
      if (cache == null) warmCacheAsync(activity);
      if (cache != null) {
        httpFactory.setTransferListener(new TransferListener() {
          @Override
          public void onTransferInitializing(DataSource source, DataSpec dataSpec, boolean isNetwork) {
            if (bwListener != null) bwListener.onTransferInitializing(source, dataSpec, isNetwork);
          }

          @Override
          public void onTransferStart(DataSource source, DataSpec dataSpec, boolean isNetwork) {
            if (isNetwork) cacheMisses.incrementAndGet();
            if (bwListener != null) bwListener.onTransferStart(source, dataSpec, isNetwork);
          }

          @Override
          public void onBytesTransferred(DataSource source, DataSpec dataSpec, boolean isNetwork, int bytesTransferred) {
            if (bwListener != null) bwListener.onBytesTransferred(source, dataSpec, isNetwork, bytesTransferred);
          }

          @Override
          public void onTransferEnd(DataSource source, DataSpec dataSpec, boolean isNetwork) {
            if (bwListener != null) bwListener.onTransferEnd(source, dataSpec, isNetwork);
          }
        });
        dataSourceFactory = new CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(httpFactory)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
            .setEventListener(new CacheDataSource.EventListener() {
              @Override
              public void onCachedBytesRead(long cacheSizeBytes, long cachedBytesRead) {
                if (cachedBytesRead > 0L) cacheHits.incrementAndGet();
              }

              @Override
              public void onCacheIgnored(int reason) {}
            });
      }
    }

    DefaultMediaSourceFactory msFactory = new DefaultMediaSourceFactory(dataSourceFactory);
    MediaItem.Builder mb = new MediaItem.Builder().setUri(Uri.parse(cleanUrl));
    String resolvedMime = resolveMediaMimeType(cleanUrl, lastLoadStreamType);
    boolean isHlsMedia = MimeTypes.APPLICATION_M3U8.equals(resolvedMime);
    if (resolvedMime != null) mb.setMimeType(resolvedMime);
    MediaItem mediaItem = mb.build();
    MediaSource mediaSource = isHlsMedia
        ? new HlsMediaSource.Factory(dataSourceFactory)
            .setAllowChunklessPreparation(true)
            .createMediaSource(mediaItem)
        : msFactory.createMediaSource(mediaItem);

    if (trackSelector != null) {
      boolean keepSubsOff = requestedSubtitleTrackIdx == -1;
      trackSelector.setParameters(trackSelector.buildUponParameters()
          .clearOverrides()
          .clearVideoSizeConstraints()
          .clearViewportSizeConstraints()
          .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, keepSubsOff)
          .setAllowVideoMixedMimeTypeAdaptiveness(true)
          .setAllowVideoNonSeamlessAdaptiveness(true)
          .setExceedVideoConstraintsIfNecessary(true)
          .build());
    }
    releaseAudioDspInternal();
    releaseLoudnessEnhancerInternal();
    final long prepareGen = loadGeneration;
    final ExoPlayer targetExo = player;
    final TextureView targetTv = textureView;
    startMediaPreparationWhenSurfaceReady(targetExo, targetTv, mediaSource, startPosMs, playWhenReady, live, prepareGen, 0);
    mainHandler.removeCallbacks(tickTask);
    mainHandler.post(tickTask);
    emitState();
  }

  private void startMediaPreparationWhenSurfaceReady(
      final ExoPlayer targetExo,
      final TextureView targetTv,
      final MediaSource mediaSource,
      final long startPosMs,
      final boolean playWhenReady,
      final boolean live,
      final long prepareGen,
      final int attempt) {
    if (!active || destroyed || player != targetExo || loadGeneration != prepareGen || targetExo == null) return;
    // Defer MediaCodec.configure slightly until TextureView owns a real SurfaceTexture (max 150ms),
    // avoiding PlaceholderSurface -> setOutputSurface OEM black-screen stalls on warm 2nd playback.
    // Never overwrite targetTv's SurfaceTextureListener (Media3 owns it).
    if (targetTv != null && !targetTv.isAvailable() && attempt < 9) {
      mainHandler.postDelayed(() ->
          startMediaPreparationWhenSurfaceReady(targetExo, targetTv, mediaSource, startPosMs, playWhenReady, live, prepareGen, attempt + 1),
          16L);
      return;
    }
    if (targetExo.getPlaybackState() != Player.STATE_IDLE || targetExo.getMediaItemCount() > 0) {
      targetExo.stop();
      targetExo.clearMediaItems();
    }
    if (!live && startPosMs > 0L) {
      targetExo.setMediaSource(mediaSource, startPosMs);
    } else {
      targetExo.setMediaSource(mediaSource);
    }
    targetExo.prepare();
    targetExo.setPlayWhenReady(playWhenReady);
    emitState();
  }

  public void onActivityResumed() {
    runOnUi(() -> {
      if (!isActive() || destroyed) return;
      if (webView != null) {
        webView.setBackgroundColor(Color.TRANSPARENT);
        webView.invalidate();
      }
      setNativeCutout(true);
      if (backdrop != null) {
        backdrop.setVisibility(View.VISIBLE);
        backdrop.requestLayout();
      }
      if (player != null && textureView != null && !textureView.isAvailable()) {
        TextureView fresh = attachFreshTextureView();
        if (fresh != null) {
          try {
            player.setVideoTextureView(fresh);
            boundTextureView = fresh;
          } catch (Exception | LinkageError | AssertionError ignored) {}
        }
      }
      if (textureView != null) textureView.invalidate();
    });
  }

  public void prewarm() {
    mainHandler.post(() -> {
      try { ensurePlayer(); } catch (Exception | LinkageError | AssertionError ignored) {}
    });
  }

  public void play() {
    runOnUi(() -> { if (player != null && active) { player.play(); emitState(); } });
  }

  public void pause() {
    runOnUi(() -> { if (player != null && active) { player.pause(); emitState(); } });
  }

  public void seek(final double sec) {
    runOnUi(() -> {
      if (player != null && active && Double.isFinite(sec)) {
        long ms = Math.max(0L, (long) (sec * 1000.0d));
        player.seekTo(ms);
        emitState();
      }
    });
  }

  public void seekBy(final double deltaSec) {
    runOnUi(() -> {
      if (player != null && active && !isLive && Double.isFinite(deltaSec)) {
        long cur = Math.max(0L, player.getCurrentPosition());
        long target = Math.max(0L, cur + (long) (deltaSec * 1000.0d));
        long dur = player.getDuration();
        if (dur != C.TIME_UNSET && dur > 0L) target = Math.min(dur, target);
        player.seekTo(target);
        emitState();
      }
    });
  }

  public void setSpeed(final double speed) {
    runOnUi(() -> {
      if (player != null && active && Double.isFinite(speed)) {
        float clamped = (float) Math.max(0.25d, Math.min(3.0d, speed));
        player.setPlaybackParameters(new PlaybackParameters(clamped));
      }
    });
  }

  public void setVolume(final double vol, final int boostPct) {
    runOnUi(() -> {
      currentBoostPct = Math.max(100, Math.min(400, boostPct));
      float v = Double.isFinite(vol) ? (float) Math.max(0.0d, Math.min(1.0d, vol)) : 1.0f;
      currentVolume = v;
      syncPcmDspProcessor();
      if (player != null) {
        player.setVolume(audioDucked ? (v * 0.2f) : v);
        applyBoostInternal(currentBoostPct);
      }
    });
  }

  public void setAudioDucked(final boolean duck) {
    audioDucked = duck && !voiceChatActive;
    runOnUi(() -> {
      if (player != null) {
        player.setVolume(audioDucked ? (currentVolume * 0.2f) : currentVolume);
      }
    });
  }

  public boolean isVoiceChatActive() {
    return voiceChatActive;
  }

  public void setVoiceChat(final boolean active) {
    voiceChatActive = active;
    audioDucked = false;
    runOnUi(() -> {
      if (player != null) {
        player.setAudioAttributes(buildMovieAudioAttributes(), shouldHandleAudioFocus(voiceChatActive));
        player.setVolume(currentVolume);
      }
    });
  }

  public int getVideoWidth() { return videoWidth; }
  public int getVideoHeight() { return videoHeight; }

  private void releaseLoudnessEnhancerInternal() {
    LoudnessEnhancer le = loudnessEnhancer;
    loudnessEnhancer = null;
    lastAudioSessionId = 0;
    if (le != null) {
      try { le.setEnabled(false); } catch (Throwable ignored) {}
      try { le.release(); } catch (Throwable ignored) {}
    }
  }

  private void applyBoostInternal(int boostPct) {
    if (player == null) {
      releaseLoudnessEnhancerInternal();
      return;
    }
    applyBoostInternal(boostPct, player.getAudioSessionId());
  }

  private void applyBoostInternal(int boostPct, int sessionId) {
    if (pcmDspProcessor.isFormatActive() || player == null || boostPct <= 100) {
      releaseLoudnessEnhancerInternal();
      return;
    }
    if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) {
      releaseLoudnessEnhancerInternal();
      return;
    }
    try {
      if (loudnessEnhancer != null && lastAudioSessionId != sessionId) {
        releaseLoudnessEnhancerInternal();
      }
      if (loudnessEnhancer == null) {
        loudnessEnhancer = new LoudnessEnhancer(sessionId);
        lastAudioSessionId = sessionId;
      }
      int gainMb = (int) Math.round(2000.0d * Math.log10(boostPct / 100.0d));
      loudnessEnhancer.setTargetGain(Math.max(0, Math.min(1500, gainMb)));
      loudnessEnhancer.setEnabled(true);
    } catch (Throwable ignored) {
      releaseLoudnessEnhancerInternal();
    }
  }

  private void applyZoomInternal() {
    if (aspectFrame == null) return;
    String m = currentZoomMode != null ? currentZoomMode.toLowerCase(Locale.US) : "fit";
    float scale = 1.0f;
    if ("crop".equals(m)) {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
      if (naturalAspectRatio > 0.1f) aspectFrame.setAspectRatio(naturalAspectRatio);
    } else if ("stretch".equals(m)) {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FILL);
      if (naturalAspectRatio > 0.1f) aspectFrame.setAspectRatio(naturalAspectRatio);
    } else if ("16:9".equals(m)) {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
      aspectFrame.setAspectRatio(16.0f / 9.0f);
    } else if ("4:3".equals(m)) {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
      aspectFrame.setAspectRatio(4.0f / 3.0f);
    } else if ("21:9".equals(m)) {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
      if (naturalAspectRatio > 0.1f) aspectFrame.setAspectRatio(naturalAspectRatio);
      scale = 1.32f;
    } else {
      aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
      if (naturalAspectRatio > 0.1f) aspectFrame.setAspectRatio(naturalAspectRatio);
    }
    scale *= pinchScale;
    if (textureView != null) {
      textureView.setScaleX(scale);
      textureView.setScaleY(scale);
      textureView.setTranslationX(pinchPanX * textureView.getWidth());
      textureView.setTranslationY(pinchPanY * textureView.getHeight());
    }
  }

  public void setZoom(final String mode) {
    currentZoomMode = mode != null && !mode.trim().isEmpty() ? mode.trim() : "fit";
    runOnUi(this::applyZoomInternal);
  }

  public void setPinch(float scale, float panX, float panY) {
    pinchScale = Math.max(0.5f, Math.min(3f, scale));
    pinchPanX = Math.max(-1f, Math.min(1f, panX));
    pinchPanY = Math.max(-1f, Math.min(1f, panY));
    runOnUi(this::applyZoomInternal);
  }

  static int[] clampViewportInsets(int widthPx, int heightPx, int topPx, int rightPx, int bottomPx, int leftPx) {
    int l = Math.max(0, leftPx);
    int t = Math.max(0, topPx);
    int r = Math.max(0, rightPx);
    int b = Math.max(0, bottomPx);
    if (widthPx > 0 && l + r > Math.max(0, widthPx - 120)) {
      int avail = Math.max(0, widthPx - 120);
      float scale = avail / (float) (l + r);
      l = Math.round(l * scale);
      r = Math.max(0, avail - l);
    }
    if (heightPx > 0 && t + b > Math.max(0, heightPx - 120)) {
      int avail = Math.max(0, heightPx - 120);
      float scale = avail / (float) (t + b);
      t = Math.round(t * scale);
      b = Math.max(0, avail - t);
    }
    return new int[] { t, r, b, l };
  }

  private int[] computeScaledViewportInsets(FrameLayout target) {
    if (inPipMode) return new int[] { 0, 0, 0, 0 };
    float density = activity.getResources().getDisplayMetrics().density;
    int topPx = Math.round(Math.max(0, viewportTopDp) * density);
    int rightPx = Math.round(Math.max(0, viewportRightDp) * density);
    int bottomPx = Math.round(Math.max(0, viewportBottomDp) * density);
    int leftPx = Math.round(Math.max(0, viewportLeftDp) * density);
    int w = target != null && target.getWidth() > 0 ? target.getWidth() : activity.getResources().getDisplayMetrics().widthPixels;
    int h = target != null && target.getHeight() > 0 ? target.getHeight() : activity.getResources().getDisplayMetrics().heightPixels;
    return clampViewportInsets(w, h, topPx, rightPx, bottomPx, leftPx);
  }

  public void setInPipMode(final boolean inPip) {
    inPipMode = inPip;
    if (inPip) {
      viewportTopDp = 0;
      viewportRightDp = 0;
      viewportBottomDp = 0;
      viewportLeftDp = 0;
    }
    runOnUi(() -> {
      if (backdrop == null) return;
      if (inPip) {
        backdrop.setPadding(0, 0, 0, 0);
      } else {
        int[] clamped = computeScaledViewportInsets(backdrop);
        backdrop.setPadding(clamped[3], clamped[0], clamped[1], clamped[2]);
      }
      backdrop.requestLayout();
      applyZoomInternal();
    });
  }

  public void setViewportInsets(final int topDp, final int rightDp, final int bottomDp, final int leftDp) {
    if (inPipMode) {
      viewportTopDp = 0;
      viewportRightDp = 0;
      viewportBottomDp = 0;
      viewportLeftDp = 0;
    } else {
      viewportTopDp = Math.max(0, topDp);
      viewportRightDp = Math.max(0, rightDp);
      viewportBottomDp = Math.max(0, bottomDp);
      viewportLeftDp = Math.max(0, leftDp);
    }
    runOnUi(() -> {
      if (backdrop == null) return;
      int[] clamped = computeScaledViewportInsets(backdrop);
      backdrop.setPadding(clamped[3], clamped[0], clamped[1], clamped[2]);
      backdrop.requestLayout();
      applyZoomInternal();
    });
  }

  public void setQuality(final int maxHeight, final int trackIdx) {
    runOnUi(() -> {
      if (trackSelector == null) return;
      DefaultTrackSelector.Parameters.Builder pb = trackSelector.buildUponParameters()
          .clearOverridesOfType(C.TRACK_TYPE_VIDEO)
          .clearViewportSizeConstraints();
      if (trackIdx >= 0 && trackIdx < videoTrackRefs.size()) {
        TrackRef ref = videoTrackRefs.get(trackIdx);
        pb.setOverrideForType(new TrackSelectionOverride(ref.group.getMediaTrackGroup(), ref.trackIndex));
        requestedVideoTrackIdx = trackIdx;
      } else if (maxHeight > 0) {
        pb.setMaxVideoSize(Integer.MAX_VALUE, maxHeight);
        requestedVideoTrackIdx = -1;
      } else {
        pb.setMaxVideoSize(Integer.MAX_VALUE, Integer.MAX_VALUE);
        requestedVideoTrackIdx = -1;
      }
      trackSelector.setParameters(pb.build());
      emitTracks();
    });
  }

  public void setAudioTrack(final int trackIdx) {
    runOnUi(() -> {
      if (trackSelector == null) return;
      DefaultTrackSelector.Parameters.Builder pb = trackSelector.buildUponParameters()
          .clearOverridesOfType(C.TRACK_TYPE_AUDIO);
      if (trackIdx >= 0 && trackIdx < audioTrackRefs.size()) {
        TrackRef ref = audioTrackRefs.get(trackIdx);
        pb.setOverrideForType(new TrackSelectionOverride(ref.group.getMediaTrackGroup(), ref.trackIndex));
        requestedAudioTrackIdx = trackIdx;
      } else {
        requestedAudioTrackIdx = -2;
      }
      trackSelector.setParameters(pb.build());
      emitTracks();
    });
  }

  public void setSubtitleTrack(final int trackIdx) {
    runOnUi(() -> {
      if (trackSelector == null) return;
      DefaultTrackSelector.Parameters.Builder pb = trackSelector.buildUponParameters()
          .clearOverridesOfType(C.TRACK_TYPE_TEXT);
      if (trackIdx >= 0 && trackIdx < textTrackRefs.size()) {
        TrackRef ref = textTrackRefs.get(trackIdx);
        pb.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false);
        pb.setOverrideForType(new TrackSelectionOverride(ref.group.getMediaTrackGroup(), ref.trackIndex));
        requestedSubtitleTrackIdx = trackIdx;
      } else {
        pb.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true);
        requestedSubtitleTrackIdx = -1;
        emitCueText("");
      }
      trackSelector.setParameters(pb.build());
      emitTracks();
    });
  }

  public void stop() {
    final long stopSeq = pendingLoadSeq.incrementAndGet();
    runOnUi(() -> teardownInternal(false, stopSeq));
  }

  public void destroy() {
    destroyed = true;
    final long stopSeq = pendingLoadSeq.incrementAndGet();
    active = false;
    loading = false;
    lastKnownPlaying = false;
    dvFallbackRetried = false;
    surfaceRecoveryRetried = false;
    playingChangedListener = null;
    mainHandler.removeCallbacks(tickTask);
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try { teardownInternal(true, stopSeq); } catch (Exception ignored) {}
    } else {
      mainHandler.post(() -> { try { teardownInternal(true, stopSeq); } catch (Exception ignored) {} });
    }
  }

  private void teardownInternal(boolean permanent, long stopSeq) {
    final boolean supersededByNewLoad = !permanent && pendingLoadSeq.get() != stopSeq;
    loadGeneration++;
    active = false;
    if (!supersededByNewLoad) {
      loading = false;
    }
    lastKnownPlaying = false;
    dvFallbackRetried = false;
    surfaceRecoveryRetried = false;
    sessionAvoidDolbyVision = avoidDolbyVision;
    if (!supersededByNewLoad) {
      lastLoadUrl = null;
      lastLoadHeadersJson = null;
      lastLoadStreamType = null;
      lastLoadLive = false;
      lastLoadStartMs = 0L;
    }
    hasEmittedState = false;
    lastVideoInputFormat = null;
    requestedVideoTrackIdx = -1;
    requestedAudioTrackIdx = -2;
    requestedSubtitleTrackIdx = -2;
    lastTextTrackCount = -1;
    tracksLoaded = false;
    prepareStartedAtMs = 0L;
    mainHandler.removeCallbacks(tickTask);
    releaseAudioDspInternal();
    releaseLoudnessEnhancerInternal();
    releasePlayerAndSurfaceForReload();
    videoTrackRefs.clear();
    audioTrackRefs.clear();
    textTrackRefs.clear();
    videoWidth = 0;
    videoHeight = 0;
    naturalAspectRatio = 0f;
    viewportTopDp = 0;
    viewportRightDp = 0;
    viewportBottomDp = 0;
    viewportLeftDp = 0;
    if (backdrop != null && !supersededByNewLoad) backdrop.setPadding(0, 0, 0, 0);
    lastEmittedCueText = "";
    audioDucked = false;
    if (permanent) {
      voiceChatActive = false;
      if (backdrop != null && backdrop.getParent() instanceof ViewGroup) {
        try { ((ViewGroup) backdrop.getParent()).removeView(backdrop); } catch (Exception ignored) {}
      }
      backdrop = null;
      aspectFrame = null;
      shutterView = null;
      textureView = null;
      trackSelector = null;
      bandwidthMeter = null;
    } else if (!supersededByNewLoad) {
      setNativeCutout(false);
      if (shutterView != null) shutterView.setVisibility(View.VISIBLE);
      if (backdrop != null) backdrop.setVisibility(View.GONE);
      if (webView != null) {
        webView.setBackgroundColor(0xFF0E0C13);
        webView.invalidate();
      }
    }
  }

  private void emitState() {
    emitState(false);
  }

  private boolean emitState(boolean fromTick) {
    if (player == null) return false;
    try {
      int st = player.getPlaybackState();
      boolean playing = player.isPlaying();
      boolean liveNow = isLive || player.isCurrentMediaItemLive();
      long posMs = Math.max(0L, player.getCurrentPosition());
      long durMs = player.getDuration();
      long bufMs = Math.max(posMs, player.getBufferedPosition());
      long bufferedMs = Math.max(0L, bufMs - posMs);
      // Safety fallback: never leave the opaque black shutterView stuck if OEM misses onRenderedFirstFrame()
      if (active
          && !renderedFirstFrame
          && playing
          && prepareStartedAtMs > 0L
          && (SystemClock.elapsedRealtime() - prepareStartedAtMs >= 1_500L)
          && (videoWidth > 0 || hasVideoTrack || posMs > lastLoadStartMs + 500L)) {
        renderedFirstFrame = true;
        if (shutterView != null) shutterView.setVisibility(View.GONE);
        if (webView != null) {
          webView.setBackgroundColor(Color.TRANSPARENT);
          webView.invalidate();
        }
        setNativeCutout(true);
      }
      if (fromTick
          && hasEmittedState
          && !playing
          && !lastEmittedPlaying
          && st != Player.STATE_BUFFERING
          && st == lastEmittedPlaybackState
          && liveNow == lastEmittedLive
          && renderedFirstFrame == lastEmittedFirstFrame
          && hasVideoTrack == lastEmittedHasVideo
          && posMs == lastEmittedPosMs
          && durMs == lastEmittedDurMs
          && Math.abs(bufferedMs - lastEmittedBufferedMs) < 250L) {
        return false;
      }
      hasEmittedState = true;
      lastEmittedPlaying = playing;
      lastEmittedLive = liveNow;
      lastEmittedPlaybackState = st;
      lastEmittedFirstFrame = renderedFirstFrame;
      lastEmittedHasVideo = hasVideoTrack;
      lastEmittedPosMs = posMs;
      lastEmittedDurMs = durMs;
      lastEmittedBufferedMs = bufferedMs;
      double durSec = (durMs != C.TIME_UNSET && durMs > 0L) ? (durMs / 1000.0d) : 0.0d;
      JSONObject obj = new JSONObject()
          .put("kind", "state")
          .put("playing", playing)
          .put("buffering", st == Player.STATE_BUFFERING)
          .put("ready", st == Player.STATE_READY)
          .put("ended", st == Player.STATE_ENDED)
          .put("live", liveNow)
          .put("firstFrame", renderedFirstFrame)
          .put("hasVideo", hasVideoTrack)
          .put("tracksLoaded", tracksLoaded)
          .put("time", posMs / 1000.0d)
          .put("duration", durSec)
          .put("buffered", bufferedMs / 1000.0d);
      emitEvent(obj);
      return true;
    } catch (Exception ignored) {
      return false;
    }
  }

  private void emitCues(CueGroup cueGroup) {
    StringBuilder sb = new StringBuilder();
    if (cueGroup != null && cueGroup.cues != null) {
      for (Cue cue : cueGroup.cues) {
        if (cue == null || cue.text == null) continue;
        String line = cue.text.toString().trim();
        if (line.isEmpty()) continue;
        if (sb.length() > 0) sb.append('\n');
        sb.append(line);
      }
    }
    emitCueText(sb.toString());
  }

  private void emitCueText(String text) {
    String safe = text != null ? text : "";
    if (safe.equals(lastEmittedCueText)) return;
    lastEmittedCueText = safe;
    try {
      emitEvent(new JSONObject().put("kind", "cues").put("text", safe));
    } catch (Exception ignored) {}
  }

  static String normalizeTrackLanguage(String language) {
    if (language == null) return "";
    String t = language.trim();
    if (t.isEmpty() || "und".equalsIgnoreCase(t) || "unknown".equalsIgnoreCase(t) || "zxx".equalsIgnoreCase(t)) {
      return "";
    }
    return t;
  }

  static String resolveTrackDisplayName(String label, String language, String fallbackPrefix, int oneBasedIdx) {
    String cleanLabel = label != null ? label.trim() : "";
    if (!cleanLabel.isEmpty() && !"und".equalsIgnoreCase(cleanLabel) && !"unknown".equalsIgnoreCase(cleanLabel)) {
      return cleanLabel;
    }
    String lang = normalizeTrackLanguage(language);
    if (!lang.isEmpty()) {
      try {
        Locale loc = Locale.forLanguageTag(lang.replace('_', '-'));
        String display = loc != null ? loc.getDisplayLanguage(Locale.ENGLISH) : "";
        if (display != null && !display.trim().isEmpty()
            && !"und".equalsIgnoreCase(display.trim())
            && !display.equalsIgnoreCase(lang)) {
          return display.trim();
        }
      } catch (Exception ignored) {}
      return lang.toUpperCase(Locale.US);
    }
    String prefix = (fallbackPrefix != null && !fallbackPrefix.trim().isEmpty()) ? fallbackPrefix.trim() : "Track";
    return prefix + " " + Math.max(1, oneBasedIdx);
  }

  static String formatQualityLabel(int height, int bitrate) {
    if (height >= 2100) return "4K";
    if (height > 0) return height + "p";
    if (bitrate > 0) return Math.round(bitrate / 1000.0f) + " kbps";
    return "Auto";
  }

  static JSONObject buildLevelJson(int index, int width, int height, int bitrate, float frameRate, boolean selected)
      throws Exception {
    int safeH = Math.max(0, height);
    int safeW = Math.max(0, width);
    int safeBr = Math.max(0, bitrate);
    return new JSONObject()
        .put("index", index)
        .put("height", safeH)
        .put("width", safeW)
        .put("bitrate", safeBr)
        .put("frameRate", frameRate > 0 ? Math.round(frameRate) : 0)
        .put("label", formatQualityLabel(safeH, safeBr))
        .put("selected", selected);
  }

  static JSONObject buildTrackEntryJson(
      int id, String name, String lang, String codec, String codecs, int channels, boolean selected)
      throws Exception {
    JSONObject obj = new JSONObject()
        .put("id", id)
        .put("name", name != null ? name : "")
        .put("lang", lang != null ? lang : "")
        .put("codec", codec != null ? codec : "")
        .put("selected", selected);
    if (codecs != null && !codecs.isEmpty()) obj.put("codecs", codecs);
    if (channels > 0) obj.put("channels", channels);
    return obj;
  }

  static JSONObject buildTracksPayloadJson(
      JSONArray levels, int currentLevel, JSONArray audioTracks, int selectedAudio, JSONArray subtitleTracks, int selectedSubtitle)
      throws Exception {
    return new JSONObject()
        .put("kind", "tracks")
        .put("levels", levels != null ? levels : new JSONArray())
        .put("currentLevel", currentLevel)
        .put("audioTracks", audioTracks != null ? audioTracks : new JSONArray())
        .put("selectedAudio", selectedAudio)
        .put("subtitleTracks", subtitleTracks != null ? subtitleTracks : new JSONArray())
        .put("selectedSubtitle", selectedSubtitle);
  }

  private void emitTracks() {
    if (player == null) return;
    try {
      Tracks tracks = player.getCurrentTracks();
      videoTrackRefs.clear();
      audioTrackRefs.clear();
      textTrackRefs.clear();
      JSONArray levels = new JSONArray();
      JSONArray audios = new JSONArray();
      JSONArray subtitles = new JSONArray();
      int selectedAudio = -1;
      int selectedSubtitle = -1;

      for (Tracks.Group g : tracks.getGroups()) {
        int type = g.getType();
        if (type == C.TRACK_TYPE_VIDEO) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = videoTrackRefs.size();
            videoTrackRefs.add(new TrackRef(g, i));
            boolean sel = requestedVideoTrackIdx >= 0
                ? (idx == requestedVideoTrackIdx)
                : g.isTrackSelected(i);
            levels.put(buildLevelJson(idx, f.width, f.height, f.bitrate, f.frameRate, sel));
          }
        } else if (type == C.TRACK_TYPE_AUDIO) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = audioTrackRefs.size();
            String lang = normalizeTrackLanguage(f.language);
            String name = resolveTrackDisplayName(f.label, lang, "Audio", idx + 1);
            audioTrackRefs.add(new TrackRef(g, i));
            boolean sel = requestedAudioTrackIdx >= 0
                ? (idx == requestedAudioTrackIdx)
                : g.isTrackSelected(i);
            if (sel) selectedAudio = idx;
            String mime = f.sampleMimeType != null ? f.sampleMimeType : "";
            String codecs = f.codecs != null ? f.codecs.trim() : "";
            audios.put(buildTrackEntryJson(idx, name, lang, mime, codecs, f.channelCount, sel));
          }
        } else if (type == C.TRACK_TYPE_TEXT) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = textTrackRefs.size();
            String lang = normalizeTrackLanguage(f.language);
            String name = resolveTrackDisplayName(f.label, lang, "Subtitle", idx + 1);
            textTrackRefs.add(new TrackRef(g, i));
            boolean sel = requestedSubtitleTrackIdx == -1
                ? false
                : (requestedSubtitleTrackIdx >= 0 ? (idx == requestedSubtitleTrackIdx) : g.isTrackSelected(i));
            if (sel) selectedSubtitle = idx;
            String mime = f.sampleMimeType != null ? f.sampleMimeType : "";
            String codecs = f.codecs != null ? f.codecs.trim() : "";
            subtitles.put(buildTrackEntryJson(idx, name, lang, mime, codecs, 0, sel));
          }
        }
      }
      int activeLevel = (requestedVideoTrackIdx >= 0 && requestedVideoTrackIdx < videoTrackRefs.size())
          ? requestedVideoTrackIdx
          : -1;
      emitEvent(buildTracksPayloadJson(levels, activeLevel, audios, selectedAudio, subtitles, selectedSubtitle));
    } catch (Exception ignored) {}
  }

  private void emitStats() {
    if (player == null) return;
    try {
      Format vf = player.getVideoFormat();
      int w = videoWidth > 0 ? videoWidth : (vf != null && vf.width > 0 ? vf.width : 0);
      int h = videoHeight > 0 ? videoHeight : (vf != null && vf.height > 0 ? vf.height : 0);
      int fps = vf != null && vf.frameRate > 0 ? Math.round(vf.frameRate) : 0;
      int brKbps = vf != null && vf.bitrate > 0 ? Math.round(vf.bitrate / 1000f) : 0;
      String codec = vf != null ? (vf.codecs != null && !vf.codecs.isEmpty() ? vf.codecs : (vf.sampleMimeType != null ? vf.sampleMimeType : "")) : "";
      long bwBits = bandwidthMeter != null ? bandwidthMeter.getBitrateEstimate() : 0L;
      long bufSec = Math.max(0L, player.getBufferedPosition() - player.getCurrentPosition());
      emitEvent(new JSONObject()
          .put("kind", "stats")
          .put("width", w)
          .put("height", h)
          .put("fps", fps)
          .put("bitrate", brKbps)
          .put("codec", codec)
          .put("buffer", bufSec / 1000.0d)
          .put("netKbps", bwBits > 0L ? Math.round(bwBits / 1000.0d) : 0)
          .put("netBps", bwBits > 0L ? (bwBits / 8L) : 0L)
          .put("audioDelayMs", dspDelayMs)
          .put("avoidDolbyVision", isDolbyVisionAvoidanceActive()));
    } catch (Exception ignored) {}
  }

  int getPlaybackStateForTest() {
    return player != null ? player.getPlaybackState() : Player.STATE_IDLE;
  }
  View getBackdropForTest() { return backdrop; }
  View getShutterViewForTest() { return shutterView; }
  TextureView getTextureViewForTest() { return textureView; }
  boolean hasRenderedFirstFrameForTest() { return renderedFirstFrame; }

  static Map<String, String> parseHeaders(String json) {
    Map<String, String> out = new HashMap<>();
    if (json == null || json.trim().isEmpty()) return out;
    try {
      JSONObject obj = new JSONObject(json);
      Iterator<String> keys = obj.keys();
      while (keys.hasNext()) {
        String k = keys.next();
        String v = obj.optString(k, "");
        if (k != null && !k.trim().isEmpty() && !v.trim().isEmpty()) {
          out.put(k.trim(), v.trim());
        }
      }
    } catch (Exception ignored) {}
    return out;
  }
}
