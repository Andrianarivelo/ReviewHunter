#!/usr/bin/env bash
# Build with the standard Android command-line SDK, without an Android Studio installation.
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME to your Android SDK}}
tools="$sdk/build-tools/35.0.1"
platform="$sdk/platforms/android-35/android.jar"
: "${RH_KEYSTORE:?Set RH_KEYSTORE to the absolute path of your PKCS12 keystore}"
: "${RH_STORE_PASS:?Set RH_STORE_PASS to the key and keystore password}"
export PATH="${JAVA_HOME:?Set JAVA_HOME to JDK 17}/bin:$PATH"
npm run build
mkdir -p build
cd build
rm -rf classes dex
mkdir classes dex
"$tools/aapt2" compile --dir ../res -o resources.zip
"$tools/aapt2" link -I "$platform" --manifest ../AndroidManifest.xml -A assets -o package.apk resources.zip
javac --release 8 -encoding UTF-8 -classpath "$platform" -d classes ../src/com/andrianarivelo/reviewhunter/*.java
"$tools/d8" --release --min-api 28 --lib "$platform" --output dex classes/com/andrianarivelo/reviewhunter/*.class
zip -qj package.apk dex/classes.dex
"$tools/zipalign" -f -p 4 package.apk aligned.apk
"$tools/apksigner" sign --ks "$RH_KEYSTORE" --ks-key-alias "${RH_ALIAS:-reviewhunter}" \
  --ks-pass env:RH_STORE_PASS --out ReviewHunter.apk aligned.apk
"$tools/apksigner" verify --verbose --print-certs ReviewHunter.apk
sha256sum ReviewHunter.apk > ReviewHunter.apk.sha256
