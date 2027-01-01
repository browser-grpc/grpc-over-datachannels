#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/build-connect-cores.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export CONNECT_EDGE="$tmp/connect-edge" CONNECT_BINDING="$PWD/browser-test/echo.connect.json"
case "${CONNECT_CODEC:-protobuf}" in
  protobuf)
    cargo build --locked --manifest-path crates/dc-connect-ffi/Cargo.toml
    lib=$(cd "${CARGO_TARGET_DIR:-crates/dc-connect-ffi/target}/debug" && pwd)
    (cd apps/connect-edge && go test -race ./... && \
      CGO_LDFLAGS="-L$lib -Wl,-rpath,$lib" go build -tags dc_connect -o "$CONNECT_EDGE" .)
    ;;
  dcs1)
    source scripts/codec-test-lib.sh
    (cd oracle/go-interop && go build -o "$tmp/grpc-go-dcs1" ./dcs1-oracle)
    GRPC_GO_DCS1="$tmp/grpc-go-dcs1" node --test browser-test/dcs1-{web,node}.test.mjs
    build_dcs1_edge gateway
    codec_test_binding "$tmp"
    ;;
  *) echo "expected CONNECT_CODEC=protobuf or dcs1" >&2; exit 2 ;;
esac
if [[ -f docs/app/rpc.mjs && ! -f webapp/rpc.mjs ]]; then export RPC_APP=docs/app; fi
for engine in ${CONNECT_BROWSER:-chromium firefox webkit}; do
  CONNECT_BROWSER="$engine" node browser-test/connect-edge.mjs
  CONNECT_BROWSER="$engine" node browser-test/rpc-tools.test.mjs
done
