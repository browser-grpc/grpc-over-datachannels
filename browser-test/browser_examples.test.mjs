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
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { ROOT, launchBrowser, runEngines } from "./harness.mjs";

import { browserTargets } from "./runtime-targets.generated.mjs";

const LANGS = browserTargets.map(([, label]) => label);
const protocols = ["grpc", "connect"];

const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const exampleRoot = process.env.BROWSER_EXAMPLE_ROOT || ROOT;
const server = spawn("node", ["examples/browser/server.mjs"], {
  // Exercise an unpacked download with the same assertions as the checkout.
  cwd: exampleRoot,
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

async function runExample(page, lang) {
  await page.getByRole("link", { name: lang, exact: true }).click();
  await page.waitForFunction(
    (expected) => {
      const text = document.getElementById("out").textContent;
      return text.startsWith(`${expected} failed`) || (text.startsWith(`${expected}:`) && text.includes("echo: hello"));
    },
    lang,
    { timeout: 120000 },
  );
  return page.locator("#out").textContent();
}

// The offering peer can send its marker before the answering peer
// reports that its own channel is ready to send. Delay that notification
// until the marker has been received, keeping both real peers and SCTP.
async function delayedOpen(page, name) {
  await page.evaluate(() => {
    const Peer = RTCPeerConnection;
    window.opens = 0;
    window.earlySends = 0;
    window.RTCPeerConnection = class extends Peer {
      constructor(...args) {
        super(...args);
        this.addEventListener("datachannel", ({channel}) => {
          const send = channel.send;
          Object.defineProperty(channel, "readyState", {value: "connecting", configurable: true});
          channel.send = function(data) {
            if (this.readyState !== "open") window.earlySends++;
            return send.call(this, data);
          };
          channel.addEventListener("message", () => setTimeout(() => {
            delete channel.readyState;
            window.opens++;
            channel.dispatchEvent(new Event("open"));
          }, 0), {once: true});
        });
      }
    };
  });
  await page.selectOption("#role", "server");
  for (const [i, transport] of protocols.entries()) {
    await page.selectOption("#transport", transport);
    const text = await runExample(page, "JavaScript");
    assert.match(text, /bidi=x,y/);
    assert.deepEqual(await page.evaluate(() => [window.opens, window.earlySends]), [i + 1, 0]);
    console.log(name, transport, "delayed local open before any RPC");
  }
  await page.reload();
}

async function rejectBadReady(page, name) {
  // Corrupt the offering iframe's first send. No RPC (including a
  // speculative first frame) should leave the answering client.
  await page.evaluate(() => {
    window.clientSends = 0;
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function(data) {
      window.clientSends++;
      return send.call(this, data);
    };
  });
  await page.addInitScript(() => {
    if (window === top || !window.RTCDataChannel) return;
    const proto = RTCDataChannel.prototype, send = proto.send;
    proto.send = function(data) {
      proto.send = send;
      if (data instanceof Uint8Array && data.length === 1 && data[0] === 1) data = Uint8Array.of(7);
      return send.call(this, data);
    };
  });
  await page.selectOption("#role", "server");
  for (const transport of protocols) {
    await page.selectOption("#transport", transport);
    assert.equal(await runExample(page, "JavaScript"), "JavaScript failed. Missing server readiness marker");
    assert.equal(await page.evaluate(() => window.clientSends), 0);
    console.log(`${name} ${transport} rejected bad readiness before any RPC`);
  }
}

// Reproduce first-message loss on fresh answering pages. A warm page
// reusing a browser context across languages rarely exposes the race.
// node browser-test/browser_examples.test.mjs chromium --stress-servers
async function stressServers(page, name) {
  const rounds = 200;
  for (const transport of protocols) {
    for (let i = 1; i <= rounds; i++) {
      await page.reload();
      await page.selectOption("#role", "server");
      await page.selectOption("#transport", transport);
      const text = await runExample(page, "JavaScript");
      assert.match(text, /echo: hello/, `${name} ${transport} fresh page ${i}: ${text}`);
      if (i % 25 === 0) console.log(`${name} ${transport} fresh server pages ${i}/${rounds} passed`);
    }
  }
}

async function runBrowser(name) {
  const browser = await launchBrowser(name);
  const failures = [];
  try {
    const page = await browser.newPage();
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    await page.goto(`http://127.0.0.1:${port}/`);
    if (process.argv.includes("--stress-servers")) {
      await stressServers(page, name);
      return;
    }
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
    for (const role of ["server", "client"]) for (const transport of protocols) {
      await page.selectOption("#role", role);
      await page.selectOption("#transport", transport);
      for (const lang of LANGS) {
        try {
          const text = await runExample(page, lang);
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
    // A failed browser setup must report the original error. No RPC
    // should start, and the next run must use a fresh peer.
    await page.selectOption("#role", "server");
    await page.selectOption("#transport", "grpc");
    await page.evaluate(() => { window.refuseOffer = true; });
    await page.addInitScript(() => {
      if (window === top || !window.RTCPeerConnection) return;
      const original = RTCPeerConnection.prototype.setLocalDescription;
      RTCPeerConnection.prototype.setLocalDescription = function (...args) {
        if (top.refuseOffer) return Promise.reject(Error("offer refused"));
        return original.apply(this, args);
      };
    });
    assert.equal(await runExample(page, "JavaScript"), "JavaScript failed. offer refused");
    await page.evaluate(() => { window.refuseOffer = false; });
    await delayedOpen(page, name);
    await rejectBadReady(page, name);
  } finally {
    await browser.close();
  }
  assert.deepEqual(failures, [], `${name}: browser examples failed for ${failures.join(", ")}`);
  console.log(`BROWSER EXAMPLES (${name}): ${4 * LANGS.length}/${4 * LANGS.length} passed`);
}

const which = process.argv[2] ?? "chromium";
try {
  const {echoSourcePaths} = await import(pathToFileURL(resolve(exampleRoot, "browser-test/worker-mailbox.mjs")));
  const paths = echoSourcePaths();
  for (const [lang, extension] of [["python","py"],["ruby","rb"],["php","php"]]) {
    assert.ok(paths.includes(lang + "/examples/grpc_dc_support." + extension));
  }
  assert.equal(new Set(paths).size, paths.length);
  for (const path of paths) {
    const response = await fetch("http://127.0.0.1:" + port + "/" + path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), await readFile(resolve(exampleRoot, path), "utf8"), path);
  }
  console.log("All " + paths.length + " worker assets served");
  await runEngines(which, runBrowser);
} finally {
  server.kill();
}
console.log("browser examples test passed");
