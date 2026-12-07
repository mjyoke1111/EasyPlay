package app.easyplay.mobile;

import android.app.Activity;
import android.graphics.Color;
import android.media.audiofx.LoudnessEnhancer;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.SurfaceView;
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
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter;
import androidx.media3.ui.AspectRatioFrameLayout;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native hardware-accelerated AndroidX Media3 (ExoPlayer) video backend for Easy Play.
 * Renders directly onto a hardware SurfaceView behind the transparent Capacitor WebView
 * so Easy Play's full cinema HUD, Sleep Timer, Auto-Skip Intro, Subtitles, Stream Picker,
 * Mirror Failover, and TV D-pad controls overlay cleanly at 60fps HDR.
 */
@UnstableApi
public final class NativeExoPlayer {
  private static final String DEFAULT_UA =
      "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  private static final class TrackRef {
    final Tracks.Group group;
    final int trackIndex;
    final int height;
    final int width;
    final int bitrate;
    final String label;
    final String lang;

    TrackRef(Tracks.Group group, int trackIndex, int height, int width, int bitrate, String label, String lang) {
      this.group = group;
      this.trackIndex = trackIndex;
      this.height = height;
      this.width = width;
      this.bitrate = bitrate;
      this.label = label;
      this.lang = lang;
    }
  }

  private final Activity activity;
  private final WebView webView;
  private final Handler mainHandler = new Handler(Looper.getMainLooper());
  private final List<TrackRef> videoTrackRefs = new ArrayList<>();
  private final List<TrackRef> audioTrackRefs = new ArrayList<>();

  private FrameLayout backdrop;
  private AspectRatioFrameLayout aspectFrame;
  private SurfaceView surfaceView;
  private ExoPlayer player;
  private DefaultTrackSelector trackSelector;
  private DefaultBandwidthMeter bandwidthMeter;
  private LoudnessEnhancer loudnessEnhancer;
  private int lastAudioSessionId;
  private volatile boolean active;
  private volatile boolean isLive;
  private int currentBoostPct = 100;
  private int videoWidth;
  private int videoHeight;
  private long lastStatsEmitMs;
  private volatile boolean destroyed;

  private final Runnable tickTask = new Runnable() {
    @Override
    public void run() {
      if (!active || destroyed || player == null) return;
      emitState();
      long now = System.currentTimeMillis();
      if (now - lastStatsEmitMs >= 1200L) {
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

  private void emitEvent(JSONObject payload) {
    if (!isAlive() || webView == null || payload == null) return;
    final String js = "window.dispatchEvent(new CustomEvent('easyplay:exo',{detail:" + payload.toString() + "}))";
    runOnUi(() -> {
      if (isAlive() && webView != null) webView.evaluateJavascript(js, null);
    });
  }

  private void ensureSurfaceHierarchy() {
    if (backdrop != null || webView == null) return;
    if (!(webView.getParent() instanceof ViewGroup)) return;
    ViewGroup parent = (ViewGroup) webView.getParent();
    FrameLayout bg = new FrameLayout(activity);
    bg.setBackgroundColor(Color.BLACK);
    bg.setVisibility(View.GONE);
    bg.setClickable(false);
    bg.setFocusable(false);

    AspectRatioFrameLayout ar = new AspectRatioFrameLayout(activity);
    ar.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
    FrameLayout.LayoutParams arLp = new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER);

    SurfaceView sv = new SurfaceView(activity);
    sv.setZOrderMediaOverlay(false);
    sv.setFocusable(false);
    sv.setClickable(false);
    ar.addView(sv, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    bg.addView(ar, arLp);

    int wvIdx = parent.indexOfChild(webView);
    int insertAt = wvIdx >= 0 ? wvIdx : 0;
    parent.addView(bg, insertAt, new ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    backdrop = bg;
    aspectFrame = ar;
    surfaceView = sv;
  }

  private void ensurePlayer() {
    if (player != null) return;
    ensureSurfaceHierarchy();
    bandwidthMeter = new DefaultBandwidthMeter.Builder(activity).build();
    trackSelector = new DefaultTrackSelector(activity);
    AudioAttributes attrs = new AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .build();
    DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
        .setBufferDurationsMs(15_000, 30_000, 1_500, 3_000)
        .build();
    ExoPlayer exo = new ExoPlayer.Builder(activity)
        .setLoadControl(loadControl)
        .setTrackSelector(trackSelector)
        .setBandwidthMeter(bandwidthMeter)
        .setAudioAttributes(attrs, false)
        .build();
    if (surfaceView != null) exo.setVideoSurfaceView(surfaceView);
    exo.addListener(new Player.Listener() {
      @Override
      public void onPlaybackStateChanged(int playbackState) {
        if (!active) return;
        emitState();
        if (playbackState == Player.STATE_READY) {
          applyBoostInternal(currentBoostPct);
          emitTracks();
          emitStats();
        }
      }

      @Override
      public void onIsPlayingChanged(boolean isPlaying) {
        if (active) emitState();
      }

      @Override
      public void onTracksChanged(Tracks tracks) {
        if (active) emitTracks();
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
        if (active && currentBoostPct > 100) applyBoostInternal(currentBoostPct);
      }

      @Override
      public void onPlayerError(PlaybackException error) {
        if (!active) return;
        try {
          String msg = error != null && error.getMessage() != null ? error.getMessage() : "Playback error";
          int code = error != null ? error.errorCode : -1;
          emitEvent(new JSONObject().put("kind", "error").put("code", code).put("message", msg));
        } catch (Exception ignored) {}
      }
    });
    player = exo;
  }

  public boolean load(final String url, final String headersJson, final double startSec, final boolean live) {
    if (url == null || url.trim().isEmpty() || !isAlive()) return false;
    final String cleanUrl = url.trim();
    runOnUi(() -> {
      ensurePlayer();
      if (player == null) return;
      active = true;
      isLive = live;
      videoWidth = 0;
      videoHeight = 0;
      lastStatsEmitMs = 0L;

      if (backdrop != null) backdrop.setVisibility(View.VISIBLE);
      if (webView != null) webView.setBackgroundColor(Color.TRANSPARENT);

      Map<String, String> headers = parseHeaders(headersJson);
      String ua = DEFAULT_UA;
      for (Map.Entry<String, String> e : headers.entrySet()) {
        if ("user-agent".equalsIgnoreCase(e.getKey()) && e.getValue() != null && !e.getValue().trim().isEmpty()) {
          ua = e.getValue().trim();
        }
      }
      DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
          .setUserAgent(ua)
          .setAllowCrossProtocolRedirects(true)
          .setConnectTimeoutMs(15_000)
          .setReadTimeoutMs(20_000);
      if (!headers.isEmpty()) httpFactory.setDefaultRequestProperties(headers);

      DefaultMediaSourceFactory msFactory = new DefaultMediaSourceFactory(httpFactory);
      MediaItem.Builder mb = new MediaItem.Builder().setUri(Uri.parse(cleanUrl));
      String lower = cleanUrl.toLowerCase(Locale.US);
      if (lower.contains(".m3u8") || lower.contains("%2em3u8")) mb.setMimeType(MimeTypes.APPLICATION_M3U8);
      else if (lower.contains(".mpd") || lower.contains("%2empd")) mb.setMimeType(MimeTypes.APPLICATION_MPD);

      if (trackSelector != null) {
        trackSelector.setParameters(trackSelector.buildUponParameters().clearOverrides().build());
      }
      player.stop();
      player.clearMediaItems();
      player.setMediaSource(msFactory.createMediaSource(mb.build()));
      player.prepare();
      if (!live && startSec > 2.0d) {
        player.seekTo((long) (startSec * 1000.0d));
      }
      player.setPlayWhenReady(true);
      mainHandler.removeCallbacks(tickTask);
      mainHandler.post(tickTask);
      emitState();
    });
    return true;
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
      if (player != null) {
        float v = (float) Math.max(0.0d, Math.min(1.0d, vol));
        player.setVolume(v);
        applyBoostInternal(currentBoostPct);
      }
    });
  }

  private void applyBoostInternal(int boostPct) {
    if (player == null) return;
    int sessionId = player.getAudioSessionId();
    if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) return;
    try {
      if (boostPct <= 100) {
        if (loudnessEnhancer != null) {
          loudnessEnhancer.setTargetGain(0);
          loudnessEnhancer.setEnabled(false);
        }
        return;
      }
      if (loudnessEnhancer != null && lastAudioSessionId != sessionId) {
        try { loudnessEnhancer.setEnabled(false); loudnessEnhancer.release(); } catch (Exception ignored) {}
        loudnessEnhancer = null;
      }
      if (loudnessEnhancer == null) {
        loudnessEnhancer = new LoudnessEnhancer(sessionId);
        lastAudioSessionId = sessionId;
      }
      int gainMb = (int) Math.round(2000.0d * Math.log10(boostPct / 100.0d));
      loudnessEnhancer.setTargetGain(Math.max(0, Math.min(1500, gainMb)));
      loudnessEnhancer.setEnabled(true);
    } catch (Exception ignored) {}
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
          .clearOverridesOfType(C.TRACK_TYPE_VIDEO);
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

  public void stop() {
    runOnUi(() -> {
      active = false;
      mainHandler.removeCallbacks(tickTask);
      if (loudnessEnhancer != null) {
        try { loudnessEnhancer.setEnabled(false); loudnessEnhancer.release(); } catch (Exception ignored) {}
        loudnessEnhancer = null;
      }
      if (player != null) {
        try { player.stop(); player.clearMediaItems(); } catch (Exception ignored) {}
      }
      videoTrackRefs.clear();
      audioTrackRefs.clear();
      if (backdrop != null) backdrop.setVisibility(View.GONE);
      if (webView != null) webView.setBackgroundColor(0xFF0E0C13);
    });
  }

  public void destroy() {
    destroyed = true;
    active = false;
    mainHandler.removeCallbacks(tickTask);
    Runnable cleanup = () -> {
      if (loudnessEnhancer != null) {
        try { loudnessEnhancer.setEnabled(false); loudnessEnhancer.release(); } catch (Exception ignored) {}
        loudnessEnhancer = null;
      }
      lastAudioSessionId = 0;
      if (player != null) {
        try { player.stop(); player.release(); } catch (Exception ignored) {}
        player = null;
      }
      if (backdrop != null && backdrop.getParent() instanceof ViewGroup) {
        try { ((ViewGroup) backdrop.getParent()).removeView(backdrop); } catch (Exception ignored) {}
      }
      backdrop = null;
      aspectFrame = null;
      surfaceView = null;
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
    if (player == null) return;
    try {
      int st = player.getPlaybackState();
      long posMs = Math.max(0L, player.getCurrentPosition());
      long durMs = player.getDuration();
      long bufMs = Math.max(posMs, player.getBufferedPosition());
      double durSec = (durMs != C.TIME_UNSET && durMs > 0L) ? (durMs / 1000.0d) : 0.0d;
      JSONObject obj = new JSONObject()
          .put("kind", "state")
          .put("playing", player.isPlaying())
          .put("buffering", st == Player.STATE_BUFFERING)
          .put("ready", st == Player.STATE_READY)
          .put("ended", st == Player.STATE_ENDED)
          .put("live", isLive || player.isCurrentMediaItemLive())
          .put("time", posMs / 1000.0d)
          .put("duration", durSec)
          .put("buffered", Math.max(0.0d, (bufMs - posMs) / 1000.0d));
      emitEvent(obj);
    } catch (Exception ignored) {}
  }

  private void emitTracks() {
    if (player == null) return;
    try {
      Tracks tracks = player.getCurrentTracks();
      videoTrackRefs.clear();
      audioTrackRefs.clear();
      JSONArray levels = new JSONArray();
      JSONArray audios = new JSONArray();
      int selectedAudio = -1;

      for (Tracks.Group g : tracks.getGroups()) {
        int type = g.getType();
        if (type == C.TRACK_TYPE_VIDEO) {
          for (int i = 0; i < g.length; i++) {
            if (!g.isTrackSupported(i)) continue;
            Format f = g.getTrackFormat(i);
            int idx = videoTrackRefs.size();
            videoTrackRefs.add(new TrackRef(g, i, f.height, f.width, f.bitrate, f.label != null ? f.label : "", ""));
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
            audioTrackRefs.add(new TrackRef(g, i, 0, 0, f.bitrate, name, lang));
            boolean sel = g.isTrackSelected(i);
            if (sel) selectedAudio = idx;
            audios.put(new JSONObject()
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
          .put("selectedAudio", selectedAudio));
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
          .put("netBps", bwBits > 0L ? (bwBits / 8L) : 0L));
    } catch (Exception ignored) {}
  }

  private static Map<String, String> parseHeaders(String json) {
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
