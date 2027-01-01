// Check that each browser actually contacts our STUN listener. The
// selected pair may be local when both endpoints are on one machine.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {networkInterfaces} from "node:os";
import {Server} from "../js/index.js";
import {createEchoService} from "../js/examples/echo_grpc_dc.js";
import {handlers} from "../js/examples/echo_interop.js";
import {serveRendezvous} from "../js/src/rendezvous_server.js";
import {buildGoServer, firstStdoutLine} from "./rendezvous_server.mjs";
import {fakeStunServer} from "./rendezvous_fixture.mjs";
import {launchBrowser, newPage, runEngines, startStaticServer} from "./harness.mjs";

const stun = await fakeStunServer();
async function runStack(stack, descriptor) {
  const fixtures = new Map();
  const {server, pageUrl} = await startStaticServer("browser-test/rendezvous_stun_page.html", {fixtures});
  try {
    await runEngines(process.argv[2], async name => {
      // Firefox gathers from the loopback STUN fixture but may only
      // nominate a host pair when the listener uses a non-loopback IP.
      const host = name === "firefox" && Object.values(networkInterfaces()).flat()
        .find(n => !n.internal && n.family === "IPv4")?.address;
      fixtures.set("rendezvous.json",JSON.stringify(host ? {...descriptor,host} : descriptor));
      const browser = await launchBrowser(name, {loopback:true});
      try {
        const page = await newPage(browser, name);
        await page.goto(pageUrl + "?stun=" + encodeURIComponent(stun.server));
        const before = stun.requests;
        const result = await page.evaluate(() => window.__runRendezvousStun());
        assert.equal(result.unary, "echo: hello-stun");
        assert.ok(stun.requests > before, "no STUN binding request");
        assert.ok(result.localType, "missing nominated pair");
        console.log(stack + "/" + name + ": STUN and Echo OK", result);
      } finally {
        await browser.close();
      }
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

let listener, proc;
try {
  const service = new Server().addService(createEchoService(handlers));
  listener = await serveRendezvous(service, {address:"0.0.0.0", port:0});
  await runStack("js", listener.descriptor("127.0.0.1"));
  proc = spawn(buildGoServer(), [], {stdio:["ignore", "pipe", "inherit"]});
  const descriptor = JSON.parse(await firstStdoutLine(proc));
  await runStack("go", {...descriptor,host:"127.0.0.1"});
  console.log("rendezvous-over-STUN browser test passed");
} finally {
  proc?.kill();
  listener?.close();
  stun.close();
}
