// Exercise the real sidecar over a dedicated pipe and loopback SSE.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { chromium, firefox, webkit } from "playwright";
import assert from "node:assert/strict";

const temp = mkdtempSync(join(tmpdir(), "grpc-dc-monitor-"));
const bin = join(temp, "monitor");
try {
  execFileSync("go", ["build", "-o", bin, "./cmd/grpc-dc-monitor"], { cwd: new URL("../go/", import.meta.url) });
  const proc = spawn(bin, ["-listen", "127.0.0.1:0"]);
  try {
    const [line] = await once(proc.stderr, "data");
    const url = line.toString().trim();
    proc.stdin.write("peer +\nice connected\ntransport 1 0 5 1500 300\nnat 1 3 0 0\n");
    for (const [i, engine] of [chromium, firefox, webkit].entries()) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({viewport:{width:i === 1 ? 390 : 1280,height:870}});
        const errors = [];
        page.on("pageerror", e => errors.push(e.message));
        await page.goto(url);
        await page.waitForSelector("#state.live", {timeout:5000});
        proc.stdin.write("begin rpc /echo.Echo/Unary\n");
        await page.waitForFunction(() => document.querySelector("#active").textContent === "1");
        proc.stdin.write("begin child /echo.Echo/Nested\nend child OK aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa cccccccccccccccc bbbbbbbbbbbbbbbb\n");
        proc.stdin.write("end rpc CANCELLED aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbb\n");
        await page.waitForFunction(n => document.querySelector("#errors").textContent === String(n), i+1);
        assert.match(await page.innerText("#methods"), /echo.Echo/);
        assert.match(await page.innerText("#spans"), /CANCELLED/);
        assert.match(await page.innerText("#timeline"),/↳ .*Nested/);
        assert.equal(await page.locator("#timeline .failure").count(),i+1);
        await page.selectOption("#trace","a".repeat(32));
        proc.stdin.write("begin other /echo.Echo/Other\nend other OK dddddddddddddddddddddddddddddddd eeeeeeeeeeeeeeee\n");
        await page.waitForFunction(n=>document.querySelectorAll("#spans tr").length===n,3*(i+1));
        assert.doesNotMatch(await page.innerText("#timeline"),/Other/);
        await page.selectOption("#trace","");
        assert.match(await page.innerText("#timeline"),/Other/);
        assert.match(await page.innerText("#nat"), /1 observed/);
        assert.match(await page.innerText("#route"), /ICE connected/);
        assert.match(await page.innerText("#link"), /1.5 ms/);
        proc.stdin.write("link 1 1,2,3,4,5,6,7 8,9,10,11,12,13,14,15,16,17,18,19,20 1,2,3,4,5,6,7,8,9,10,11,12\n");
        await page.waitForSelector("#leg-tcp");
        assert.match(await page.innerText("#leg-sctp"), /1 packet sent/);
        await page.click("#leg-tcp summary");
        await page.click("#leg-http2 summary");
        assert.match(await page.innerText("#leg-tcp"), /handshake RTT \(ms\)\s+16/);
        assert.match(await page.innerText("#leg-http2"), /pending write bytes\s+12/);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        proc.stdin.write("link 1 - - 17,18,9\n");
        await page.waitForSelector("#leg-tcp", {state:"detached"});
        assert.equal(await page.locator("#legs details").count(), 1);
        assert.match(await page.innerText("#leg-http2"), /streams opened\s+9/);
        assert.doesNotMatch(await page.innerText("#leg-http2"), /pending/);
        proc.stdin.write("link 1 - - -\n");
        await page.waitForSelector("#counters", {state:"hidden"});
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.deepEqual(errors, []);
        console.log(engine.name(), "monitoring OK");
      } finally { await browser.close(); }
    }
  } finally { proc.stdin.end(); proc.kill(); }
} finally { rmSync(temp, {recursive:true,force:true}); }
