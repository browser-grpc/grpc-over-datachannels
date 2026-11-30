// Connect-ES Transport spike e2e (docs/connect-spike.md):
// a real @connectrpc/connect client (createClient) talks
// over a data channel to a generated grpc-dc Echo server,
// through src/connectdc.js. The Connect service descriptor
// is built at runtime from fixtures/echo_descriptor_set.bin
// (same echo.proto the generated server serves) — two
// independent stacks, one wire.
//
// Dev-only dependencies (@connectrpc/connect,
// @bufbuild/protobuf) are devDependencies in js/package.json;
// the shipped runtime stays dependency-free. Excluded from
// the generated docker/js suite (no npm install in-image);
// run with: (cd js && npm install && node --test test/connectdc.test.js)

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
import { createConnectDcTransport } from "../src/connectdc.js";
import { EchoResponse } from "../examples/echo_pb.js";
import { createEchoService } from "../examples/echo_grpc_dc.js";

const set = fromBinary(
  FileDescriptorSetSchema,
  readFileSync(new URL("../../fixtures/echo_descriptor_set.bin", import.meta.url)),
);
const file = fileDesc(
  Buffer.from(toBinary(FileDescriptorProtoSchema, set.file[0])).toString("base64"),
);
const EchoServiceDesc = serviceDesc(file, 0);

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

function setup() {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers()));
  server.serve(b);
  const transport = createConnectDcTransport(new Channel(a), {
    serialize: (desc, v) => toBinary(desc, create(desc, v)),
    deserialize: (desc, bytes) => fromBinary(desc, bytes),
  });
  return createClient(EchoServiceDesc, transport);
}

test("connect unary over data channel", async () => {
  const client = setup();
  const res = await client.unary({ message: "hello" });
  assert.equal(res.message, "echo: hello");
});

test("connect unary with headers metadata", async () => {
  const client = setup();
  const res = await client.unary(
    { message: "hello" },
    { headers: { "x-echo": "connect" } },
  );
  assert.equal(res.message, "echo: hello [connect]");
});

test("connect unary error maps to Connect code", async () => {
  const client = setup();
  await assert.rejects(client.unary({ message: "fail" }), (err) => {
    assert.equal(err.code, 3, `expected InvalidArgument(3), got ${err.code}: ${err.message}`);
    assert.match(err.message, /asked to fail/);
    return true;
  });
});

test("connect server streaming", async () => {
  const client = setup();
  const got = [];
  for await (const res of client.serverStream({ message: "tick", count: 3 })) {
    got.push(res);
  }
  assert.equal(got.length, 3);
  assert.equal(got[2].index, 2);
});

test("connect client streaming", async () => {
  const client = setup();
  async function* reqs() {
    yield { message: "a" };
    yield { message: "b" };
  }
  const res = await client.clientStream(reqs());
  assert.equal(res.message, "a+b");
});

test("connect bidi conversational (eliza-style)", async () => {
  const client = setup();
  // Push-queue so we can converse: send, read reply, send more.
  const queue = [];
  let notify = null;
  let closed = false;
  const input = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          for (;;) {
            if (queue.length) return { value: queue.shift(), done: false };
            if (closed) return { value: undefined, done: true };
            await new Promise((r) => (notify = r));
          }
        },
      };
    },
  };
  const push = (v) => {
    queue.push(v);
    notify?.();
    notify = null;
  };
  const stream = client.bidi(input);
  const it = stream[Symbol.asyncIterator]();
  push({ message: "hello" });
  const r1 = await it.next();
  assert.equal(r1.value.message, "eliza: you said hello");
  push({ message: "how are you" });
  const r2 = await it.next();
  assert.equal(r2.value.message, "eliza: you said how are you");
  closed = true;
  notify?.();
  const r3 = await it.next();
  assert.equal(r3.done, true);
});
