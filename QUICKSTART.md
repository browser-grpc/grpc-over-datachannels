# Quickstart

## 1. Make a call without installing anything

Open the [generator](https://browser-grpc.github.io/grpc-over-datachannels/app/)
and press **Run your first RPC**. Look for `echo: hello` and three ticks.
The client and server run in one tab using an in-memory channel.

For the rest of this guide, install Git and Node.js 22 or newer.
Clone once and run each command from the repository root.

    git clone https://github.com/browser-grpc/grpc-over-datachannels
    cd grpc-over-datachannels
    node js/examples/echo_demo.js

That prints replies for all four call shapes. To edit a smaller version,
save the following as `js/examples/first.mjs` and run
`node js/examples/first.mjs`. Change the request and run it again.

```js
import { Channel, Server, memoryDataChannelPair } from "../index.js";
import { EchoClient, createEchoService } from "./echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "./echo_pb.js";

const [a, b] = memoryDataChannelPair();
const server = new Server();
server.addService(createEchoService({
  async unary(req) { return new EchoResponse({ message: "echo: " + req.message }); },
  async *serverStream(req) {
    for (let i = 0; i < req.count; i++) yield new EchoResponse({ message: req.message, index: i });
  },
  async clientStream(requests) {
    const parts = [];
    for await (const req of requests) parts.push(req.message);
    return new EchoResponse({ message: parts.join("+"), index: parts.length });
  },
  async *bidi(requests) {
    for await (const req of requests) yield new EchoResponse({ message: req.message });
  },
}));
server.serve(b);
const client = new EchoClient(new Channel(a));
const reply = await client.unary(new EchoRequest({ message: "hello" }));
console.log(reply.message); // echo: hello
```

## 2. Connect a browser to Node

    node examples/starter/server.mjs

Open http://localhost:8080/ in Chromium and press **Run Echo calls**.
Expect `unary: echo: hello`, ticks 0,1,2 and replies x,y. The WebSocket
exchanges connection details. The calls use a real WebRTC DataChannel.
If 8080 is busy, set PORT to another port. Stop the server with Ctrl+C.

The Playwright tests use Node.js 24.22.0 and its bundled npm.
On Linux with the Playwright dependencies installed, run the automated check.

    (cd browser-test && npm ci && npx playwright install chromium)
    node browser-test/native_step2.mjs chromium

## 3. Generate stubs

Install protoc, then generate the bundled service with the Node plugin.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-js="$PWD/bin/protoc-gen-grpc-dc-js" --grpc-dc-js_out=out -I proto proto/echo.proto

Look for `out/echo_pb.js` (messages) and `out/echo_grpc_dc.js` (RPCs).
Replace `proto/echo.proto` with your own file under `proto/` to change the service.
For a complete project, download the starter kit from the generator.

[Continue with the 18 lessons](EXAMPLES.md).
