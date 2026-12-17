set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-zig/ -o echo-zig.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/zig docker/zig.Dockerfile zig rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
