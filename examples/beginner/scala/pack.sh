set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-scala/ -o echo-scala.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/scala docker/scala.Dockerfile scala fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
