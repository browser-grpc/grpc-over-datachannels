// Webapp Connect test: the Connect transport bundled into
// the webapp's JS runtime (assets/runtime/js/connectmux.js)
// must work in a real browser: a MuxClient speaks the
// dc-connect mux protocol to generated handlers served
// in-page by serveGeneratedService (unary, server-streaming,
// end-stream error). This is the user-visible Connect path
// of the browser app; the Node differentials cover the
// connect-es client shape separately.

import assert from "node:assert/strict";
import { runWebapp } from "./webapp-harness.mjs";

async function runCase(name, page, baseUrl) {
  await page.goto(`${baseUrl}/browser-test/webapp_connect_page.html`);
  await page.waitForFunction(() => (window.__connectResult ?? "").length > 0, null, { timeout: 60000 });
  const result = await page.evaluate(() => window.__connectResult);
  assert.equal(result, "connect OK unary+stream+error", `${name}: in-page Connect failed`);
  console.log(`${name}: webapp connect OK (bundled connectmux over in-page generated handlers)`);
}

await runWebapp("connect", runCase);
