import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  Channel,
  FrameType,
  Server,
  StatusCode,
  StatusError,
  decodeFrame,
  encodeFrame,
  fromHex,
  memoryDataChannelPair,
  toHex,
} from "../index.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../fixtures/vectors.json", import.meta.url), "utf8"),
);

test("golden frame vectors (shared with Racket and Rust)", () => {
  for (const frame of vectors.frames) {
    const payload = frame.payload_utf8
      ? new TextEncoder().encode(frame.payload_utf8)
      : fromHex(frame.payload_hex);
    const encoded = encodeFrame(frame.type, frame.stream, payload);
    assert.equal(toHex(encoded), frame.hex, `encode ${frame.name}`);
    const decoded = decodeFrame(fromHex(frame.hex));
    assert.equal(decoded.type, frame.type);
    assert.equal(decoded.streamId, frame.stream);
    assert.deepEqual(decoded.payload, payload);
  }
  assert.throws(() => decodeFrame(new Uint8Array([1, 2])), (e) => e.code === StatusCode.INVALID_ARGUMENT);
});

test("protobuf golden bytes (shared with Racket and Rust)", () => {
  const encoded = EchoRequest.encode(new EchoRequest({ message: "hi", count: 2 }));
  assert.equal(toHex(encoded), vectors.protobuf.echo_request.hex);
  const decoded = EchoRequest.decode(fromHex(vectors.protobuf.echo_request.hex));
  assert.equal(decoded.message, "hi");
  assert.equal(decoded.count, 2);
  assert.equal(decoded.delayMs, 0);
});

function handlers() {
  return {
    async unary(req, ctx) {
      if (req.message === "fail") {
        throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
      }
      const suffix = ctx.metadata["x-echo"] ? ` [${ctx.metadata["x-echo"]}]` : "";
      return new EchoResponse({ message: `echo: ${req.message}${suffix}`, index: 0 });
    },
    async *serverStream(req) {
      if (req.message === "fail") {
        throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
      }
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

function setup() {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers()));
  server.serve(b);
  return new EchoClient(new Channel(a));
}

const req = (message, count = 0) => new EchoRequest({ message, count });

test("unary round trip", async () => {
  const client = setup();
  const resp = await client.unary(req("hello"));
  assert.equal(resp.message, "echo: hello");
});

test("server streaming", async () => {
  const client = setup();
  const got = [];
  for await (const resp of await client.serverStream(req("tick", 3))) got.push(resp);
  assert.equal(got.length, 3);
  assert.equal(got[2].index, 2);
  assert.ok(got.every((r) => r.message === "tick"));
});

test("breaking a server stream cancels it server-side", async () => {
  let produced = 0;
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService({
    ...handlers(),
    async *serverStream(req) {
      for (let i = 0; i < req.count; i++) {
        produced++;
        yield new EchoResponse({ message: "tick", index: i });
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  }));
  server.serve(b);
  const client = new EchoClient(new Channel(a));
  let seen = 0;
  for await (const _resp of await client.serverStream(req("tick", 1000))) {
    if (++seen === 2) break;
  }
  assert.equal(seen, 2);
  // The break must RST the call: production stops instead of
  // the handler streaming into the void.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const settled = produced;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(produced, settled);
  assert.ok(settled < 100, `server kept producing (${settled})`);
});

test("client streaming", async () => {
  const client = setup();
  async function* reqs() {
    yield req("a");
    yield req("b");
    yield req("c");
  }
  const resp = await client.clientStream(reqs());
  assert.equal(resp.message, "a+b+c");
  assert.equal(resp.index, 3);
});

test("bidi streaming", async () => {
  const client = setup();
  async function* reqs() {
    yield req("x");
    yield req("y");
    yield req("z");
  }
  const got = [];
  for await (const resp of await client.bidi(reqs())) got.push(resp.message);
  assert.deepEqual(got, ["x", "y", "z"]);
});

test("handler error propagates as status", async () => {
  const client = setup();
  await assert.rejects(client.unary(req("fail")), (e) => {
    assert.equal(e.code, StatusCode.INVALID_ARGUMENT);
    assert.match(e.message, /asked to fail/);
    return true;
  });
  await assert.rejects(
    (async () => {
      for await (const _ of await client.serverStream(req("fail", 1))) {
        // unreachable: first read must throw
      }
    })(),
    (e) => e.code === StatusCode.INVALID_ARGUMENT,
  );
});

test("unknown method is UNIMPLEMENTED", async () => {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers()));
  server.serve(b);
  const channel = new Channel(a);
  await assert.rejects(
    channel.unary("/echo.Echo/Nope", req("hi"), EchoRequest, EchoResponse),
    (e) => e.code === StatusCode.UNIMPLEMENTED,
  );
});

test("concurrent unary calls multiplex over one channel", async () => {
  const client = setup();
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) => client.unary(req(`m${i}`))),
  );
  results.forEach((resp, i) => assert.equal(resp.message, `echo: m${i}`));
});

test("cancelled calls send no frames, including abort during client setup", async () => {
  const [a, b] = memoryDataChannelPair();
  const frames = [];
  b.addEventListener("message", ({ data }) => frames.push(data[0]));
  const channel = new Channel(a);
  const client = new EchoClient(channel);
  const controller = new AbortController();
  channel.addInterceptor(() => controller.abort());
  for (const signal of [AbortSignal.abort(), controller.signal]) {
    await assert.rejects(client.unary(req("x"), { signal }), { code: StatusCode.CANCELLED });
  }
  await tick();
  assert.deepEqual(frames, []);
});

test("completed calls release the signal and ignore late abort", async () => {
  const [a, b] = memoryDataChannelPair();
  const controller = new AbortController();
  const { signal } = controller;
  const frames = [];
  b.addEventListener("message", ({ data }) => frames.push(data[0]));
  new Server().addService(createEchoService(handlers())).serve(b);
  const client = new EchoClient(new Channel(a));
  await client.unary(req("ok"), { signal });
  await assert.rejects(client.unary(req("fail"), { signal }), { code: StatusCode.INVALID_ARGUMENT });
  assert.equal(getEventListeners(signal, "abort").length, 0);
  controller.abort();
  await tick();
  assert.ok(!frames.includes(FrameType.RST));
});

test("closing the transport rejects a call waiting for its reply", { timeout: 2000 }, async () => {
  const [a, b] = memoryDataChannelPair();
  const client = new EchoClient(new Channel(a));
  const pending = client.unary(req("x"));
  await tick();
  b.close();
  await assert.rejects(pending, { code: StatusCode.UNAVAILABLE });
});

test("aborting a pending request iterator stops both streaming senders", { timeout: 2000 }, async () => {
  for (const method of ["clientStream", "bidi"]) {
    const [a, b] = memoryDataChannelPair();
    const frames = [];
    b.addEventListener("message", ({ data }) => frames.push(data[0]));
    const client = new EchoClient(new Channel(a));
    const controller = new AbortController();
    let resume;
    let returned = 0;
    let reads = 0;
    const source = {
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (++reads === 1) return new Promise((resolve) => { resume = resolve; });
        return { done: true };
      },
      return() { returned++; return { done: true }; },
    };
    const call = client[method](source, { signal: controller.signal });
    const pending = method === "bidi" ? (await call)[Symbol.asyncIterator]().next() : call;
    await tick();
    controller.abort();
    await assert.rejects(pending, { code: StatusCode.CANCELLED });
    resume({ value: req("late"), done: false });
    await tick();
    assert.equal(returned, 1);
    assert.equal(reads, 1);
    assert.deepEqual(frames, [FrameType.HEADERS, FrameType.RST]);
  }
});

test("concurrent reads resolve in order including end of stream", { timeout: 2000 }, async () => {
  const responses = await setup().serverStream(req("tick", 2));
  const it = responses[Symbol.asyncIterator]();
  const [first, second, last] = await Promise.all([it.next(), it.next(), it.next()]);
  assert.equal(first.value.index, 0);
  assert.equal(second.value.index, 1);
  assert.equal(last.done, true);
});

test("oversized inbound DATA resets only its stream", async () => {
  const { Endpoint } = await import("../src/endpoint.js");
  const { MAX_DATA_PAYLOAD, parseStatus } = await import("../src/codec.js");
  const sent = [];
  const dc = { send: (bytes) => sent.push(decodeFrame(bytes)) };
  const endpoint = new Endpoint(dc);
  const [id, input] = endpoint.openStream();
  const [other, next] = endpoint.openStream();
  const bytes = new Uint8Array(9 + MAX_DATA_PAYLOAD + 1);
  const header = new DataView(bytes.buffer);
  bytes[0] = FrameType.DATA;
  header.setUint32(1, id);
  header.setUint32(5, MAX_DATA_PAYLOAD);
  assert.equal(decodeFrame(bytes.subarray(0, -1)).payload.length, MAX_DATA_PAYLOAD);
  header.setUint32(5, MAX_DATA_PAYLOAD + 1);
  dc.onmessage({ data: bytes });
  await assert.rejects(input[Symbol.asyncIterator]().next(), { code: StatusCode.RESOURCE_EXHAUSTED });
  dc.onmessage({ data: encodeFrame(FrameType.DATA, other, Uint8Array.of(42)) });
  assert.equal((await next[Symbol.asyncIterator]().next()).value.payload[0], 42);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, FrameType.RST);
  assert.equal(sent[0].streamId, id);
  assert.equal(parseStatus(sent[0].payload).code, StatusCode.RESOURCE_EXHAUSTED);
  endpoint.closeAll();
});

test("backpressure waits for drain and releases its listener on shutdown", async () => {
  const { Endpoint } = await import("../src/endpoint.js");
  const dc = new EventTarget();
  const sent = [];
  dc.send = (bytes) => sent.push(bytes);
  dc.bufferedAmount = 2 ** 21;
  const endpoint = new Endpoint(dc);
  const first = endpoint.sendFrame(Uint8Array.of(1));
  await tick();
  assert.equal(sent.length, 0);
  assert.equal(getEventListeners(dc, "bufferedamountlow").length, 1);
  dc.bufferedAmount = 0;
  dc.dispatchEvent(new Event("bufferedamountlow"));
  await first;
  assert.equal(sent.length, 1);
  dc.bufferedAmount = 2 ** 21;
  const second = endpoint.sendFrame(Uint8Array.of(2));
  await tick();
  endpoint.closeAll();
  await assert.rejects(second, { code: StatusCode.UNAVAILABLE });
  assert.equal(getEventListeners(dc, "bufferedamountlow").length, 0);
  assert.equal(sent.length, 1);
});

test("a paused reader does not block 2048 concurrent calls", { timeout: 15000 }, async () => {
  const client = setup();
  const stream = await client.serverStream(req("slow", 64));
  const reader = stream[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value.index, 0);
  await Promise.all(Array.from({ length: 2048 }, async (_, i) => {
    const response = await client.unary(req(String(i)));
    assert.equal(response.message, "echo: " + i);
  }));
  for (let i = 1; i < 64; i++) assert.equal((await reader.next()).value.index, i);
  assert.ok((await reader.next()).done);
});

test("disconnect interrupts a stream and the server accepts a fresh channel", { timeout: 5000 }, async () => {
  const server = new Server();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  server.addService(createEchoService({
    ...handlers(),
    async *serverStream() {
      yield new EchoResponse({ message: "first" });
      await gate;
    },
  }));
  const [a, b] = memoryDataChannelPair();
  server.serve(b);
  const client = new EchoClient(new Channel(a));
  const stream = await client.serverStream(req("start"));
  const reader = stream[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value.message, "first");
  const pending = reader.next();
  b.close();
  release();
  await assert.rejects(pending, { code: StatusCode.UNAVAILABLE });
  const [c, d] = memoryDataChannelPair();
  server.serve(d);
  const fresh = new EchoClient(new Channel(c));
  assert.equal((await fresh.unary(req("new"))).message, "echo: new");
  c.close();
});

test("deadline and abort races reset once and ignore late terminal frames", { timeout: 5000 }, async () => {
  for (const abortFirst of [true, false]) {
    const [a, b] = memoryDataChannelPair();
    const controller = new AbortController();
    const frames = [];
    b.addEventListener("message", ({ data }) => {
      const frame = decodeFrame(data);
      frames.push(frame);
      if (abortFirst && frame.type === FrameType.HALF_CLOSE) controller.abort();
    });
    const client = new EchoClient(new Channel(a));
    const timeout = abortFirst ? 1000 : 30;
    await assert.rejects(client.unary(req("race"), { timeout, signal: controller.signal }), {
      code: abortFirst ? StatusCode.CANCELLED : StatusCode.DEADLINE_EXCEEDED,
    });
    await tick();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    controller.abort();
    const id = frames[0].streamId;
    const late = new TextEncoder().encode('{"code":1,"message":"late"}');
    for (const type of [FrameType.RST, FrameType.RST, FrameType.TRAILERS]) {
      b.send(encodeFrame(type, id, late));
    }
    await tick();
    assert.equal(frames.filter(f => f.type === FrameType.RST).length, 1);
    new Server().addService(createEchoService(handlers())).serve(b);
    assert.equal((await client.unary(req("ok"))).message, "echo: ok");
    a.close();
  }
});
