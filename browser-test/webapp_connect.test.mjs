// Webapp Connect test: the Connect transport bundled into
// the webapp's JS runtime (assets/runtime/js/connectmux.js)
// must work in a real browser: a MuxClient speaks the
// dc-connect mux protocol to generated handlers served
// in-page by serveGeneratedService (unary, server-streaming,
// end-stream error). This is the user-visible Connect path
// of the browser app; the Node differentials cover the
// connect-es client shape separately.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".proto": "text/plain",
  ".json": "application/json",
};

const server = createServer(async (req, res) => {
  try {
    const path = normalize(join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname)));
    if (!path.startsWith(ROOT)) throw new Error("outside root");
    const body = await readFile(path);
    res.writeHead(200, {
      "content-type": MIME[extname(path)] ?? "application/octet-stream",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function runCase(name, engine) {
  const browser = await engine.launch({});
  try {
    const page = await browser.newPage();
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    await page.goto(`${baseUrl}/browser-test/webapp_connect_page.html`);
    await page.waitForFunction(() => (window.__connectResult ?? "").length > 0, null, { timeout: 60000 });
    const result = await page.evaluate(() => window.__connectResult);
    assert.equal(result, "connect OK unary+stream+error", `${name}: in-page Connect failed`);
    console.log(`${name}: webapp connect OK (bundled connectmux over in-page generated handlers)`);
  } finally {
    await browser.close();
  }
}

const which = process.argv[2] ?? "all";
if (which === "chromium" || which === "all") await runCase("chromium", chromium);
if (which === "firefox" || which === "all") await runCase("firefox", firefox);
if (which === "webkit" || (which === "all" && process.env.GRPC_DC_WEBKIT)) await runCase("webkit", webkit);
console.log("webapp connect test passed");
server.close();
