set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-ruby/ -o echo-ruby.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/ruby docker/ruby.Dockerfile ruby fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
