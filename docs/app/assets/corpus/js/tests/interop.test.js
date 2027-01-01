// Cross-language interop: the same grpc-dc frames, Rust on one side and
// JavaScript on the other, bridged over a child process's stdio.
// The 4-byte length prefix exists only to frame messages on stdio; each
// framed unit is exactly one DataChannel message (one grpc-dc frame).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { childChannel } from "./child-channel.mjs";

import { Channel, Server, StatusCode } from "../index.js";
import { handlers } from "../examples/echo_interop.js";
import { EchoRequest } from "../examples/echo_pb.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";

function rustPeer(t, example) {
  const proc = spawn("cargo", ["run", "--locked", "--quiet", "--example", example], {
    cwd: new URL("../../rust/", import.meta.url),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const dc = childChannel(proc);
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", chunk => { stderr += chunk; });
  proc.on("error", error => { stderr += error.message; dc.close(); });
  const closed = new Promise(resolve => proc.once("close", code => resolve({code, stderr})));
  const stop = () => { dc.close(); proc.kill(); return closed; };
  t.after(stop);
  return {dc, closed, stop};
}

test("JS client calls the Rust server (all four shapes)", { timeout: 180000 }, async t => {
  const {dc, stop} = rustPeer(t, "echo_server_stdio");
  try {
    const client = new EchoClient(new Channel(dc));
    const req = (message, count = 0) => new EchoRequest({ message, count });

    const unary = await client.unary(req("hello"));
    assert.equal(unary.message, "echo: hello");

    const ticks = [];
    for await (const resp of await client.serverStream(req("tick", 3))) {
      ticks.push(`${resp.message}#${resp.index}`);
    }
    assert.deepEqual(ticks, ["tick#0", "tick#1", "tick#2"]);

    async function* abc() {
      yield req("a");
      yield req("b");
      yield req("c");
    }
    const joined = await client.clientStream(abc());
    assert.equal(joined.message, "a+b+c");

    async function* xy() {
      yield req("x");
      yield req("y");
    }
    const echoed = [];
    for await (const resp of await client.bidi(xy())) echoed.push(resp.message);
    assert.deepEqual(echoed, ["x", "y"]);

    await assert.rejects(
      client.unary(req("fail")),
      (e) => e.code === StatusCode.INVALID_ARGUMENT,
    );
  } catch (error) {
    const {stderr} = await stop();
    if (stderr) t.diagnostic(stderr);
    throw error;
  }
});

test("Rust client calls the JS server (all four shapes)", { timeout: 180000 }, async t => {
  const {dc, closed} = rustPeer(t, "echo_client_stdio");

  // Frames travel on stdout; the Rust client reports results on stderr.
  const server = new Server();
  server.addService(createEchoService(handlers));
  server.serve(dc);

  const {code, stderr} = await closed;
  assert.equal(code, 0, stderr);
  assert.match(stderr, /unary=echo: hello/);
  assert.match(stderr, /server_stream=tick#0,tick#1,tick#2/);
  assert.match(stderr, /client_stream=a\+b\+c/);
  assert.match(stderr, /bidi=x,y/);
});
