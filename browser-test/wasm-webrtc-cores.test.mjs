// In-memory integration of the same Rust adapters used by Node. All three
// Wasm modules and every simulated protocol packet stay inside the page.
import assert from "node:assert/strict";
import { Candidate } from "../webrtc/js/candidate.js";
import { Certificate } from "../webrtc/js/x509.js";
import { missingResults } from "../js/test/interop-languages.mjs";
import { launchBrowser, runEngines, startStaticServer, withTimeout } from "./harness.mjs";

// Ephemeral test identities go directly to one Playwright evaluation.
// No certificate or key is stored on disk, served over HTTP or logged.
function peer(index) {
  const cert = Certificate.generate();
  const { d } = cert.privateKey.export({format: "jwk"});
  const ip = "fd00:dc::" + (index + 1);
  return {
    addr: "[" + ip + "]:5000", sdp: Candidate.host(ip, 5000, String(index + 1)).toSdp(),
    cert: Array.from(cert.der), key: Array.from(Buffer.from(d, "base64url")),
    fingerprint: cert.fingerprint(),
  };
}

async function exerciseStack(fixture) {
  const [ice, dtls, sctp] = await Promise.all(["ice", "dtls", "sctp"].map(async name => {
    const mod = await import("/browser-test/dc_" + name + "_gen/dc_" + name + "_wasm.js");
    await mod.default();
    return mod;
  }));
  const agents = [new ice.Ice(true), new ice.Ice(false)];
  const sessions = [], peers = [];
  const indexes = [0, 1];

  // Drive the virtual wire in both directions until the next timer is due.
  function drain(batches, receive) {
    for (let round = 0; batches.some(packets => packets.length); round++) {
      if (round === 128) throw Error("virtual wire failed to drain");
      const next = [[], []];
      for (const from of indexes) {
        for (const packet of batches[from]) next[1 - from].push(...receive(1 - from, packet));
      }
      batches = next;
    }
  }

  try {
    for (const i of indexes) {
      const other = agents[1 - i];
      agents[i].setRemote(other.localUfrag, other.localPwd);
      if (!agents[i].addLocalCandidate(fixture[i].sdp) ||
          !agents[i].addRemoteCandidate(fixture[1 - i].sdp)) throw Error("invalid ICE pair");
    }
    for (let ms = 0; ms < 3000 && !agents.every(a => a.nominated); ms += 20) {
      for (const a of agents) a.setTime(ms);
      drain(agents.map(a => a.dueChecks()), (to, {addr, bytes}) => {
        if (addr !== fixture[to].addr) throw Error("ICE sent to unexpected address");
        return agents[to].handleStun(bytes, fixture[1 - to].addr).responses;
      });
    }
    if (!agents.every((a, i) => a.nominated === fixture[1 - i].addr)) throw Error("ICE nomination failed");

    for (const i of indexes) {
      const make = i ? dtls.Dtls.newServer : dtls.Dtls.newClient;
      sessions.push(make(Uint8Array.from(fixture[i].cert), Uint8Array.from(fixture[i].key),
        fixture[1 - i].fingerprint, true, null, null, 0));
    }
    drain(sessions.map(d => d.start()), (i, packet) => sessions[i].handleDatagram(packet, 0));
    if (!sessions.every((d, i) => d.isEstablished && d.peerFingerprint() === fixture[1 - i].fingerprint))
      throw Error("DTLS identity check failed");

    peers.push(sctp.SctpAssoc.newClient(5000, 5000), sctp.SctpAssoc.newServer(5000, 5000));
    const received = [[], []];
    const channels = [new EventTarget(), new EventTarget()];
    let rpc = false;
    const deliver = (to, packet) => {
      const frame = sessions[1 - to].encryptApp(packet);
      const result = peers[to].handlePacket(sessions[to].handleApp(frame), 0);
      for (const event of result.events) {
        if (event.type !== "data") continue;
        if (!rpc) received[to].push(event);
        else queueMicrotask(() => channels[to].dispatchEvent(new MessageEvent("message", {data: event.payload})));
      }
      return result.packets;
    };
    drain([[peers[0].connect(0)], []], deliver);
    if (!peers.every(p => p.isEstablished)) throw Error("SCTP association failed");
    const payload = Uint8Array.from({length: 32768}, (_, n) => n % 251);
    drain(peers.map(p => p.sendData(0, 53, payload, false, -1, -1, 0)), deliver);
    const sizes = received.map(events => {
      const [data] = events;
      if (events.length !== 1 || data.stream !== 0 || data.ppid !== 53 ||
          !payload.every((byte, i) => byte === data.payload[i])) throw Error("bad SCTP message");
      return data.payload.length;
    });

    const { Channel, Server } = await import("/js/index.js");
    const { EchoClient, createEchoService } = await import("/js/examples/echo_grpc_dc.js");
    const { exercise, handlers } = await import("/js/examples/echo_interop.js");
    rpc = true;
    for (const i of indexes) {
      channels[i].readyState = "open";
      channels[i].send = data => {
        const packets = peers[i].sendData(0, 53, data, false, -1, -1, 0);
        drain(i === 0 ? [packets, []] : [[], packets], deliver);
      };
    }
    const server = new Server();
    server.addService(createEchoService(handlers));
    server.serve(channels[1]);
    const lines = [];
    try {
      await exercise(new EchoClient(new Channel(channels[0])), line => lines.push(line));
      return {sizes, lines};
    } finally {
      for (const channel of channels) {
        channel.readyState = "closed";
        channel.dispatchEvent(new Event("close"));
      }
    }
  } finally {
    for (const resource of [...peers, ...sessions, ...agents]) resource.free();
  }
}

const path = "browser-test/virtual-webrtc.html";
const {server, pageUrl} = await startStaticServer(path, {
  fixtures: new Map([[path, "<!doctype html><title>WebRTC Wasm</title>"]]),
});
try {
  await runEngines(process.argv[2], async name => {
    const browser = await launchBrowser(name);
    try {
      const page = await browser.newPage();
      await page.goto(pageUrl);
      const {sizes, lines} = await withTimeout(page.evaluate(exerciseStack, [peer(0), peer(1)]),
        30000, "Wasm WebRTC exercise timed out");
      assert.deepEqual(sizes, [32768, 32768]);
      assert.deepEqual(missingResults(lines), []);
      console.log(name, "Wasm ICE, verified DTLS, bidirectional SCTP and all four Echo modes passed");
    } finally {
      await browser.close();
    }
  });
} finally {
  server.close();
}
