// Shared boilerplate for the Playwright browser tests: static file
// server for the repo tree, file-signaling waits, per-engine launch
// quirks, and engine selection. Every *.test.mjs used to re-implement
// these; they now live here once. Hand-written test infrastructure
// (not generated).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

export const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".proto": "text/plain",
};

export const ENGINES = { chromium, firefox, webkit };

// Static server rooted at the repo tree. With `isolated`, responses
// also carry the COOP/COEP headers SharedArrayBuffer (the wasm worker
// mailbox) requires. `page` is a repo-relative path such as
// "browser-test/wasm_page.html"; returns { server, pageUrl }.
export async function startStaticServer(page, { isolated = false, fixtures = new Map(), handle } = {}) {
  const server = createServer(async (req, res) => {
    try {
      if (handle && await handle(req,res)) return;
      const path = normalize(join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname)));
      if (!path.startsWith(ROOT)) throw new Error("outside root");
      const body = fixtures.get(path.slice(ROOT.length)) ?? await readFile(path);
      const headers = { "content-type": MIME[extname(path)] ?? "application/octet-stream" };
      if (isolated) {
        // SharedArrayBuffer (worker mailbox) needs cross-origin isolation.
        headers["cross-origin-opener-policy"] = "same-origin";
        headers["cross-origin-embedder-policy"] = "require-corp";
      }
      res.writeHead(200, headers);
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, pageUrl: `http://127.0.0.1:${server.address().port}/${page}` };
}

// Wait for a spawned harness process to exit. The budget
// is generous on purpose: these harnesses do real WebRTC
// negotiation plus several RPCs, and under a full
// `npm test` chain (28 suites back to back on a loaded CI
// box) the previous 60s wall clock intermittently expired
// while the suites pass standalone in seconds. 180s
// matches the wasm matrix pair budget.
export async function waitHarnessExit(exited, label = "client harness", timeoutMs = 180000) {
  return withTimeout(exited, timeoutMs, `${label} timed out`);
}

// A losing timeout must not keep Node alive after the suite has finished.
export async function withTimeout(operation, timeoutMs, message) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Poll until `path` exists with non-blank content; return the text.
export async function waitForFile(path, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.trim()) return content;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${path}`);
}

// Exercise normal Firefox ICE privacy settings on the real browser matrix.
// Loopback-only TURN tests need 127.0.0.1 candidates. Older restricted
// namespaces can opt into raw candidates explicitly, never as a retry.
export function launchBrowser(name, { extraArgs = [], loopback = false } = {}) {
  const options = {};
  if (name === "chromium") {
    options.args = ["--no-sandbox", "--disable-dev-shm-usage", ...extraArgs];
  }
  if (name === "firefox") {
    const prefs = {};
    if (loopback) prefs["media.peerconnection.ice.loopback"] = true;
    if (process.env.GRPC_DC_FIREFOX_RAW_HOSTS === "1") {
      prefs["media.peerconnection.ice.obfuscate_host_addresses"] = false;
    }
    if (Object.keys(prefs).length) options.firefoxUserPrefs = prefs;
  }
  return ENGINES[name].launch(options);
}

// New page forwarding console/pageerror to the test log, tagged by
// engine name.
export async function newPage(browser, name) {
  const page = await browser.newPage();
  page.on("console", (msg) => console.log(`[${name} console] ${msg.text()}`));
  page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
  return page;
}

// Run `fn(name, index)` for each selected engine: argv-style `which`
// is a single engine name or "all". With `webkitEnvGate`, the webkit
// leg of "all" only runs when GRPC_DC_WEBKIT is set (the wasm suites).
export async function runEngines(which, fn, { webkitEnvGate = false } = {}) {
  const selected = which ?? "chromium";
  if (selected !== "all" && !Object.hasOwn(ENGINES,selected)) {
    throw new Error("Unknown browser engine " + selected);
  }
  let index = 0;
  for (const name of ["chromium", "firefox", "webkit"]) {
    if (selected !== "all" && selected !== name) continue;
    if (name === "webkit" && webkitEnvGate && selected === "all" && !process.env.GRPC_DC_WEBKIT) continue;
    await fn(name, index++);
  }
}

// Build a Go browser harness (./cmd/<pkg> under go/) into a fresh
// temp dir. Returns { dir, bin, signalBase } where signalBase(i)
// gives a fresh per-engine signaling base (a harness watches
// <base>.offer, so reusing one base across engines would feed a
// previous engine's .answer to the next — a silent cross-engine hang).
export function buildGoHarness(pkg, tmpPrefix) {
  const dir = mkdtempSync(join(tmpdir(), tmpPrefix));
  const bin = join(dir, pkg);
  execFileSync("go", ["build", "-o", bin, `./cmd/${pkg}`], {
    cwd: join(ROOT, "go"),
    stdio: "inherit",
  });
  return { dir, bin, signalBase: (i) => join(dir, `signal-${i}`) };
}
