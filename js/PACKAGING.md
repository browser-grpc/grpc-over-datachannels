# Testing the npm tarball

From the repository root, build the WebRTC cores and pack the runtime.
Use Rust with the Wasm target and the same wasm-bindgen CLI version as the crates.

```sh
set -e
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --locked --version 0.2.100
for core in sctp dtls ice; do
  (
    cd "crates/dc-$core-wasm"
    cargo build --locked --release --target wasm32-unknown-unknown
    wasm-bindgen --target web --out-dir "../../browser-test/dc_${core}_gen" \
      "target/wasm32-unknown-unknown/release/dc_${core}_wasm.wasm"
  )
done
npm pack ./js
```

The prepack script stages the Node WebRTC adapters and three Wasm cores.
Install the resulting tarball in an empty directory with `npm install /path/to/grpc-dc-VERSION.tgz`.
Then exercise every public import and initialize the bundled cores.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("node_modules/grpc-dc/package.json"));
for (const key of Object.keys(pkg.exports)) await import(key.replace(/^\./, "grpc-dc"));
const { directListener } = await import("grpc-dc/webrtc_direct");
await (await directListener()).close();
JS
```
