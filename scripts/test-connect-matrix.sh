#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [[ ${MATRIX_PREBUILT:-0} != 1 && ${1:-native} != browser ]]; then
  cargo build --locked --release --manifest-path rust/Cargo.toml
fi
cargo build --locked --manifest-path crates/dc-connect/Cargo.toml --bin dc-connect-adapt
export CONNECT_ADAPTER="${CARGO_TARGET_DIR:-$PWD/crates/dc-connect/target}/debug/dc-connect-adapt"
export CONNECT_BINDING="$tmp/echo.connect.json"
"${PROTOC:-protoc}" -Iproto --plugin="protoc-gen-grpc-dc-js=$PWD/bin/protoc-gen-grpc-dc-js" \
  --grpc-dc-js_out="transport=connect:$tmp" proto/echo.proto
case "${1:-native}" in
  native) node js/test/connect-matrix.mjs ;;
  browser|mixed)
    if [[ "$1" == mixed ]]; then export CONNECT_MIXED=1; fi
    node -e '
      const fs = require("node:fs");
      const file = process.env.CONNECT_BINDING;
      const schema = JSON.parse(fs.readFileSync(file));
      // The negative test probes an unimplemented procedure on Echo.
      schema.methods.push({path:"/echo.Echo/Nope", kind:"unary"});
      fs.writeFileSync(file, JSON.stringify(schema));
    '
    node --test browser-test/connect-relay.test.mjs
    source scripts/codec-test-lib.sh
    run_browser_matrix ;;
  *) echo "expected native, browser or mixed" >&2; exit 2 ;;
esac
