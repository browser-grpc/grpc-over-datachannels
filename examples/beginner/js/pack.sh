set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-js/ -o echo-js.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/js docker/js.Dockerfile js webrtc/js webrtc/rust fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto examples/tracing crates/dc-sctp-wasm crates/dc-dtls-wasm crates/dc-ice-wasm crates/dc-bridge-wasm rust crates/dc-connect
