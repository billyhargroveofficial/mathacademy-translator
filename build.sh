#!/bin/sh
# Собирает dist/chrome (распакованное расширение) и mathacademy-translator.xpi для Zen/Firefox.
set -e
cd "$(dirname "$0")"
FILES="katex katex.min.js arxiv-cats.js katex.LICENSE background.js colors.js content.js content.css cheat.js cheat.css calc.js calc.css draw.js draw.css options.html options.js README.md"
# Не удаляем саму папку dist/chrome через rm -rf, чтобы Chrome Shared не терял распакованное расширение при сборке под iOS/Safari.
mkdir -p dist/chrome
find dist/chrome -mindepth 1 -maxdepth 1 ! -name _metadata -exec rm -rf {} +
cp -R $FILES sw.js dark.js dark.css winter.js winter.css gemini-portal.js gemini-portal.css gemini-frame.js dnr_gemini.json popup.html popup.js icons dist/chrome/ && cp manifest.chrome.json dist/chrome/manifest.json
if [ -f config.local.js ]; then cp config.local.js dist/chrome/config.local.js; else cp config.local.example.js dist/chrome/config.local.js; fi
rm -f mathacademy-translator.xpi
if [ -f config.local.js ]; then
  zip -qr mathacademy-translator.xpi manifest.json $FILES config.local.js
else
  XPI_TMP="$(mktemp -d)"
  trap 'rm -rf "$XPI_TMP"' EXIT INT TERM
  cp -R manifest.json $FILES "$XPI_TMP/"
  cp config.local.example.js "$XPI_TMP/config.local.js"
  (cd "$XPI_TMP" && zip -qr out.xpi manifest.json $FILES config.local.js)
  mv "$XPI_TMP/out.xpi" mathacademy-translator.xpi
  rm -rf "$XPI_TMP"
  trap - EXIT INT TERM
fi

# Safari: dist/safari + Xcode-проект safari/ (конвертер Apple) + сборка .app с подписью Apple Development.
rm -rf dist/safari && mkdir -p dist/safari
cp -R $FILES sw.js dark.js dark.css winter.js winter.css popup.html popup.js icons dist/safari/ && cp manifest.safari.json dist/safari/manifest.json
if [ -f config.local.js ]; then cp config.local.js dist/safari/config.local.js; else cp config.local.example.js dist/safari/config.local.js; fi
if [ "$1" = safari ]; then
  rm -rf safari
  xcrun safari-web-extension-converter dist/safari --project-location safari \
    --app-name "MathAcademy Translator" --bundle-identifier local.billy.ma-translator \
    --macos-only --swift --no-open --no-prompt --force --copy-resources >/dev/null
    # Конвертер выводит id приложения из имени; расширение должно иметь id с префиксом приложения.
  # Xcode 27.2+ пишет проект в project.xcproj (JSON), старые версии — в project.pbxproj.
  sed -i '' 's/local\.billy\.MathAcademy-Translator/local.billy.ma-translator/g' \
    "safari/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj
  # Иконка приложения — квадрат во весь кадр: macOS сама скругляет её, а иконку с прозрачными
  # углами кладёт в белую плашку.
  ICONSET="safari/MathAcademy Translator/MathAcademy Translator/Assets.xcassets/AppIcon.appiconset"
  for s in 16 32 128 256 512; do
    magick icons/app-icon-1024.png -resize ${s}x${s} "$ICONSET/mac-icon-$s@1x.png"
    magick icons/app-icon-1024.png -resize $((s*2))x$((s*2)) "$ICONSET/mac-icon-$s@2x.png"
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
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$BUILT"; rm -rf safari/build/Build/Products
  open -g "/Applications/MathAcademy Translator.app"
  echo "Готово: /Applications/MathAcademy Translator.app"
fi

# iPhone: ./build.sh ios — Xcode-проект safari-ios/, сборка с подписью Personal Team и установка
# по Wi-Fi через devicectl. Бесплатный профиль живёт 7 дней: раз в неделю запускать заново.
if [ "$1" = ios ]; then
  : "${APPLE_TEAM_ID:?Set APPLE_TEAM_ID env var to your Apple Development Team ID}"
  : "${IPHONE_UDID:?Set IPHONE_UDID env var to your iPhone UDID}"
  IPHONE="$IPHONE_UDID"
  rm -rf safari-ios
  xcrun safari-web-extension-converter dist/safari --project-location safari-ios \
    --app-name "MathAcademy Translator" --bundle-identifier local.billy.ma-translator \
    --ios-only --swift --no-open --no-prompt --force --copy-resources >/dev/null
    # Xcode 27.2+ пишет проект в project.xcproj (JSON), старые версии — в project.pbxproj.
  sed -i '' 's/local\.billy\.MathAcademy-Translator/local.billy.ma-translator/g' \
    "safari-ios/MathAcademy Translator/MathAcademy Translator.xcodeproj"/project.*proj
  cp icons/app-icon-1024.png \
    "safari-ios/MathAcademy Translator/MathAcademy Translator/Assets.xcassets/AppIcon.appiconset/universal-icon-1024@1x.png"
  xcodebuild -project "safari-ios/MathAcademy Translator/MathAcademy Translator.xcodeproj" \
    -scheme "MathAcademy Translator" -configuration Release -derivedDataPath safari-ios/build \
    -destination "id=$IPHONE" -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$APPLE_TEAM_ID" -quiet build
  xcrun devicectl device install app --device "$IPHONE" \
    "safari-ios/build/Build/Products/Release-iphoneos/MathAcademy Translator.app"
  echo "Готово: установлено на iPhone"
fi

# Android (MatePad 12X): ./build.sh android [serial] — собирает подписанный release APK и ставит по ADB.
if [ "$1" = android ]; then
  LOCAL_CFG_ARG=""
  [ -f config.local.js ] && LOCAL_CFG_ARG="-PmatIncludeLocalConfig=true"
  JAVA_HOME=/opt/homebrew/opt/openjdk@17 ANDROID_HOME="$HOME/Library/Android/sdk" \
    ./android/gradlew -p android :app:assembleRelease $LOCAL_CFG_ARG
  APK="android/app/build/outputs/apk/release/app-release.apk"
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
fi
