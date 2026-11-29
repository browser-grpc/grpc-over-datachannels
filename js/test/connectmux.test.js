// Differential oracle test (docs/connect-spike.md):
// the SAME connect-es client code runs twice against the
// SAME connect-go Eliza backend — once over the official
// HTTP transport (@connectrpc/connect-node), once over
// dc-connect mux framing through the Rust connect-gateway
// (apps/connect-gateway) — and every observable result
// (messages, error code + message) must be identical.
// Any divergence is by definition our bug.
//
// External binaries (dev-only, never shipped):
//   ELIZA_ORACLE_BIN  - oracle/connect-eliza build
//   CONNECT_GATEWAY_BIN - apps/connect-gateway build
// Without them the suite skips. Run:
//   (cd oracle/connect-eliza && go build -o /tmp/eliza-oracle .)
//   (cd apps/connect-gateway && cargo build)
//   ELIZA_ORACLE_BIN=/tmp/eliza-oracle \
//   CONNECT_GATEWAY_BIN=$PWD/apps/connect-gateway/target/debug/connect_gateway \
//     node --test test/connectmux.test.js

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { readFileSync } from "node:fs";
import test, { before, after } from "node:test";

import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { fileDesc, serviceDesc } from "@bufbuild/protobuf/codegenv2";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";

import { createConnectMuxTransport } from "../src/connectmux.js";

const ORACLE = process.env.ELIZA_ORACLE_BIN;
const GATEWAY = process.env.CONNECT_GATEWAY_BIN;
const skip = !ORACLE || !GATEWAY;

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

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitPort(port, what) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.connect(port, "127.0.0.1");
        s.once("connect", () => {
          s.end();
          resolve();
        });
        s.once("error", reject);
      });
      return;
    } catch {
      assert.ok(Date.now() < deadline, `${what} never listened on ${port}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/** Message channel over the gateway's u32-prefixed TCP. */
function tcpFrameChannel(port) {
  const socket = net.connect(port, "127.0.0.1");
  let buf = Buffer.alloc(0);
  let onMessage = null;
  let onClose = null;
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const frame = new Uint8Array(buf.subarray(4, 4 + len));
      buf = buf.subarray(4 + len);
      onMessage?.(frame);
    }
  });
  socket.on("close", () => onClose?.());
  return {
    send(bytes) {
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(bytes.length, 0);
      socket.write(Buffer.concat([prefix, Buffer.from(bytes)]));
    },
    onMessage(cb) {
      onMessage = cb;
    },
    onClose(cb) {
      onClose = cb;
    },
    close() {
      socket.end();
    },
  };
}

let oracleProc;
let gatewayProc;
let httpClient;
let muxClient;

before(async () => {
  if (skip) return;
  const oraclePort = await freePort();
  const gatewayPort = await freePort();
  oracleProc = spawn(ORACLE, [`127.0.0.1:${oraclePort}`], { stdio: "ignore" });
  await waitPort(oraclePort, "eliza oracle");
  gatewayProc = spawn(
    GATEWAY,
    ["--tcp", `127.0.0.1:${gatewayPort}`, "--backend", `http://127.0.0.1:${oraclePort}`],
    { stdio: "ignore" },
  );
  await waitPort(gatewayPort, "connect gateway");
  httpClient = createClient(
    ElizaService,
    createConnectTransport({
      baseUrl: `http://127.0.0.1:${oraclePort}`,
      httpVersion: "2",
    }),
  );
  muxClient = createClient(
    ElizaService,
    createConnectMuxTransport(tcpFrameChannel(gatewayPort), codec),
  );
});

after(() => {
  oracleProc?.kill();
  gatewayProc?.kill();
});

async function collect(iterable) {
  const out = [];
  for await (const m of iterable) out.push(m.sentence);
  return out;
}

function conversational(client) {
  return async (sentences) => {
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
    const replies = [];
    for (const s of sentences) {
      push({ sentence: s });
      const step = await it.next();
      replies.push(step.value.sentence);
    }
    closed = true;
    notify?.();
    await it.next();
    return replies;
  };
}

test("differential: Say unary identical", { skip }, async () => {
  const viaHttp = await httpClient.say({ sentence: "hello differential" });
  const viaMux = await muxClient.say({ sentence: "hello differential" });
  assert.deepEqual(viaMux, viaHttp);
  assert.equal(viaMux.sentence, "You said: hello differential");
});

test("differential: Say error identical", { skip }, async () => {
  const grab = async (client) => {
    try {
      await client.say({ sentence: "" });
    } catch (err) {
      return { code: err.code, message: err.rawMessage ?? err.message };
    }
    throw new Error("expected error");
  };
  const viaHttp = await grab(httpClient);
  const viaMux = await grab(muxClient);
  assert.deepEqual(viaMux, viaHttp);
  assert.deepEqual(viaMux, { code: 3, message: "sentence is required" });
});

test("differential: SayMany streaming identical", { skip }, async () => {
  const viaHttp = await collect(httpClient.sayMany({ sentence: "one two three" }));
  const viaMux = await collect(muxClient.sayMany({ sentence: "one two three" }));
  assert.deepEqual(viaMux, viaHttp);
  assert.deepEqual(viaMux, ["one", "two", "three"]);
});

test("differential: Chat conversational identical", { skip }, async () => {
  const viaHttp = await conversational(httpClient)(["first", "second"]);
  const viaMux = await conversational(muxClient)(["first", "second"]);
  assert.deepEqual(viaMux, viaHttp);
  assert.deepEqual(viaMux, ['Eliza: you said "first"', 'Eliza: you said "second"']);
});
