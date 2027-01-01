// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {existsSync, readFileSync} from "node:fs";
import test from "node:test";
import { Reader, varintBytes } from "../src/grpc-dc-protobuf.js";
import { EchoRequest } from "../examples/echo_pb.js";
import {memoryDataChannelPair} from "../index.js";
import {encodeFrame, decodeFrame, FrameType, headersFrame, parseHeaders, statusFrame, parseStatus, StatusCode, StatusError, encodeTimeout, parseTimeout, parseTraceparent} from "../src/codec.js";
import {adaptRpcSession, createRustHost, installRustControl, loadRpcSession, SessionOp} from "../src/rust_backend.js";

const base = new URL("../../browser-test/dc_connect_gen/", import.meta.url);
const skip = !existsSync(new URL("dc_connect_wasm.js", base)) && "build with make wasm-connect-gen";
const open = id => encodeFrame(FrameType.HEADERS, id, new TextEncoder().encode('{"path":"/test"}'));
const next = dc => new Promise(resolve => {
  const onMessage = event => {
    dc.removeEventListener("message", onMessage);
    resolve(decodeFrame(event.data));
  };
  dc.addEventListener("message", onMessage);
});

test("Rust VM adapters preserve full-width values and exact timeout parts", {skip}, async () => {
  const core = await import(new URL("dc_connect_wasm.js", base));
  await core.default({module_or_path: readFileSync(new URL("dc_connect_wasm_bg.wasm", base))});
  const host = createRustHost(core);
  assert.deepEqual([...host.timeoutParts("1001n")], [0, 1001]);
  assert.deepEqual([...host.timeoutParts("12345678u")], [12, 345678000]);
  assert.deepEqual([...host.timeoutParts("99999999H")], [359999996400, 0]);
  assert.equal(host.timeoutParts("1x").length, 0);
  const count = data => new DataView(data.buffer, data.byteOffset).getInt32(0, true);
  const frame = host.frameWrite(FrameType.DATA, 0xffffffff, 513);
  assert.equal(count(frame), 9);
  assert.equal(host.frameRead(frame.subarray(4), 522), FrameType.DATA * 2 ** 32 + 0xffffffff);
  assert.equal(host.frameRead(frame.subarray(4), 521), -2);
  assert.equal(count(host.frameWrite(FrameType.DATA, 0, 0xffffffff)), -3);
  assert.equal(count(host.frameWrite(255, 0, 0)), -4);
  const max = host.pbWrite(-1, -1);
  assert.deepEqual([...max], [...Array(9).fill(255), 1]);
  const prefix = host.pbScan(max, max.length, 0);
  assert.equal(count(prefix), 10);
  assert.equal(new DataView(prefix.buffer).getBigUint64(12, true), 0xffffffffffffffffn);
  assert.ok(count(host.pbScan(max.subarray(0, 9), 9, 0)) < 0);
  assert.equal(count(host.pbScan(Uint8Array.of(10, 100), 102, -1)), 102);

  const {invoke} = host;
  assert.equal(invoke("timeoutParts", "12345678u"), "12 345678000");
  assert.equal(invoke("timeoutParts", "invalid"), "");
  assert.equal(invoke("timeoutEncode", "1234"), "1234m");
  assert.equal(invoke("traceparent", "-"), "-1");
  assert.equal(invoke("json", "", 1), "");
  const data = Buffer.from(invoke("frameWrite", "", FrameType.DATA, -1, 513), "base64");
  assert.equal(count(data), 9);
  assert.equal(invoke("frameRead", data.subarray(4).toString("base64"), 522),
    String(FrameType.DATA * 2 ** 32 + 0xffffffff));
  const bits = invoke("pbWrite", "", 0xffffffff, -1);
  assert.equal(bits, Buffer.from(max).toString("base64"));
  const scan = Buffer.from(invoke("pbScan", bits, 10, 0), "base64");
  assert.deepEqual(scan, Buffer.from(prefix));
  assert.throws(() => invoke("__proto__"), TypeError);
});

test("Wasm controls preserve sub-ms deadlines and are scoped to the installed SDK", {skip}, async () => {
  const ids="0123456789abcdef0123456789abcdef-f0123456789abcde";
  const restore=await installRustControl(base);
  try {
    await assert.rejects(installRustControl(base), /already installed/);
    for (const [text,ms] of [["0n",0],["1n",0.000001],["1001u",1.001],["99999999H",359999996400000],
                             ["1x",null],["-1S",null],["3.5m",null],["1m\u0000",null]]) {
      assert.equal(parseTimeout(text),ms,text);
    }
    for (const [ms,wire] of [[-1,"0m"],[0.5,"1m"],[1.5,"2m"],[1e10,"10000000S"],
                             [Infinity,"99999999H"],[NaN,"99999999H"]]) {
      assert.equal(encodeTimeout(ms),wire);
    }
    assert.deepEqual(parseTraceparent("02-"+ids+"-03-extension"),
      {traceId:ids.slice(0,32),spanId:ids.slice(33),sampled:true});
    assert.equal(parseTraceparent("00-"+ids+"-ff-extension"),null);
    assert.equal(parseTraceparent("00-"+ids.toUpperCase()+"-00"),null);
  } finally {
    restore();
  }
  const second=await installRustControl(base);
  try {
    restore();
    await assert.rejects(installRustControl(base), /already installed/);
  } finally {
    second();
  }
  assert.equal(parseTimeout("1m"),1);
});

test("Rust JSON reads status and metadata as UTF-8 without changing standalone frames", {skip}, async () => {
  const message = "\uFEFFquota: \u0000 \"雪\" ☃ \n";
  const metadata = {["__proto__"]:"own", ["x-bin"]:"AP8=", empty:"", alpha:"a\u0000b"};
  const status = new StatusError(StatusCode.RESOURCE_EXHAUSTED, message);
  const frames = () => [headersFrame(1, "/rpc/测试", metadata), headersFrame(1, null),
    statusFrame(FrameType.TRAILERS, 1, status, metadata), statusFrame(FrameType.RST, 1, status)];
  function check([h, empty, trailer, rst]) {
    const unpack = raw => decodeFrame(raw).payload;
    assert.deepEqual(parseHeaders(unpack(h)), {path:"/rpc/测试", metadata});
    assert.deepEqual(parseHeaders(unpack(empty)), {path:null, metadata:{}});
    const error = parseStatus(unpack(trailer));
    assert.equal(error.code, status.code);
    assert.equal(error.statusMessage, message);
    assert.deepEqual(error.trailers, metadata);
    assert.equal(parseStatus(unpack(rst)).statusMessage, message);
  }
  const local = frames();
  const restore = await installRustControl(base);
  let linked;
  try {
    check(local);
    linked = frames();
    check(linked);
    const bytes = text => new TextEncoder().encode(text);
    for (const invalid of ['[]', '{"metadata":{"x":1}}', '{"path":[]}', '{"path":false}']) {
      assert.throws(() => parseHeaders(bytes(invalid)), /malformed HEADERS/);
    }
    assert.deepEqual(parseStatus(bytes('{"code":0}'), true), {code:0, trailers:{}});
    for (const invalid of ['[0]', '{"code":17}', '{"code":4,"code":0}', '{"code":-1}']) {
      assert.equal(parseStatus(bytes(invalid)).code, StatusCode.INTERNAL);
    }
    assert.throws(() => statusFrame(FrameType.RST, 1, {code:256}), /invalid status/);
    assert.throws(() => headersFrame(1, "/", {key:123}), /string metadata/);
  } finally {
    restore();
  }
  check(linked);
  assert.deepEqual(frames(), local);
});

test("SDK protobuf holds payloads locally and scopes the Rust wire functions", {skip}, async () => {
  const restore = await installRustControl(base);
  const core = await import(new URL("dc_connect_wasm.js", base));
  const message = new EchoRequest({message: "x".repeat(1 << 16), count: -123});
  try {
    assert.throws(() => Reader.installWire(core), /already installed/);
    assert.throws(() => EchoRequest.decode(Uint8Array.of(10, 8, 1)), /truncated field/);
    assert.throws(() => EchoRequest.decode(Uint8Array.of(8, ...Array(9).fill(255), 2)), /overflow/);
    const group = new Reader(Uint8Array.of(11, 16, 1, 12)).field(true);
    assert.deepEqual([...group[2]], [16, 1]);
    assert.deepEqual([...group[3]], [11, 16, 1, 12]);
    assert.deepEqual([...varintBytes(-1n)], [...Array(9).fill(255), 1]);
  } finally {
    restore();
  }

  let reads = 0, writes = 0, largest = 0;
  const release = Reader.installWire({
    rpcPbScan(prefix, total, wire, result) {
      reads++;
      largest = Math.max(largest, prefix.length);
      return core.rpcPbScan(prefix, total, wire, result);
    },
    rpcPbWrite(value, out) {
      writes++;
      return core.rpcPbWrite(value, out);
    },
  });
  try {
    // A collision with an existing helper must roll back control installation.
    await assert.rejects(installRustControl(base), /already installed/);
    const encoded = EchoRequest.encode(message);
    const padded = new Uint8Array(encoded.length + 4);
    padded.set(encoded, 3);
    const input = padded.subarray(3, 3 + encoded.length);
    assert.deepEqual(EchoRequest.decode(input), message);
    const payload = new Reader(input).field()[2];
    assert.equal(payload.buffer, padded.buffer);
    assert.equal(payload.byteLength, message.message.length);
    assert.equal(largest, 20);
    assert.ok(writes > 0 && reads >= 3);
  } finally {
    release();
  }
  const linked = await installRustControl(base);
  release();
  try {
    assert.throws(() => Reader.installWire(core), /already installed/);
  } finally {
    linked();
  }
});

test("Rust session returns stream resets to both peers and preserves other calls",
     {skip, timeout: 5000}, async t => {
  const [a,b] = memoryDataChannelPair();
  const session = await loadRpcSession(base, true, 1);
  const server = adaptRpcSession(a, session);
  t.after(() => server.close());
  const starting = next(server);
  b.send(open(1));
  assert.equal((await starting).streamId, 1);
  const sent = next(b), local = next(server);
  b.send(open(3));
  const reset = await sent;
  assert.deepEqual(await local, reset);
  assert.equal(reset.type, FrameType.RST);
  assert.equal(reset.streamId, 3);
  assert.equal(parseStatus(reset.payload).code, StatusCode.RESOURCE_EXHAUSTED);
  assert.equal(session.step(SessionOp.Active).code, 1);
  server.send(encodeFrame(FrameType.TRAILERS, 1));
  assert.equal(session.step(SessionOp.Active).code, 0);
  const ready = next(server);
  b.send(encodeFrame(FrameType.DATA, 1));
  b.send(open(5));
  assert.equal((await ready).streamId, 5);
  server.close();
  assert.throws(() => session.step(SessionOp.Active), /disposed/);
});

test("failed send, invalid arguments and unreliable channels clean up",
     {skip, timeout: 5000}, async t => {
  const [a,b] = memoryDataChannelPair();
  t.after(() => a.close());
  await assert.rejects(loadRpcSession(base, 1, 1), /incoming/);
  await assert.rejects(loadRpcSession(base, false, 257), /limit/);
  const unusable = await loadRpcSession(base, true);
  b.ordered = false;
  assert.throws(() => adaptRpcSession(b, unusable), /reliable/);
  assert.throws(() => unusable.step(SessionOp.Active), /disposed/);
  const session = await loadRpcSession(base, false, 1);
  const client = adaptRpcSession(a, session);
  const send = a.send;
  a.send = () => { throw Error("full"); };
  assert.throws(() => client.send(open(1)), /full/);
  assert.equal(session.step(SessionOp.Active).code, 0);
  a.send = send;
  const result = next(b);
  client.send(open(3));
  assert.equal((await result).streamId, 3);
  assert.equal(session.step(SessionOp.Active).code, 1);
  assert.throws(() => session.step(SessionOp.Open), /invalid/);
});

test("Wasm protobuf guard rejects bad DATA on both sides and releases the call",
     {skip, timeout: 5000}, async t => {
  const [a,b] = memoryDataChannelPair();
  const session = await loadRpcSession(base, true, 1);
  session.step(SessionOp.PbGuard, 0, 1);
  const server = adaptRpcSession(a, session);
  t.after(() => server.close());
  const started = next(server);
  b.send(open(1));
  assert.equal((await started).streamId, 1);
  for (const data of [[], [8, 129, 0], [10, 1, 0]]) {
    const received = next(server);
    b.send(encodeFrame(FrameType.DATA, 1, Uint8Array.from(data)));
    assert.deepEqual([...(await received).payload], data);
  }
  const sent = next(b), local = next(server);
  b.send(encodeFrame(FrameType.DATA, 1, Uint8Array.of(10, 2, 1)));
  const reset = await sent;
  assert.deepEqual(await local, reset);
  assert.equal(reset.type, FrameType.RST);
  assert.equal(parseStatus(reset.payload).code, StatusCode.INVALID_ARGUMENT);
  assert.equal(session.step(SessionOp.Active).code, 0);
});
