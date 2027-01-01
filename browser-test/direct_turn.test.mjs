// Browser offers and dials the JS stack over a relay-only connection.
import assert from "node:assert/strict";
import {runFakeRelay} from "./turn-fixture.mjs";

await runFakeRelay("direct_turn_page.html", true, async (page, endpoint) => {
  const channel = await new Promise(resolve => { endpoint.onchannel = resolve; });
  channel.onmessage = event => {
    const text = new TextDecoder().decode(event.data);
    channel.send(new TextEncoder().encode("re:" + text));
  };
  await page.evaluate(() => window.__send("hello-direct-turn"));
  await page.waitForFunction(() => window.__replies.length > 0, null, {timeout:15000});
  assert.equal(await page.evaluate(() => window.__replies[0]), "re:hello-direct-turn");
});
console.log("browser direct-over-TURN test passed");
