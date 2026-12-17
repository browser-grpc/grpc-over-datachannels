set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-kotlin/ -o echo-kotlin.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/kotlin docker/kotlin.Dockerfile kotlin fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
