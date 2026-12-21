import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "../starter/signal.mjs";
import { Peer } from "../../webrtc/js/peer.js";
import { Server } from "../../js/index.js";
import { handlers } from "../../js/examples/echo_interop.js";
import { connectFrameChannel, serveGeneratedService } from "../../js/src/connectmux.js";
import { createEchoService } from "../../js/examples/echo_grpc_dc.js";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };
function asset(rel) {
  if (rel === "index.html") return join(HERE, rel);
  if (!rel || rel.includes("\\") || rel.split("/").some(p => !p || p.startsWith("."))) throw Error("invalid path");
  if (/^browser-test\/node_modules\/(pyodide|@ruby\/3[.]4-wasm-wasi\/dist|@php-wasm\/web-8-4\/asyncify)\//.test(rel) ||
      /^browser-test\/(?!node_modules\/)[\w./+-]+[.](html|m?js|wasm|json)$/.test(rel) ||
      /^js\/(index|wire_gen|src\/[\w-]+|examples\/echo_(pb|grpc_dc|interop))[.]js$/.test(rel) ||
      /^(python|ruby|php)\/(grpcdc(\/[\w-]+)?|examples\/(echo_[\w-]+|stdio))[.](py|rb|php)$/.test(rel) ||
      /^wasm\/(python|ruby|php)\/echo[.](py|rb|php)$/.test(rel)) return join(ROOT, rel);
  throw Error("unknown asset");
}
const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const path = asset(url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1)));
    const body = await readFile(path);
    res.writeHead(200, {
      "content-type": MIME[extname(path)] ?? "application/octet-stream",
      // Lua/Rust native Wasm clients use a SharedArrayBuffer
      // worker mailbox; that needs cross-origin isolation.
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
const wss = new WebSocketServer({ server: http });
wss.on("connection", (ws) => {
  ws.on("message", async (data) => {
    const msg = JSON.parse(String(data));
    if (msg.kind === "offer") {
      const answerer = await Peer.create();
      const grpcServer = new Server();
      grpcServer.addService(createEchoService(handlers));
      ws.send(JSON.stringify({ kind: "answer", sdp: answerer.handleOffer(msg.sdp) }));
      const endpoint = await answerer.connect();
      endpoint.onchannel = channel => {
        if (channel.label === "connect") serveGeneratedService(connectFrameChannel(channel), createEchoService(handlers));
        else grpcServer.serve(channel);
      };
      ws.on("close", () => answerer.close());
    }
  });
});
http.listen(PORT, () => console.log(`browser examples: open http://localhost:${PORT}/`));