// Real-browser test: HTTP/POST signaling end to end. A
// Chromium/Firefox page uses the generated httpSignalingChannel
// (single non-trickle POST to /grpc-dc/signal on the same
// origin) to reach a generated Echo server on the Node WebRTC
// stack, mounted via the generated signalingHandler. No test
// harness touches SDP here: the POST is the only signaling.

import assert from "node:assert/strict";
import { launchBrowser, newPage, runEngines, startStaticServer } from "./harness.mjs";
import { Server } from "../js/index.js";
import { EchoResponse } from "../js/examples/echo_pb.js";
import { createEchoService } from "../js/examples/echo_grpc_dc.js";
import { signalingHandler } from "../js/src/signaling_server.js";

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

const grpcServer = new Server();
grpcServer.addService(createEchoService(handlers));
const signal = signalingHandler(grpcServer);

let stalledPosts = 0;
const {server,pageUrl} = await startStaticServer("browser-test/signaling_page.html", {
  handle(req,res) {
    if (req.url !== "/stall") return signal(req,res);
    req.resume();
    stalledPosts++;
    const timer = setTimeout(() => res.writeHead(503).end(),5000);
    res.once("close",() => clearTimeout(timer));
    return true;
  },
});

async function runBrowser(name) {
  const browser = await launchBrowser(name);
  try {
    const page = await newPage(browser,name);
    await page.goto(pageUrl);
    const result = await page.evaluate(() => window.__runSignaling());
    assert.equal(result.unary, "echo: hello");
    assert.deepEqual(result.ticks, [0, 1, 2]);
    console.log(`${name}: browser gRPC via HTTP/POST signaling OK`, result);

    await page.goto(pageUrl.replace("signaling_page.html", "signaling_trickle_page.html"));
    const trickle = await page.evaluate(() => window.__runTrickle());
    assert.ok(trickle.session, "session id present");
    assert.equal(trickle.before, "echo: before");
    assert.equal(trickle.after, "echo: after");
    console.log(`${name}: browser trickle + restart via signaling OK`, trickle);

    const before = stalledPosts;
    const stalled = await page.evaluate(async () => {
      const {openHttpTransport} = await import("/js/src/signaling.js");
      let peer, signal;
      function Peer(config) { return peer = new RTCPeerConnection(config); }
      const started = performance.now();
      try {
        await openHttpTransport("/stall",{
          RTCPeerConnectionImpl:Peer, trickle:true, connectTimeoutMs:700,
          fetchImpl:(url,options) => { signal = options.signal; return fetch(url,options); },
        });
      } catch (error) {
        return {error:error.name, closed:peer.signalingState==="closed", aborted:signal?.aborted,
          ms:Math.round(performance.now()-started)};
      }
    });
    assert.equal(stalledPosts,before+1,"a real POST reached the server");
    assert.equal(stalled.error,"TimeoutError");
    assert.ok(stalled.closed && stalled.aborted && stalled.ms < 4000,JSON.stringify(stalled));
    console.log(name,"stalled signaling deadline OK",stalled);
  } finally {
    await browser.close();
  }
}

try {
  await runEngines(process.argv[2],runBrowser);
} finally {
  await signal.closePeers();
  server.close();
  server.closeAllConnections();
}
console.log("signaling browser test passed");
