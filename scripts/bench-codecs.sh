#!/usr/bin/env bash
# Write one self-contained report to stdout. No thresholds depend on shared-host timing.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
build=()
if [[ ${1:-} == --sctp || ${1:-} == --scatter ]]; then
  source_arg=$1
  shift
  case "$source_arg" in
    --sctp) build=(--features webrtc) ;;
    --scatter) build=(--features connect) ;;
  esac
else
  source_arg=$tmp/schema.bin
  "${PROTOC:-protoc}" -Iproto -Iconformance/struct --include_imports \
      --descriptor_set_out="$source_arg" echo.proto codec_bench.proto
fi
profile=release
case "${1:-}" in
  --check) profile=dev ;;
  "") ;;
  *) echo "usage: [CODEC_CPU=number] bash scripts/bench-codecs.sh [--sctp|--scatter] [--check]" >&2; exit 2 ;;
esac
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}
nice -n 10 cargo build --locked --manifest-path rust/Cargo.toml --example codec_bench --profile "$profile" "${build[@]}"
runner=(nice -n 10)
if [[ -n ${CODEC_CPU:-} ]]; then
  [[ $CODEC_CPU =~ ^[0-9]+$ ]] || { echo 'CODEC_CPU must be one logical CPU number' >&2; exit 2; }
  runner+=(taskset -c "$CODEC_CPU")
fi
"${runner[@]}" "${CARGO_TARGET_DIR:-$PWD/rust/target}/${profile/dev/debug}/examples/codec_bench" "$source_arg" "$@"
