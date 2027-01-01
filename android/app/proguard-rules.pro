# Preserve real class/method names, original SourceFile (*.kt/*.java), and LineNumberTable in classes.dex
# under minSdk 26+ (disabling R8 LineNumberOptimization PC-stripping) so on-device CrashReporter stack
# traces stay directly readable without a build-specific mapping.txt, while retaining R8 code & resource shrinking.
-dontoptimize
-dontobfuscate
-keepattributes RuntimeVisibleAnnotations,InnerClasses,EnclosingMethod,Signature,SourceFile,LineNumberTable

# CRITICAL: Preserve ALL Mozilla Gecko & GeckoView internals!
# GeckoView's own consumer proguard.txt only keeps org.mozilla.geckoview.** and @WrapForJNI,
# allowing R8 full mode to rename org.mozilla.gecko.process.GeckoChildProcessServices -> a
# (crashing ServiceUtils.getServiceCount with "Could not count org.mozilla.gecko.process.a$tab services in manifest")
# and strip AIDL stubs (ICrashHelper$Stub, IChildProcess$Stub, ICompositorSurfaceManager$Stub, etc.).
-keep class org.mozilla.geckoview.** { *; }
-keep class org.mozilla.gecko.** { *; }
-keep class androidx.graphics.** { *; }
-keep class androidx.hardware.** { *; }

# Custom Views inflated from XML (activity_main.xml)
-keep class ru.billyhargrove.matranslator.MathGeckoView {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
}
-keep class ru.billyhargrove.matranslator.InkHostLayout {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
}
-keep class ru.billyhargrove.matranslator.NativeInkOverlayView {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
}
-keepclassmembers class * extends android.view.View {
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
}

# OkHttp 4.12.0 optional TLS providers not bundled on Android
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# Transitive SnakeYAML 2.2 from GeckoView (never invoked at runtime since GeckoStartupPrefs bypasses configFilePath)
-dontwarn java.beans.**
-dontwarn org.yaml.snakeyaml.**
-dontwarn org.mozilla.gecko.**
