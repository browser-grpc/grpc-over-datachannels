# Direct RPC for iOS and Android

Both apps use the same Rust gRPC-DC client. The stock app can run all
four Echo calls with one tap. A generated app lists the RPCs in your
protobuf descriptor. No Google sign-in, Play Services or signaling server
is required. The [invitation demo](../../examples/rendezvous/README.md)
creates expiring, certificate-pinned links.

## Use another service

From a source checkout, use the browser builder’s **Direct UDP invitation**
and **Open invitations in an iOS or Android client built for this schema**
options. Download and unpack the ZIP. It contains `schema.bin` and
`mobile-requests.json`. Keep the latter private if examples include user
data. Alternatively, compile a descriptor set yourself with protoc.

```sh
# For an existing app, use its schema.bin and skip the protoc step.
protoc -Iproto --descriptor_set_out=schema.bin proto/echo.proto
bash scripts/generate-mobile.sh schema.bin ./my-mobile-client
cd my-mobile-client
```

Run the platform build commands below from the new directory. Generation
requires Racket in the source checkout. The output carries its runtime,
Rust method table and native shells. The menu covers all services in the
descriptor, including imports with services. Supply a descriptor with only
the services you want to include. The server still enforces authorization.

Choose a procedure and enter standard base64 protobuf bytes. Use one
line per message, a dot for an empty message and one line total for a
unary or server-streaming request. For Echo unary, `CgFh` sends the text
`a`. The result is base64 with one line per response. Request streams
are supplied up front and the result appears after completion. The UI
limits either direction to 256 messages and 1 MiB of encoded text. The
call deadline is 12 seconds after connecting.

## iOS

On Apple Silicon, install Xcode, XcodeGen and Rust. The app targets
iOS 18 or later. For the simulator, boot a device first.

```sh
rustup target add aarch64-apple-ios-sim aarch64-apple-ios
bash apps/invite-ios/build.sh
xcrun simctl install booted apps/invite-ios/target/DirectEcho.app
xcrun simctl launch booted org.browsergrpc.DirectEcho
```

For a physical device, run `cd apps/invite-ios && xcodegen generate`
and open `DirectRPC.xcodeproj`. Choose your development team in
**Signing & Capabilities** and a unique bundle identifier, select
the attached device and run. Xcode builds the ARM64 Rust library
automatically. The unsigned CI build cannot be installed on hardware.
Use **Scan invitation QR** on supported devices or paste the text.
Camera access is requested only when you start scanning.

## Android

On an Apple Silicon Mac or x86-64 Linux host, set `ANDROID_HOME` to the
SDK directory and use JDK 17. Install SDK platform 35, build tools
35.0.0 and NDK 27.2.12479018. The target is Android ARM64, API 26+.

```sh
rustup target add aarch64-linux-android
bash apps/invite-android/build.sh
adb -s "$SERIAL" install -r apps/invite-android/target/DirectRPC.apk
```

The APK uses the NDK and JNI. The script creates a local development key
in `~/.android/grpc-dc-debug.jks`. Use a separate private signing process
for distribution. The CI APK has a different application ID and is only
for the disposable emulator. Paste an invitation or open it from the
browser on a device where the handler is installed.

## Connectivity and privacy

A custom URI scheme can be registered by another app. Use a trusted
installation and compare the invitation with the sender’s copy before
entering credentials. The browser sends only the invitation. Both mobile
apps wait for a manual start. Share a return code only with the sender.

A dual invitation tries IPv6 then IPv4. Enabling return codes permits
STUN probes to Google and Cloudflare after direct attempts. Both must
observe the same address and port. The client keeps the same socket for
discovery, ICE, DTLS and data. Share the reply within 120 seconds or before
expiry, whichever comes first. Keep the app in the foreground. A NAT may
still assign a different mapping toward the server.

TURN is off by default. When enabled, supply a trusted UDP host and port,
username and password separately. The relay is tried last during setup
and needs a reachable IPv4 server. An established RPC is never replayed.

## Local CI

From the source checkout run `make ci-invite-native` with the
[local Mac configuration](../../scripts/ci-mobile.md). The job tests
descriptor generation and negative fixtures, builds the device target
without signing, launches both interactive apps and runs their CI
variants on iOS 18.4, iOS 18.5 and a signed-out read-only Android 15 AVD
named `grpc-dc-api35` on port 5584. It requires 20 consecutive sessions
per target. SSH carries fixtures and results. Two LAN STUN responders
and the authenticated ICE check must agree with the signed return code.

Use `make test-invite-recovery` for the delayed response and loopback TURN
fixtures. Camera scanning, OS confirmation, sharing and an actual carrier
network require separate manual validation.
