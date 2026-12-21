// Shared by the native and browser Echo peers.
import { StatusCode, StatusError } from "../index.js";
import { EchoRequest, EchoResponse } from "./echo_pb.js";

export const handlers = {
  async unary(req, ctx) {
    if (req.delayMs > 0) await new Promise(resolve => setTimeout(resolve, req.delayMs));
    if (req.message === "fail") {
      throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
    }
    const suffix = ctx.metadata["x-echo"] ? ` [${ctx.metadata["x-echo"]}]` : "";
    return new EchoResponse({ message: `echo: ${req.message}${suffix}`, index: 0 });
  },
  async *serverStream(req) {
    if (req.message === "fail") throw new StatusError(3, "asked to fail");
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
      if (req.message === "fail") throw new StatusError(3, "asked to fail");
      yield new EchoResponse({ message: req.message, index: index++ });
    }
  },
};

export async function exercise(client, report) {
  const req = (message, count = 0) => new EchoRequest({ message, count });
  report("unary=" + (await client.unary(req("hello"))).message);
  const ticks = [];
  for await (const tick of await client.serverStream(req("tick", 3))) ticks.push(tick.message + "#" + tick.index);
  report("server_stream=" + ticks.join(","));
  report("client_stream=" + (await client.clientStream([req("a"), req("b"), req("c")])).message);
  const replies = [];
  for await (const reply of await client.bidi([req("x"), req("y")])) replies.push(reply.message);
  report("bidi=" + replies.join(","));
  report("metadata=" + (await client.unary(req("hello"), {metadata: {"x-echo": "meta"}})).message);
  try {
    await client.unary(new EchoRequest({message: "slow", delayMs: 400}), {timeout: 50});
    report("deadline=no error");
  } catch (error) {
    report("deadline=" + error.code);
  }
  try {
    await client.unary(req("fail"));
    report("error_case=no error");
  } catch (error) {
    if (error.code !== StatusCode.INVALID_ARGUMENT) throw error;
    report("error_case=" + error.message);
  }
}
