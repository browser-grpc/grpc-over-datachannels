#!/usr/bin/env bash
# Keep the unmodified generated Echo peers. Rust adapts native IPC and
# Wasm adapts real browser channels. The relay independently decodes both.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export MATRIX_CODEC="${2:-dcs1}"
case "$MATRIX_CODEC" in dcs1|protobuf) ;; *) echo "expected dcs1 or protobuf" >&2; exit 2;; esac
case "${MATRIX_JOBS:-2}" in [1-9]) export MATRIX_JOBS="${MATRIX_JOBS:-2}";; *) exit 2;; esac
features=codec-stdio
target="${CARGO_TARGET_DIR:-$PWD/rust/target}"
case "${MATRIX_SESSION:-0}" in
  0) ;;
  # Cargo replaces debug/grpc-dc-codec on every feature switch. The
  # matrix starts a fresh process per pair, so a concurrent standalone
  # run must not be able to replace a session-enabled executable.
  1) features+=,connect; target+=/session ;;
  *) echo "expected MATRIX_SESSION=0 or 1" >&2; exit 2;;
esac
cargo build --locked --manifest-path rust/Cargo.toml --target-dir "$target" --features "$features" --bin grpc-dc-codec
export CODEC_ADAPTER="$target/debug/grpc-dc-codec"
source scripts/codec-test-lib.sh
codec_test_binding "$tmp"
if [[ ${MATRIX_PREBUILT:-0} != 1 && ${1:-native} != browser ]]; then
  cargo build --locked --release --manifest-path rust/Cargo.toml
fi
case "${1:-native}" in
  native) node js/test/connect-matrix.mjs --grpc-dc ;;
  browser|mixed)
    if [[ "$1" == mixed ]]; then export CONNECT_MIXED=1; fi
    run_browser_matrix ;;
  *) echo "expected native, browser or mixed" >&2; exit 2 ;;
esac
