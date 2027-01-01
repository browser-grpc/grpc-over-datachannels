// Resource and lifecycle checks with an independent node:http2 peer.
import assert from "node:assert/strict";
import { once } from "node:events";
import http2 from "node:http2";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { FrameType, headersFrame, encodeFrame, StatusCode } from "../src/codec.js";
import { MESSAGE_BYTES } from "../src/flow.js";
import { http2Channel } from "../src/http2.js";

const bytes = { encode: value => value, decode: value => value };
const request = Buffer.from("test");
const headers = { ":status": 200, "content-type": "application/grpc" };
const call = (ch, path, options) => ch.unary(path, request, bytes, bytes, {timeout: 2000, ...options});

async function fixture(t, handle) {
  const server = http2.createServer();
  server.on("stream", (stream, head) => {
    stream.on("error", () => {}); // Peer-initiated resets are expected.
    handle(stream, head[":path"], head);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const channel = http2Channel("127.0.0.1:" + server.address().port);
  const dc = channel.endpoint.dataChannel;
  t.after(() => {
    dc.session.destroy();
    server.close();
  });
  return channel;
}

function respond(stream, body, metadata = {}) {
  stream.respond({ ...headers, ...metadata }, {waitForTrailers:true});
  stream.on("wantTrailers", () => stream.sendTrailers({"grpc-status":"0", "echo-bin":"YQ=="}));
  stream.end(body);
}

test("HTTP/2 completed calls release stream state and expose removable listeners", async t => {
  const ch = await fixture(t, stream => {
    const chunks = [];
    stream.on("data", chunk => chunks.push(chunk));
    stream.on("end", () => respond(stream, Buffer.concat(chunks), {"grpc-encoding":"gzip"}));
  });
  const dc = ch.endpoint.dataChannel;
  let received = 0, closed = 0;
  const count = () => received++;
  dc.addEventListener("message", count);
  dc.addEventListener("close", () => closed++);
  let trailers;
  for (let i = 0; i < 64; ++i) {
    const result = await call(ch, "/test/Echo", {
      metadata: { "grpc-encoding": "gzip" },
      onTrailers: md => { trailers = md; },
    });
    assert.deepEqual(Buffer.from(result), request);
    assert.equal(trailers["echo-bin"], "YQ==");
    assert.equal(ch.http2Stats().activeStreams, 0);
    if (i === 0) dc.removeEventListener("message", count);
  }
  assert.equal(received, 3);
  assert.equal(ch.http2Stats().streamsOpened, 64);
  dc.close();
  dc.close();
  assert.equal(closed, 1);
  assert.equal(dc.readyState, "closed");
  await assert.rejects(call(ch, "/test/Echo"), { code: StatusCode.UNAVAILABLE });
});

test("missing status terminates immediately, including HTTP errors", async t => {
  const ch = await fixture(t, (stream, path) => {
    stream.resume();
    stream.respond(path.endsWith("Down") ? {":status":503} : headers);
    stream.end(Buffer.alloc(5));
  });
  await assert.rejects(call(ch, "/test/Missing"), {code:StatusCode.INTERNAL});
  await assert.rejects(call(ch, "/test/Down"), {code:StatusCode.UNAVAILABLE});
  assert.equal(ch.http2Stats().activeStreams, 0);
});

test("trailers-only rejection tolerates stray escapes and preserves binary metadata", async t => {
  const ch = await fixture(t, stream => {
    stream.resume();
    stream.respond({...headers, "grpc-status":"7", "grpc-message":"100% %F0%9F%A6%80", "why-bin":"YQ=="}, {endStream:true});
  });
  await assert.rejects(call(ch, "/test/Deny"), error => {
    assert.equal(error.code, StatusCode.PERMISSION_DENIED);
    assert.equal(error.statusMessage, "100% 🦀");
    assert.equal(error.trailers["why-bin"], "YQ==");
    return true;
  });
  assert.equal(ch.http2Stats().activeStreams, 0);
});

test("invalid framing affects only one call and a partial body cannot be OK", async t => {
  const ch = await fixture(t, (stream, path) => {
    stream.resume();
    switch (path) {
      case "/test/Flag": return respond(stream, Buffer.from([2,0,0,0,0]));
      case "/test/Truncated": return respond(stream, Buffer.from([0,0,0,0,3,1,2]));
      case "/test/TooLarge":
        stream.respond(headers);
        stream.write(Buffer.from([0,1,0,0,1]));
        return; // Reject from the prefix alone, before allocating the body.
      case "/test/Gzip": {
        const data = gzipSync(Buffer.alloc(MESSAGE_BYTES + 1));
        const prefix = Buffer.alloc(5);
        prefix[0] = 1;
        prefix.writeUInt32BE(data.length,1);
        return respond(stream, Buffer.concat([prefix,data]), {"grpc-encoding":"gzip"});
      }
      case "/test/OtherCodec":
        return respond(stream, Buffer.from([1,0,0,0,1,0]), {"grpc-encoding":"other"});
      default: return respond(stream, Buffer.alloc(5));
    }
  });
  for (const [path,code] of Object.entries({
    Flag:StatusCode.INVALID_ARGUMENT, Truncated:StatusCode.INTERNAL,
    TooLarge:StatusCode.RESOURCE_EXHAUSTED, Gzip:StatusCode.RESOURCE_EXHAUSTED,
    OtherCodec:StatusCode.UNIMPLEMENTED,
  })) {
    await assert.rejects(call(ch,"/test/" + path),{code}, path);
    assert.equal((await call(ch,"/test/Empty")).length, 0);
    assert.equal(ch.http2Stats().activeStreams, 0);
  }
});

test("a stalled HTTP/2 upload can be cancelled without waiting for drain", {timeout:5000}, async t => {
  let ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const ch = await fixture(t, stream => ready(stream));
  const endpoint = ch.endpoint;
  const dc = endpoint.dataChannel;
  const [id, input] = endpoint.openStream();
  await endpoint.sendFrame(headersFrame(id,"/test/Stalled"), input);
  const server = await connected;
  const closed = once(server,"close");
  await endpoint.sendFrame(encodeFrame(FrameType.DATA,id, Buffer.alloc(2<<20)), input);
  assert.ok(dc.bufferedAmount > 0);
  endpoint.cancelStream(id);
  await closed;
  assert.equal(dc.bufferedAmount,0);
  assert.equal(dc.stats().activeStreams,0);
});

test("closing the channel settles an active call with unavailable", {timeout:5000}, async t => {
  let ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const ch = await fixture(t, stream => { stream.resume(); ready(); });
  const pending = call(ch,"/test/Idle");
  await connected;
  ch.endpoint.dataChannel.close();
  await assert.rejects(pending,{code:StatusCode.UNAVAILABLE});
  assert.equal(ch.http2Stats().activeStreams,0);
});

test("early trailers release a blocked HTTP/2 writer", {timeout:5000}, async t => {
  let ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const ch = await fixture(t, stream => ready(stream));
  const endpoint = ch.endpoint;
  const [id, input] = endpoint.openStream();
  await endpoint.sendFrame(headersFrame(id,"/test/Early"),input);
  const server = await connected;
  const closed = once(server,"close");
  await endpoint.sendFrame(encodeFrame(FrameType.DATA,id,Buffer.alloc(2<<20)),input);
  server.respond({...headers,"grpc-status":"7"},{endStream:true});
  assert.equal((await input.next()).value.status.code,StatusCode.PERMISSION_DENIED);
  await closed;
  assert.equal(ch.http2Stats().activeStreams,0);
  assert.equal(endpoint.dataChannel.bufferedAmount,0);
});

test("HTTP/2 reset numbers map to the grpc-go statuses and allow another call", async t => {
  const ch = await fixture(t, (stream, path) => {
    stream.resume();
    stream.on("end", () => stream.close(Number(path.split("/").pop())));
  });
  // grpc-go transport mappings, independent of the generated table.
  for (const [reset, expected] of [
    [1, StatusCode.INTERNAL], [3, StatusCode.RESOURCE_EXHAUSTED],
    [7, StatusCode.UNAVAILABLE], [8, StatusCode.CANCELLED],
    [11, StatusCode.RESOURCE_EXHAUSTED], [12, StatusCode.PERMISSION_DENIED],
    [0x108, StatusCode.UNKNOWN],
  ]) {
    await assert.rejects(call(ch, "/test/" + reset), {code:expected}, "reset " + reset);
    assert.equal(ch.http2Stats().activeStreams, 0);
  }
});
