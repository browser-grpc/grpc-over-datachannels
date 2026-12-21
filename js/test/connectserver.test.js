// Reversed differential (docs/connect-spike.md item 2):
// the OFFICIAL connect-es client talks over the mux
// transport to a GENERATED grpc-dc service served by
// serveGeneratedService — and the SAME handler table is
// simultaneously served as gRPC-DC (dual registration).
// Assertions mirror the forward harness's Eliza
// observables on the echo service.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createClient } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { fileDesc, serviceDesc } from "@bufbuild/protobuf/codegenv2";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";

import {
  Channel,
  Server,
  StatusCode,
  StatusError,
  memoryDataChannelPair,
} from "../index.js";
import {
  createConnectMuxChannel,
  createConnectMuxTransport,
  serveGeneratedService,
} from "../src/connectmux.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";

const set = fromBinary(
  FileDescriptorSetSchema,
  readFileSync(new URL("../../fixtures/echo_descriptor_set.bin", import.meta.url)),
);
const file = fileDesc(
  Buffer.from(toBinary(FileDescriptorProtoSchema, set.file[0])).toString("base64"),
);
const EchoServiceDesc = serviceDesc(file, 0);

const codec = {
  serialize: (desc, v) => toBinary(desc, create(desc, v)),
  deserialize: (desc, bytes) => fromBinary(desc, bytes),
};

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
      for (let i = 0; i < req.count; i++) {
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
        yield new EchoResponse({
          message: `eliza: you said ${req.message}`,
          index: index++,
        });
      }
    },
  };
}

/** In-memory frame channel pair (one message per send). */
function framePair() {
  const mk = () => ({ cb: null, closeCb: null, peer: null });
  const a = mk();
  const b = mk();
  a.peer = b;
  b.peer = a;
  const api = (side) => ({
    send(bytes) {
      const copy = new Uint8Array(bytes);
      queueMicrotask(() => side.peer.cb?.(copy));
    },
    onMessage(cb) {
      side.cb = cb;
    },
    onClose(cb) {
      side.closeCb = cb;
    },
  });
  return [api(a), api(b)];
}

function setup(options) {
  const [clientSide, serverSide] = framePair();
  serveGeneratedService(serverSide, createEchoService(handlers()));
  return createClient(
    EchoServiceDesc,
    createConnectMuxTransport(clientSide, codec, options),
  );
}

test("reversed: official connect client vs generated server (unary+error)", async () => {
  const client = setup();
  const res = await client.unary({ message: "hello" });
  assert.equal(res.message, "echo: hello");
  await assert.rejects(client.unary({ message: "fail" }), (err) => {
    assert.equal(err.code, 3);
    assert.match(err.message, /asked to fail/);
    return true;
  });
});

test("reversed: server + client streaming", async () => {
  const client = setup();
  const got = [];
  for await (const res of client.serverStream({ message: "tick", count: 3 })) {
    got.push(res.index);
  }
  assert.deepEqual(got, [0, 1, 2]);
  async function* reqs() {
    yield { message: "a" };
    yield { message: "b" };
  }
  const res = await client.clientStream(reqs());
  assert.equal(res.message, "a+b");
});

test("reversed: conversational bidi vs generated server", async () => {
  const client = setup();
  const queue = [];
  let notify = null;
  let closed = false;
  const input = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        for (;;) {
          if (queue.length) return { value: queue.shift(), done: false };
          if (closed) return { value: undefined, done: true };
          await new Promise((r) => (notify = r));
        }
      },
      async throw(err) {
        closed = true;
        notify?.();
        throw err;
      },
      async return() {
        closed = true;
        notify?.();
        return { value: undefined, done: true };
      },
    }),
  };
  const push = (v) => {
    queue.push(v);
    notify?.();
    notify = null;
  };
  const it = client.bidi(input)[Symbol.asyncIterator]();
  push({ message: "hello" });
  assert.equal((await it.next()).value.message, "eliza: you said hello");
  push({ message: "again" });
  assert.equal((await it.next()).value.message, "eliza: you said again");
  closed = true;
  notify?.();
  assert.equal((await it.next()).done, true);
});

test("dual registration: same handlers over grpc-dc", async () => {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers()));
  server.serve(b);
  const grpcClient = new EchoClient(new Channel(a));
  const res = await grpcClient.unary(new EchoRequest({ message: "dual" }));
  assert.equal(res.message, "echo: dual");
  const values = [];
  for await (const m of await grpcClient.bidi((async function* () {
    yield new EchoRequest({ message: "one" });
  })())) {
    values.push(m.message);
  }
  assert.deepEqual(values, ["eliza: you said one"]);
});

test("reversed: gzip-compressed requests to generated server", async () => {
  const client = setup({ compress: "gzip" });
  const res = await client.unary({ message: "hello" });
  assert.equal(res.message, "echo: hello");
  const got = [];
  for await (const r of client.serverStream({ message: "tick", count: 2 })) {
    got.push(r.index);
  }
  assert.deepEqual(got, [0, 1]);
});

test("a synchronous browser handler cannot beat an overdue Connect deadline", async () => {
  const [a, b] = framePair();
  serveGeneratedService(b, createEchoService({
    ...handlers(),
    unary(req) {
      // Like a synchronous iframe handler, stall the shared event loop.
      // The reply arrives by microtask before the overdue timer can fire.
      if (req.message === "slow") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      return new EchoResponse({message: req.message});
    },
  }));
  const client = new EchoClient(createConnectMuxChannel(a));
  await assert.rejects(client.unary(new EchoRequest({message: "slow"}), {timeout: 5}), {code: 4});
  assert.equal((await client.unary(new EchoRequest({message: "next"}))).message, "next");
});

test("generated Connect calls propagate deadlines, wake canceled readers and discard late replies", {timeout: 3000}, async () => {
  const [a, b] = framePair();
  const seen = [];
  const responses = [];
  const send = b.send;
  b.send = bytes => { responses.push(bytes); send(bytes); };
  serveGeneratedService(b, createEchoService({
    ...handlers(),
    async unary(req, ctx) {
      if (req.message === "slow") {
        seen.push(ctx);
        await new Promise(resolve => ctx.signal.addEventListener("abort", resolve, {once: true}));
      }
      return new EchoResponse({message: req.message});
    },
  }));
  const client = new EchoClient(createConnectMuxChannel(a));
  const req = new EchoRequest({message: "slow"});
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(client.unary(req, {signal: abort.signal}), {code: 1});
  assert.equal(seen.length, 0);
  await assert.rejects(client.unary(req, {timeout: 30}), {code: 4});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(seen[0].metadata["connect-timeout-ms"], "30");
  assert.ok(seen[0].signal.aborted);
  const before = responses.length;
  const active = new AbortController();
  const pending = client.unary(req, {signal: active.signal});
  await new Promise(resolve => setTimeout(resolve, 10));
  active.abort();
  await assert.rejects(pending, {code: 1});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(seen[1].signal.aborted);
  assert.equal(responses.length, before);
  assert.equal((await client.unary(new EchoRequest({message: "alive"}))).message, "alive");
});

test("breaking response iteration cancels the server after request half-close", {timeout: 3000}, async () => {
  const [a, b] = framePair();
  let stopped;
  const done = new Promise(resolve => stopped = resolve);
  serveGeneratedService(b, createEchoService({
    ...handlers(),
    async *serverStream(req, ctx) {
      const abort = new Promise(resolve => ctx.signal.addEventListener("abort", resolve, {once: true}));
      yield new EchoResponse({message: req.message});
      await abort;
      stopped();
    },
  }));
  const client = new EchoClient(createConnectMuxChannel(a));
  for await (const response of await client.serverStream(new EchoRequest({message: "one"}))) {
    assert.equal(response.message, "one");
    break;
  }
  await done;
});
