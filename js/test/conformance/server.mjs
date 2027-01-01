// Official HTTP/2 reference client -> Connect-Node HTTP adapter ->
// Connect mux -> generated service. The HTTP edge is not a custom HTTP parser.
import { createServer } from "node:http2";
import { once } from "node:events";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ConnectError, createClient } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { createConnectMuxTransport, serveGeneratedService } from "../../src/connectmux.js";
import { checkedFrames, muxOptions, generated, messages, Any, service, requests, reply } from "./runner.mjs";
import { conformanceHandlers } from "./handlers.mjs";

function inProcess() {
  const a = {}, b = {};
  function side(local, peer) {
    return {
      onMessage: receive => local.receive = receive,
      send(bytes) { queueMicrotask(() => peer.receive(bytes)); },
    };
  }
  const definition = generated.createConformanceServiceService(conformanceHandlers(messages, Any));
  serveGeneratedService(side(a, b), definition, muxOptions);
  return side(b, a);
}

function routes(router, frames) {
  const client = createClient(service, createConnectMuxTransport(frames, {
    serialize: (type, value) => toBinary(type, create(type, value)),
    deserialize: fromBinary,
  }, muxOptions));
  const handlers = {};
  for (const method of service.methods) {
    const call = (input, ctx) => client[method.localName](input, {
      headers: ctx.requestHeader,
      onHeader: md => md.forEach((v, k) => ctx.responseHeader.append(k, v)),
      onTrailer: md => md.forEach((v, k) => ctx.responseTrailer.append(k, v)),
    });
    const rethrow = (err, ctx) => {
      if (err.name === "ConnectError") {
        err.responseHeader?.forEach((v, k) => ctx.responseHeader.set(k, v));
        err.metadata.forEach((v, k) => ctx.responseTrailer.set(k, v));
        const details = err.details.map(d => ({type: d.type, value: Buffer.from(d.value, "base64")}));
        throw new ConnectError(err.rawMessage, err.code, undefined, details);
      }
      throw err;
    };
    handlers[method.localName] = method.methodKind === "unary" || method.methodKind === "client_streaming"
      ? async (input, ctx) => {
          try { return await call(input, ctx); } catch (err) { rethrow(err, ctx); }
        }
      : async function* (input, ctx) {
          try { yield* call(input, ctx); } catch (err) { rethrow(err, ctx); }
        };
  }
  router.service(service, handlers);
}

for await (const req of requests("Server")) {
  if (req.useTls || req.useWebsocket) throw new Error("expected h2c");
  const session = process.env.CONNECT_BROWSER
    ? await (await import("../../../browser-test/connect-conformance.mjs")).browserPeer("server")
    : undefined;
  const frames = checkedFrames(session?.frames ?? inProcess());
  const server = createServer(connectNodeAdapter({routes: router => routes(router, frames)}));
  process.once("SIGTERM", async () => {
    server.close();
    await session?.close();
    process.exit(0);
  });
  const host = "127.0.0.1";
  server.listen(0, host);
  await once(server, "listening");
  await reply("Server", {host, port: server.address().port});
  break;
}
