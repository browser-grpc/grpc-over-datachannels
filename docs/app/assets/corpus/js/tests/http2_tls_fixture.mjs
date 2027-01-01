// Stock Node HTTP/2 TLS peer for the native oracles. With --run, host
// an additional non-ALPN TLS listener and check every received request.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { Endpoint, Server, memoryDataChannelPair } from "../index.js";
import { createEchoService } from "../examples/echo_grpc_dc.js";
import { handlers } from "../examples/echo_interop.js";
import { serveHttp2ToDc } from "../../oracle/bridge.mjs";
import { localhostIdentity } from "./http2-test-identity.mjs";

const {cert, key} = localhostIdentity();
const tls = {cert: readFileSync(cert), key: readFileSync(key)};
const [a, b] = memoryDataChannelPair();
const server = new Server();
server.addService(createEchoService(handlers));
server.serve(b);
const listener = await serveHttp2ToDc({port: 0, endpoint: new Endpoint(a), tls});
const port = listener.address().port;
let child;
for (const name of ["SIGTERM", "SIGINT"]) {
  process.once(name, () => { child?.kill(); process.exit(child ? 1 : 0); });
}

if (process.argv[2] !== "--run") {
  console.log("READY " + port + " " + cert);
} else {
  const sessions = new Map();
  const wrongRoot = localhostIdentity();
  const noALPN = createServer(tls, socket => socket.end());
  noALPN.listen(0, "127.0.0.1");
  await once(noALPN, "listening");
  listener.on("stream", (stream, headers) => {
    const {session} = stream;
    assert.equal(session.socket.servername, "localhost");
    assert.equal(session.alpnProtocol, "h2");
    assert.equal(headers[":scheme"], "https");
    if (!sessions.has(session)) sessions.set(session, new Set());
    sessions.get(session).add(headers[":path"]);
  });
  const lib = fileURLToPath(new URL("../../rust/target/http2/debug/libgrpc_dc.so", import.meta.url));
  // A well-formed, unrelated bundle makes the negative trust case independent
  // of system roots or the contents of the parent process's SSL_CERT_FILE.
  child = spawn(process.argv[3], process.argv.slice(4), {
    env: {...process.env, GRPC_DC_HTTP2_LIB: process.env.GRPC_DC_HTTP2_LIB || lib,
      GRPC_DC_HTTP2_TLS_AUTHORITY: "127.0.0.1:" + port,
      GRPC_DC_HTTP2_NO_ALPN: "127.0.0.1:" + noALPN.address().port,
      GRPC_DC_HTTP2_TLS_CA: cert, SSL_CERT_FILE: wrongRoot.cert},
    stdio: "inherit", timeout: 150000,
  });
  const [code, signal] = await once(child, "close");
  assert.equal(code, 0, "native HTTP/2 client exit " + (code ?? signal));
  assert.equal(sessions.size, 2, "two independent, verified TLS connections");
  for (const paths of sessions.values()) {
    assert.deepEqual(paths, new Set(["Unary", "ServerStream", "ClientStream", "Bidi"].map(m => "/echo.Echo/" + m)));
  }
  noALPN.close();
  listener.close();
}
