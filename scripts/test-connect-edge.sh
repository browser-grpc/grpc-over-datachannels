#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/build-connect-cores.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cargo build --locked --manifest-path crates/dc-connect-ffi/Cargo.toml
lib=$(cd "${CARGO_TARGET_DIR:-crates/dc-connect-ffi/target}/debug" && pwd)
export CONNECT_EDGE="$tmp/connect-edge" CONNECT_BINDING="$PWD/browser-test/echo.connect.json"
(cd apps/connect-edge && go test -race ./... && \
  CGO_LDFLAGS="-L$lib -Wl,-rpath,$lib" go build -tags dc_connect -o "$CONNECT_EDGE" .)
if [[ -f docs/app/rpc.mjs && ! -f webapp/rpc.mjs ]]; then export RPC_APP=docs/app; fi
for engine in ${CONNECT_BROWSER:-chromium firefox webkit}; do
  CONNECT_BROWSER="$engine" node browser-test/connect-edge.mjs
  CONNECT_BROWSER="$engine" node browser-test/rpc-tools.test.mjs
done
