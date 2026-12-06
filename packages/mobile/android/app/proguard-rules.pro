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

# Keep Easy Play native bridge, local proxy, site engine, and Stremio host classes
-keep class app.easyplay.mobile.** { *; }
-keepclassmembers class app.easyplay.mobile.** { *; }

# Keep Capacitor bridge and plugin annotations/classes
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
}
