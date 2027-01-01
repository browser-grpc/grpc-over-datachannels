// Struct corpus driver (js): generated struct codec vs Go golden.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Outer, Inner, Hue, WireSample } from "./msgs_pb.js";
import { P2 } from "./msgs2_pb.js";

if (process.env.GRPC_DC_CORPUS_CORE) {
  const { installRustControl, installGoStructCodec } = await import("../src/rust_backend.js");
  const { installStructTranscoder } = await import("../src/structdc.js");
  const { Reader } = await import("../src/grpc-dc-protobuf.js");
  const proof = process.env.GRPC_DC_CORPUS_PROOF;
  const calls = { scan: 0, write: 0, structEncode: 0, structDecode: 0 };
  const releaseBridge = await installGoStructCodec(new URL("../dc_bridge_gen/", process.env.GRPC_DC_CORPUS_CORE));
  const releaseStruct = installStructTranscoder((descriptor, name, input, encode) => {
    const out = globalThis.grpcDcStructTranscode(descriptor, name, input, encode);
    if (typeof out === "string") throw Error(out);
    calls[encode ? "structEncode" : "structDecode"]++;
    return out;
  });
  // Count calls into the actual Wasm module without changing the installed SDK.
  const install = Reader.installWire;
  if (proof) Reader.installWire = core => install({
    rpcPbWrite(...args) { calls.write++; return core.rpcPbWrite(...args); },
    rpcPbScan(...args) { calls.scan++; return core.rpcPbScan(...args); },
  });
  try {
    const restore = await installRustControl(process.env.GRPC_DC_CORPUS_CORE);
    process.once("exit", () => {
      restore();
      releaseStruct();
      releaseBridge();
      if (proof) writeFileSync(proof, JSON.stringify(calls));
    });
  } finally {
    Reader.installWire = install;
  }
}

const goldenHex = process.argv[2];
const golden = Uint8Array.from(Buffer.from(goldenHex, "hex"));
const hexOf = (b) => Buffer.from(b).toString("hex");

for (const [path, Message] of [[process.argv[4], Inner], [process.argv[5], WireSample]]) {
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    const [input, expected] = line.split(" ");
    const read = () => Message.decode(Uint8Array.from(Buffer.from(input, "hex")));
    if (expected === "-") assert.throws(read, Error, input);
    else assert.equal(hexOf(Message.encode(read())), expected, Message.name + " protobuf round trip");
  }
}

const inner = (v, n = 0) => new Inner({ v, n });
const m = new Outer({
  inner: inner("x", -3),
  hue: Hue.RED,
  nums: [1, -2, 300],
  byName: new Map([["b", inner("second")], ["a", inner("first", 9)]]),
  s: "picked",
  blob: new Uint8Array([1, 2, 3]),
  names: ["n1", "n2"],
  inners: [inner("i1"), inner("i2"), inner("i3")],
  byId: new Map([[7, "seven"], [2, "two"]]),
  score: 3.5,
  ratio: 0.25,
  flag: true,
  stamp: 123456789n,
  delta: -77,
});

const got = Outer.encodeStruct(m);
if (hexOf(got) !== goldenHex) {
  console.log(`MARSHAL_MISMATCH\n got ${hexOf(got)}\nwant ${goldenHex}`);
  process.exit(1);
}
const back = Outer.decodeStruct(golden);
if (hexOf(Outer.encodeStruct(back)) !== goldenHex) {
  console.log("ROUNDTRIP_MISMATCH");
  process.exit(1);
}

// Proto2 shape (msgs2.proto): explicit defaults, unpacked
// repeated, extension field merged as extNote. Decode is into
// the zero value: decodeStruct must not apply proto2 defaults,
// or absent fields (enabled=false) would be manufactured.
const golden2Hex = process.argv[3];
const golden2 = Uint8Array.from(Buffer.from(golden2Hex, "hex"));
const p2 = new P2({
  name: "req",
  count: 42,
  greeting: "hi",
  enabled: false,
  ratio: 2.5,
  nums: [5, -6],
  extNote: "note!",
});
const got2 = P2.encodeStruct(p2);
if (hexOf(got2) !== golden2Hex) {
  console.log(`P2_MARSHAL_MISMATCH\n got ${hexOf(got2)}\nwant ${golden2Hex}`);
  process.exit(1);
}
const back2 = P2.decodeStruct(golden2);
if (hexOf(P2.encodeStruct(back2)) !== golden2Hex) {
  console.log("P2_ROUNDTRIP_MISMATCH");
  process.exit(1);
}
console.log("DECODE_OK");
