// JS stack offers, the browser answers. Both peers use the local relay.
import assert from "node:assert/strict";
import {runFakeRelay} from "./turn-fixture.mjs";

await runFakeRelay("turn_page.html", false, async (_page, endpoint) => {
  const channel = endpoint.openChannel({label:"echo"});
  const reply = new Promise(resolve => {
    channel.onmessage = event => resolve(Buffer.from(event.data).toString());
  });
  channel.send(Buffer.from("via-turn-relay"));
  assert.equal(await reply, "via-turn-relay");
});
console.log("browser turn test passed");
