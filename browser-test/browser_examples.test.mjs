// Browser-examples matrix: the newcomer-facing index page
// (examples/browser) in Chromium, Firefox, and WebKit. For
// each of the 16 languages, click its index entry and
// require the real Echo result through the page's own flow:
// iframe client page -> WebSocket signaling -> Node WebRTC
// stack peer -> generated Echo service. Server mode exercises
// two browser peers with local signaling. This is the same page
// the Docker browser-examples profile serves; here it runs
// against the in-tree server so `make test` covers all three
// engines, not just Chromium.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { ROOT, launchBrowser, newPage, runEngines } from "./harness.mjs";

const LANGS = ["Go", "Zig", "C++", "Swift", "Kotlin", "Lua", "Dart", "Rust", "Scala.js", "JavaScript", "C", "Python", "Ruby", "PHP", "Java", "C#"];

const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const server = spawn("node", ["examples/browser/server.mjs"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`example server did not start:\n${serverLog}`)), 30000);
  server.stdout.on("data", () => {
    if (serverLog.includes("browser examples:")) {
      clearTimeout(timer);
      resolve();
    }
  });
});

async function runBrowser(name) {
  const browser = await launchBrowser(name);
  const failures = [];
  try {
    const page = await browser.newPage();
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    await page.goto(`http://127.0.0.1:${port}/`);
    // Abandon a real offer before ICE completes. The server must remain
    // available for the matrix even if the socket closes during Peer.create.
    await page.evaluate(async () => {
      const pc = new RTCPeerConnection();
      const socket = new WebSocket("ws://" + location.host + "/");
      const connected = new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(Error("Example signaling failed"));
      });
      try {
        pc.createDataChannel("rpc");
        await connected;
        const {sdp} = await pc.createOffer();
        socket.send(JSON.stringify({kind:"offer", sdp}));
      } finally {
        socket.close();
        pc.close();
      }
    });
    page.on("response", res => { if (!res.ok()) console.log(name, res.status(), res.url()); });
    for (const role of ["server", "client"]) for (const transport of ["grpc", "connect"]) {
      await page.selectOption("#role", role);
      await page.selectOption("#transport", transport);
      for (const lang of LANGS) {
        try {
          await page.getByRole("link", { name: lang, exact: true }).click();
          await page.waitForFunction(
            (expected) => {
              const text = document.getElementById("out").textContent;
              return text.startsWith(`${expected} failed`) || (text.startsWith(`${expected}:`) && text.includes("echo: hello"));
            },
            lang,
            { timeout: 120000 },
          );
          const text = await page.locator("#out").textContent();
          assert.match(text, /echo: hello/);
          assert.ok(text.includes(role + " ·"));
          if (role === "server") {
            assert.match(text, /server_stream=tick#0,tick#1,tick#2/);
            assert.match(text, /client_stream=a\+b\+c/);
            assert.match(text, /bidi=x,y/);
            assert.match(text, /deadline=4/);
          }
          assert.ok(text.includes(transport === "grpc" ? "gRPC-DC" : "Connect mux"));
          console.log(`${name} ${role} ${transport} ${lang} OK`);
        } catch (err) {
          failures.push(role + "/" + transport + "/" + lang);
          const out = await page.evaluate(() => document.getElementById("out").textContent);
          console.log(`${name}: ${lang} FAILED (${String(err.message).split("\n")[0]}); out=${out}`);
        }
      }
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(failures, [], `${name}: browser examples failed for ${failures.join(", ")}`);
  console.log(`BROWSER EXAMPLES (${name}): ${4 * LANGS.length}/${4 * LANGS.length} passed`);
}

const which = process.argv[2] ?? "chromium";
try {
  await runEngines(which, runBrowser);
} finally {
  server.kill();
}
console.log("browser examples test passed");
