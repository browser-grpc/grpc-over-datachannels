// Live STUN smoke test, browser counterpart of the native
// stacks' live_stun tests: a real browser RTCPeerConnection
// configured with Google's public STUN servers must gather a
// server-reflexive (srflx) candidate. This is the only browser
// leg that crosses a real public NAT mapping; every other
// browser test uses fake TURN/STUN on loopback.
//
// Opt-in like the native ones: exits SKIP unless
// GRPC_DC_LIVE_STUN is set (make test-live-stun sets it; the
// CI-full-run gate enables it when CI=true). Engines mirror
// go_server.test.mjs: argv[2] picks chromium|firefox|webkit|all.

import { checkLiveStun } from "./live-stun.mjs";
import { createServer } from "node:http";
import { launchBrowser, runEngines } from "./harness.mjs";

if (!process.env.GRPC_DC_LIVE_STUN) {
  console.log("live_stun: SKIP (GRPC_DC_LIVE_STUN not set)");
  process.exit(0);
}

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<!doctype html>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${server.address().port}/`;

async function runBrowser(name) {
  const browser = await launchBrowser(name);
  try {
    const page = await browser.newPage();
    await page.goto(pageUrl);
    await checkLiveStun(page, name);
    console.log(name + ": live srflx OK");
  } finally {
    await browser.close();
  }
}

try {
  await runEngines(process.argv[2], runBrowser);
  console.log("live_stun: PASSED");
} finally {
  server.close();
}
