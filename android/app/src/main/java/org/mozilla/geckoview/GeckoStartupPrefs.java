package org.mozilla.geckoview;

import androidx.annotation.NonNull;

import java.lang.reflect.Field;
import java.util.List;

/**
 * Registers initial Gecko startup preferences directly into GeckoRuntimeSettings.mPrefs
 * (read by GeckoRuntime.init -> settings.getPrefsMap() -> GeckoLoader.setupInitialPrefs).
 *
 * This completely bypasses GeckoRuntimeSettings.Builder.configFilePath() -> DebugConfig.fromFile()
 * -> SnakeYAML 2.2, which carries hard bytecode references to desktop java.beans.* classes absent
 * on Android/HarmonyOS ART and crashes immediately at cold start with LinkageError/NoClassDefFoundError.
 *
 * IMPORTANT: A GeckoRuntimeSettings instance mutated by this helper must never be written to a
 * Parcel or copied via {@code new GeckoRuntimeSettings.Builder(existing)}, because
 * {@code RuntimeSettings.writeToParcel}/{@code updatePrefs} assume fixed built-in {@code mPrefs}
 * indices.
 */
public final class GeckoStartupPrefs {
    private static final Field M_PREFS;
    private static final Field M_CHILDREN;

    static {
        Field prefsField = null;
        Field childrenField = null;
        try {
            prefsField = RuntimeSettings.class.getDeclaredField("mPrefs");
            prefsField.setAccessible(true);
        } catch (Throwable ignored) {
        }
        try {
            childrenField = RuntimeSettings.class.getDeclaredField("mChildren");
            childrenField.setAccessible(true);
        } catch (Throwable ignored) {
        }
        M_PREFS = prefsField;
        M_CHILDREN = childrenField;
    }

    private GeckoStartupPrefs() {}

    public static void setProcessCount(@NonNull GeckoRuntimeSettings settings, int count) {
        settings.setProcessCount(count);
    }

    @SuppressWarnings("unchecked")
    private static <T> boolean trySetExisting(@NonNull RuntimeSettings root, @NonNull String name, T value) {
        if (M_PREFS != null) {
            try {
                final List<?> prefs = (List<?>) M_PREFS.get(root);
                if (prefs != null) {
                    for (int i = 0, n = prefs.size(); i < n; i++) {
                        final Object item = prefs.get(i);
                        if (item instanceof RuntimeSettings.Pref<?>) {
                            final RuntimeSettings.Pref<?> pref = (RuntimeSettings.Pref<?>) item;
                            if (name.equals(pref.name)) {
                                ((RuntimeSettings.Pref<T>) pref).set(value);
                                return true;
                            }
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        if (M_CHILDREN != null) {
            try {
                final List<?> children = (List<?>) M_CHILDREN.get(root);
                if (children != null) {
                    for (int i = 0, n = children.size(); i < n; i++) {
                        final Object child = children.get(i);
                        if (child instanceof RuntimeSettings && trySetExisting((RuntimeSettings) child, name, value)) {
                            return true;
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
        }
        return false;
    }

    public static void putBoolean(@NonNull GeckoRuntimeSettings settings, @NonNull String name, boolean value) {
        if (!trySetExisting(settings, name, value)) {
            settings.new Pref<Boolean>(name, value).set(value);
        }
    }

    public static void putInt(@NonNull GeckoRuntimeSettings settings, @NonNull String name, int value) {
        if (!trySetExisting(settings, name, value)) {
            settings.new Pref<Integer>(name, value).set(value);
        }
    }

    public static void putString(@NonNull GeckoRuntimeSettings settings, @NonNull String name, @NonNull String value) {
        if (!trySetExisting(settings, name, value)) {
            settings.new Pref<String>(name, value).set(value);
        }
    }
}
