// The runnable example in examples/rendezvous, driven as a
// user would: start its server, open the page in a real
// browser, and check the page reports its Echo results.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { launchBrowser, runEngines, withTimeout } from "./harness.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = 18098;

const server = spawn("node", ["examples/rendezvous/server.mjs"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "inherit"],
});
const ready = new Promise((resolve, reject) => {
  server.stdout.on("data", (d) => {
    if (String(d).includes("open http://")) resolve();
  });
  server.once("exit", () => reject(new Error("example server exited early")));
  server.once("error", reject);
});

async function runBrowser(name) {
  const browser = await launchBrowser(name);
  try {
    const page = await browser.newPage();
    page.on("pageerror", (err) => console.log(`[${name} pageerror] ${err.message}`));
    await page.goto(`http://127.0.0.1:${PORT}/`);
    await page.waitForFunction(
      () => document.getElementById("result")?.textContent.includes("rendezvous example OK"),
      null,
      { timeout: 30000 },
    );
    const text = await page.textContent("#result");
    assert.ok(text.includes("unary -> echo: hello"), text);
    assert.ok(text.includes("serverStream -> indexes 0, 1, 2"), text);
    console.log(`${name}: rendezvous example page OK`);
  } finally {
    await browser.close();
  }
}

try {
  await withTimeout(ready, 15000, "example server start timed out");
  const which = process.argv[2] ?? "chromium";
  await runEngines(which, runBrowser);
  console.log("rendezvous example test passed");
} finally {
  server.kill();
}
