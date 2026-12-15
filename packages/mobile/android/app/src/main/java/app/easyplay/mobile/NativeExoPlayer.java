package app.easyplay.mobile;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.media.audiofx.DynamicsProcessing;
import android.media.audiofx.LoudnessEnhancer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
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
import androidx.media3.common.text.Cue;
import androidx.media3.common.text.CueGroup;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
import androidx.media3.exoplayer.DecoderReuseEvaluation;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlaybackException;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.mediacodec.MediaCodecDecoderException;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecRenderer;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.trackselection.AdaptiveTrackSelection;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter;
import androidx.media3.ui.AspectRatioFrameLayout;
import java.io.File;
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
  private static final float[] EQ_CUTOFFS_HZ = {100f, 300f, 1200f, 3400f, 16000f};
  private static final float[] MBC_CUTOFFS_HZ = {300f, 3400f, 16000f};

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
  private TextureView textureView;
  private ExoPlayer player;
  private DefaultTrackSelector trackSelector;
  private DefaultBandwidthMeter bandwidthMeter;
  private LoudnessEnhancer loudnessEnhancer;
  private int lastAudioSessionId;
  private Object dynamicsProcessing;
  private int lastDspSessionId;
  private int lastDspChannelCount;

  private volatile boolean active;
  private volatile boolean isLive;
  private volatile boolean lastKnownPlaying;
  private volatile boolean frameRateMatchEnabled = true;
  private volatile boolean avoidDolbyVision;
  private volatile boolean sessionAvoidDolbyVision;
  private volatile boolean dvFallbackRetried;
  private volatile boolean dspDialogueBoost;
  private volatile boolean dspNightMode;
  private volatile String dspEqPreset = "flat";
  private volatile float[] dspCustomGains;
  private volatile int dspDelayMs;
  private volatile OnPlayingChangedListener playingChangedListener;

  private int currentBoostPct = 100;
  private float currentVolume = 1.0f;
  private volatile boolean audioDucked;
  private String lastEmittedCueText = "";
  private int videoWidth;
  private int videoHeight;
  private float currentVideoFps;
  private long lastStatsEmitMs;
  private boolean hasEmittedState;
  private boolean lastEmittedPlaying;
  private boolean lastEmittedLive;
  private int lastEmittedPlaybackState = -1;
  private long lastEmittedPosMs = -1L;
  private long lastEmittedDurMs = -1L;
  private long lastEmittedBufferedMs = -1L;
  private long loadGeneration;
  private String lastLoadUrl;
  private String lastLoadHeadersJson;
  private boolean lastLoadLive;
  private long lastLoadStartMs;
  private Format lastVideoInputFormat;
  private volatile boolean destroyed;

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
    return active && !destroyed;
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
      try { action.run(); } catch (Exception ignored) {}
    } else {
      mainHandler.post(() -> {
        if (isAlive()) {
          try { action.run(); } catch (Exception ignored) {}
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
    final boolean transparent = active;
    runOnUi(() -> {
      if (webView == null) return;
      webView.setBackgroundColor(transparent ? Color.TRANSPARENT : 0xFF0E0C13);
      webView.invalidate();
      webView.requestLayout();
    });
  }

  private void emitEvent(JSONObject payload) {
    if (!isAlive() || webView == null || payload == null) return;
    final String js = "window.dispatchEvent(new CustomEvent('easyplay:exo',{detail:" + payload.toString() + "}))";
    runOnUi(() -> {
      if (isAlive() && webView != null) webView.evaluateJavascript(js, null);
    });
  }

  private static boolean isLoopbackMediaUrl(String url) {
    if (url == null || url.isEmpty()) return false;
    try {
      String host = Uri.parse(url).getHost();
      if (host == null) return false;
      String h = host.toLowerCase(Locale.US);
      return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    } catch (Throwable ignored) {
      return false;
    }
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

  private void ensureSurfaceHierarchy() {
    if (webView == null) return;
    if (!(webView.getParent() instanceof ViewGroup)) return;
    ViewGroup parent = (ViewGroup) webView.getParent();
    if (backdrop != null) {
      if (backdrop.getParent() == null) {
        int wvIdx = parent.indexOfChild(webView);
        parent.addView(backdrop, wvIdx >= 0 ? wvIdx : 0, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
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

    TextureView tv = new TextureView(activity);
    tv.setOpaque(true);
    tv.setFocusable(false);
    tv.setClickable(false);
    ar.addView(tv, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    bg.addView(ar, arLp);

    int wvIdx = parent.indexOfChild(webView);
    int insertAt = wvIdx >= 0 ? wvIdx : 0;
    parent.addView(bg, insertAt, new ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    backdrop = bg;
    aspectFrame = ar;
    textureView = tv;
  }

  private boolean isDolbyVisionAvoidanceActive() {
    return sessionAvoidDolbyVision || dvFallbackRetried;
  }

  static boolean isDolbyVisionMimeType(String mimeType) {
    if (mimeType == null || mimeType.isEmpty()) return false;
    String lower = mimeType.toLowerCase(Locale.US);
    return MimeTypes.VIDEO_DOLBY_VISION.equals(lower)
        || "video/hevcdv".equals(lower)
        || "video/dv_hevc".equals(lower);
  }

  static boolean isDolbyVisionVideoDecoder(MediaCodecInfo info) {
    if (info == null) return false;
    if (isDolbyVisionMimeType(info.mimeType) || isDolbyVisionMimeType(info.codecMimeType)) {
      return true;
    }
    if (info.mimeType != null && MimeTypes.isAudio(info.mimeType)) {
      return false;
    }
    String name = info.name != null ? info.name.toLowerCase(Locale.US) : "";
    return name.contains("dolby.vision")
        || name.contains("dolbyvision")
        || name.contains("dolby_vision")
        || name.contains("hevcdv")
        || name.contains("dv_hevc")
        || name.contains(".dv.");
  }

  static boolean hasDolbyVisionCodecTag(String codecs) {
    if (codecs == null || codecs.isEmpty()) return false;
    String[] parts = codecs.split(",");
    for (String raw : parts) {
      String tok = raw.trim().toLowerCase(Locale.US);
      if (tok.startsWith("dvhe") || tok.startsWith("dvh1")
          || tok.startsWith("dvav") || tok.startsWith("dva1")
          || tok.startsWith("dav1") || tok.contains("dolby-vision")
          || tok.contains("dolby_vision")) {
        return true;
      }
    }
    return false;
  }

  static boolean isDolbyVisionFormat(Format format) {
    if (format == null) return false;
    return isDolbyVisionMimeType(format.sampleMimeType)
        || isDolbyVisionMimeType(format.containerMimeType)
        || hasDolbyVisionCodecTag(format.codecs);
  }

  private static boolean hasDolbyVisionVideoTrack(ExoPlayer exo) {
    if (exo == null) return false;
    if (isDolbyVisionFormat(exo.getVideoFormat())) return true;
    Tracks tracks = exo.getCurrentTracks();
    if (tracks == null) return false;
    boolean hasSelectedVideo = false;
    for (Tracks.Group g : tracks.getGroups()) {
      if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
      for (int i = 0; i < g.length; i++) {
        if (g.isTrackSelected(i)) {
          hasSelectedVideo = true;
          if (isDolbyVisionFormat(g.getTrackFormat(i))) return true;
        }
      }
    }
    if (!hasSelectedVideo) {
      for (Tracks.Group g : tracks.getGroups()) {
        if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
        for (int i = 0; i < g.length; i++) {
          if (isDolbyVisionFormat(g.getTrackFormat(i))) return true;
        }
      }
    }
    return false;
  }

  boolean isDolbyVisionDecoderError(PlaybackException error, ExoPlayer exo) {
    if (error == null) return false;
    boolean isVideoRendererOrDecoderErr = false;
    boolean isDolbyVisionRelated = false;

    if (error instanceof ExoPlaybackException) {
      ExoPlaybackException exoErr = (ExoPlaybackException) error;
      if (exoErr.type == ExoPlaybackException.TYPE_RENDERER) {
        String rName = exoErr.rendererName != null ? exoErr.rendererName.toLowerCase(Locale.US) : "";
        if (rName.contains("audio")) {
          return false;
        }
        if (rName.contains("video")
            || (exoErr.rendererFormat != null && MimeTypes.isVideo(exoErr.rendererFormat.sampleMimeType))) {
          isVideoRendererOrDecoderErr = true;
        }
        if (isDolbyVisionFormat(exoErr.rendererFormat)) {
          isDolbyVisionRelated = true;
        }
      }
    }

    int code = error.errorCode;
    boolean isDecoderCode = code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
        || code == PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED
        || code == PlaybackException.ERROR_CODE_DECODING_FAILED
        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES
        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED;

    Throwable cur = error;
    int depth = 0;
    while (cur != null && depth++ < 10) {
      if (cur instanceof MediaCodecRenderer.DecoderInitializationException) {
        MediaCodecRenderer.DecoderInitializationException die =
            (MediaCodecRenderer.DecoderInitializationException) cur;
        if (die.mimeType != null && MimeTypes.isAudio(die.mimeType)) {
          return false;
        }
        if (die.mimeType == null || MimeTypes.isVideo(die.mimeType)) {
          isVideoRendererOrDecoderErr = true;
        }
        if (isDolbyVisionMimeType(die.mimeType) || isDolbyVisionVideoDecoder(die.codecInfo)) {
          isDolbyVisionRelated = true;
        }
      } else if (cur instanceof MediaCodecDecoderException) {
        MediaCodecDecoderException mde = (MediaCodecDecoderException) cur;
        if (mde.codecInfo != null && mde.codecInfo.mimeType != null && MimeTypes.isAudio(mde.codecInfo.mimeType)) {
          return false;
        }
        isVideoRendererOrDecoderErr = true;
        if (isDolbyVisionVideoDecoder(mde.codecInfo)) {
          isDolbyVisionRelated = true;
        }
      } else if (cur instanceof MediaCodecUtil.DecoderQueryException) {
        isVideoRendererOrDecoderErr = true;
      }

      String msg = cur.getMessage();
      if (msg != null) {
        String lowerMsg = msg.toLowerCase(Locale.US);
        if (lowerMsg.contains("mediacodecaudiorenderer")) {
          return false;
        }
        if (lowerMsg.contains("mediacodecvideorenderer")) {
          isVideoRendererOrDecoderErr = true;
        }
        if (lowerMsg.contains("dolby-vision") || lowerMsg.contains("dolby_vision")
            || lowerMsg.contains("hevcdv") || lowerMsg.contains("dv_hevc")
            || lowerMsg.contains("dvhe") || lowerMsg.contains("dvh1")) {
          isDolbyVisionRelated = true;
        }
      }
      cur = cur.getCause();
    }

    if (!isVideoRendererOrDecoderErr && !isDecoderCode) {
      return false;
    }
    if (!isDolbyVisionRelated) {
      isDolbyVisionRelated = isDolbyVisionFormat(lastVideoInputFormat) || hasDolbyVisionVideoTrack(exo);
    }
    return isDolbyVisionRelated;
  }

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
    return new DefaultRenderersFactory(activity)
        .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
        .setEnableDecoderFallback(true)
        .setMediaCodecSelector(dvAwareSelector);
  }

  private void ensurePlayer() {
    if (player != null) return;
    ensureSurfaceHierarchy();
    // High initial bitrate estimate (60 Mbps) + fast upward ABR (2.5s vs 10s default) + no viewport cap starts 4K on Frame 1
    bandwidthMeter = new DefaultBandwidthMeter.Builder(activity)
        .setInitialBitrateEstimate(60_000_000L)
        .setResetOnNetworkTypeChange(false)
        .build();
    AdaptiveTrackSelection.Factory adaptiveFactory = new AdaptiveTrackSelection.Factory(2_500, 15_000, 15_000, 0.85f);
    trackSelector = new DefaultTrackSelector(activity, adaptiveFactory);
    trackSelector.setParameters(trackSelector.buildUponParameters()
        .clearViewportSizeConstraints()
        .setAllowVideoMixedMimeTypeSupport(true)
        .setAllowVideoNonSeamlessAdaptiveness(true)
        .setExceedVideoConstraintsIfNecessary(true)
        .build());
    warmCacheAsync(activity);
    DefaultRenderersFactory renderersFactory = createRenderersFactory();
    AudioAttributes attrs = new AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .setSpatializationBehavior(C.SPATIALIZATION_BEHAVIOR_AUTO)
        .build();
    // Fast-start playback thresholds (450ms start / 1.2s rebuffer) + 12s back-buffer for 0ms instant rewind
    DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
        .setBufferDurationsMs(20_000, 50_000, 450, 1_200)
        .setBackBuffer(12_000, true)
        .setPrioritizeTimeOverSizeThresholds(true)
        .build();
    ExoPlayer exo = new ExoPlayer.Builder(activity, renderersFactory)
        .setLoadControl(loadControl)
        .setTrackSelector(trackSelector)
        .setBandwidthMeter(bandwidthMeter)
        .setAudioAttributes(attrs, true)
        .build();
    exo.setVideoChangeFrameRateStrategy(frameRateMatchEnabled
        ? C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS
        : C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF);
    if (textureView != null) exo.setVideoTextureView(textureView);
    exo.addListener(new Player.Listener() {
      @Override
      public void onPlaybackStateChanged(int playbackState) {
        if (!active) return;
        emitState();
        if (playbackState == Player.STATE_READY) {
          lastLoadStartMs = 0L;
          applyBoostInternal(currentBoostPct);
          applyAudioDspInternal();
          emitTracks();
          emitStats();
          Format vf = exo.getVideoFormat();
          if (vf != null && vf.frameRate > 1f) {
            onDetectedVideoFrameRate(vf.frameRate);
          }
        }
      }

      @Override
      public void onIsPlayingChanged(boolean isPlaying) {
        lastKnownPlaying = isPlaying;
        OnPlayingChangedListener cb = playingChangedListener;
        if (cb != null) {
          try { cb.onPlayingChanged(isPlaying); } catch (Exception ignored) {}
        }
        if (active) emitState();
      }

      @Override
      public void onTracksChanged(Tracks tracks) {
        if (!active) return;
        emitTracks();
        float selectedFps = extractSelectedVideoFrameRate(tracks);
        if (selectedFps > 1f) {
          onDetectedVideoFrameRate(selectedFps);
        }
      }

      @Override
      public void onCues(CueGroup cueGroup) {
        if (!active) return;
        emitCues(cueGroup);
      }

      @Override
      public void onVideoSizeChanged(VideoSize videoSize) {
        if (videoSize == null || videoSize.width <= 0 || videoSize.height <= 0) return;
        videoWidth = videoSize.width;
        videoHeight = videoSize.height;
        if (aspectFrame != null) {
          float ratio = (videoSize.width * videoSize.pixelWidthHeightRatio) / (float) videoSize.height;
          if (ratio > 0.1f && Float.isFinite(ratio)) aspectFrame.setAspectRatio(ratio);
        }
        if (active) emitStats();
      }

      @Override
      public void onAudioSessionIdChanged(int audioSessionId) {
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
        if (!active || destroyed) return;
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
            if (!active || destroyed || loadGeneration != retryGen || lastLoadUrl == null) return;
            prepareCurrentMedia(resumePosMs, shouldPlay);
          });
          return;
        }
        try {
          String msg = error != null && error.getMessage() != null ? error.getMessage() : "Playback error";
          int code = error != null ? error.errorCode : -1;
          emitEvent(new JSONObject().put("kind", "error").put("code", code).put("message", msg));
        } catch (Exception ignored) {}
      }
    });
    exo.addAnalyticsListener(new AnalyticsListener() {
      @Override
      public void onVideoInputFormatChanged(
          EventTime eventTime, Format format, DecoderReuseEvaluation decoderReuseEvaluation) {
        if (active && format != null) {
          lastVideoInputFormat = format;
          if (format.frameRate > 1f) {
            onDetectedVideoFrameRate(format.frameRate);
          }
        }
      }

      @Override
      public void onAudioInputFormatChanged(
          EventTime eventTime, Format format, DecoderReuseEvaluation decoderReuseEvaluation) {
        if (active && format != null) {
          applyAudioDspInternal();
        }
      }
    });
    player = exo;
  }

  private static float extractSelectedVideoFrameRate(Tracks tracks) {
    if (tracks == null) return 0f;
    for (Tracks.Group g : tracks.getGroups()) {
      if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
      for (int i = 0; i < g.length; i++) {
        if (g.isTrackSelected(i)) {
          Format f = g.getTrackFormat(i);
          if (f.frameRate > 1f) return f.frameRate;
        }
      }
    }
    return 0f;
  }

  private void onDetectedVideoFrameRate(float fps) {
    if (!Float.isFinite(fps) || fps < 10f || fps > 240f) return;
    currentVideoFps = fps;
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
          && (hasDolbyVisionVideoTrack(player) || isDolbyVisionFormat(lastVideoInputFormat))) {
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

  static String normalizeEqPreset(String raw) {
    if (raw == null) return "flat";
    String p = raw.trim().toLowerCase(Locale.US);
    if ("cinema".equals(p) || "dialogue".equals(p) || "night".equals(p)
        || "bass".equals(p) || "anime".equals(p) || "flat".equals(p)) {
      return p;
    }
    return "flat";
  }

  static float clampGainDb(double val) {
    if (!Double.isFinite(val)) return 0.0f;
    return (float) Math.max(-12.0d, Math.min(12.0d, val));
  }

  public void setAudioDsp(final String json) {
    if (json == null || json.length() > 16_384) return;
    String trimmed = json.trim();
    if (trimmed.isEmpty() || !trimmed.startsWith("{")) return;
    boolean nextDialogue = dspDialogueBoost;
    boolean nextNight = dspNightMode;
    String nextPreset = dspEqPreset;
    float[] nextCustomGains = dspCustomGains;
    int nextDelay = dspDelayMs;
    try {
      JSONObject obj = new JSONObject(trimmed);
      if (obj.has("dialogueBoost") && !obj.isNull("dialogueBoost")) {
        nextDialogue = obj.optBoolean("dialogueBoost", false);
      }
      if (obj.has("nightMode") && !obj.isNull("nightMode")) {
        nextNight = obj.optBoolean("nightMode", false);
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
            float[] parsed = new float[EQ_CUTOFFS_HZ.length];
            int count = Math.min(arr.length(), EQ_CUTOFFS_HZ.length);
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
          nextDelay = (int) Math.round(Math.max(-2000.0d, Math.min(2000.0d, rawDelay)));
        }
      }
    } catch (Exception ignored) {
      return;
    }
    dspDialogueBoost = nextDialogue;
    dspNightMode = nextNight;
    dspEqPreset = nextPreset;
    dspCustomGains = nextCustomGains;
    dspDelayMs = nextDelay;
    runOnUi(this::applyAudioDspInternal);
  }

  private boolean isAudioDspNeeded() {
    if (dspDialogueBoost || dspNightMode) return true;
    float[] custom = dspCustomGains;
    if (custom != null) {
      for (float g : custom) {
        if (Float.isFinite(g) && Math.abs(g) > 0.05f) return true;
      }
    }
    String p = dspEqPreset;
    return p != null && !p.isEmpty() && !"flat".equals(p);
  }

  static float[] presetEqGains(String preset) {
    if ("cinema".equals(preset)) return new float[] {3.5f, 1.5f, 0.0f, 1.5f, 2.5f};
    if ("dialogue".equals(preset)) return new float[] {-2.0f, -1.0f, 4.0f, 4.5f, 1.0f};
    if ("night".equals(preset)) return new float[] {-4.0f, -2.0f, 2.5f, 3.0f, -1.5f};
    if ("bass".equals(preset)) return new float[] {5.5f, 3.5f, 0.0f, 0.5f, 1.0f};
    if ("anime".equals(preset)) return new float[] {2.0f, 0.0f, 2.5f, 3.5f, 3.0f};
    return new float[] {0.0f, 0.0f, 0.0f, 0.0f, 0.0f};
  }

  static int resolveDspChannelCount(int rawChannelCount) {
    if (rawChannelCount <= 0) return 2;
    return Math.min(8, rawChannelCount);
  }

  private void releaseAudioDspInternal() {
    Object handle = dynamicsProcessing;
    dynamicsProcessing = null;
    lastDspSessionId = 0;
    lastDspChannelCount = 0;
    if (handle != null && Build.VERSION.SDK_INT >= 28) {
      AudioDspApi28.release(handle);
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
      dynamicsProcessing = AudioDspApi28.create(sessionId, channelCount);
      if (dynamicsProcessing == null) return;
      lastDspSessionId = sessionId;
      lastDspChannelCount = channelCount;
    }
    float[] custom = dspCustomGains;
    float[] gains = (custom != null && custom.length == EQ_CUTOFFS_HZ.length)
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
    if (!AudioDspApi28.configure(dynamicsProcessing, gains, night, dspDialogueBoost)) {
      releaseAudioDspInternal();
    }
  }

  /**
   * Isolated API 28+ DynamicsProcessing wrapper so older ART/Dalvik runtimes (API 22-27)
   * never resolve DynamicsProcessing symbols during NativeExoPlayer class verification.
   */
  private static final class AudioDspApi28 {
    static Object create(int audioSessionId, int channelCount) {
      if (Build.VERSION.SDK_INT < 28) return null;
      int desiredChannels = resolveDspChannelCount(channelCount);
      Object primary = createWithChannels(audioSessionId, desiredChannels);
      if (primary != null) return primary;
      if (desiredChannels == 1) {
        return createWithChannels(audioSessionId, 2);
      }
      return null;
    }

    private static Object createWithChannels(int audioSessionId, int channels) {
      try {
        DynamicsProcessing.Config cfg = new DynamicsProcessing.Config.Builder(
            DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
            channels,
            false, 0,
            true, MBC_CUTOFFS_HZ.length,
            true, EQ_CUTOFFS_HZ.length,
            true
        ).build();
        return new DynamicsProcessing(0, audioSessionId, cfg);
      } catch (Throwable ignored) {
        return null;
      }
    }

    static boolean configure(Object handle, float[] eqGains, boolean nightMode, boolean dialogueBoost) {
      if (Build.VERSION.SDK_INT < 28 || !(handle instanceof DynamicsProcessing)) return false;
      try {
        DynamicsProcessing dp = (DynamicsProcessing) handle;
        DynamicsProcessing.Eq eq = new DynamicsProcessing.Eq(true, true, EQ_CUTOFFS_HZ.length);
        boolean anyPositiveGain = false;
        for (int i = 0; i < EQ_CUTOFFS_HZ.length; i++) {
          float g = (eqGains != null && i < eqGains.length) ? clampGainDb(eqGains[i]) : 0f;
          if (g > 0.25f) anyPositiveGain = true;
          eq.setBand(i, new DynamicsProcessing.EqBand(true, EQ_CUTOFFS_HZ[i], g));
        }
        dp.setPostEqAllChannelsTo(eq);

        DynamicsProcessing.Mbc mbc = new DynamicsProcessing.Mbc(true, nightMode, MBC_CUTOFFS_HZ.length);
        for (int i = 0; i < MBC_CUTOFFS_HZ.length; i++) {
          float threshold = i == 0 ? -26.0f : (i == 1 ? -22.0f : -24.0f);
          float ratio = i == 0 ? 5.0f : 4.0f;
          float postGain = i == 1 ? 4.5f : 2.0f;
          mbc.setBand(i, new DynamicsProcessing.MbcBand(
              nightMode, MBC_CUTOFFS_HZ[i], 5.0f, 120.0f, ratio, threshold, 6.0f,
              -90.0f, 1.0f, 0.0f, postGain));
        }
        dp.setMbcAllChannelsTo(mbc);

        boolean limiterEnabled = nightMode || dialogueBoost || anyPositiveGain;
        float limThresh = nightMode ? -6.0f : -1.0f;
        float limRatio = nightMode ? 8.0f : 6.0f;
        float limPost = nightMode ? 3.0f : 0.0f;
        DynamicsProcessing.Limiter limiter = new DynamicsProcessing.Limiter(
            true, limiterEnabled, 0, 2.0f, 80.0f, limRatio, limThresh, limPost);
        dp.setLimiterAllChannelsTo(limiter);
        dp.setEnabled(true);
        return true;
      } catch (Throwable ignored) {
        return false;
      }
    }

    static void release(Object handle) {
      if (Build.VERSION.SDK_INT < 28 || !(handle instanceof DynamicsProcessing)) return;
      DynamicsProcessing dp = (DynamicsProcessing) handle;
      try {
        dp.setEnabled(false);
      } catch (Throwable ignored) {}
      try {
        dp.release();
      } catch (Throwable ignored) {}
    }
  }

  public boolean load(final String url, final String headersJson, final double startSec, final boolean live) {
    return load(url, headersJson, startSec, live, this.avoidDolbyVision);
  }

  public boolean load(
      final String url,
      final String headersJson,
      final double startSec,
      final boolean live,
      final boolean avoidDolbyVision) {
    if (url == null || url.trim().isEmpty() || !isAlive()) return false;
    final String cleanUrl = url.trim();
    runOnUi(() -> {
      loadGeneration++;
      sessionAvoidDolbyVision = avoidDolbyVision;
      dvFallbackRetried = false;
      lastLoadUrl = cleanUrl;
      lastLoadHeadersJson = headersJson;
      lastLoadLive = live;
      long startMs = (!live && Double.isFinite(startSec) && startSec > 2.0d)
          ? (long) (startSec * 1000.0d)
          : 0L;
      lastLoadStartMs = startMs;
      prepareCurrentMedia(startMs, true);
    });
    return true;
  }

  private void prepareCurrentMedia(long startPosMs, boolean playWhenReady) {
    ensurePlayer();
    if (player == null || lastLoadUrl == null) return;
    final String cleanUrl = lastLoadUrl;
    final String headersJson = lastLoadHeadersJson;
    final boolean live = lastLoadLive;

    active = true;
    isLive = live;
    videoWidth = 0;
    videoHeight = 0;
    currentVideoFps = 0f;
    lastStatsEmitMs = 0L;
    hasEmittedState = false;
    lastVideoInputFormat = null;

    ensureSurfaceHierarchy();
    setNativeCutout(true);
    if (backdrop != null) backdrop.setVisibility(View.VISIBLE);
    if (textureView != null) {
      textureView.setVisibility(View.VISIBLE);
      textureView.invalidate();
      player.setVideoTextureView(textureView);
    }
    if (webView != null) {
      webView.setBackgroundColor(Color.TRANSPARENT);
      webView.invalidate();
      webView.requestLayout();
    }

    Map<String, String> headers = parseHeaders(headersJson);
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
    String lower = cleanUrl.toLowerCase(Locale.US);
    boolean isHlsMedia = lower.contains(".m3u8") || lower.contains("%2em3u8");
    if (isHlsMedia) mb.setMimeType(MimeTypes.APPLICATION_M3U8);
    else if (lower.contains(".mpd") || lower.contains("%2empd")) mb.setMimeType(MimeTypes.APPLICATION_MPD);
    MediaItem mediaItem = mb.build();
    MediaSource mediaSource = isHlsMedia
        ? new HlsMediaSource.Factory(dataSourceFactory)
            .setAllowChunklessPreparation(true)
            .createMediaSource(mediaItem)
        : msFactory.createMediaSource(mediaItem);

    if (trackSelector != null) {
      trackSelector.setParameters(trackSelector.buildUponParameters()
          .clearOverrides()
          .clearVideoSizeConstraints()
          .clearViewportSizeConstraints()
          .setAllowVideoMixedMimeTypeSupport(true)
          .setAllowVideoNonSeamlessAdaptiveness(true)
          .setExceedVideoConstraintsIfNecessary(true)
          .build());
    }
    releaseAudioDspInternal();
    releaseLoudnessEnhancerInternal();
    player.stop();
    player.clearMediaItems();
    if (!live && startPosMs > 0L) {
      player.setMediaSource(mediaSource, startPosMs);
    } else {
      player.setMediaSource(mediaSource);
    }
    player.prepare();
    player.setPlayWhenReady(playWhenReady);
    mainHandler.removeCallbacks(tickTask);
    mainHandler.post(tickTask);
    emitState();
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
      currentBoostPct = Math.max(100, Math.min(300, boostPct));
      float v = Double.isFinite(vol) ? (float) Math.max(0.0d, Math.min(1.0d, vol)) : 1.0f;
      currentVolume = v;
      if (player != null) {
        player.setVolume(audioDucked ? (v * 0.2f) : v);
        applyBoostInternal(currentBoostPct);
      }
    });
  }

  public void setAudioDucked(final boolean duck) {
    audioDucked = duck;
    runOnUi(() -> {
      if (player != null) {
        player.setVolume(duck ? (currentVolume * 0.2f) : currentVolume);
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
    if (player == null || boostPct <= 100) {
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

  public void setZoom(final String mode) {
    runOnUi(() -> {
      if (aspectFrame == null) return;
      if ("crop".equalsIgnoreCase(mode)) aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
      else if ("stretch".equalsIgnoreCase(mode)) aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FILL);
      else aspectFrame.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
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
      } else if (maxHeight > 0) {
        pb.setMaxVideoSize(Integer.MAX_VALUE, maxHeight);
      } else {
        pb.setMaxVideoSize(Integer.MAX_VALUE, Integer.MAX_VALUE);
      }
      trackSelector.setParameters(pb.build());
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
      } else {
        pb.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true);
        emitCueText("");
      }
      trackSelector.setParameters(pb.build());
      emitTracks();
    });
  }

  public void stop() {
    runOnUi(() -> {
      loadGeneration++;
      active = false;
      lastKnownPlaying = false;
      currentVideoFps = 0f;
      dvFallbackRetried = false;
      sessionAvoidDolbyVision = avoidDolbyVision;
      lastLoadUrl = null;
      lastLoadHeadersJson = null;
      lastLoadLive = false;
      lastLoadStartMs = 0L;
      hasEmittedState = false;
      lastVideoInputFormat = null;
      mainHandler.removeCallbacks(tickTask);
      releaseAudioDspInternal();
      releaseLoudnessEnhancerInternal();
      if (player != null) {
        try {
          player.stop();
          player.clearMediaItems();
          if (textureView != null) player.clearVideoTextureView(textureView);
        } catch (Exception ignored) {}
      }
      videoTrackRefs.clear();
      audioTrackRefs.clear();
      textTrackRefs.clear();
      videoWidth = 0;
      videoHeight = 0;
      lastEmittedCueText = "";
      audioDucked = false;
      setNativeCutout(false);
      if (backdrop != null) backdrop.setVisibility(View.GONE);
      if (webView != null) {
        webView.setBackgroundColor(0xFF0E0C13);
        webView.invalidate();
      }
    });
  }

  public void destroy() {
    destroyed = true;
    active = false;
    lastKnownPlaying = false;
    currentVideoFps = 0f;
    dvFallbackRetried = false;
    playingChangedListener = null;
    mainHandler.removeCallbacks(tickTask);
    Runnable cleanup = () -> {
      loadGeneration++;
      lastLoadUrl = null;
      lastLoadHeadersJson = null;
      lastLoadLive = false;
      lastLoadStartMs = 0L;
      hasEmittedState = false;
      lastVideoInputFormat = null;
      releaseAudioDspInternal();
      releaseLoudnessEnhancerInternal();
      if (player != null) {
        try {
          player.stop();
          player.clearMediaItems();
          if (textureView != null) player.clearVideoTextureView(textureView);
        } catch (Exception ignored) {}
      }
      if (player != null) {
        try { player.release(); } catch (Exception ignored) {}
        player = null;
      }
      if (backdrop != null && backdrop.getParent() instanceof ViewGroup) {
        try { ((ViewGroup) backdrop.getParent()).removeView(backdrop); } catch (Exception ignored) {}
      }
      videoTrackRefs.clear();
      audioTrackRefs.clear();
      backdrop = null;
      aspectFrame = null;
      textureView = null;
      trackSelector = null;
      bandwidthMeter = null;
    };
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try { cleanup.run(); } catch (Exception ignored) {}
    } else {
      mainHandler.post(() -> { try { cleanup.run(); } catch (Exception ignored) {} });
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
      if (fromTick
          && hasEmittedState
          && !playing
          && !lastEmittedPlaying
          && st != Player.STATE_BUFFERING
          && st == lastEmittedPlaybackState
          && liveNow == lastEmittedLive
          && posMs == lastEmittedPosMs
          && durMs == lastEmittedDurMs
          && Math.abs(bufferedMs - lastEmittedBufferedMs) < 250L) {
        return false;
      }
      hasEmittedState = true;
      lastEmittedPlaying = playing;
      lastEmittedLive = liveNow;
      lastEmittedPlaybackState = st;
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
            levels.put(new JSONObject()
                .put("index", idx)
                .put("height", Math.max(0, f.height))
                .put("width", Math.max(0, f.width))
                .put("bitrate", Math.max(0, f.bitrate))
                .put("frameRate", f.frameRate > 0 ? Math.round(f.frameRate) : 0)
                .put("selected", g.isTrackSelected(i)));
          }
        } else if (type == C.TRACK_TYPE_AUDIO) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = audioTrackRefs.size();
            String lang = (f.language != null && !"und".equalsIgnoreCase(f.language)) ? f.language : "";
            String name = (f.label != null && !f.label.trim().isEmpty())
                ? f.label.trim()
                : (!lang.isEmpty() ? lang.toUpperCase(Locale.US) : ("Audio " + (idx + 1)));
            audioTrackRefs.add(new TrackRef(g, i));
            boolean sel = g.isTrackSelected(i);
            if (sel) selectedAudio = idx;
            audios.put(new JSONObject()
                .put("id", idx)
                .put("name", name)
                .put("lang", lang)
                .put("codec", f.sampleMimeType != null ? f.sampleMimeType : "")
                .put("selected", sel));
          }
        } else if (type == C.TRACK_TYPE_TEXT) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = textTrackRefs.size();
            String lang = (f.language != null && !"und".equalsIgnoreCase(f.language)) ? f.language : "";
            String name = (f.label != null && !f.label.trim().isEmpty())
                ? f.label.trim()
                : (!lang.isEmpty() ? lang.toUpperCase(Locale.US) : ("Subtitle " + (idx + 1)));
            textTrackRefs.add(new TrackRef(g, i));
            boolean sel = g.isTrackSelected(i);
            if (sel) selectedSubtitle = idx;
            subtitles.put(new JSONObject()
                .put("id", idx)
                .put("name", name)
                .put("lang", lang)
                .put("codec", f.sampleMimeType != null ? f.sampleMimeType : "")
                .put("selected", sel));
          }
        }
      }
      emitEvent(new JSONObject()
          .put("kind", "tracks")
          .put("levels", levels)
          .put("audioTracks", audios)
          .put("selectedAudio", selectedAudio)
          .put("subtitleTracks", subtitles)
          .put("selectedSubtitle", selectedSubtitle));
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
