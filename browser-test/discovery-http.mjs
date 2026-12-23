// Compiled as an optional chunk for the comparison page. Keep the server
// inside the tab unless the benchmark harness supplies its loopback URL.
import { createFileRegistry, fromBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { createClient, createConnectRouter } from "@connectrpc/connect";
import { universalServerResponseToFetch } from "@connectrpc/connect/protocol";
import { createConnectTransport, createGrpcWebTransport } from "@connectrpc/connect-web";
import descriptor from "./connect_http_gen/echo.bin";

const echo = createFileRegistry(fromBinary(FileDescriptorSetSchema, descriptor)).getService("echo.Echo");
const router = createConnectRouter({grpc:false});
router.service(echo, {
  unary: req => ({message:"echo: " + req.message}),
  async *serverStream(req) {
    for (let index = 0; index < req.count; index++) yield {message:req.message, index};
  },
});
const routes = new Map(router.handlers.map(h => [h.requestPath, h]));

// Firefox can read a request with arrayBuffer() even when Request.body
// is absent. These two browser methods each send a single bounded message.
async function deliver(request) {
  const handle = routes.get(new URL(request.url).pathname);
  const bytes = new Uint8Array(await request.arrayBuffer());
  const response = await handle({
    httpVersion:"1.1", method:request.method, url:request.url, header:request.headers,
    signal:request.signal, body:(async function* () { yield bytes; })(),
  });
  return universalServerResponseToFetch(response);
}

export function httpEcho(protocol, measure, loopback = false) {
  if (loopback && location.hostname !== "127.0.0.1") throw Error("Loopback only");
  const transport = protocol === "grpc-web" ? createGrpcWebTransport : createConnectTransport;
  const client = createClient(echo, transport({
    baseUrl: loopback ? location.origin : "https://echo.invalid",
    useBinaryFormat:true,
    async fetch(input, init) {
      const request = new Request(input, init);
      if (measure) measure("request", (await request.clone().arrayBuffer()).byteLength);
      const response = loopback ? await fetch(request) : await deliver(request);
      if (measure) measure("response", (await response.clone().arrayBuffer()).byteLength);
      return response;
    },
  }));
  // The generated grpc-dc classes have their own codec. Pass plain message
  // initializers to Connect-ES so both paths serialize exactly the same fields.
  const plain = ({message, count}) => ({message, count});
  return {unary: r => client.unary(plain(r)), serverStream: r => client.serverStream(plain(r))};
}
