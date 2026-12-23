// Exercise the actual exported playground, including a click before boot.
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";
import { checkPeerLab } from "./peer-lab.mjs";
import { checkKits } from "./pair-kits.mjs";
import { installDownload } from "./install-download.mjs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../docs/app/", import.meta.url));
const catalog = JSON.parse(await readFile(resolve(root, "assets/downloads.json"), "utf8"));
for (const [name, digest] of Object.entries(catalog)) {
  const bytes = await readFile(resolve(root, name));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, name);
}
console.log("Verified", Object.keys(catalog).length, "download assets on", process.platform);
const http = createServer(async (req, res) => {
  const file = resolve(root, "." + (req.url === "/" ? "/index.html" : req.url.split("?")[0]));
  if (!file.startsWith(root + (root.endsWith(sep) ? "" : sep))) return res.writeHead(403).end();
  try {
    const bytes = await readFile(file);
    const mime = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
      ".wasm": "application/wasm", ".css": "text/css" }[extname(file)];
    res.writeHead(200, { "Content-Type": mime || "application/octet-stream" }).end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
try {
  for (const engine of process.argv[2] === "chromium" ? [chromium] : [chromium, firefox, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      page.on("pageerror", e => console.error(e.message));
      const click = async () => {
        await page.click("#first-run");
        await page.waitForFunction(() => window.__firstRunOutput);
        return page.evaluate(() => window.__firstRunOutput);
      };
      await page.goto(process.env.GRPC_DC_TEST_SITE || "http://127.0.0.1:" + http.address().port, { waitUntil: "domcontentloaded" });
      assert.match(await click(), /echo: hello[\s\S]*tick#0, tick#1, tick#2/);
      assert.equal(await page.getByRole("textbox", { name: "Protobuf schema" }).count(), 1);
      assert.equal(await page.getByRole("region", { name: /Run your first RPC/ }).count(), 1);
      assert.equal(await page.locator("#lesson-lang option").count(), 16);
      await page.selectOption("#lesson-lang", "php");
      await page.waitForFunction(() => document.querySelector("#lesson-preview").textContent.includes("<?php"));
      assert.match(await page.textContent("#lesson-command"), /beginner\/php/);
      await page.selectOption("#lesson-lang", "js");
      for (const [index, pattern] of [[4, /tick#2/], [5, /a\+b\+c/], [6, /client +y/],
                                      [7, /INVALID[-_]ARGUMENT/], [8, /DEADLINE[-_]EXCEEDED/]]) {
        await page.selectOption("#lesson", { index });
        assert.match(await click(), pattern);
      }
      await page.selectOption("#lesson", { index: 3 });
      await page.click("#lesson-editor summary");
      const code = page.locator("#first-run-code");
      await code.fill((await code.inputValue()).replace("echo: ", "reply: ").replace('"hello"', '"Ada"'));
      assert.match(await click(), /reply: Ada/);
      if (engine === chromium) {
        const [download] = await Promise.all([page.waitForEvent("download"), page.click("#lesson-save")]);
        await installDownload(download);
      }
      await page.click("#lesson-reset");
      assert.match(await click(), /echo: hello/);
      await page.locator("#sequence summary").click();
      await page.click("#advance");
      assert.match(await page.innerText("#steps"), /echo: hello/);
      await page.click("#cancel-demo");
      await page.click("#advance");
      await page.click("#advance");
      assert.match(await page.innerText("#steps"), /Cancel/);
      const schema = page.locator("#lesson-schema");
      await schema.fill((await schema.inputValue()).replace("message EchoRequest {", "message EchoRequest { string tag = 4;"));
      await code.fill((await code.inputValue()).replace("{ message, count }", '{ message, count, tag: "edited" }').replace('"echo: " + req.message', '"echo: " + req.tag'));
      assert.match(await click(), /echo: edited/);
      await page.click("#share-lesson");
      const shared = await page.inputValue("#share-url");
      await page.goto("about:blank");
      await page.goto(shared);
      assert.ok(await page.isDisabled("#first-run"));
      await page.click("#trust-lesson");
      assert.match(await click(), /echo: edited/);
      await schema.fill("syntax = broken;");
      assert.match(await click(), /schema does not compile/);
      if (engine === chromium && process.platform === "linux") await checkKits(page);
      await page.setViewportSize({ width: 360, height: 740 });
      assert.ok(await page.isHidden("#browse-view"));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.locator("#nav-browse").press("Enter");
      await page.waitForSelector("#browse-view");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await checkPeerLab(page);
      await page.goto(new URL("auth-lab.html", page.url()).href);
      for (const [id,code] of [["anonymous",16],["limited",7],["grant",0],["revoke",16]]) {
        await page.click("#"+id);
        await page.waitForFunction(code => document.querySelector("#result").textContent.startsWith(code+" ·"),code);
      }
      assert.match(await page.textContent("#result"), /revoked/);
      assert.equal(await page.textContent("#count"), "Handler runs · 1");
      console.log(engine.name(), "tutorial OK");
    } finally { await browser.close(); }
  }
} finally { http.close(); }
