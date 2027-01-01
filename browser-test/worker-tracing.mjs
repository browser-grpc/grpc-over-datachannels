// Independent assertions over the actual nested client -> server -> client
// -> server trace. The binding reports either kinds, durations or a count.
import assert from "node:assert/strict";
import {launchBrowser, newPage, runEngines, startStaticServer} from "./harness.mjs";

function check(result, language) {
  assert.equal(result.message, "echo: nested");
  assert.deepEqual(result.starts.map(s => s[0]), ["client","server","client","server"]);
  const [outerClient,outerServer,innerClient,innerServer] = result.starts;
  assert.ok(outerClient[1] && result.starts.every(s => s[1] === outerClient[1]));
  assert.equal(new Set(result.starts.map(s => s[2])).size, 4);
  assert.equal(outerServer[3], outerClient[2]);
  assert.equal(innerClient[3], outerServer[2]);
  assert.equal(innerServer[3], innerClient[2]);
  assert.equal(result.seenSpan, outerServer[2]);
  if (language === "kotlin") {
    assert.equal(result.endDurations.length,4);
    assert.ok(result.endDurations.every(d => Number.isFinite(d) && d >= 0));
  } else if (language === "zig") {
    assert.equal(result.ends,4);
  } else {
    assert.deepEqual([...result.ends].sort(), ["client","client","server","server"]);
  }
}

export async function checkWorkerTracing(languages) {
  const {server,pageUrl} = await startStaticServer("browser-test", {isolated:true});
  try {
    await runEngines(process.argv[2], async name => {
      const browser = await launchBrowser(name);
      try {
        for (const lang of languages) {
          const page = await newPage(browser,name);
          try {
            await page.goto(pageUrl + "/wasm_" + lang + "_tracing_page.html");
            await page.waitForFunction(() => window.__result || window.__error, null, {timeout:30000});
            const error = await page.evaluate(() => window.__error);
            assert.equal(error,undefined,lang + " worker error " + error);
            check(await page.evaluate(() => window.__result),lang);
            console.log(name + ": " + lang + " Wasm nested tracing OK");
          } finally {
            await page.close();
          }
        }
      } finally {
        await browser.close();
      }
    });
  } finally {
    server.close();
  }
}
