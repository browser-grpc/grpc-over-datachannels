#!/usr/bin/env bash
# Build either the interactive companion or the isolated simulator test host.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
app=DirectEcho
scheme=grpc-dc
swift=(-parse-as-library -swift-version 5)
if [[ ${1:-} == --ci ]]; then
  swift+=(-D INVITE_CI)
  app=DirectEchoCI
  scheme=grpc-dc-ci
fi
target=aarch64-apple-ios-sim
export IPHONEOS_DEPLOYMENT_TARGET=18.0
export CARGO_TARGET_DIR="$PWD/target"
cargo build --lib --locked --target "$target" --release
out=target/$app.app
mkdir -p "$out"
cat > "$out/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.browsergrpc.$app</string>
<key>CFBundleExecutable</key><string>$app</string>
<key>CFBundleName</key><string>Direct RPC</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>MinimumOSVersion</key><string>18.0</string>
<key>LSRequiresIPhoneOS</key><true/>
<key>UILaunchScreen</key><dict/>
<key>NSCameraUsageDescription</key><string>Scan a private RPC invitation QR code.</string>
<key>NSLocalNetworkUsageDescription</key><string>Connect to the Echo server in your invitation over UDP.</string>
<key>CFBundleURLTypes</key><array><dict>
<key>CFBundleURLSchemes</key><array><string>$scheme</string></array>
</dict></array>
</dict></plist>
PLIST
xcrun --sdk iphonesimulator swiftc "${swift[@]}" -target arm64-apple-ios18.0-simulator \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -import-objc-header Bridge.h \
  Invite.swift "target/$target/release/libinvite_ios.a" -o "$out/$app"
codesign --force --sign - "$out"
echo "$out"
