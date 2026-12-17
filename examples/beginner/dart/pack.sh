set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-dart/ -o echo-dart.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/dart docker/dart.Dockerfile dart fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
