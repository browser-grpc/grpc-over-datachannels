// Require a successful Echo and a STUN binding request for each listener.
// Report the nominated path separately, since an engine may prefer a host
// candidate over the reflexive candidate on the same machine.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { networkInterfaces } from "node:os";
import { spawn } from "node:child_process";

import { Server } from "../js/index.js";
import { EchoResponse } from "../js/examples/echo_pb.js";
import { createEchoService } from "../js/examples/echo_grpc_dc.js";
import { serveRendezvous } from "../js/src/rendezvous_server.js";

import { buildGoServer, firstStdoutLine } from "./rendezvous_server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };

import { fakeStunServer } from "./rendezvous_fixture.mjs";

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
const listener = await serveRendezvous(grpcServer, { address: "0.0.0.0", port: 0 });
const stun = await fakeStunServer();
console.log(`fake STUN at ${stun.server}; rendezvous on port ${listener.descriptor("x").port}`);

// Descriptor served to the page; swapped per stack below.
let currentDescriptor = listener.descriptor("127.0.0.1");

const server = createServer(async (req, res) => {
  if (req.url.startsWith("/rendezvous.json")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(currentDescriptor));
    return;
  }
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
const pageUrl =
  `http://127.0.0.1:${server.address().port}/browser-test/rendezvous_stun_page.html` +
  `?stun=${encodeURIComponent(stun.server)}`;

async function runBrowser(name, engine, stackName = "js") {
  const launchOptions = { args: ["--no-sandbox", "--disable-dev-shm-usage"] };
  if (name === "firefox") {
    launchOptions.firefoxUserPrefs = {
      "media.peerconnection.ice.loopback": true,
      "media.peerconnection.ice.obfuscate_host_addresses": false,
    };
  }
  if (name === "webkit") delete launchOptions.args;
  const browser = await engine.launch(launchOptions);
  // As in the direct rendezvous test, Firefox needs a non-loopback
  // remote address to pair with its non-loopback local candidates.
  const original = currentDescriptor;
  if (name === "firefox") {
    const host = Object.values(networkInterfaces()).flat().find(n => !n.internal && n.family === "IPv4")?.address;
    if (host) currentDescriptor = { ...original, host };
  }
  try {
    const page = await browser.newPage();
    page.on("console", (msg) => console.log(`[${name} console] ${msg.text()}`));
    page.on("pageerror", (err) => console.log(`[${stackName}/${name} pageerror] ${err.message}`));
    await page.goto(pageUrl);
    const before = stun.requests;
    const result = await page.evaluate(() => window.__runRendezvousStun());
    assert.equal(result.unary, "echo: hello-stun");
    assert.ok(stun.requests > before, "no STUN binding request");
    if (!["srflx", "prflx"].includes(result.localType)) {
      console.log(`${stackName}/${name}: STUN and Echo OK, nominated ${result.localType} (no reflexive path confirmed)`);
      return;
    }
    console.log(`${stackName}/${name}: browser rendezvous over STUN OK`, result);
  } finally {
    currentDescriptor = original;
    await browser.close();
  }
}

const which = process.argv[2] ?? "chromium";
if (which === "chromium" || which === "all") await runBrowser("chromium", chromium);
if (which === "firefox" || which === "all") await runBrowser("firefox", firefox);
if (which === "webkit" || which === "all") await runBrowser("webkit", webkit);

// Go listener, same STUN setup (descriptor host rewritten to
// loopback like the JS leg).
{
  const goBin = buildGoServer();
  const proc = spawn(goBin, [], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const line = await firstStdoutLine(proc);
    const goDescriptor = JSON.parse(line);
    goDescriptor.host = "127.0.0.1";
    currentDescriptor = goDescriptor;
    if (which === "chromium" || which === "all") await runBrowser("chromium", chromium, "go");
    if (which === "firefox" || which === "all") await runBrowser("firefox", firefox, "go");
    if (which === "webkit" || which === "all") await runBrowser("webkit", webkit, "go");
  } finally {
    proc.kill();
  }
}

listener.close();
stun.close();
server.close();
console.log("rendezvous-over-STUN browser test passed");
