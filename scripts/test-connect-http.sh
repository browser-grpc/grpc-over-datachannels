#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/build-connect-cores.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export CONNECT_BINDING="$tmp/echo.connect.json" CONNECT_EDGE="$tmp/edge" CONNECT_CERT="$tmp/cert.pem" CONNECT_KEY="$tmp/key.pem"
"${PROTOC:-protoc}" -Iproto --plugin=protoc-gen-grpc-dc-js=bin/protoc-gen-grpc-dc-js \
  --grpc-dc-js_out="transport=connect:$tmp" proto/echo.proto
cmp "$CONNECT_BINDING" apps/connect-edge/testdata/echo.connect.json
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -keyout "$CONNECT_KEY" -out "$CONNECT_CERT" -subj /CN=localhost \
  -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' 2>/dev/null
(cd apps/connect-edge && go test ./... && go build -o "$CONNECT_EDGE" .)
node js/test/connect-http-matrix.mjs
