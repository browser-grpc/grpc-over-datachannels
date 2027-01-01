import assert from "node:assert/strict";
import test from "node:test";

import { Channel, Server, StatusCode, memoryDataChannelPair } from "../index.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";

function handlers() {
  return {
    async unary(req) {
      return new EchoResponse({ message: `echo: ${req.message}`, index: 0 });
    },
    async *serverStream(req) {
      for (let i = 0; i < Math.max(0, req.count); i++) {
        yield new EchoResponse({ message: req.message, index: i });
      }
    },
    async clientStream(requests) {
      const parts = [];
      for await (const req of requests) parts.push(req.message);
      return new EchoResponse({ message: parts.join("+"), index: parts.length });
    },
    async *bidi(requests) {
      let index = 0;
      for await (const req of requests) {
        yield new EchoResponse({ message: req.message, index: index++ });
      }
    },
  };
}

function setup(clientStruct, serverStruct) {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.setStructCodec(serverStruct);
  server.addService(createEchoService(handlers()));
  server.serve(b);
  const channel = new Channel(a);
  channel.setStructCodec(clientStruct);
  return new EchoClient(channel);
}

const req = (message, count = 0) => new EchoRequest({ message, count });

test("struct codec: struct<->struct all shapes", async () => {
  const client = setup(true, true);

  const unary = await client.unary(req("hello"));
  assert.equal(unary.message, "echo: hello");

  const got = [];
  for await (const resp of await client.serverStream(req("tick", 3))) got.push(resp);
  assert.equal(got.length, 3);

  const joined = await client.clientStream([req("a"), req("b")]);
  assert.equal(joined.message, "a+b");

  const echoed = [];
  for await (const resp of await client.bidi([req("x"), req("y")])) echoed.push(resp.message);
  assert.deepEqual(echoed, ["x", "y"]);
});

test("struct codec: wire bytes carry DCS1 magic and roundtrip", () => {
  const bytes = EchoRequest.encodeStruct(req("hello"));
  assert.ok(bytes.length > 4);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x44, 0x43, 0x53, 0x31]);
  const back = EchoRequest.decodeStruct(bytes);
  assert.equal(back.message, "hello");
});

test("struct codec: struct client vs protobuf server fails UNIMPLEMENTED", async () => {
  const client = setup(true, false);
  await assert.rejects(client.unary(req("hello")), (e) => e.code === StatusCode.UNIMPLEMENTED);
});

test("struct codec: plain client vs struct server succeeds", async () => {
  const client = setup(false, true);
  const resp = await client.unary(req("hello"));
  assert.equal(resp.message, "echo: hello");
});

test("DCS1 scans nested groups once and preserves unknown bytes", async () => {
  const {decodeGenericS} = await import("../src/structdc.js");
  const {FieldType} = await import("../src/dynamic.js");
  const inner = [0x0b, 0x10, 9, 0x0c, 0x12, 2, 0x0c, 0x0b];
  const bytes = Uint8Array.of(0xa3, 1, ...inner, 0xa4, 1, 8, 5);
  const model = {fields: new Map([[20, {type:FieldType.GROUP}], [1, {type:FieldType.INT32}]])};
  const decoded = decodeGenericS(model, bytes);
  assert.deepEqual([...decoded.get(20)], inner);
  assert.equal(decoded.get(1), 5n);
  const unknown = decodeGenericS({fields:new Map()}, bytes).unknown;
  const before = bytes.slice();
  bytes.fill(0);
  assert.deepEqual(unknown, [before.slice(0, -2), before.slice(-2)]);
  for (const broken of [[11], [11, 20], [12], [11, 18, 3, 12], Array(101).fill(11)]) {
    assert.throws(() => decodeGenericS(model, Uint8Array.from(broken)),
      error => error.code === StatusCode.INVALID_ARGUMENT);
  }
});

test("dynamic and DCS1 use one field reader for packed, signed and invalid input", async () => {
  const {FieldType:T, decodeGeneric, encodeGeneric} = await import("../src/dynamic.js");
  const {decodeGenericS, encodeGenericS} = await import("../src/structdc.js");
  const model = {fields:new Map([
    [1, {number:1,type:T.SFIXED32,repeated:true}],
    [2, {number:2,type:T.SFIXED64,repeated:true}],
    [3, {number:3,type:T.SINT64,repeated:true}],
    [4, {number:4,type:T.STRING}],
  ])};
  const data = Uint8Array.of(10,8, 0,0,0,0, 255,255,255,255,
    18,8, 254,255,255,255,255,255,255,255, 26,3,1,2,3, 34,4,239,187,191,97);
  const typed = decodeGenericS(model, data);
  const dynamic = decodeGeneric(model, data);
  assert.deepEqual(typed.getAll(1), [0n,-1n]);
  assert.deepEqual(typed.getAll(2), [-2n]);
  assert.deepEqual(dynamic.getAll(1), [0,-1]);
  assert.deepEqual(dynamic.getAll(2), [-2]);
  assert.deepEqual(dynamic.getAll(3), [-1,1,-2]);
  assert.equal(dynamic.get(4), "\ufeffa");
  assert.deepEqual(encodeGenericS(model, typed), encodeGeneric(model, dynamic));
  for (const decode of [decodeGeneric,decodeGenericS]) {
    for (const bytes of [[10,3,0,0,0],[18,1,1],[26,1,128],[8,9],[34,1,255]]) {
      assert.throws(()=>decode(model, Uint8Array.from(bytes)),{code:StatusCode.INVALID_ARGUMENT});
    }
  }
});

test("DCS1 and dynamic messages share the 64-level Rust nesting limit", async () => {
  const {FieldType:T, GenericMessage, decodeGeneric, encodeGeneric} = await import("../src/dynamic.js");
  const {decodeStruct, encodeStruct} = await import("../src/structdc.js");
  const node = {fullName:".test.Node",fields:new Map([
    [1,{number:1,type:T.MESSAGE,typeName:".test.Node"}],
  ])};
  const file = {messages:new Map([[node.fullName,node]])};
  let message = new GenericMessage(node);
  for (let i=1; i<64; i++) message = new GenericMessage(node).set(1,message);
  for (const [encode,decode] of [[encodeGeneric,decodeGeneric],[encodeStruct,decodeStruct]]) {
    const data = encode(node,message,file);
    let back = decode(node,data,file);
    for (let i=1; i<64; i++) back=back.get(1);
    assert.equal(back.get(1),undefined);
    assert.throws(()=>encode(node,new GenericMessage(node).set(1,message),file),
      {code:StatusCode.RESOURCE_EXHAUSTED});
  }
});

test("DCS1 checks fixed slots, variable tables and the unknown tail", async () => {
  const {FieldType:T, GenericMessage} = await import("../src/dynamic.js");
  const {decodeStruct, encodeStruct} = await import("../src/structdc.js");
  const model = {fullName:".test.Msg",fields:new Map([
    [1, {number:1,type:T.STRING,repeated:true}],
    [2, {number:2,type:T.INT32,repeated:true}],
  ])};
  const input = new GenericMessage(model).add(1,"abc").add(1,"").add(2,-1n);
  input.unknown.push(Uint8Array.of(24,1));
  const data = encodeStruct(model,input);
  assert.deepEqual(decodeStruct(model,data).getAll(1), ["abc",""]);
  function reject(bytes) {
    assert.throws(()=>decodeStruct(model,bytes), {code:StatusCode.INVALID_ARGUMENT});
  }
  for (const [offset,value] of [[16,1],[20,0xffffffff],[24,32],[28,0xffffffff],[32,32],[40,49]]) {
    const changed = data.slice();
    new DataView(changed.buffer).setUint32(offset,value,true);
    reject(changed);
  }
  const duplicate = data.slice();
  duplicate[duplicate.length-2]=16;
  reject(duplicate);
  const short = data.slice(0,17);
  new DataView(short.buffer).setUint32(4,short.length,true);
  reject(short);
});
