#!/usr/bin/env bash
# Build the Workforce Android shell APK with the SDK build-tools directly
# (no Gradle). You need a JDK 17+ and the Android SDK (platform android-34
# and build-tools 34.0.0). Point ANDROID_SDK_ROOT at your SDK if it is not
# in the default place, and JAVA_HOME at your JDK if `java` is not on PATH.
#
#   ANDROID_SDK_ROOT=~/Android/Sdk ./build.sh
#
# Produces workforce.apk next to this script, signed with a locally
# generated debug key (debug.keystore, created on first build — do not
# commit it; sign with your own release key for distribution).
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
BT="$SDK/build-tools/34.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
BUILD="$APP_DIR/build"
OUT="$APP_DIR/workforce.apk"
KEYSTORE="$APP_DIR/debug.keystore"

if [ ! -f "$ANDROID_JAR" ]; then
  echo "android.jar not found at $ANDROID_JAR — set ANDROID_SDK_ROOT." >&2
  exit 1
fi

rm -rf "$BUILD"
mkdir -p "$BUILD/classes" "$BUILD/dex"

echo "== aapt2 link (manifest/resources) =="
"$BT/aapt2" link -o "$BUILD/base.apk" -I "$ANDROID_JAR" \
    -A "$APP_DIR/assets" \
    --manifest "$APP_DIR/AndroidManifest.xml"

echo "== javac =="
javac -encoding UTF-8 -source 8 -target 8 -cp "$ANDROID_JAR" \
    -d "$BUILD/classes" $(find "$APP_DIR/src" -name '*.java')

echo "== d8 (dex) =="
"$BT/d8" --min-api 26 --output "$BUILD/dex" \
    $(find "$BUILD/classes" -name '*.class')

echo "== package =="
cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
(cd "$BUILD/dex" && zip -q "$BUILD/unsigned.apk" classes.dex)

echo "== zipalign =="
"$BT/zipalign" -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

echo "== sign (debug key) =="
if [ ! -f "$KEYSTORE" ]; then
    keytool -genkeypair -keystore "$KEYSTORE" \
        -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
        -storepass android -keypass android \
        -dname "CN=Android Debug,O=Android,C=US"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android \
    --key-pass pass:android --out "$OUT" "$BUILD/aligned.apk"

echo "== verify =="
"$BT/apksigner" verify "$OUT"
ls -la "$OUT"
echo "DONE: $OUT"
