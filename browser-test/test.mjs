// Real-browser test: a Chromium/Firefox page speaking native WebRTC
// (RTCPeerConnection) runs the grpc-dc JS client over an RTCDataChannel
// against a gRPC server on the reimplemented Node WebRTC stack
// (../webrtc/js). Exits non-zero on any mismatch.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, runEngines } from "./harness.mjs";

import { Peer } from "../webrtc/js/peer.js";
import { Server } from "../js/index.js";
import { EchoResponse } from "../js/examples/echo_pb.js";
import { createEchoService } from "../js/examples/echo_grpc_dc.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };

const server = createServer(async (req, res) => {
  try {
    const path = normalize(join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname)));
    if (!path.startsWith(ROOT)) throw new Error("outside root");
    const body = await readFile(path);
    res.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${server.address().port}/browser-test/grpc_page.html`;

const handlers = {
  async unary(req) {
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

async function runBrowser(name) {
  // Browsers may decline to pair a loopback and a non-loopback address.
  const answerer = await Peer.create();
  const browser = await launchBrowser(name);
  try {
    const grpcServer = new Server();
    grpcServer.addService(createEchoService(handlers));

    const page = await browser.newPage();
    page.on("console", (msg) => console.log(`[${name} console] ${msg.text()}`));
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    page.on("crash", () => console.log(`[${name}] PAGE CRASHED`));
    browser.on("disconnected", () => console.log(`[${name}] BROWSER DISCONNECTED`));
    await page.goto(pageUrl);
    await page.waitForFunction(() => window.__offer, null, { timeout: 30000 });

    const offer = await page.evaluate(() => window.__offer);
    const answer = answerer.handleOffer(offer);
    await page.evaluate((sdp) => window.__acceptAnswer(sdp), answer);

    const endpoint = await answerer.connect();
    endpoint.onchannel = (channel) => grpcServer.serve(channel);

    const result = await page.evaluate(() => window.__runGrpc());
    assert.equal(result.unary, "echo: hello");
    assert.deepEqual(result.ticks, [0, 1, 2]);
    assert.deepEqual(result.echoed, ["x", "y"]);
    console.log(`${name}: browser gRPC over native RTCDataChannel OK`, result);
    // Check the browser's actual RTCDataChannel properties, including
    // zero-valued reliability limits. No signaling is needed for these.
    const policies = await page.evaluate(async () => {
      const { chunkedDataChannel } = await import("/js/src/chunking.js");
      const peer = new RTCPeerConnection();
      try {
        return [{}, { ordered: false }, { maxRetransmits: 0 }, { maxPacketLifeTime: 100 }]
          .map(options => {
            const dc = peer.createDataChannel("policy", options);
            try {
              chunkedDataChannel(dc).close();
              return "accepted";
            } catch (err) {
              if (!(err instanceof TypeError) || !/reliable ordered/.test(err.message)) throw err;
              dc.close();
              return "rejected";
            }
          });
      } finally {
        peer.close();
      }
    });
    assert.deepEqual(policies, ["accepted", "rejected", "rejected", "rejected"]);
    console.log(`${name}: native DataChannel chunk policy OK`);
  } finally {
    await browser.close();
    await answerer.close();
  }
}

const which = process.argv[2] ?? "chromium";
await runEngines(which, runBrowser);

server.close();
console.log("browser test passed");
