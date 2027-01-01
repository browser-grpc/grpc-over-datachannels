// Playwright drives one or two real browser endpoints. Node either
// provides the reference Echo implementation or relays opaque bytes.
import {Peer} from "../webrtc/js/peer.js";
import {launchBrowser, newPage, runEngines, startStaticServer, withTimeout} from "./harness.mjs";
import {waitOpen} from "./rtc-fixtures.generated.mjs";

async function connect(page, url, peer) {
  await page.goto(url);
  await page.waitForFunction(() => window.__offer, null, {timeout:30000});
  const answer = peer.handleOffer(await page.evaluate(() => window.__offer));
  await page.evaluate(sdp => window.__acceptAnswer(sdp), answer);
  const endpoint = await peer.connect();
  const dc = await new Promise(resolve => { endpoint.onchannel = resolve; });
  await waitOpen(dc);
  return dc;
}

function relay(from, to, fail) {
  // Preserve event order even when converting a Blob is asynchronous.
  let pending = Promise.resolve();
  from.addEventListener("message", ({data}) => {
    pending = pending.then(async () => {
      if (typeof Blob !== "undefined" && data instanceof Blob) data = await data.arrayBuffer();
      if (to.readyState === "open") to.send(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    }).catch(fail);
  });
}

export async function runWasmCases(cases, check, which = process.argv[2]) {
  const {server,pageUrl} = await startStaticServer("browser-test", {isolated:true});
  try {
    await runEngines(which, async name => {
      const browser = await launchBrowser(name, {extraArgs:["--enable-features=SharedArrayBuffer"]});
      try {
        for (const test of cases) {
          const label = name + " " + test.label;
          const pages = [], peers = [];
          let fail;
          const error = new Promise((_,reject) => { fail = reject; });
          try {
            for (const role of test.pages) {
              const page = await newPage(browser, label + " " + role);
              pages.push(page);
              page.once("crash", () => fail(Error(label + " page crashed")));
              page.on("pageerror",fail);
              peers.push(await Peer.create({chunkMessages:!!test.chunkMessages}));
            }
            const run = async () => {
              const channels = await Promise.all(pages.map((page,i) =>
                connect(page, pageUrl + "/" + test.pages[i], peers[i])));
              if (channels.length === 2) {
                relay(channels[0],channels[1],fail);
                relay(channels[1],channels[0],fail);
              }
              await check(name, test, pages, channels);
            };
            await withTimeout(Promise.race([run(), error]), 180000, label + " timed out after 180s");
          } catch (err) {
            throw new Error(label + " failed", {cause:err});
          } finally {
            await Promise.all([...pages,...peers].map(item => item.close()));
          }
        }
      } finally {
        await browser.close();
      }
    }, {webkitEnvGate:true});
  } finally {
    server.close();
  }
}
