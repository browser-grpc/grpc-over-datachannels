set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-kotlin/ -o echo-kotlin.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/kotlin docker/kotlin.Dockerfile rust crates/dc-connect webrtc/rust crates/kafka-native crates/kafka-service java/jni/structdc_jni.c kotlin fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto scripts/atomic-output.sh scripts/build-jvm-tests.sh
