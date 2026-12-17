set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-go/ -o echo-go.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/go docker/go.Dockerfile go fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto webrtc/go webrtc/rust rust crates/dc-connect crates/kafka-native crates/kafka-service crates/dc-sctp-ffi crates/dc-dtls-ffi crates/dc-ice-ffi
