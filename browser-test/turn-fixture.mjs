// Only the local fixture opts Firefox into gathering loopback candidates.
// A missing relay or failed nomination is a test failure in every engine.
import assert from "node:assert/strict";
import {launchBrowser, newPage, runEngines, startStaticServer, withTimeout} from "./harness.mjs";
import {Peer} from "../webrtc/js/peer.js";
import {fakeTurnServer, USER, PASS} from "../webrtc/js/test/fake_turn.js";

async function withRelayPages(path, cases, run) {
  const fixtures = new Map();
  const {server, pageUrl} = await startStaticServer("browser-test/" + path, {fixtures});
  try {
    await runEngines(process.argv[2], async name => {
      const browser = await launchBrowser(name, {loopback:true});
      try {
        // Reuse the process. Each newPage owns an isolated context and
        // a fresh peer connection. Never retry an RPC or swallow an error.
        for (const test of cases) {
          if (test.descriptor) fixtures.set("rendezvous.json", JSON.stringify(test.descriptor));
          const page = await newPage(browser, name);
          try {
            await page.goto(pageUrl + "?turn=" + encodeURIComponent(test.turn));
            await withTimeout(run(page, name, test), 45000, name + " timed out in " + path);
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
    server.closeAllConnections();
  }
}

export async function runRendezvousRelay(cases) {
  await withRelayPages("rendezvous_turn_page.html", cases, async (page, name, {label, protocol}) => {
    const result = await page.evaluate(() => window.__runRendezvousTurn());
    assert.equal(result.unary, "echo: hello-turn");
    assert.equal(result.localType, "relay", name + " " + label);
    if (protocol && result.relayProtocol) assert.equal(result.relayProtocol, protocol);
    console.log(name + ": browser rendezvous over " + label + " OK", result);
  });
}

export async function runFakeRelay(path, browserOffers, exercise) {
  const turn = await fakeTurnServer();
  try {
    await withRelayPages(path, [{turn:turn.server}], async (page, name) => {
      const peer = await Peer.create({
        localIps: ["10.11.12.13"], // unreachable, so the stack also needs its relay
        turnServers: [{address:turn.server, username:USER, password:PASS}],
      });
      try {
        let browserSdp, stackSdp;
        if (browserOffers) {
          browserSdp = await page.evaluate(async () => {
            await window.__start();
            return window.__offer;
          });
          stackSdp = peer.handleOffer(browserSdp);
          await page.evaluate(sdp => window.__acceptAnswer(sdp), stackSdp);
        } else {
          stackSdp = peer.createOffer();
          browserSdp = await page.evaluate(async sdp => {
            await window.__acceptOffer(sdp);
            return window.__answer;
          }, stackSdp);
          peer.handleAnswer(browserSdp);
        }
        assert.match(stackSdp, /typ relay/, name + " stack has no relay");
        assert.match(browserSdp, /typ relay/, name + " browser has no relay");
        assert.doesNotMatch(browserSdp, /typ (?:host|srflx)/, name + " expected relay-only ICE");
        await exercise(page, await peer.connect());
        const pair = await page.evaluate(() => window.__selectedPair());
        assert.equal(pair?.local, "relay", name + " " + JSON.stringify(pair));
        assert.equal(pair?.remote, "relay", name + " " + JSON.stringify(pair));
        console.log(name + ": " + path + " relay echo OK", pair);
      } finally {
        await peer.close();
      }
    });
  } finally {
    turn.close();
  }
}
