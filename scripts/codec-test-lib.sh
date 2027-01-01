#!/usr/bin/env bash
# Sourced from the repository root. Keep native and browser fixtures equal.
test_dcs1_oracle() {
  local oracle="$1/grpc-go-dcs1"
  # The exported SDK workspace must not supply the independent oracle's dependencies.
  GOWORK=off go -C oracle/go-interop build -mod=readonly -o "$oracle" ./dcs1-oracle
  GRPC_GO_DCS1="$oracle" node --test browser-test/dcs1-{web,node}.test.mjs
}

codec_test_binding() {
  export CONNECT_BINDING="$1/echo.connect.json" DCS1_BINDING="$1/echo.dcs1.json"
  # A client probes a known procedure that the actual Echo server omits.
  # Give both adapters its message types. The handler must return UNIMPLEMENTED.
  sed '/^service Echo {/a\  rpc Nope(EchoRequest) returns (EchoResponse);' proto/echo.proto > "$1/echo.proto"
  "${PROTOC:-protoc}" -I"$1" --plugin="protoc-gen-grpc-dc-js=$PWD/bin/protoc-gen-grpc-dc-js" \
    --grpc-dc-js_out="transport=all,codec=dcs1:$1" "$1/echo.proto"
}

# Additional tags and native artifacts are opt-in. The ordinary Connect CLI
# is built and tested separately without the DCS1 library.
build_dcs1_edge() {
  local tags=dc_dcs1 rust_lib mux_lib
  cargo build --locked --release --manifest-path rust/Cargo.toml --lib
  rust_lib=$(cd "${CARGO_TARGET_DIR:-rust/target}/release" && pwd)
  local flags="-L$rust_lib -Wl,-rpath,$rust_lib"
  if [[ $1 == gateway ]]; then
    cargo build --locked --manifest-path crates/dc-connect-ffi/Cargo.toml
    mux_lib=$(cd "${CARGO_TARGET_DIR:-crates/dc-connect-ffi/target}/debug" && pwd)
    flags+=" -L$mux_lib -Wl,-rpath,$mux_lib"
    tags+=,dc_connect
  fi
  (cd apps/connect-edge && export CGO_LDFLAGS="$flags" &&
    go test -race -tags "$tags" ./... &&
    go build -tags "$tags" -o "$CONNECT_EDGE" .)
}

# Run each requested engine with the same endpoints, fixtures and binaries.
run_browser_matrix() {
    local -a engines=("${CONNECT_BROWSER:-chromium}")
    if [[ ${engines[0]} == all ]]; then engines=(chromium firefox webkit); fi
    local engine
    for engine in "${engines[@]}"; do
      CONNECT_BROWSER="$engine" node browser-test/connect-browser-matrix.mjs
      export MATRIX_PREBUILT=1
    done
}
