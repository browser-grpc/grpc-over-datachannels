set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-c/ -o echo-c.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/c docker/c.Dockerfile c rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
