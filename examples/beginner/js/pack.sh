set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-js/ -o echo-js.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/js docker/js.Dockerfile scripts/build-wasm-core.sh webrtc/rust rust crates/dc-connect crates/wasm-support crates/dc-sctp-wasm crates/dc-dtls-wasm crates/dc-ice-wasm crates/dc-bridge-wasm crates/dc-connect-wasm crates/kafka-native crates/kafka-service js webrtc/js fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto proxy ':(glob)browser-test/*.mjs' ':(glob)browser-test/*.json' ':(glob)browser-test/*.html' examples/tracing examples/scatter/echo.mjs
