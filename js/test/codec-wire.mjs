// An independent observer on the wire, outside both endpoint adapters.
// It uses the JS layout implementation and ordinary generated Echo types.
import assert from "node:assert/strict";
import { decodeFrame, parseHeaders, parseStatus } from "../src/codec.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";

const minimum = {Unary:[1,1], ServerStream:[1,3], ClientStream:[2,1], Bidi:[2,2]};

export function codecObserver(codec) {
  assert.ok(["protobuf","dcs1"].includes(codec), "unknown matrix codec");
  const calls = new Map(), successful = {}, schemas = new Map();
  let bytes = 0, frames = 0, resets = 0;
  function observe(request, raw) {
    const {type,streamId:id,payload} = decodeFrame(raw);
    if (type === 1 && request) {
      const {path, metadata} = parseHeaders(payload);
      const marker = metadata["dc-codec"];
      if (codec === "dcs1") {
        assert.match(marker ?? "", /^struct-v1\/[0-9a-f]{64}$/, "schema-qualified DCS1 header");
        if (schemas.has(path)) assert.equal(marker,schemas.get(path));
        schemas.set(path,marker);
      } else assert.equal(marker,undefined,"unexpected protobuf codec header");
      calls.set(id, {name:path.split("/").at(-1), counts:[0,0]});
    } else if (type === 2) {
      const call = calls.get(id);
      assert.ok(call, "DATA without request headers");
      const isStruct = Buffer.from(payload.subarray(0,4)).toString("ascii") === "DCS1";
      assert.equal(isStruct,codec === "dcs1","wrong DATA encoding for " + call.name);
      const Message = request ? EchoRequest : EchoResponse;
      const msg = isStruct ? Message.decodeStruct(payload) : Message.decode(payload);
      assert.equal(typeof msg.message,"string");
      call.counts[request ? 0 : 1]++;
      bytes += payload.length;
      frames++;
    } else if (type === 3 && !request && parseStatus(payload).code === 0) {
      const call = calls.get(id);
      if (call && Object.hasOwn(minimum,call.name) && !successful[call.name]) {
        successful[call.name] = call.counts.slice();
      }
    } else if (type === 5) resets++;
  }
  function finish() {
    for (const [mode, counts] of Object.entries(minimum)) {
      assert.ok(counts.every((n,i) => successful[mode]?.[i] >= n),
        "missing successful request/response DATA for " + mode + " " + JSON.stringify(successful));
    }
    if (codec === "dcs1") assert.ok(new Set(schemas.values()).size >= 4,"missing per-method schemas");
    return {codec,successful,frames,bytes,resets};
  }
  return {observe,finish};
}

export function codecCommand(command, codec, role) {
  const {CODEC_ADAPTER, DCS1_BINDING} = process.env;
  if (!CODEC_ADAPTER || (codec === "dcs1" && !DCS1_BINDING)) throw Error("use scripts/test-codec-matrix.sh");
  const session = process.env.MATRIX_SESSION === "1";
  if (session && !["client","server"].includes(role)) throw Error("session role required");
  return [CODEC_ADAPTER, ...(codec === "dcs1" ? ["--dcs1",DCS1_BINDING] : []),
    ...(session ? ["--session", role, "--check-protobuf", "--check-control"] : []), "--", ...command];
}
