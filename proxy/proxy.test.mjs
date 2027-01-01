// Proxy tests (ingress-first):
//  1. spec parity: generated mode table matches implementation
//  2. HTTP/2 ingress: stock HTTP/2 gRPC client -> proxy ->
//     grpc-dc Server over WebRTC-Direct (agent)

import assert from "node:assert/strict";
import http2 from "node:http2";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { EchoRequest, EchoResponse } from "../js/examples/echo_pb.js";
import { EchoClient, createEchoService } from "../js/examples/echo_grpc_dc.js";
import { Channel, Endpoint, Server, memoryDataChannelPair, setTracer } from "../js/index.js";
import { LpmParser, lpm, serveDcToHttp2, serveHttp2ToDc } from "../proxy/bridge.mjs";
import { dialDc, startIngressProxy } from "./grpc-dc-proxy.mjs";
import { startAgent } from "./grpc-dc-agent.mjs";

test("omitting HTTP/2 or passing only port zero still disables the library listener", async () => {
  for (const options of [{}, { http2Port: 0 }]) {
    const proxy = await startIngressProxy(options);
    assert.equal(proxy.http2, null);
    assert.equal(proxy.http2Port, 0);
    await proxy.close();
  }
});

test("proxy: generated mode table matches implementation", async () => {
  const spec = JSON.parse(await readFile(new URL("./proxy_modes.generated.json", import.meta.url), "utf8"));
  const byId = Object.fromEntries(spec.modes.map((m) => [m.id, m]));
  assert.equal(byId["http2-ingress"]?.status, "shipped");
  assert.deepEqual(
    Object.keys(byId),
    ["http2-ingress", "http2-ingress-rust", "dc-egress-rust", "smoltcp-sidecar", "link-stats"],
    "proxy modes: HTTP/2 over TCP ingress/egress plus the native-wrapper legs",
  );
  assert.equal(byId["smoltcp-sidecar"]?.status, "shipped");
  assert.equal(byId["link-stats"]?.status, "shipped");
  assert.equal(byId["dc-egress"], undefined, "Node egress mode stays removed; egress is the Rust proxy");
  const proxySource = await readFile(new URL("./grpc-dc-proxy.mjs", import.meta.url), "utf8");
  assert.match(proxySource, /serveHttp2ToDc/, "http2-ingress must use the bridge server");
  assert.doesNotMatch(proxySource, /TcpFramedChannel|--tcp/, "custom TCP ingress was removed");
  assert.match(proxySource, /directClientStackEndpoint/, "DC leg must dial WebRTC-Direct");
  assert.doesNotMatch(proxySource, /serveDcToHttp2|startEgressProxy/, "Node egress direction was removed");
});

// Raw HTTP/2 gRPC client call against the ingress listener.
function http2Call(port, path, payload, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    const stream = session.request({
      ":path": path,
      ":method": "POST",
      ":scheme": "http",
      "content-type": "application/grpc",
      te: "trailers",
      ...extraHeaders,
    });
    const parser = new LpmParser("identity");
    const messages = [];
    let trailers = null;
    stream.on("data", (chunk) => messages.push(...parser.push(chunk)));
    stream.on("trailers", (t) => (trailers = t));
    stream.on("error", reject);
    stream.on("end", () => {
      session.close();
      resolve({ messages, trailers });
    });
    stream.end(lpm(payload));
  });
}

async function startIngress(t) {
  const agent = await startAgent({});
  t.after(() => agent.close());
  const dc = await dialDc(agent.multiaddr);
  const proxy = await startIngressProxy({
    dcStackEndpoint: dc.endpoint,
    dc,
    listenHttp2: true,
  });
  t.after(() => proxy.close());
  return proxy;
}

test("proxy ingress: compression starting mid-stream is transcoded", { timeout: 60000 }, async (t) => {
  let seenEncoding = "unset";
  const handlers = {
    async unary(req) {
      return new EchoResponse({ message: `echo: ${req.message}`, index: 0 });
    },
    async *serverStream(req) {
      for (let i = 0; i < req.count; i++) {
        yield new EchoResponse({ message: req.message, index: i });
      }
    },
    async clientStream(reqs) {
      let n = 0;
      for await (const _req of reqs) n++;
      return new EchoResponse({ message: "joined", index: n });
    },
    async *bidi(reqs, ctx) {
      seenEncoding = ctx.metadata["grpc-encoding"] ?? null;
      for await (const req of reqs) {
        yield new EchoResponse({ message: `echo: ${req.message}`, index: 0 });
      }
    },
  };
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers));
  server.serve(b);
  const http2Server = await serveHttp2ToDc({ port: 0, endpoint: new Endpoint(a) });
  const { port } = http2Server.address();
  t.after(() => http2Server.close());

  // First request message identity (flag 0), second gzipped
  // (flag 1), no grpc-encoding header: compression that starts
  // mid-stream. The bridge decompresses every flagged message,
  // so payloads arrive intact on the compression-free wire...
  const messages = await new Promise(async (resolve, reject) => {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    const stream = session.request({
      ":path": "/echo.Echo/Bidi",
      ":method": "POST",
      ":scheme": "http",
      "content-type": "application/grpc",
      te: "trailers",
    });
    const parser = new LpmParser("identity");
    const msgs = [];
    let onFirst = null;
    stream.on("data", (chunk) => {
      msgs.push(...parser.push(chunk));
      if (msgs.length === 1 && onFirst) onFirst();
    });
    stream.on("error", reject);
    stream.on("end", () => {
      session.close();
      resolve(msgs);
    });
    stream.write(lpm(EchoRequest.encode(new EchoRequest({ message: "one" }))));
    // Wait for the first echo: the request HEADERS frame has
    // now certainly gone out (without grpc-encoding) before
    // the compressed message arrives.
    await new Promise((res) => (onFirst = res));
    const packed = gzipSync(EchoRequest.encode(new EchoRequest({ message: "two" })));
    const framed = Buffer.alloc(5 + packed.length);
    framed[0] = 1;
    framed.writeUInt32BE(packed.length, 1);
    packed.copy(framed, 5);
    stream.end(framed);
  });
  assert.deepEqual(
    messages.map((m) => EchoResponse.decode(m).message),
    ["echo: one", "echo: two"],
  );
  // ...but the grpc-encoding metadata cannot be surfaced: the
  // request HEADERS frame already went out with the first
  // (uncompressed) message. Documented limitation — only the
  // per-message expect_compressed metadata check is affected,
  // never the payloads.
  assert.equal(seenEncoding, null);
});

test("proxy ingress http2: stock HTTP/2 client -> proxy -> grpc-dc server (WebRTC-Direct)", { timeout: 120000 }, async (t) => {
  const proxy = await startIngress(t);

  const unary = await http2Call(
    proxy.http2Port,
    "/echo.Echo/Unary",
    EchoRequest.encode(new EchoRequest({ message: "hello" })),
  );
  assert.equal(unary.trailers["grpc-status"], "0");
  assert.equal(EchoResponse.decode(unary.messages[0]).message, "echo: hello");

  const stream = await http2Call(
    proxy.http2Port,
    "/echo.Echo/ServerStream",
    EchoRequest.encode(new EchoRequest({ message: "tick", count: 3 })),
  );
  assert.deepEqual(
    stream.messages.map((m) => EchoResponse.decode(m).index),
    [0, 1, 2],
  );

  const fail = await http2Call(
    proxy.http2Port,
    "/echo.Echo/Unary",
    EchoRequest.encode(new EchoRequest({ message: "fail" })),
  );
  assert.equal(fail.trailers["grpc-status"], "3");
});

test("proxy span: bridge hop parents the server span", { timeout: 60000 }, async (t) => {
  const starts = [];
  setTracer({
    onStart: (kind, method, traceId, spanId, parentSpanId) =>
      starts.push({ kind, method, traceId, spanId, parentSpanId }),
    onEnd: () => {},
  });
  t.after(() => setTracer(null));
  const handlers = {
    async unary(req) {
      return new EchoResponse({ message: `echo: ${req.message}`, index: 0 });
    },
    async *serverStream(req) {
      yield new EchoResponse({ message: req.message, index: 0 });
    },
    async clientStream(reqs) {
      let n = 0;
      for await (const _req of reqs) n++;
      return new EchoResponse({ message: "joined", index: n });
    },
    async *bidi(reqs) {
      for await (const req of reqs) {
        yield new EchoResponse({ message: `echo: ${req.message}`, index: 0 });
      }
    },
  };
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  server.addService(createEchoService(handlers));
  server.serve(b);
  const http2Server = await serveHttp2ToDc({ port: 0, endpoint: new Endpoint(a) });
  const { port } = http2Server.address();
  t.after(() => http2Server.close());

  const traceId = "a".repeat(32);
  const incomingSpan = "b".repeat(16);
  const payload = EchoRequest.encode(new EchoRequest({ message: "hello" }));
  await http2Call(port, "/echo.Echo/Unary", payload, {
    traceparent: `00-${traceId}-${incomingSpan}-01`,
  });

  const proxySpan = starts.find((s) => s.kind === "proxy");
  const serverSpan = starts.find((s) => s.kind === "server");
  assert.ok(proxySpan, "proxy span recorded");
  assert.ok(serverSpan, "server span recorded");
  assert.equal(proxySpan.traceId, traceId);
  assert.equal(proxySpan.parentSpanId, incomingSpan);
  assert.equal(serverSpan.traceId, traceId);
  assert.equal(serverSpan.parentSpanId, proxySpan.spanId);
});

test("proxy span: HTTP/2 egress propagates sampling and finishes once on error", async t => {
  const server = http2.createServer();
  const received = [], starts = [], ends = [];
  server.on("stream", (stream, headers) => {
    received.push(headers.traceparent);
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": headers.fail ? "7" : "0" }));
      stream.end(headers.fail ? undefined : lpm(EchoResponse.encode(new EchoResponse({ message: "ok" }))));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const [a, b] = memoryDataChannelPair();
  const session = serveDcToHttp2({
    endpoint: new Endpoint(b), grpcAuthority: "127.0.0.1:" + server.address().port,
  });
  t.after(() => { setTracer(null); session.destroy(); server.close(); });
  setTracer({
    onStart: (kind, path, trace, id, parent) => starts.push({ kind, trace, id, parent }),
    onEnd: (kind, path, trace, id, status) => ends.push({ kind, id, status }),
  });
  const client = new EchoClient(new Channel(a));
  const call = metadata => client.unary(new EchoRequest(), { timeout: 3000, metadata });
  assert.equal((await call({})).message, "ok");
  const [root, hop] = starts;
  assert.equal(hop.kind, "proxy");
  assert.equal(hop.parent, root.id);
  assert.equal(received[0], `00-${root.trace}-${hop.id}-01`);
  await call({ traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00" });
  assert.match(received[1], /^00-a{32}-[a-f0-9]{16}-00$/);
  assert.equal(starts.length, 2);
  await assert.rejects(call({ fail: "yes" }), e => e.code === 7);
  assert.deepEqual(ends.filter(e => e.kind === "proxy").map(e => e.status), ["OK", "PERMISSION-DENIED"]);
  await call({ "zk-proof": "opaque", "zk-slot": "0" });
  assert.equal(received[3], undefined);
  assert.equal(starts.length, 4);
});
