// Reference implementation and expectations for the generated Echo
// clients and servers. Keep the oracle independent of the Racket templates.
import assert from "node:assert/strict";
import {Channel, Server, StatusCode, StatusError, chunkedDataChannel} from "../js/index.js";
import {EchoRequest, EchoResponse} from "../js/examples/echo_pb.js";
import {createEchoService, EchoClient} from "../js/examples/echo_grpc_dc.js";
import {assertEchoDeepBehavior} from "./echo_deep_checks.mjs";
import {runWasmCases} from "./wasm-harness.mjs";

function validate(req) {
  if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT,"asked to fail");
  return req.message;
}
const handlers = {
  async unary(req,ctx) {
    const message = validate(req);
    if (req.delayMs > 0) await new Promise(resolve => setTimeout(resolve,req.delayMs));
    const md = ctx.metadata["x-echo"];
    return new EchoResponse({message:"echo: " + message + (md ? " [" + md + "]" : ""),index:0});
  },
  async *serverStream(req) {
    const message = validate(req);
    for (let index = 0; index < req.count; index++) yield new EchoResponse({message,index});
  },
  async clientStream(requests) {
    const parts = [];
    for await (const req of requests) parts.push(validate(req));
    return new EchoResponse({message:parts.join("+"), index:parts.length});
  },
  async *bidi(requests) {
    let index = 0;
    for await (const req of requests) yield new EchoResponse({message:validate(req),index:index++});
  },
};

export function checkEchoResult(result, rust = false) {
  assert.deepEqual(result, {
    unary:"echo: hello", ticks:rust ? ["tick#0","tick#1","tick#2"] : [0,1,2],
    joined:rust ? "a+b+c" : "a+b", echoed:["x","y"],
    deadlineCode:4, unaryFailureCode:3, metadataMessage:"echo: hello [meta]",
    serverStreamFailureCode:3, bidiFailureCode:3, unknownMethodCode:12, cancelTerminated:true,
  });
}

const req = (message, count = 0, delayMs = 0) => new EchoRequest({message,count,delayMs});
async function* messages(...parts) { for (const part of parts) yield req(part); }

async function incremental(client, channel) {
  assert.equal((await client.clientStream(messages("a","b","c"))).message, "a+b+c");
  // Park the second request until the first response arrives. A server
  // buffering all requests would never get past the first read.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  async function* xy() {
    yield req("x");
    await gate;
    yield req("y");
  }
  const responses = (await client.bidi(xy()))[Symbol.asyncIterator]();
  try {
    const first = await responses.next();
    assert.equal(first.done,false);
    assert.equal(first.value.message,"x");
  } finally {
    release();
  }
  assert.equal((await responses.next()).value.message,"y");
  assert.equal((await responses.next()).done,true);
  await assertEchoDeepBehavior(client,channel,"stream");
  await assert.rejects(async () => {
    for await (const _ of await client.bidi(messages("a","fail"))) { /* drain */ }
  }, {code:3});
}

async function full(client, channel) {
  assert.equal((await client.unary(req("hello"))).message, "echo: hello");
  const ticks = [];
  for await (const response of await client.serverStream(req("tick",3))) ticks.push(response.index);
  assert.deepEqual(ticks, [0,1,2]);
  assert.equal((await client.clientStream(messages("a","b"))).message, "a+b");
  const echoed = [];
  for await (const response of await client.bidi(messages("x","y"))) echoed.push(response.message);
  assert.deepEqual(echoed, ["x","y"]);
  await assert.rejects(client.unary(req("slow",0,400), {timeout:50}), {code:4});
  await assertEchoDeepBehavior(client,channel);
}

async function check(name, {label,stem = ""}, [page], [dc]) {
  if (stem.endsWith("_server")) {
    await page.evaluate(() => window.__runServer());
    const channel = new Channel(dc);
    const test = stem.endsWith("_stream_server") ? incremental : full;
    await test(new EchoClient(channel),channel);
    if (stem === "wasm_swift_facade_server") {
      // Reuse the Swift allocator across both calls and exercise the 128 MiB arena.
      const large = new EchoClient(new Channel(chunkedDataChannel(dc)));
      for (const bytes of [1 << 20,8 << 20]) {
        assert.equal((await large.unary(req("x".repeat(bytes)))).message.length, bytes + 6);
      }
    }
  } else {
    const server = new Server();
    server.addService(createEchoService(handlers));
    server.serve(dc);
    checkEchoResult(await page.evaluate(() => window.__runWasm()), stem === "wasm_rust");
  }
  console.log(name + ": " + label + " Echo OK");
}

export function checkEcho(stems, which, facades = []) {
  const cases = stems.map(stem => ({stem,label:stem,pages:[stem + "_page.html"]}));
  for (const path of facades) cases.push({label:path,pages:[path]});
  return runWasmCases(cases, check, which);
}

export function checkFacade(label, path, which) {
  return runWasmCases([{label,pages:[path]}], check, which);
}
