// Local Echo demo. stdout is exclusively the grpc-dc-monitor event stream.
import dgram from "node:dgram";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { Server } from "../../js/src/server.js";
import { setTracer } from "../../js/src/codec.js";
import { EchoResponse } from "../../js/examples/echo_pb.js";
import { createEchoService } from "../../js/examples/echo_grpc_dc.js";
import { RendezvousListener } from "../../webrtc/js/rendezvous.js";
import { loadRustCores } from "../../webrtc/js/rust_cores.js";

const ip = "127.0.0.1";
const assets = new Map([
  ["/", "./browser.html"],
  ["/client.js", "./client.js"],
  ...[
    "wire_gen",
    "examples/echo_pb",
    "examples/echo_grpc_dc",
    "src/channel",
    "src/codec",
    "src/dynamic",
    "src/endpoint",
    "src/rendezvous",
    "src/structdc",
  ].map((file) => ["/js/" + file + ".js", "../../js/" + file + ".js"]),
]);

// A UDP socket adapter lets tests delay and discard actual encrypted data
// packets without changing the host network or touching other connections.
class Link extends EventEmitter {
  socket = dgram.createSocket("udp4");
  delay = 0;
  every = 0;
  attempted = 0;
  dropped = 0;
  sent = 0;
  received = 0;
  timers = new Set();

  async open() {
    this.socket.bind(0, ip);
    await once(this.socket, "listening");
    this.socket.on("message", (bytes, source) => {
      this.received += bytes.length;
      this.emit("message", bytes, source);
    });
  }
  address() {
    return this.socket.address();
  }
  send(bytes, port, address, callback) {
    if (bytes[0] === 23) {
      // DTLS application data
      this.attempted++;
      if (this.every && this.attempted % this.every === 0) {
        this.dropped++;
        callback?.(null);
        return;
      }
    }
    const send = () => {
      this.sent += bytes.length;
      this.socket.send(bytes, port, address, callback);
    };
    if (!this.delay) return send();
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      send();
    }, this.delay);
    this.timers.add(timer);
  }
  close() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.socket.close();
  }
}

export async function startDemo({ emit, dashboard }) {
  await loadRustCores();
  const link = new Link();
  const server = new Server();
  const tracing = process.env.GRPC_DC_DEMO_TRACING === "1";
  if (tracing) setTracer({});
  server.monitorTo(emit, { parents: tracing });
  server.addService(
    createEchoService({
      unary: (req) => new EchoResponse({ message: req.message }),
      async *serverStream(req) {
        for (let i = 0; i < Math.min(16, req.count); i++) {
          yield new EchoResponse({ message: req.message, index: i });
        }
      },
      async clientStream(requests) {
        let last = "",
          index = 0;
        for await (const req of requests) {
          last = req.message;
          index++;
        }
        return new EchoResponse({ message: last, index });
      },
      async *bidi(requests) {
        for await (const req of requests) yield new EchoResponse({ message: req.message });
      },
    }),
  );
  const files = await Promise.all(
    [...assets].map(async ([route, path]) => [route, await readFile(new URL(path, import.meta.url))]),
  );
  await link.open();
  const peers = new Set();
  let rtt = "-",
    ice = "new";
  const loss = () => Math.round((10000 * link.dropped) / Math.max(link.attempted, 1));
  function report() {
    emit(`bytes ${link.sent} ${link.received}\nice ${ice}\n`);
    link.sent = link.received = 0;
    emit(peers.size ? `transport ${peers.size} 0 - ${rtt} ${loss()}\n` : "transport clear\n");
  }
  const listener = new RendezvousListener(link, {
    localIps: [ip],
    onChannel(channel, peer) {
      if (channel.label !== "grpc") return channel.close();
      peers.add(peer);
      emit("peer +\n");
      ice = "connected";
      channel.onclose = () => {
        if (!peers.delete(peer)) return;
        emit("peer -\n");
        if (!peers.size) {
          ice = "closed";
          rtt = "-";
        }
        void peer.close();
      };
      server.serve(channel);
    },
  });
  const timer = setInterval(report, 500);
  const content = new Map(files);
  const http = createServer((req, res) => {
    const origin = "http://" + ip + ":" + http.address().port;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    const respond = (code) => res.writeHead(code).end();
    if (
      "http://" + req.headers.host !== origin ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return respond(403);
    if (req.method === "POST" && req.url === "/profile") {
      if (req.headers.origin !== origin) return respond(403);
      const mode = req.headers["x-profile"];
      if (!["clean", "degraded"].includes(mode)) return respond(400);
      link.delay = mode === "clean" ? 0 : 12;
      link.every = mode === "clean" ? 0 : 11;
      link.attempted = link.dropped = 0;
      return respond(204);
    }
    if (req.method === "POST" && req.url === "/sample") {
      // Only accept the selected pair's RTT and state, never full RTCStats.
      if (req.headers.origin !== origin) return respond(403);
      const value = req.headers["x-rtt-us"];
      const state = req.headers["x-ice"];
      if (
        !/^(?:-|[0-9]{1,8})$/.test(value) ||
        !["connected", "completed", "disconnected", "failed"].includes(state)
      )
        return respond(400);
      if (peers.size) {
        rtt = value;
        ice = state;
      }
      return respond(204);
    }
    if (req.method !== "GET") return respond(405);
    if (req.url === "/dashboard") return res.writeHead(302, { location: dashboard }).end();
    if (req.url === "/descriptor" || req.url === "/link") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify(
          req.url === "/descriptor"
            ? listener.descriptor(ip)
            : {
                attempted: link.attempted,
                dropped: link.dropped,
                loss: loss() / 100,
                degraded: link.every > 0,
              },
        ),
      );
    }
    if (!content.has(req.url)) return respond(404);
    res.setHeader("Content-Type", req.url === "/" ? "text/html; charset=utf-8" : "text/javascript");
    res.end(content.get(req.url));
  });
  http.listen(0, ip);
  await once(http, "listening");
  return {
    url: "http://" + ip + ":" + http.address().port + "/",
    link,
    peers,
    close() {
      clearInterval(timer);
      http.close();
      http.closeAllConnections();
      listener.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dashboard = process.env.GRPC_DC_MONITOR_URL;
  if (!dashboard) throw new Error("Launch with grpc-dc-monitor -- node examples/monitoring/browser.mjs");
  const demo = await startDemo({ emit: (line) => process.stdout.write(line), dashboard });
  console.error("Open Echo client", demo.url);
}
