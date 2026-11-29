// dc-connect Wasm parity test: the Rust mux compiled to
// wasm32 (crates/dc-connect-wasm) runs the same
// conversation as the Rust/Go/JS mux tests — client and
// server muxes exchanging frames, half-close semantics
// included — asserted from JS through the wasm-bindgen
// surface. Glue is generated outside the tree:
//
//   (cd crates/dc-connect-wasm && cargo build --release \
//     --target wasm32-unknown-unknown && wasm-bindgen \
//     --target web --out-dir ../../browser-test/dc_connect_gen \
//     target/wasm32-unknown-unknown/release/dc_connect_wasm.wasm)
//
// Without the glue this suite skips.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const gluePath = new URL(
  "../../browser-test/dc_connect_gen/dc_connect_wasm.js",
  import.meta.url,
);
const skip = !existsSync(gluePath);
let wasm = null;
if (!skip) {
  const glue = await import(gluePath.href);
  const wasmBytes = readFileSync(
    new URL(
      "../../browser-test/dc_connect_gen/dc_connect_wasm_bg.wasm",
      import.meta.url,
    ),
  );
  await glue.default({ module_or_path: wasmBytes });
  wasm = glue;
}

test("wasm mux conversation parity", { skip }, () => {
  const { ConnectMux, codeString } = wasm;
  const client = new ConnectMux(true);
  const server = new ConnectMux(false);

  const opened = client.openStream(
    JSON.stringify({ path: "/eliza.v1.ElizaService/Chat", kind: "streaming" }),
  );
  assert.equal(opened.stream, 1);
  let ev = server.onMessage(opened.frame);
  assert.equal(ev.kind, "headers");
  assert.match(ev.endJson, /ElizaService\/Chat/);

  ev = server.onMessage(client.dataFrame(1, new TextEncoder().encode("hello")));
  assert.equal(ev.kind, "data");
  assert.equal(new TextDecoder().decode(ev.payload), "hello");

  // Half-close: server sees end, replies still route.
  ev = server.onMessage(client.halfCloseFrame(1));
  assert.equal(ev.kind, "end");
  ev = client.onMessage(server.dataFrame(1, new TextEncoder().encode("reply")));
  assert.equal(ev.kind, "data");
  ev = client.onMessage(server.endFrame(1, "{}"));
  assert.equal(ev.kind, "end");

  assert.equal(codeString(3), "invalid_argument");
});
