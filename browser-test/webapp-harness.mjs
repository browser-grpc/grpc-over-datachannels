// Shared test hosting and artifact checks for the in-browser app.
// The independent protoc byte comparisons stay in their respective suites.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { launchBrowser, runEngines, startStaticServer } from "./harness.mjs";

export async function runWebapp(name, runCase) {
  const {server, pageUrl} = await startStaticServer("webapp/index.html", {isolated: true});
  try {
    await runEngines(process.argv[2] ?? "all", async engine => {
      const browser = await launchBrowser(engine);
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await runCase(engine, page, new URL(pageUrl).origin);
        assert.deepEqual(errors, [], engine + " " + name + " page errors");
      } finally {
        await browser.close();
      }
    }, {webkitEnvGate: true});
    console.log("webapp " + name + " test passed");
  } finally {
    server.close();
  }
}

export async function openGenerator(page, baseUrl, query = "") {
  await page.goto(baseUrl + "/webapp/index.html" + query);
  await page.waitForFunction(() => window.__webappReady, null, {timeout: 60000});
  await page.waitForSelector("#status.ok", {timeout: 60000});
}

function readZip(buf) {
  // Store-only zips from the app's writer: walk the central directory.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.notEqual(eocd, -1, "zip end of central directory not found");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, "central directory entry");
    const method = buf.readUInt16LE(off + 10);
    const size = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    assert.equal(method, 0, "stored zip entry: " + name);
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    entries.set(name, buf.subarray(dataStart, dataStart + size));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export async function downloadZip(page, button = "#generate") {
  // Register before the click. Surface the application's error immediately
  // instead of waiting four minutes for a download that will never start.
  const download = page.waitForEvent("download", {timeout: 240000});
  const click = async () => {
    await page.click(button);
    await page.waitForFunction(selector => !document.querySelector(selector).disabled,
      button, {timeout: 240000});
    const failure = await page.evaluate(() => document.querySelector("#status.err")?.textContent);
    if (failure) throw new Error(failure);
    return download;
  };
  const file = await Promise.race([download, click()]);
  return readZip(await readFile(await file.path()));
}

export async function assertRacketVia(page, name) {
  const via = await page.evaluate(() => window.__generatedVia);
  assert.ok(
    typeof via === "string" && via.startsWith("full plugins in-browser"),
    `${name}: expected generation via the Racket/Wasm plugins, got: ${via}`,
  );
}
