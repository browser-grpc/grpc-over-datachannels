// Cancellation must cross each transport boundary even after the request
// half closes. The two endpoints here use the ordinary in-memory DC.
import assert from "node:assert/strict";
import { once } from "node:events";
import http2 from "node:http2";
import test from "node:test";
import { Endpoint, FrameType, StatusCode, encodeFrame, memoryDataChannelPair } from "../js/index.js";
import { headersFrame } from "../js/src/codec.js";
import { BUFFER_BYTES, FrameBudget, MESSAGE_BYTES } from "../js/src/flow.js";
import { LpmParser, lpm, serveDcToHttp2, serveHttp2ToDc } from "../proxy/bridge.mjs";

const path = "/test/Stream";
const request = {":method":"POST", ":path":path, "content-type":"application/grpc", te:"trailers"};

async function ingress(t,dispatch) {
  const [local, remote] = memoryDataChannelPair();
  const server = new Endpoint(remote,{parity:"even"});
  server.dispatcher = dispatch;
  const upstream = new Endpoint(local);
  const proxy = await serveHttp2ToDc({port:0, endpoint:upstream});
  const session = http2.connect("http://127.0.0.1:" + proxy.address().port);
  t.after(() => { local.close(); session.destroy(); proxy.close(); });
  return {session,upstream};
}

async function egress(t,handler,{open = true} = {}) {
  const server = http2.createServer();
  server.on("stream",handler);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const [local, remote] = memoryDataChannelPair();
  const endpoint = new Endpoint(remote,{parity:"even"});
  const session = serveDcToHttp2({
    grpcAuthority:"127.0.0.1:" + server.address().port, endpoint,
  });
  t.after(() => { local.close(); session.destroy(); server.close(); });
  const client = new Endpoint(local);
  const [id,input] = client.openStream();
  if (open) await client.sendFrame(headersFrame(id,path),input);
  return {client,id,input,session};
}

test("ingress forwards cancellation after HTTP/2 request EOF", {timeout:3000}, async t => {
  let started, stopped;
  const ready = new Promise(resolve => { started = resolve; });
  const done = new Promise(resolve => { stopped = resolve; });
  const {session} = await ingress(t,async (_path,_headers,input) => {
    for await (const event of input) {
      if (event.kind === "half-close") break;
    }
    input.onEnd(stopped);
    started();
    await done;
  });
  const stream = session.request(request);
  stream.end(lpm(Buffer.from("request")));
  await ready;
  stream.close(http2.constants.NGHTTP2_CANCEL);
  assert.equal((await done).code,StatusCode.CANCELLED);
});

test("a truncated HTTP/2 body cannot dispatch or half-close a new request", {timeout:3000}, async t => {
  let dispatched = 0;
  const {session} = await ingress(t, async () => { dispatched++; });
  const stream = session.request(request);
  stream.resume();
  const trailers = once(stream,"trailers");
  stream.end(Buffer.from([0,0,0,0,2,0]));
  assert.equal((await trailers)[0]["grpc-status"],String(StatusCode.INTERNAL));
  assert.equal(dispatched,0);
});

test("a closed DC rejects HTTP/2 requests without opening a stream", {timeout:3000}, async t => {
  const {session,upstream} = await ingress(t,async () => assert.fail("unexpected call"));
  upstream.closeAll();
  const stream = session.request(request);
  stream.resume();
  const response = once(stream,"response");
  stream.end(lpm(Buffer.alloc(0)));
  assert.equal((await response)[0]["grpc-status"],String(StatusCode.UNAVAILABLE));
});

test("a DC batch cancelled before upload never opens an upstream stream", {timeout:3000}, async t => {
  const paths = [];
  const {client,id,input,session} = await egress(t, (stream,headers) => {
    paths.push(headers[":path"]);
    stream.on("error",() => {});
    stream.respond({":status":200,"content-type":"application/grpc","grpc-status":"0"}, {endStream:true});
  }, {open:false});
  await once(session,"connect");
  // Deliver all four frames in the same batch, as on a stdio read.
  const writes = [
    client.sendFrame(headersFrame(id,path),input),
    client.sendFrame(encodeFrame(FrameType.DATA,id,new Uint8Array([1])),input),
    client.sendFrame(encodeFrame(FrameType.HALF_CLOSE,id),input),
  ];
  client.cancelStream(id);
  await Promise.all(writes);
  const [next,reply] = client.openStream();
  await client.sendFrame(headersFrame(next,"/test/Next"),reply);
  let terminal;
  for await (const event of reply) if (event.status) terminal = event.status;
  assert.equal(terminal?.code,StatusCode.OK);
  assert.deepEqual(paths,["/test/Next"]);
});

test("egress forwards cancellation after DC half-close", {timeout:3000}, async t => {
  let started, stopped;
  const ready = new Promise(resolve => { started = resolve; });
  const done = new Promise(resolve => { stopped = resolve; });
  const {client,id,input} = await egress(t, stream => {
    stream.on("end",started);
    stream.on("close",() => stopped(stream.rstCode));
    stream.resume();
  });
  await client.sendFrame(encodeFrame(FrameType.HALF_CLOSE,id),input);
  await ready;
  client.cancelStream(id);
  assert.equal(await done,http2.constants.NGHTTP2_CANCEL);
});

test("egress forwards early status without waiting for a DC half-close", {timeout:3000}, async t => {
  const {input} = await egress(t, stream => {
    stream.respond({":status":200,"content-type":"application/grpc","grpc-status":"7"}, {endStream:true});
  });
  let terminal;
  for await (const event of input) if (event.status) terminal = event.status;
  assert.equal(terminal?.code,StatusCode.PERMISSION_DENIED);
});

test("all partial messages share an allowance and return it on end or cancel", () => {
  const budget = new FrameBudget();
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(MESSAGE_BYTES,1);
  const parser = () => new LpmParser("identity",budget);
  const parsers = Array.from({length:BUFFER_BYTES / MESSAGE_BYTES},parser);
  for (const part of parsers) assert.deepEqual(part.push(prefix),[]);
  assert.throws(() => parser().push(prefix), {code:StatusCode.RESOURCE_EXHAUSTED});
  assert.throws(() => parsers[0].end(),{code:StatusCode.INTERNAL});
  parsers[0].close();
  parsers[0] = parser();
  assert.deepEqual(parsers[0].push(prefix),[]);
  assert.throws(() => parser().push(prefix), {code:StatusCode.RESOURCE_EXHAUSTED});
  for (const part of parsers) part.close();
});

test("closing the DC also closes its upstream HTTP/2 session", {timeout:3000}, async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const {client,session} = await egress(t, stream => {
    stream.resume();
    started();
  });
  await ready;
  const closed = once(session,"close");
  client.dataChannel.close();
  await closed;
  assert.ok(session.closed || session.destroyed);
});
