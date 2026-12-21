#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# The Go endpoint package links these cores at the per-crate release paths.
for core in sctp dtls ice; do
  dir="crates/dc-$core-ffi"
  cargo build --manifest-path "$dir/Cargo.toml" --locked --release --target-dir "$dir/target"
done
