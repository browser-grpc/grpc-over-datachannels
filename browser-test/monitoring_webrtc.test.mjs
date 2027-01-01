// Exercise the generated JS client, an actual UDP data channel, and the Go sidecar.
// Run with --expose-gc to compare retained memory after equal warm-up and churn batches.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";
import { startDemo } from "../examples/monitoring/browser.mjs";

function setting(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value > 0 && value <= max, name);
  return value;
}
const duration = setting("DC_SOAK_SECONDS", 2, 86400);
const peers = setting("DC_SOAK_PEERS", 3, 32);
const rounds = setting("DC_SOAK_ROUNDS", 3, 1000);
const limit = setting("DC_SOAK_MEMORY_MB", 32, 4096);
const temp = mkdtempSync(join(tmpdir(), "monitor-webrtc-"));
const bin = join(temp, "monitor");
let child, demo, browser;

try {
  execFileSync("go", ["build", "-o", bin, "./cmd/grpc-dc-monitor"], {
    cwd: new URL("../go/", import.meta.url),
  });
  child = spawn(bin, ["-listen", "127.0.0.1:0"]);
  const [line] = await once(child.stderr, "data", { signal: AbortSignal.timeout(10000) });
  const dashboard = line.toString().trim();
  const stats = async () => (await fetch(dashboard + "api/stats")).json();
  demo = await startDemo({ emit: (chunk) => child.stdin.write(chunk), dashboard });
  assert.equal(
    (await fetch(demo.url + "descriptor", { headers: { Origin: "https://example.org" } })).status,
    403,
  );
  assert.equal((await fetch(demo.url + "sample", { method: "POST" })).status, 403);
  assert.equal((await fetch(demo.url + "js/package.json")).status, 404);
  browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", response => {
    if (response.request().resourceType() === "script" && !response.ok()) {
      errors.push(response.status() + " " + new URL(response.url()).pathname);
    }
  });
  page.on("console", msg => {
    if (msg.text().startsWith("soak progress ")) console.log(msg.text());
  });
  await page.goto(demo.url);
  assert.deepEqual(errors, [], "Failed to load monitoring modules " + errors.join(", "));
  await page.click("#connect");
  await page.waitForFunction(() => Number(document.querySelector("#calls").textContent) >= 3 ||
    document.querySelector("#ice").textContent === "Failed");
  assert.notEqual(await page.innerText("#ice"), "Failed", await page.innerText("#reply"));
  const [panel] = await Promise.all([page.waitForEvent("popup"), page.click("a")]);
  await panel.waitForFunction(() => document.querySelector("#link")?.textContent.includes("ms RTT"));
  assert.match(await panel.innerText("#route"), /ICE (connected|completed)/);
  assert.match(await panel.innerText("#methods"), /echo.Echo\/Unary/);
  assert.doesNotMatch(await panel.innerText("#link"), /retransmits/);
  await page.click("#connect");
  await panel.close();

  async function drained() {
    for (let i = 0; i < 120; i++) {
      const s = await stats();
      if (!s.Active && !s.Peers && !demo.peers.size && !demo.link.timers.size) return s;
      await wait(50);
    }
    throw new Error("Unreleased peer, timer or RPC after disconnect");
  }

  // Every dial has a distinct payload so crossed sessions fail the test.
  async function batch(ms, label) {
    const before = await drained();
    const count = await page.evaluate(
      async ({ peers, ms, label }) => {
        const { dial } = await import("/client.js");
        const calls = await Promise.all(
          Array.from({ length: peers }, async (_, i) => {
            const session = await dial();
            try {
              await session.sample();
              const until = performance.now() + ms;
              let nextReport = performance.now() + 60000;
              let n = 0;
              do {
                await session.call(label + "-" + i + "-" + n++);
                if (i === 0 && performance.now() >= nextReport) {
                  console.log("soak progress " + label + " peer 0 calls=" + n +
                    " remainingSeconds=" + Math.ceil((until - performance.now()) / 1000));
                  nextReport += 60000;
                }
                if (ms) await new Promise((done) => setTimeout(done, 10));
              } while (performance.now() < until);
              return n;
            } finally {
              session.close();
            }
          }),
        );
        return calls.reduce((a, b) => a + b, 0);
      },
      { peers, ms, label },
    );
    const after = await drained();
    assert.equal(after.Calls - before.Calls, count);
    assert.equal(after.Errors, 0);
    return count;
  }

  await batch(0, "warmup");
  async function memory() {
    await page.requestGC();
    global.gc?.();
    const { heapUsed, external } = process.memoryUsage();
    return [heapUsed + external, await page.evaluate(() => performance.memory.usedJSHeapSize)];
  }
  const baseline = await memory();
  const sustained = await batch(duration * 1000, "sustained");
  assert.ok(sustained > peers);
  for (let i = 0; i < rounds; i++) await batch(0, "storm-" + i);
  await page.check("#profile");
  await page.waitForFunction(() => !document.querySelector("#profile").disabled);
  assert.equal(demo.link.every, 11);
  const [impaired, sample] = await Promise.all([
    batch(3200, "degraded"),
    (async () => {
      for (let i = 0; i < 50; i++) {
        const s = await stats();
        if (s.Transport?.LossPercent > 0 && !s.RTTUnknown && s.Peers > 0) return s;
        await wait(100);
      }
      throw new Error("Missing loss and RTT sample on sidecar during degradation");
    })(),
  ]);
  assert.ok(demo.link.dropped > 0 && impaired > peers);
  assert.ok(sample.Transport.LossPercent <= 100);
  assert.ok((await (await fetch(demo.url + "link")).json()).loss > 0);
  const drops = demo.link.dropped;
  await page.uncheck("#profile");
  await page.waitForFunction(() => !document.querySelector("#profile").disabled);
  assert.equal(demo.link.every, 0);
  await batch(0, "recovered");
  const growth = (await memory()).map((bytes, i) => (bytes - baseline[i]) / 1048576);
  console.log({ sustained, reconnects: peers * rounds, impaired, drops, growthMiB: growth });
  assert.ok(
    growth.every((n) => n < limit),
    "retained memory exceeded budget",
  );
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  demo?.close();
  child?.stdin.end();
  child?.kill();
  rmSync(temp, { recursive: true, force: true });
}
