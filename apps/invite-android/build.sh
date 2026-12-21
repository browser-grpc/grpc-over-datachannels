#!/usr/bin/env bash
# ARM64 APK signed with a local development key. No account or Play Services.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
if [[ -z ${JAVA_HOME:-} && -d "$HOME/Library/Caches/grpc-dc/jdk17/Contents/Home" ]]; then
  export JAVA_HOME="$HOME/Library/Caches/grpc-dc/jdk17/Contents/Home"
fi
if [[ -n ${JAVA_HOME:-} ]]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
tools="$sdk/build-tools/35.0.0"
platform="$sdk/platforms/android-35/android.jar"
ndk=${ANDROID_NDK_HOME:-$sdk/ndk/27.2.12479018}
host=darwin-x86_64
if [[ $(uname) == Linux ]]; then host=linux-x86_64; fi
cc="$ndk/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android26-clang"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$cc"
export CARGO_TARGET_DIR="$PWD/../invite-ios/target"
cargo build --lib --locked --manifest-path ../invite-ios/Cargo.toml --release --target aarch64-linux-android
mkdir -p target
tmp=$(mktemp -d "$PWD/target/apk.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{lib/arm64-v8a,classes}
"$cc" -shared -O2 -fPIC -Wl,-z,max-page-size=16384 -Wl,--exclude-libs,ALL -I../invite-ios bridge.c \
  "$CARGO_TARGET_DIR/aarch64-linux-android/release/libinvite_ios.a" -llog -landroid -lm -ldl -o "$tmp/lib/arm64-v8a/libdirect.so"
key="$HOME/.android/grpc-dc-debug.jks"
if [[ ! -f $key ]]; then
  mkdir -p "$HOME/.android"
  (umask 077; keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias androiddebugkey \
    -keyalg RSA -keysize 2048 -validity 3650 -dname CN=AndroidDebug)
fi
name=DirectRPC
ci=false
if [[ ${1:-} == --ci ]]; then
  ci=true
  name=DirectRPCCI
  sed 's/package="org.browsergrpc.direct"/package="org.browsergrpc.direct.ci"/;s/<application /<application android:debuggable="true" /;s/grpc-dc"/grpc-dc-ci"/' AndroidManifest.xml >"$tmp/AndroidManifest.xml"
else
  cp AndroidManifest.xml "$tmp/"
fi
echo "package org.browsergrpc.direct; final class Build {static final boolean CI=$ci;}" > "$tmp/Build.java"
javac --release 8 -classpath "$platform" -d "$tmp/classes" Main.java "$tmp/Build.java"
"$tools/d8" --min-api 26 --lib "$platform" --output "$tmp" "$tmp/classes/org/browsergrpc/direct/"*.class
"$tools/aapt2" link -I "$platform" --manifest "$tmp/AndroidManifest.xml" -o "$tmp/raw.apk"
(cd "$tmp"; zip -q raw.apk classes.dex lib/arm64-v8a/libdirect.so)
"$tools/zipalign" -p 4 "$tmp/raw.apk" "$tmp/aligned.apk"
"$tools/apksigner" sign --ks "$key" --ks-pass pass:android --out "target/$name.apk" "$tmp/aligned.apk"
"$tools/apksigner" verify "target/$name.apk"
echo "target/$name.apk"
