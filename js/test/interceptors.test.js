// Server interceptors (JS): install order, rejection ends
// the call before the handler, returned claims land on
// ctx.claims when no auth claims are set.

import assert from "node:assert/strict";
import test from "node:test";

import { Channel, Server, StatusCode, StatusError, memoryDataChannelPair } from "../index.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { EchoClient, createEchoService } from "../examples/echo_grpc_dc.js";

let handled = 0;
let seenClaims = null;
const handlers = {
  async unary(req, ctx) {
    handled += 1;
    seenClaims = ctx.claims;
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

test("interceptors run in order, reject before handler, pass claims", async () => {
  handled = 0;
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  const order = [];
  server.addService(createEchoService(handlers));
  server.addInterceptor(async ({ path }) => {
    order.push(`first:${path}`);
    return { sub: "interceptor-user" };
  });
  server.addInterceptor(async ({ metadata }) => {
    order.push("second");
    if (metadata["x-block"] === "yes") {
      throw new StatusError(StatusCode.UNAUTHENTICATED, "blocked by interceptor");
    }
  });
  server.serve(b);
  const base = new Channel(a);
  const client = new EchoClient(base);
  const resp = await client.unary(new EchoRequest({ message: "hi" }));
  assert.equal(resp.message, "echo: hi");
  assert.equal(handled, 1);
  assert.deepEqual(order, ["first:/echo.Echo/Unary", "second"]);
  assert.equal(seenClaims.sub, "interceptor-user");

  const blocked = new EchoClient(
    base.withMetadata({ "x-block": "yes" }),
  );
  await assert.rejects(
    blocked.unary(new EchoRequest({ message: "hi" })),
    (e) => e.code === StatusCode.UNAUTHENTICATED,
  );
  assert.equal(handled, 1, "handler must not run when an interceptor rejects");
});

test("client interceptors run in order, mutate metadata, reject before frames", async () => {
  const [a, b] = memoryDataChannelPair();
  const server = new Server();
  let serverSawToken = null;
  server.addService(createEchoService({
    ...handlers,
    async unary(req, ctx) {
      serverSawToken = ctx.metadata["x-token"] ?? null;
      return handlers.unary(req, ctx);
    },
  }));
  server.serve(b);
  const base = new Channel(a);
  const order = [];
  base.addInterceptor(async ({ path }) => {
    order.push(`first:${path}`);
  });
  base.addInterceptor(async ({ metadata }) => {
    order.push("second");
    if (metadata["x-block"] === "yes") {
      throw new StatusError(StatusCode.UNAUTHENTICATED, "blocked by client interceptor");
    }
    return { ...metadata, "x-token": "from-interceptor" };
  });
  const client = new EchoClient(base);
  const resp = await client.unary(new EchoRequest({ message: "hi" }));
  assert.equal(resp.message, "echo: hi");
  assert.equal(serverSawToken, "from-interceptor");
  assert.deepEqual(order, ["first:/echo.Echo/Unary", "second"]);

  await assert.rejects(
    client.unary(new EchoRequest({ message: "hi" }), { metadata: { "x-block": "yes" } }),
    (err) => {
      assert.equal(err.code, StatusCode.UNAUTHENTICATED);
      assert.match(err.message, /blocked by client interceptor/);
      return true;
    },
  );
  // Streaming calls go through the same hook.
  order.length = 0;
  const got = [];
  for await (const r of await client.serverStream(new EchoRequest({ message: "tick", count: 2 }))) {
    got.push(r.index);
  }
  assert.deepEqual(got, [0, 1]);
  assert.deepEqual(order, ["first:/echo.Echo/ServerStream", "second"]);

  // Channel views (withTraceContext/withMetadata) keep the
  // interceptors installed on the parent channel.
  for (const view of [base.withTraceContext(null), base.withMetadata(null)]) {
    order.length = 0;
    serverSawToken = null;
    const viewClient = new EchoClient(view);
    const vresp = await viewClient.unary(new EchoRequest({ message: "hi" }));
    assert.equal(vresp.message, "echo: hi");
    assert.equal(serverSawToken, "from-interceptor", "view keeps metadata mutation");
    assert.deepEqual(order, ["first:/echo.Echo/Unary", "second"], "view keeps interceptor order");
    await assert.rejects(
      viewClient.unary(new EchoRequest({ message: "hi" }), { metadata: { "x-block": "yes" } }),
      (err) => err.code === StatusCode.UNAUTHENTICATED,
    );
  }
});
