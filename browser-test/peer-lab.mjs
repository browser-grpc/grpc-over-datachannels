import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fakeTurnServer, USER, PASS } from "../webrtc/js/test/fake_turn.js";

export async function checkPeerLab(page) {
  // Some hosted runners cannot resolve their own mDNS ICE candidates.
  // Offer a loopback relay alongside direct ICE in the lab's two tabs.
  const turn = process.env.GITHUB_ACTIONS === "true" ? await fakeTurnServer() : null;
  try {
    await page.context().addInitScript(server => {
      if (!location.pathname.endsWith("/lab.html")) return;
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(options) {
          super(server ? { ...options, iceServers: [...(options?.iceServers ?? []), server] } : options);
          this.addEventListener("datachannel", event => window.labChannel = event.channel);
        }
      };
    }, turn && { urls: "turn:" + turn.server, username: USER, credential: PASS });
    await exercisePeerLab(page);
    if (turn) console.log("Peer lab TURN ChannelData packets", turn.stats.chanData);
  } finally {
    turn?.close();
  }
}

async function exercisePeerLab(page) {
  const ctx = page.context();
  await page.goto(new URL("lab.html", page.url()).href);
  assert.equal(await page.getByRole("region", { name: "Peer connection" }).count(), 1);
  await page.setViewportSize({ width: 360, height: 760 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  async function connect() {
    const [peer] = await Promise.all([ctx.waitForEvent("page"), page.click("#connect")]);
    peer.on("pageerror", e => console.error("peer", e));
    try {
      for (const tab of [page, peer]) {
        await tab.waitForFunction(() => document.querySelector("#state")?.textContent === "Connected", null, { timeout: 22000 });
      }
    } catch (e) {
      console.error(await page.innerText("#state"), await peer.innerText("#state"));
      throw e;
    }
    // Chromium can deliver a second open event on the receiving peer.
    // It must still have one service and one connection monitor.
    await peer.evaluate(() => window.labChannel.dispatchEvent(new Event("open")));
    assert.equal(await peer.locator("#activity").getByText(/^Transport · /).count(), 1);
    return peer;
  }
  for (const protocol of ["grpc-dc", "connect"]) {
    await page.selectOption("#protocol", protocol);
    const peer = await connect();
    assert.equal(await peer.inputValue("#protocol"), protocol);
    await page.fill("#delay", "100");
    await page.fill("#chat", "Ada");
    await page.press("#chat", "Enter");
    await page.waitForSelector("text=echo: Ada");
    await peer.waitForSelector("text=Peer · Ada");
    assert.ok(parseFloat(await page.innerText("#duration")) >= 80);
    await page.click("#clear");
    await peer.press("#position", "ArrowRight");
    await page.waitForFunction(() => document.querySelector("#red").style.left === "51%");
    const buffer = Buffer.alloc(16385, 173);
    await page.setInputFiles("#file", { name: "bytes.bin", mimeType: "application/octet-stream", buffer });
    await page.click("#upload");
    await peer.waitForSelector("#activity a");
    const [dl] = await Promise.all([peer.waitForEvent("download"), peer.click("#activity a")]);
    assert.deepEqual(await readFile(await dl.path()), buffer);
    await page.click("#sample");
    await page.waitForSelector("text=Sample 5");
    await page.click("#bidi");
    await page.waitForSelector("text=Bidi · three");
    await page.fill("#loss", "100");
    await page.click("#send");
    await page.waitForSelector("text=Dropped outbound frame");
    await page.click("#clear");
    await page.click("#stop");
    await peer.close();
    await page.reload();
  }
  const next = await connect();
  await page.fill("#chat", "recovered");
  await page.click("#send");
  await page.waitForSelector("text=echo: recovered");
  await next.close();
}
