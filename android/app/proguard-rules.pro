# Keep RuntimeVisibleAnnotations so WebView @JavascriptInterface reflection works under R8 full mode
-keepattributes RuntimeVisibleAnnotations,InnerClasses,EnclosingMethod

-keep class ru.billyhargrove.matranslator.MainActivity$NativeBridge {
    @android.webkit.JavascriptInterface public <methods>;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface public <methods>;
}
-keepclassmembers class * extends android.view.View {
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
}
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
