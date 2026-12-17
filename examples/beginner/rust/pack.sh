set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-rust/ -o echo-rust.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/rust docker/rust.Dockerfile rust crates/dc-connect conformance crates/kafka-native crates/kafka-service webrtc/rust fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
