#!/bin/sh
# Собирает dist/chrome (распакованное расширение), dist/MathAcademy-Translator-Chrome-Ext.zip и mathacademy-translator.xpi для Zen/Firefox.
set -e
export COPYFILE_DISABLE=1
cd "$(dirname "$0")"

CHROME_STAGE=""
CHROME_ZIP_STAGE=""
XPI_TMP=""
SAFARI_STAGE=""
TMP_CFG=""
trap 'rm -rf "$CHROME_STAGE" "$CHROME_ZIP_STAGE" "$XPI_TMP" "$SAFARI_STAGE" "$TMP_CFG"' EXIT INT TERM

sanitize_ext_dir() {
  find "$1" -mindepth 1 \( \
    -name '.DS_Store' -o -name '._*' -o -name '__MACOSX' -o -name '_metadata' \
    -o \( -name '_*' ! -name '_locales' \) \
  \) -exec rm -rf {} +
}

assert_clean_dir() {
  BAD="$(find "$1" -mindepth 1 \( \
    -name '.DS_Store' -o -name '._*' -o -name '__MACOSX' -o -name '_metadata' \
    -o \( -name '_*' ! -name '_locales' \) \
  \) -print)"
  if [ -n "$BAD" ]; then
    echo "Forbidden extension files in $1:" >&2
    echo "$BAD" >&2
    exit 1
  fi
}

assert_clean_zip() {
  ZIP_PATH="$1"
  REQUIRE_CLEAN_CFG="${2:-0}"
  LIST="$(unzip -Z1 "$ZIP_PATH")"
  BAD="$(printf '%s\n' "$LIST" | grep -E '(^|/)(\.DS_Store|\._[^/]*|__MACOSX|_metadata)(/|$)' || true)"
  BAD_UNDER="$(printf '%s\n' "$LIST" | grep -E '(^|/)_[^/]*(/|$)' | grep -vE '(^|/)_locales(/|$)' || true)"
  if [ -n "$BAD" ] || [ -n "$BAD_UNDER" ]; then
    echo "Forbidden entries in $ZIP_PATH:" >&2
    [ -n "$BAD" ] && echo "$BAD" >&2
    [ -n "$BAD_UNDER" ] && echo "$BAD_UNDER" >&2
    exit 1
  fi
  if [ "$REQUIRE_CLEAN_CFG" = "1" ] || [ "${MAT_CLEAN_CONFIG:-0}" = "1" ]; then
    TMP_CFG="$(mktemp)"
    unzip -p "$ZIP_PATH" config.local.js > "$TMP_CFG" 2>/dev/null || true
    if ! cmp -s "$TMP_CFG" config.local.example.js; then
      rm -f "$TMP_CFG"
      TMP_CFG=""
      echo "Forbidden real config.local.js in clean archive $ZIP_PATH!" >&2
      exit 1
    fi
    rm -f "$TMP_CFG"
    TMP_CFG=""
  fi
}

copy_config_local() {
  DEST="$1"
  FORCE_EXAMPLE="${2:-0}"
  if [ "$FORCE_EXAMPLE" = "1" ] || [ "${MAT_CLEAN_CONFIG:-0}" = "1" ] || [ ! -f config.local.js ]; then
    cp config.local.example.js "$DEST/config.local.js"
  else
    cp config.local.js "$DEST/config.local.js"
  fi
}

FILES="katex katex.min.js arxiv-cats.js katex.LICENSE background.js colors.js content.js content.css cheat.js cheat.css calc.js calc.css draw.js draw.css options.html options.js"
CHROME_FILES="katex katex.min.js arxiv-cats.js katex.LICENSE background.js colors.js content.js content.css cheat.js cheat.css calc.js calc.css draw.js draw.css options.html options.js sw.js dark.js dark.css winter.js winter.css gemini-portal.js gemini-portal.css gemini-frame.js dnr_gemini.json popup.html popup.js"
CHROME_ICONS="icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-96.png icons/icon-128.png"
SAFARI_ICONS="icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-96.png icons/icon-128.png icons/icon-256.png icons/icon-512.png"

stage_chrome_dir() {
  DEST="$1"
  FORCE_EXAMPLE="${2:-0}"
  cp -R $CHROME_FILES "$DEST/"
  mkdir -p "$DEST/icons"
  cp $CHROME_ICONS "$DEST/icons/"
  cp manifest.chrome.json "$DEST/manifest.json"
  copy_config_local "$DEST" "$FORCE_EXAMPLE"
  sanitize_ext_dir "$DEST"
  assert_clean_dir "$DEST"
}

# Android (MatePad 12X): ./build.sh android [serial] — собирает чистый подписанный release APK и ставит по ADB
# (для включения локального config.local.js задай MAT_INCLUDE_LOCAL_CONFIG=1 ./build.sh android).
# Выполняем ДО браузерного стейджинга, чтобы не затирать живой dist/chrome/config.local.js.
if [ "${1:-}" = "android" ]; then
  APK="android/app/build/outputs/apk/release/app-release.apk"
  LOCAL_CFG_ARG=""
  if [ "${MAT_INCLUDE_LOCAL_CONFIG:-0}" = "1" ] && [ "${MAT_CLEAN_CONFIG:-0}" != "1" ] && [ -f config.local.js ]; then
    LOCAL_CFG_ARG="-PmatIncludeLocalConfig=true"
    echo "ВНИМАНИЕ: $APK будет содержать локальный config.local.js (MAT_INCLUDE_LOCAL_CONFIG=1)." >&2
  fi
  AAPT2_ARG=""
  AAPT2_PATH="${ANDROID_HOME:-$HOME/Library/Android/sdk}/build-tools/35.0.0/aapt2"
  if [ -x "$AAPT2_PATH" ]; then
    AAPT2_ARG="-Pandroid.aapt2FromMavenOverride=$AAPT2_PATH"
  fi
  JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17}" ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}" \
    ./android/gradlew -p android :app:assembleRelease $LOCAL_CFG_ARG $AAPT2_ARG
  if [ -z "$LOCAL_CFG_ARG" ]; then
    TMP_CFG="$(mktemp)"
    unzip -p "$APK" assets/mat-ext/config.local.js > "$TMP_CFG"
    if ! cmp -s "$TMP_CFG" config.local.example.js; then
      rm -f "$TMP_CFG"
      TMP_CFG=""
      echo "Forbidden real config.local.js in clean APK $APK!" >&2
      exit 1
    fi
    rm -f "$TMP_CFG"
    TMP_CFG=""
  fi
  echo "Готово: $APK"
  ADB="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb"
  [ -x "$ADB" ] || ADB="adb"
  SERIAL="${2:-${ANDROID_SERIAL:-}}"
  if [ -z "$SERIAL" ]; then
    # Автовыбор MatePad (BKY-W09), если подключено несколько устройств
    for s in $("$ADB" devices | awk 'NR>1 && $2=="device"{print $1}'); do
      m=$("$ADB" -s "$s" shell getprop ro.product.model 2>/dev/null | tr -d '\r')
      if [ "$m" = "BKY-W09" ]; then SERIAL="$s"; break; fi
    done
  fi
  if [ -n "$SERIAL" ] && [ "$("$ADB" -s "$SERIAL" get-state 2>/dev/null)" = "device" ]; then
    "$ADB" -s "$SERIAL" install -r "$APK"
    echo "Установлено по ADB на $SERIAL"
  else
    echo "Планшет не найден (передай serial: ./build.sh android <serial>)"
  fi
  exit 0
fi

# Сначала собираем и проверяем dist/chrome во временном каталоге, и только после успеха обновляем dist/chrome
# (не удаляя саму папку dist/chrome, чтобы Chrome Shared сохранял путь распакованного расширения).
CHROME_STAGE="$(mktemp -d)"
stage_chrome_dir "$CHROME_STAGE" 0
mkdir -p dist/chrome
find dist -maxdepth 1 \( -name '.DS_Store' -o -name '._*' -o -name '__MACOSX' \) -exec rm -rf {} +
find dist/chrome -mindepth 1 -delete
cp -R "$CHROME_STAGE"/. dist/chrome/
assert_clean_dir dist/chrome
rm -rf "$CHROME_STAGE"
CHROME_STAGE=""

# Собираем чистый ZIP для Vivaldi Android / переноса из изолированного mktemp-каталога:
# без _metadata/.DS_Store/__MACOSX и без секретного config.local.js (если явно не задано MAT_INCLUDE_LOCAL_CONFIG=1).
ZIP_CLEAN_CFG=1
if [ "${MAT_INCLUDE_LOCAL_CONFIG:-0}" = "1" ] && [ "${MAT_CLEAN_CONFIG:-0}" != "1" ]; then
  ZIP_CLEAN_CFG=0
fi
CHROME_ZIP_STAGE="$(mktemp -d)"
stage_chrome_dir "$CHROME_ZIP_STAGE" "$ZIP_CLEAN_CFG"
OUT_ZIP="$(pwd)/dist/MathAcademy-Translator-Chrome-Ext.zip"
rm -f "$OUT_ZIP"
(cd "$CHROME_ZIP_STAGE" && COPYFILE_DISABLE=1 zip -qrX "$OUT_ZIP" .)
assert_clean_zip "$OUT_ZIP" "$ZIP_CLEAN_CFG"
rm -rf "$CHROME_ZIP_STAGE"
CHROME_ZIP_STAGE=""

# Firefox / Zen XPI из изолированного mktemp-каталога с санитайзером и проверкой.
XPI_TMP="$(mktemp -d)"
cp -R manifest.json $FILES dark.js dark.css winter.js winter.css gemini-portal.js gemini-portal.css gemini-frame.js dnr_gemini.json popup.html popup.js "$XPI_TMP/"
mkdir -p "$XPI_TMP/icons"
cp $CHROME_ICONS "$XPI_TMP/icons/"
copy_config_local "$XPI_TMP" "$ZIP_CLEAN_CFG"
sanitize_ext_dir "$XPI_TMP"
assert_clean_dir "$XPI_TMP"
OUT_XPI="$(pwd)/mathacademy-translator.xpi"
rm -f "$OUT_XPI"
(cd "$XPI_TMP" && COPYFILE_DISABLE=1 zip -qrX "$OUT_XPI" .)
assert_clean_zip "$OUT_XPI" "$ZIP_CLEAN_CFG"
rm -rf "$XPI_TMP"
XPI_TMP=""

# Safari: атомарный чистый стейджинг dist/safari + Xcode-проект safari/ (конвертер Apple) + сборка .app с подписью Apple Development.
SAFARI_STAGE="$(mktemp -d)"
mkdir -p "$SAFARI_STAGE/icons"
cp -R $FILES sw.js dark.js dark.css winter.js winter.css popup.html popup.js "$SAFARI_STAGE/"
cp $SAFARI_ICONS "$SAFARI_STAGE/icons/"
cp manifest.safari.json "$SAFARI_STAGE/manifest.json"
copy_config_local "$SAFARI_STAGE" 1
sanitize_ext_dir "$SAFARI_STAGE"
assert_clean_dir "$SAFARI_STAGE"
mkdir -p dist/safari
find dist/safari -mindepth 1 -delete
cp -R "$SAFARI_STAGE"/. dist/safari/
assert_clean_dir dist/safari
if ! cmp -s dist/safari/config.local.js config.local.example.js; then
  echo "Forbidden real config.local.js in dist/safari!" >&2
  exit 1
fi
rm -rf "$SAFARI_STAGE"
SAFARI_STAGE=""
BAD_DIST_ROOT="$(find dist -maxdepth 1 \( -name '.DS_Store' -o -name '._*' -o -name '__MACOSX' \) -print)"
if [ -n "$BAD_DIST_ROOT" ]; then
  echo "Forbidden files in dist root:" >&2
  echo "$BAD_DIST_ROOT" >&2
  exit 1
fi
if [ "${1:-}" = safari ]; then
  rm -rf safari
  xcrun safari-web-extension-converter dist/safari --project-location safari \
    --app-name "MathAcademy Translator" --bundle-identifier local.billy.ma-translator \
    --macos-only --swift --no-open --no-prompt --force --copy-resources >/dev/null
  if [ "${MAT_INCLUDE_LOCAL_CONFIG:-0}" = "1" ] && [ "${MAT_CLEAN_CONFIG:-0}" != "1" ] && [ -f config.local.js ]; then
    find safari -path '*/Resources/config.local.js' -exec cp config.local.js {} \;
  fi
  # Конвертер выводит id приложения из имени; расширение должно иметь id с префиксом приложения.
  # Xcode 27.2+ пишет проект в project.xcproj (JSON), старые версии — в project.pbxproj.
  sed -i '' 's/local\.billy\.MathAcademy-Translator/local.billy.ma-translator/g' \
    "safari/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj
  if ! grep -q 'local\.billy\.ma-translator' "safari/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj; then
    echo "Bundle identifier replacement failed in Safari macOS Xcode project!" >&2
    exit 1
  fi
  # Иконка приложения — квадрат во весь кадр: macOS сама скругляет её, а иконку с прозрачными
  # углами кладёт в белую плашку.
  ICONSET="safari/MathAcademy Translator/MathAcademy Translator/Assets.xcassets/AppIcon.appiconset"
  for s in 16 32 128 256 512; do
    if command -v magick >/dev/null 2>&1; then
      magick icons/app-icon-1024.png -resize ${s}x${s} "$ICONSET/mac-icon-$s@1x.png"
      magick icons/app-icon-1024.png -resize $((s*2))x$((s*2)) "$ICONSET/mac-icon-$s@2x.png"
    else
      sips -z "$s" "$s" icons/app-icon-1024.png --out "$ICONSET/mac-icon-$s@1x.png" >/dev/null
      sips -z "$((s*2))" "$((s*2))" icons/app-icon-1024.png --out "$ICONSET/mac-icon-$s@2x.png" >/dev/null
    fi
  done
  : "${APPLE_TEAM_ID:?Set APPLE_TEAM_ID env var to your Apple Development Team ID}"
  xcodebuild -project "safari/MathAcademy Translator/MathAcademy Translator.xcodeproj" \
    -scheme "MathAcademy Translator" -configuration Release -derivedDataPath safari/build \
    -allowProvisioningUpdates CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
    CODE_SIGN_IDENTITY="Apple Development" -quiet build
  rm -rf "/Applications/MathAcademy Translator.app"
  BUILT="safari/build/Build/Products/Release/MathAcademy Translator.app"
  cp -R "$BUILT" /Applications/
  # Копию в safari/build Safari иначе показывает вторым расширением.
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$BUILT"
  rm -rf safari/build
  open -g "/Applications/MathAcademy Translator.app"
  echo "Готово: /Applications/MathAcademy Translator.app"
fi

# iPhone: ./build.sh ios — Xcode-проект safari-ios/, сборка с подписью Personal Team и установка
# по Wi-Fi через devicectl. Бесплатный профиль живёт 7 дней: раз в неделю запускать заново.
if [ "${1:-}" = ios ]; then
  : "${APPLE_TEAM_ID:?Set APPLE_TEAM_ID env var to your Apple Development Team ID}"
  : "${IPHONE_UDID:?Set IPHONE_UDID env var to your iPhone UDID}"
  IPHONE="$IPHONE_UDID"
  rm -rf safari-ios
  xcrun safari-web-extension-converter dist/safari --project-location safari-ios \
    --app-name "MathAcademy Translator" --bundle-identifier local.billy.ma-translator \
    --ios-only --swift --no-open --no-prompt --force --copy-resources >/dev/null
  if [ "${MAT_INCLUDE_LOCAL_CONFIG:-0}" = "1" ] && [ "${MAT_CLEAN_CONFIG:-0}" != "1" ] && [ -f config.local.js ]; then
    find safari-ios -path '*/Resources/config.local.js' -exec cp config.local.js {} \;
  fi
  # Xcode 27.2+ пишет проект в project.xcproj (JSON), старые версии — в project.pbxproj.
  sed -i '' 's/local\.billy\.MathAcademy-Translator/local.billy.ma-translator/g' \
    "safari-ios/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj
  if ! grep -q 'local\.billy\.ma-translator' "safari-ios/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj; then
    echo "Bundle identifier replacement failed in Safari iOS Xcode project!" >&2
    exit 1
  fi
  cp icons/app-icon-1024.png \
    "safari-ios/MathAcademy Translator/MathAcademy Translator/Assets.xcassets/AppIcon.appiconset/universal-icon-1024@1x.png"
  xcodebuild -project "safari-ios/MathAcademy Translator/MathAcademy Translator.xcodeproj" \
    -scheme "MathAcademy Translator" -configuration Release -derivedDataPath safari-ios/build \
    -destination "id=$IPHONE" -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$APPLE_TEAM_ID" -quiet build
  xcrun devicectl device install app --device "$IPHONE" \
    "safari-ios/build/Build/Products/Release-iphoneos/MathAcademy Translator.app"
  rm -rf safari-ios/build
  echo "Готово: установлено на iPhone"
fi
