set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-python/ -o echo-python.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/python docker/python.Dockerfile python fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
