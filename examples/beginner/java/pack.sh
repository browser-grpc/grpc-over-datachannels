set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-java/ -o echo-java.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/java docker/java.Dockerfile rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service java/jni/structdc_jni.c java fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
