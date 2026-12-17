set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-lua/ -o echo-lua.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/lua docker/lua.Dockerfile lua fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
