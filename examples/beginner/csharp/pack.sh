set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-csharp/ -o echo-csharp.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/csharp docker/csharp.Dockerfile rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service csharp fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
