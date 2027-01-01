#!/usr/bin/env bash
# Build a checksum-pinned upstream runner and generate from its exact protos.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-all}
case "$mode" in all|client|server|both) ;; *) echo "expected all, client, server, or both" >&2; exit 2;; esac
version=v1.0.8
sum=h1:P1ItemubcYCusaw7Fvv+lxx/p1KkbN5P6qbBLdzGNzU=
work=$(mktemp -d "${TMPDIR:-/tmp}/connect-conformance.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
report=${CONNECT_REPORT_DIR:-"$work/reports"}
if [[ -n "${CONNECT_BROWSER:-}" ]]; then
  case "$CONNECT_BROWSER" in
    chromium|firefox|webkit) report="$report/$CONNECT_BROWSER";;
    *) echo "unsupported engine $CONNECT_BROWSER" >&2; exit 2;;
  esac
fi
mkdir -p "$report"
export CONFORMANCE_GEN="$work/gen"
mkdir "$CONFORMANCE_GEN"
export GOWORK=off
suffix=""
features=()
case "${CONNECT_CODEC:-protobuf}" in
  protobuf) unset DCS1_DESCRIPTOR ;;
  dcs1)
    export DCS1_DESCRIPTOR="$CONFORMANCE_GEN/service.bin"
    suffix=-dcs1
    features=(--features dcs1)
    ;;
  *) echo "expected CONNECT_CODEC=protobuf or dcs1" >&2; exit 2 ;;
esac
module=$(cd oracle/connect-eliza && go mod download -json "connectrpc.com/conformance@$version" |
  node -e '
    const mod = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (!mod.Dir || mod.Sum !== process.argv[1]) throw Error("conformance module checksum mismatch");
    console.log(mod.Dir);
  ' "$sum")
(cd "$module" && go build -mod=readonly -o "$work/connectconformance" ./cmd/connectconformance)
src=connectrpc/conformance/v1
if [[ -n "$suffix" ]]; then
  "${PROTOC:-protoc}" -I "$module/proto" --include_imports \
    --descriptor_set_out="$DCS1_DESCRIPTOR" "$src/service.proto"
fi
"${PROTOC:-protoc}" -I "$module/proto" --include_imports \
  --descriptor_set_out="$CONFORMANCE_GEN/schema.bin" "$src"/{client,server}_compat.proto
"${PROTOC:-protoc}" -I "$module/proto" \
  --plugin="protoc-gen-grpc-dc-js=$PWD/bin/protoc-gen-grpc-dc-js" \
  --grpc-dc-js_out="$CONFORMANCE_GEN" google/protobuf/any.proto "$src"/{config,service}.proto
echo '{"type":"module"}' >"$CONFORMANCE_GEN/package.json"
if [[ "$mode" != server ]]; then
  "${CARGO:-cargo}" build --locked "${features[@]}" --manifest-path apps/connect-gateway/Cargo.toml \
    --target-dir "${CARGO_TARGET_DIR:-$PWD/apps/connect-gateway/target}"
  export CONNECT_GATEWAY_BIN="${CARGO_TARGET_DIR:-$PWD/apps/connect-gateway/target}/debug/connect_gateway"
fi

tests=js/test/conformance
data=$module/internal/app/connectconformance/testsuites/data
run() {
  local role=$1
  shift
  echo "connectconformance $version ($role$suffix)"
  "$work/connectconformance" --conf "$tests/basic.yaml" --mode "$role" \
    --test-file "$data/basic.yaml" --test-file "$data/errors.yaml" \
    --test-file "$data/duplicate_metadata.yaml" \
    --report-json "$report/$role$suffix.json" -- "$@"
  # Treat missing cases, known failures and skips as regressions too.
  node -e '
    const {tests} = JSON.parse(require("node:fs").readFileSync(process.argv[1]));
    if (tests.length !== 67 || new Set(tests.map(t => t.name)).size !== 67 || tests.some(t => t.outcome !== "passed")) {
      throw Error("expected 67 distinct upstream passes");
    }
  ' "$report/$role$suffix.json"
}
if [[ "$mode" == all || "$mode" == client ]]; then run client node "$tests/client.mjs"; fi
if [[ "$mode" == all || "$mode" == server ]]; then run server node "$tests/server.mjs"; fi
if [[ "$mode" == all || "$mode" == both ]]; then
  run both node "$tests/client.mjs" ---- node "$tests/server.mjs"
fi
