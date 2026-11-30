// In-process bridge test (docs/connect-spike.md step 3):
// a connect-es client speaks mux framing to a Connect
// service implementation served in-process by
// serveConnectService — no HTTP anywhere. This is the
// browser-to-browser shape: both peers are JS, one holds
// the handlers. Assertions mirror the gateway
// differential values so all three hostings agree.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createClient } from "@connectrpc/connect";
import { ConnectError, Code } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { fileDesc, serviceDesc } from "@bufbuild/protobuf/codegenv2";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";

import {
  createConnectMuxTransport,
  serveConnectService,
} from "../src/connectmux.js";

const set = fromBinary(
  FileDescriptorSetSchema,
  readFileSync(new URL("../../fixtures/eliza_descriptor_set.bin", import.meta.url)),
);
const file = fileDesc(
  Buffer.from(toBinary(FileDescriptorProtoSchema, set.file[0])).toString("base64"),
);
const ElizaService = serviceDesc(file, 0);

const codec = {
  serialize: (desc, v) => toBinary(desc, create(desc, v)),
  deserialize: (desc, bytes) => fromBinary(desc, bytes),
};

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

// Connect-style impl (the shape connect-es routers take).
const elizaImpl = {
  say(req) {
    if (!req.sentence) {
      throw new ConnectError("sentence is required", Code.InvalidArgument);
    }
    return { sentence: `You said: ${req.sentence}` };
  },
  async *sayMany(req) {
    for (const word of req.sentence.split(" ").filter(Boolean)) {
      yield { sentence: word };
    }
  },
  async *chat(requests) {
    for await (const req of requests) {
      yield { sentence: `Eliza: you said "${req.sentence}"` };
    }
  },
};

function setup() {
  const [clientSide, serverSide] = framePair();
  serveConnectService(serverSide, ElizaService, elizaImpl, codec);
  return createClient(ElizaService, createConnectMuxTransport(clientSide, codec));
}

test("bridge: unary + error", async () => {
  const client = setup();
  const res = await client.say({ sentence: "hello bridge" });
  assert.equal(res.sentence, "You said: hello bridge");
  await assert.rejects(client.say({ sentence: "" }), (err) => {
    assert.equal(err.code, 3);
    assert.match(err.message, /sentence is required/);
    return true;
  });
});

test("bridge: server streaming", async () => {
  const client = setup();
  const got = [];
  for await (const m of client.sayMany({ sentence: "one two three" })) {
    got.push(m.sentence);
  }
  assert.deepEqual(got, ["one", "two", "three"]);
});

test("bridge: bidi conversational", async () => {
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
  const it = client.chat(input)[Symbol.asyncIterator]();
  push({ sentence: "first" });
  assert.equal((await it.next()).value.sentence, 'Eliza: you said "first"');
  push({ sentence: "second" });
  assert.equal((await it.next()).value.sentence, 'Eliza: you said "second"');
  closed = true;
  notify?.();
  assert.equal((await it.next()).done, true);
});
