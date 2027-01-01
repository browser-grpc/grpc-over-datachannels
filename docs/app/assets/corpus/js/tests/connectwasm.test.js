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

  // A reader can see rejection before the writer finishes its request.
  const early = client.openStream(JSON.stringify({ path: "/echo.Echo/Nope" }));
  assert.equal(server.onMessage(early.frame).kind, "headers");
  const error = JSON.stringify({error: {code: "unimplemented", message: "missing"}});
  const reply = client.onMessage(server.endFrame(early.stream, error));
  assert.equal(reply.kind, "end");
  assert.equal(JSON.parse(reply.endJson).error.code, "unimplemented");
  assert.equal(server.onMessage(client.halfCloseFrame(early.stream)).kind, "unknown");
  assert.throws(() => client.halfCloseFrame(early.stream), /closed stream/);
  assert.equal(client.onClose().length, 0);
  assert.equal(server.onClose().length, 0);

  assert.equal(codeString(3), "invalid_argument");
});

test("generated endpoint frames interoperate with the independent JS mux", { skip }, async () => {
  const { MuxClient } = await import("../src/connectmux.js");
  const { decodeFrame, encodeFrame, headersFrame, statusFrame, FrameType } = await import("../src/codec.js");
  const path = "/example.Test/Check";
  const binding = JSON.stringify({version: 1, transport: "all", methods: [{path, kind: "unary"}]});
  const server = new wasm.ConnectAdapter(binding, false);
  const frames = [];
  let deliver;
  const client = new MuxClient({ send: b => frames.push(b), onMessage: fn => deliver = fn });
  try {
    const stream = client.open(path, "unary", [["hello", "world"]]);
    client.sendData(stream, Uint8Array.of(0, 42));
    client.halfClose(stream);
    const decoded = frames.map(f => decodeFrame(server.decode(f)));
    assert.deepEqual(decoded.map(f => f.type), [FrameType.HEADERS, FrameType.DATA, FrameType.HALF_CLOSE]);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(decoded[0].payload)), { path, metadata: {hello: "world"} });
    assert.deepEqual(decoded[1].payload, Uint8Array.of(0, 42));
    deliver(server.encode(headersFrame(stream, null, { greeting: "ok" })));
    deliver(server.encode(encodeFrame(FrameType.DATA, stream, decoded[1].payload)));
    deliver(server.encode(statusFrame(FrameType.TRAILERS, stream, {code: 0, message: ""}, {done: "yes"})));
    const events = [];
    for await (const ev of client.events(stream)) events.push(ev);
    assert.deepEqual(events.map(e => e.kind), ["headers", "data", "end"]);
    assert.deepEqual(events[0].headers.greeting, ["ok"]);
    assert.deepEqual(events[1].payload, Uint8Array.of(0, 42));
    assert.deepEqual(events[2].end.metadata.done, ["yes"]);
    assert.throws(() => server.decode(new Uint8Array(7)));
  } finally {
    server.free();
  }
});

test("wasm dataFrame owns its output and respects JS view boundaries", { skip }, () => {
  const mux = new wasm.ConnectMux(true);
  try {
    for (const n of [0, 1, 65536]) {
      const input = new Uint8Array(n + 8).fill(71);
      const view = input.subarray(4, 4 + n).fill(82);
      const expected = new Uint8Array(n + 9).fill(82);
      const fields = new DataView(expected.buffer);
      fields.setUint32(0, 0x01020304);
      fields.setUint8(4, 0);
      fields.setUint32(5, n);
      const frame = mux.dataFrame(0x01020304, view);
      assert.deepEqual(mux.dataFrame(0x01020304, view.slice().buffer), expected);
      assert.deepEqual(mux.dataFrame(0x01020304, Array.from(view)), expected);
      input.fill(0);
      assert.deepEqual(frame, expected);
    }
  } finally {
    mux.free();
  }
});
