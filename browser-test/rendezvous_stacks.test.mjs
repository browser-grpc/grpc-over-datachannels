// Real-browser test: Rendezvous against the Go and Rust
// stacks. A Chromium/Firefox/WebKit page dials the Go
// (grpcdc.ServeRendezvous) and Rust
// (grpc_dc::rendezvous::serve_rendezvous) rendezvous Echo
// servers using only their published descriptor JSON — no
// signaling exchange — mirroring rendezvous.test.mjs (which
// covers the JS stack).

import { fakeStunServer } from "./rendezvous_fixture.mjs";
import { networkInterfaces } from "node:os";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";

import { buildGoServer, firstStdoutLine } from "./rendezvous_server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };

async function buildRustServer() {
  execFileSync("cargo", ["build", "--features", "webrtc", "--example", "rendezvous_echo"], {
    cwd: join(ROOT, "rust"),
    stdio: "inherit",
  });
  return join(ROOT, "rust", "target", "debug", "examples", "rendezvous_echo");
}

async function runStack(stackName, bin, extraEnv = {}) {
  const proc = spawn(bin, [], { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const descriptor = JSON.parse(await firstStdoutLine(proc));
    if (extraEnv.RENDEZVOUS_STUN) {
      assert.equal(descriptor.candidates[0].type, "srflx");
      // Force the browser to use the discovered candidate. The first
      // host is deliberately unusable, including for legacy browsers.
      descriptor.candidates.unshift({host:"127.0.0.1", port:9, type:"host"});
      descriptor.host = "127.0.0.1";
      descriptor.port = 9;
    }

    const server = createServer(async (req, res) => {
      if (req.url === "/rendezvous.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(descriptor));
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
    const pageUrl = `http://127.0.0.1:${server.address().port}/browser-test/rendezvous_page.html`;
    try {
      const which = process.argv[2] ?? "chromium";
      if (which === "chromium" || which === "all") await runBrowser("chromium", chromium, pageUrl, stackName);
      if (which === "firefox" || which === "all") await runBrowser("firefox", firefox, pageUrl, stackName);
      if (which === "webkit" || which === "all") await runBrowser("webkit", webkit, pageUrl, stackName);
    } finally {
      server.close();
    }
  } finally {
    proc.kill();
  }
}

async function runBrowser(name, engine, pageUrl, stackName) {
  const launchOptions = { args: ["--no-sandbox", "--disable-dev-shm-usage"] };
  if (name === "firefox") {
    launchOptions.firefoxUserPrefs = {
      "media.peerconnection.ice.obfuscate_host_addresses": false,
    };
  }
  if (name === "webkit") delete launchOptions.args;
  const browser = await engine.launch(launchOptions);
  try {
    const page = await browser.newPage();
    page.on("console", (msg) => console.log(`[${name} console] ${msg.text()}`));
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    await page.goto(pageUrl);
    const result = await page.evaluate(() => window.__runRendezvous());
    assert.equal(result.first.unary, "echo: hello-first");
    assert.deepEqual(result.first.ticks, [0, 1, 2]);
    assert.equal(result.second.unary, "echo: hello-second");
    assert.deepEqual(result.second.ticks, [0, 1, 2]);
    console.log(`${name}: browser gRPC via rendezvous (${stackName} stack) OK`, result);
  } finally {
    await browser.close();
  }
}

await runStack("go", buildGoServer());
const rust = await buildRustServer();
await runStack("rust", rust);
const address = Object.values(networkInterfaces()).flat().find(i => !i.internal && i.family === "IPv4")?.address;
const fixture = await fakeStunServer(address ?? "127.0.0.1");
try {
  await runStack("rust-stun", rust, { RENDEZVOUS_STUN: fixture.server });
} finally {
  fixture.close();
}
console.log("rendezvous stacks browser test passed");
