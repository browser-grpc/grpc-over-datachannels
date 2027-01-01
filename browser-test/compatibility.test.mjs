import assert from "node:assert/strict";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {tmpdir} from "node:os";
import {launchBrowser, startStaticServer} from "./harness.mjs";

const app = existsSync("webapp/compatibility.html") ? "webapp" : "docs/app";
const browserOnly = process.argv.includes("--browser-only");
const codecs = process.argv.includes("--codecs");
const {server, pageUrl} = await startStaticServer(app + "/compatibility.html");
const broken = mkdtempSync(join(tmpdir(), "bad-results-"));
const engine = codecs && process.env.CONNECT_BROWSER || "chromium";
const fixtureEngine = engine === "all" ? "firefox" : engine;
const row = {engine:fixtureEngine, assetReload:"ERR_NETWORK_CHANGED", client:"js", server:"js", ok:true, log:"private log"};
writeFileSync(join(broken,codecs ? fixtureEngine + "-dcs1.json" : "chromium-mux.json"), JSON.stringify([row, row,
  {...row, server:"java", ok:false}, {...row, server:"<svg onload=alert(1)>"}]));
writeFileSync(join(broken,"both.json"), JSON.stringify({tests:
  Array.from({length:67}, (_, i) => ({name:String(i), outcome:i ? "passed" : "skipped"}))}));
try {
  for (const name of ["chromium", "firefox", "webkit"]) {
    const browser = await launchBrowser(name);
    try {
      const page = await browser.newPage();
      await page.goto(pageUrl);
      if (codecs) await page.selectOption("#scope", browserOnly ? "browser-codecs" : "codecs");
      else if (browserOnly) await page.selectOption("#scope", "browser");
      if (codecs) await page.selectOption("#engine",engine);
      await page.setInputFiles("#folder", resolve(process.env.CONNECT_REPORT_DIR));
      await page.waitForSelector("main h2.pass", {timeout:10000});
      const summary = await page.locator("h2").textContent();
      const expected = !codecs ? (browserOnly ? 472 : 2264)
        : engine === "all" ? (browserOnly ? 1536 : 5120) : (browserOnly ? 512 : 2048);
      assert.ok(summary.includes(expected + "/" + expected), summary);
      if (codecs) assert.ok(summary.includes(expected * 4 + "/" + expected * 4 + " RPC modes"), summary);
      await page.setInputFiles("#folder", broken);
      await page.waitForSelector("main h2.fail");
      assert.equal(await page.locator("td.duplicate").count(), 1);
      assert.equal(await page.locator('td[title*="setup retried"]').count(), 2);
      assert.equal(await page.locator("td.fail").count(), codecs ? 1 : 2);
      assert.ok(await page.locator("td.missing").count());
      assert.doesNotMatch(await page.locator("main").innerHTML(), /private log|<svg/);
      console.log(name, summary, "and incomplete input rejected");
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
  rmSync(broken, {recursive:true, force:true});
}
