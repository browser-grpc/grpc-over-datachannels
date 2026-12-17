set -eu
cd "$(dirname "$0")/../../.."
test -f RELEASE.json
git archive --format=zip --prefix=echo-php/ -o echo-php.zip HEAD -- LICENSE GENERATED-CODE-LICENSE.md BDD.md examples/beginner/php docker/php.Dockerfile php fixtures bin webapp/testdata docs/app/protoc-gen-grpc-dc.mjs docs/app/gen proto
