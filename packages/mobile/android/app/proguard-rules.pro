# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Preserve annotations, inner-class metadata, and stack traces for WebView JS bridges
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable

# Keep all @JavascriptInterface methods across MainActivity and NativeSiteEngine
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep easyPLAY native bridge, local proxy, site engine, and Stremio host classes
-keep class app.easyplay.mobile.** { *; }
-keepclassmembers class app.easyplay.mobile.** { *; }

# Keep Capacitor bridge and plugin annotations/classes
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
}

# Keep Media3 / ExoPlayer reflectively instantiated factories, renderers, cache, and views for R8 release builds
-keep class androidx.media3.exoplayer.hls.HlsMediaSource$Factory { <init>(androidx.media3.datasource.DataSource$Factory); }
-keep class androidx.media3.exoplayer.dash.DashMediaSource$Factory { <init>(androidx.media3.datasource.DataSource$Factory); }
-keep class androidx.media3.exoplayer.source.ProgressiveMediaSource$Factory { <init>(androidx.media3.datasource.DataSource$Factory); }
-keep class androidx.media3.exoplayer.source.DefaultMediaSourceFactory { *; }
-keep class androidx.media3.exoplayer.DefaultRenderersFactory { *; }
-keep class androidx.media3.exoplayer.video.** { *; }
-keep class androidx.media3.exoplayer.audio.** { *; }
-keep class androidx.media3.ui.AspectRatioFrameLayout {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
}
-keep class androidx.media3.ui.** { *; }
-keep class androidx.media3.extractor.** { *; }
-keep class androidx.coordinatorlayout.widget.** { *; }
-keep class androidx.media3.datasource.cache.** { *; }
-keep class androidx.media3.database.StandaloneDatabaseProvider { *; }
-dontwarn androidx.media3.decoder.**
-dontwarn androidx.media3.exoplayer.smoothstreaming.**
-dontwarn androidx.media3.exoplayer.rtsp.**
-dontwarn com.google.errorprone.annotations.**
-dontwarn org.checkerframework.**
