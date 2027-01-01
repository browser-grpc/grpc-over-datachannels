// IPC transports (JS): Echo over a Unix domain socket
// channel (host/plugin seam), plus stdio framing shape via
// an in-memory duplex pair through StreamDataChannel.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";

import { Server } from "../index.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";
import { StreamDataChannel, udsChannel, udsServerChannel } from "../src/stdio.js";
import { HEADER_LEN, MAX_DATA_PAYLOAD } from "../src/codec.js";
import { Channel } from "../src/channel.js";

const handlers = {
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

test("echo over Unix domain socket channel", async (t) => {
  // Unix socket addresses have a byte limit, even in very deep CI worktrees.
  const template = join(tmpdir(), "grpc-dc-ipc-");
  const tooLong = Buffer.byteLength(template + "XXXXXX/plugin.sock") >= 104;
  const dir = mkdtempSync(tooLong && process.platform !== "win32" ? "/tmp/grpc-dc-ipc-" : template);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "plugin.sock");
  const serverChannelPromise = udsServerChannel(path);
  const server = new Server();
  server.addService(createEchoService(handlers));
  const clientChannel = await udsChannel(path);
  const serverChannel = await serverChannelPromise;
  server.serve(serverChannel.endpoint ?? serverChannel);
  const client = new EchoClient(clientChannel);
  const resp = await client.unary(new EchoRequest({ message: "hello-ipc" }));
  assert.equal(resp.message, "echo: hello-ipc");
  clientChannel.endpoint.dataChannel?.close?.();
  serverChannel.endpoint.dataChannel?.close?.();
});

test("StreamDataChannel frames length-prefixed messages", async () => {
  const stream = new PassThrough();
  const packets = [];
  stream.on("data", chunk => packets.push(chunk));
  const dc = new StreamDataChannel(stream);
  const frames = [];
  dc.addEventListener("message", ({ data }) => frames.push([...data]));
  dc.send(Uint8Array.of(1, 2, 3));
  assert.deepEqual([...Buffer.concat(packets)], [0, 0, 0, 3, 1, 2, 3]);
  assert.deepEqual(frames, [[1, 2, 3]]);
  dc.close();
});

test("IPC handles fragmented prefixes, empty frames and coalesced messages", () => {
  const wire = Buffer.from([0,0,0,3,1,2,3, 0,0,0,0, 0,0,0,1,4]);
  for (let step = 1; step <= wire.length; step++) {
    const stream = new PassThrough();
    const dc = new StreamDataChannel(stream);
    const frames = [];
    dc.addEventListener("message", ({ data }) => frames.push([...data]));
    for (let i = 0; i < wire.length; i += step) stream.write(wire.subarray(i, i + step));
    assert.deepEqual(frames, [[1,2,3], [], [4]]);
    dc.close();
  }
});

test("IPC rejects oversize prefixes and truncated frames exactly once", async () => {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(MAX_DATA_PAYLOAD + HEADER_LEN + 1);
  for (const wire of [prefix, Buffer.of(0,0), Buffer.of(0,0,0,2,1)]) {
    const stream = new PassThrough();
    const dc = new StreamDataChannel(stream);
    const errors = [];
    let closes = 0;
    dc.addEventListener("error", e => errors.push(e.error));
    dc.addEventListener("close", () => closes++);
    const done = new Promise(resolve => dc.addEventListener("close", resolve, { once: true }));
    stream.write(wire);
    if (wire === prefix) assert.equal(dc.readyState, "closed", "must reject before body/EOF");
    stream.end();
    await done;
    dc.close();
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, wire === prefix ? /too large/ : /truncated/);
    assert.equal(closes, 1);
    assert.equal(stream.listenerCount("data"), 0);
    assert.throws(() => dc.send(Buffer.of(1)), /closed/);
  }
});

test("IPC disconnect terminates an outstanding unary call", { timeout: 2000 }, async () => {
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      done();
      queueMicrotask(() => this.push(null));
    },
  });
  const dc = new StreamDataChannel(stream);
  const client = new EchoClient(new Channel(dc));
  await assert.rejects(client.unary(new EchoRequest({ message: "lost" })), { code: 14 });
  assert.equal(dc.readyState, "closed");
  stream.destroy();
});

test("IPC forwards the original stream error in Node", () => {
  const stream = new PassThrough();
  const dc = new StreamDataChannel(stream);
  const failure = new Error("pipe closed");
  let received;
  dc.addEventListener("error", (event) => { received = event.error; });
  stream.emit("error", failure);
  assert.equal(received, failure);
  stream.destroy();
});
