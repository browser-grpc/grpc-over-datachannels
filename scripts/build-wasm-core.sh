#!/usr/bin/env bash
# A path dependency outside the Cargo workspace puts its absolute location in
# crate metadata, even with rustc path remapping. Give each locked adapter and
# its dependency a common workspace without changing the native workspaces.
set -euo pipefail
cd "$(dirname "$0")/.."
name=${1:-}
package=dc-$name-wasm
adapter=crates/$package
output=browser-test/dc_${name}_gen
features=()
case "$name" in
  sctp|ice|dtls) dependency=webrtc/rust ;;
  connect) dependency=crates/dc-connect ;;
  bridge) dependency=rust ;;
  rust)
    dependency=rust
    adapter=wasm/rust
    package=grpc-dc-wasm-rust
    output=browser-test/wasm_rust_gen
    if [[ ${WASM_LINKED:-0} == 1 ]]; then
      output=browser-test/linked_gen/wasm_rust_gen
      features=(--features wasm-coverage)
    fi
    ;;
  *) echo 'Expected sctp, ice, dtls, connect, bridge or rust' >&2; exit 2 ;;
esac
target=$PWD/$adapter/target
workspace=$(mktemp -d "${TMPDIR:-/tmp}/dc-wasm.XXXXXXXX")
trap 'rm -r -- "$workspace"' EXIT
for crate in "$adapter" "$dependency"; do
  mkdir -p "$workspace/$crate"
  # Cargo reads profiles only from the workspace root. Preserve the
  # adapter's release profile there and omit member-only test profiles.
  awk '/^\[/ {profile = /^\[profile\./} !profile' "$crate/Cargo.toml" > "$workspace/$crate/Cargo.toml"
  ln -s "$PWD/$crate/src" "$workspace/$crate/src"
done
if [[ $dependency == webrtc/rust ]]; then
  ln -s "$PWD/crates/wasm-support" "$workspace/crates/wasm-support"
fi
# The native runtime also declares optional native services, examples and
# test-only path dependencies. Both browser adapters use the default runtime
# for wasm32. Keep the exact dependency versions from each lockfile.
if [[ $dependency == rust ]]; then
  awk '
    /^\[/ { keep = /^\[(package|lib|dependencies|features)\]$/ || /^\[target\./ }
    /^\[features\]/ { features=1; print; next }
    /^\[/ { features=0 }
    keep && features && /^[a-z]/ { print $1 " = []"; next }
    keep && !/optional *= *true/ { print }
  ' rust/Cargo.toml > "$workspace/rust/Cargo.toml"
fi
cp "$adapter/Cargo.lock" "$workspace/"
{
  printf '[workspace]\nresolver = "2"\nmembers = ["%s", "%s"]\n' "$adapter" "$dependency"
  awk '/^\[/ {release = /^\[profile\.release(\.|\])/} release' "$adapter/Cargo.toml"
} > "$workspace/Cargo.toml"
(
  cd "$workspace"
  cargo build --locked --release --target wasm32-unknown-unknown --target-dir "$target" -p "$package" "${features[@]}"
)
"${WASM_BINDGEN:-wasm-bindgen}" --target web --out-dir "$output" \
  "$target/wasm32-unknown-unknown/release/${package//-/_}.wasm"
