set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-dart/ -o echo-dart.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/dart docker/dart.Dockerfile rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service dart fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
