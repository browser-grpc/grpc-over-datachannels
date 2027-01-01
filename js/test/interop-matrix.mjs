// Cross-language interop matrix: every language's stdio Echo
// client against every language's stdio Echo server
// connected by a relay of complete IPC records. Both harnesses
// speak the same length-prefixed stdio transport and print one
// stderr line per call shape (stdout carries frames), so a pair
// passes when the client exits 0 with the canonical lines:
//   unary=echo: hello
//   server_stream=tick#0,tick#1,tick#2
//   client_stream=a+b+c
//   bidi=x,y
// Builds each harness once (same commands as the per-language
// Makefile recipes). Focus with MATRIX_CLIENTS / MATRIX_SERVERS
// (comma-separated language names). Run via `make
// test-interop-matrix`.

import assert from "node:assert/strict";
import { Channel, Server, memoryDataChannelPair, setTracer } from "../index.js";
import { handlers } from "../examples/echo_interop.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { childChannel } from "./child-channel.mjs";
import { FrameType, MAX_DATA_PAYLOAD, StatusCode, decodeFrame, encodeFrame, headersFrame, statusFrame } from "../src/codec.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { endpoints, runPair, buildNative, selectEndpoints } from "./connect-native.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
process.chdir(ROOT);
const clients = selectEndpoints(process.env.MATRIX_CLIENTS);
const servers = selectEndpoints(process.env.MATRIX_SERVERS);
buildNative([...clients, ...servers]);

// Verify actual span ancestry and sampling across two runtimes. The
// Python service echoes the context seen by its handler and observer.
async function checkTracePropagation() {
  const server = spawn("python3", ["python/tests/trace_stdio.py"], {
    cwd: ROOT, stdio: ["pipe", "pipe", "inherit"],
  });
  const dc = childChannel(server);
  const client = new EchoClient(new Channel(dc));
  const starts = [];
  setTracer({ onStart: (_, method, trace, span, parent) => starts.push({ trace, span, parent }) });
  try {
    const trace = "a".repeat(32);
    const parent = "b".repeat(16);
    for (const sampled of [true, false]) {
      const metadata = { traceparent: `00-${trace}-${parent}-${sampled ? "01" : "00"}`, tracestate: "test=v1" };
      const reply = await client.unary(new EchoRequest(), { metadata, timeout: 5000 });
      const seen = JSON.parse(reply.message);
      assert.equal(seen.trace, trace);
      assert.equal(seen.state, metadata.tracestate);
      assert.equal(seen.sampled, sampled);
      assert.equal(seen.recorded, sampled);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].parent, parent);
      assert.equal(starts[0].trace, trace);
      assert.match(seen.parent, /^[0-9a-f]{16}$/);
      assert.notEqual(seen.parent, parent);
      if (sampled) assert.equal(seen.parent, starts[0].span);
    }
  } finally {
    setTracer(null);
    server.kill();
  }
}

if (servers.includes("python")) {
  await checkTracePropagation();
  console.log("ok JS -> Python trace propagation and sampling");
}

// Exercise the receive limit independently of the client's outbound guard.
// Wait for the reset before HALF_CLOSE so a dropped DATA cannot pass.
// The sending IPC codec rejects oversized records. Exercise Node over a
// message channel and inject this record directly into each native harness.
// A complete oversized DATA must reset its RPC and leave the next one usable.
function recoveryPeer(name) {
  if (name === "js") {
    const [dc, peer] = memoryDataChannelPair();
    const server = new Server();
    server.addService(createEchoService(handlers));
    server.serve(peer);
    return { dc, inject: data => dc.send(data), stop: () => dc.close() };
  }
  const [exe, ...args] = endpoints[name].server;
  const proc = spawn(exe, args, { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] });
  const dc = childChannel(proc);
  function inject(data) {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(data.length);
    proc.stdin.write(prefix);
    proc.stdin.write(data);
  }
  return { dc, proc, inject, stop: () => proc.kill() };
}

async function checkStreamRecovery(name) {
  const {dc, proc, inject, stop} = recoveryPeer(name);
  const path = "/echo.Echo/Unary";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(name + " recovery timed out")), 15000);
      timer.unref();
      proc?.once("exit", (code, signal) => reject(new Error(
        name + " exited during receive limit check (" + (signal ?? "code " + code) + ")",
      )));
      proc?.once("error", reject);
      let reset = false;
      let response = false;
      let current = 5;
      // Exercise one- and multi-byte length prefixes, empty strings and UTF-8.
      const messages = ["", "hi", "δ/東京", ...[1, 127, 128, 255, 16383, 16384].map(n => "x".repeat(n))];
      let index = 0;
      function sendNext() {
        response = false;
        dc.send(headersFrame(current, path));
        const request = new EchoRequest({ message: messages[index] });
        dc.send(encodeFrame(FrameType.DATA, current, EchoRequest.encode(request)));
        dc.send(encodeFrame(FrameType.HALF_CLOSE, current));
      }
      dc.addEventListener("message", ({ data }) => {
        try {
          const frame = decodeFrame(data);
          if (frame.type === FrameType.HEADERS) return;
          if (frame.streamId === 1) {
            // The server handler may also finish with error trailers, in either order.
            assert.ok(frame.type === FrameType.RST || frame.type === FrameType.TRAILERS);
            assert.equal(JSON.parse(new TextDecoder().decode(frame.payload)).code, StatusCode.RESOURCE_EXHAUSTED);
            if (frame.type === FrameType.TRAILERS) return;
            assert.ok(!reset);
            reset = true;
            // Cancel an incomplete request. Repeated terminal frames and
            // malformed envelopes must not reach the next stream.
            dc.send(headersFrame(3, path));
            const cancelled = { code: StatusCode.CANCELLED, message: "cancelled" };
            dc.send(statusFrame(FrameType.RST, 3, cancelled));
            dc.send(statusFrame(FrameType.RST, 3, cancelled));
            dc.send(statusFrame(FrameType.TRAILERS, 3, cancelled));
            dc.send(Buffer.from([1, 2]));
            const truncated = encodeFrame(FrameType.DATA, current, Buffer.from([1]));
            dc.send(truncated.subarray(0, 9));
            sendNext();
          } else if (frame.streamId === 3) {
            assert.ok(frame.type === FrameType.RST || frame.type === FrameType.TRAILERS);
          } else if (frame.type === FrameType.DATA) {
            assert.equal(frame.streamId, current);
            assert.ok(reset && !response);
            const actual = EchoResponse.decode(frame.payload).message;
            assert.equal(actual, "echo: " + messages[index], name + " echo case " + index);
            response = true;
          } else {
            assert.equal(frame.streamId, current);
            assert.equal(frame.type, FrameType.TRAILERS);
            assert.equal(JSON.parse(new TextDecoder().decode(frame.payload)).code, StatusCode.OK);
            assert.ok(response);
            if (++index < messages.length) {
              current += 2;
              sendNext();
              return;
            }
            clearTimeout(timer);
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });
      dc.send(headersFrame(1, path));
      const data = Buffer.alloc(9 + MAX_DATA_PAYLOAD + 1);
      data[0] = FrameType.DATA;
      data.writeUInt32BE(1, 1);
      data.writeUInt32BE(MAX_DATA_PAYLOAD + 1, 5);
      inject(data);
    });
  } finally {
    stop();
  }
}

for (const name of servers) {
  await checkStreamRecovery(name);
  console.log("ok receive limit, cancellation and codec recovery " + name);
}

let failures = 0;
for (const clientLang of clients) {
  for (const serverLang of servers) {
    const result = await runPair(clientLang, serverLang, true);
    if (result.ok) {
      console.log(`ok ${clientLang} -> ${serverLang}`);
    } else {
      failures++;
      console.log(`FAIL ${clientLang} -> ${serverLang}: ${JSON.stringify(result)}`);
    }
  }
}
console.log(`interop matrix: ${clients.length * servers.length - failures}/${clients.length * servers.length} pairs passed`);
if (failures) process.exit(1);
