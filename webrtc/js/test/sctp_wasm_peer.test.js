// Use the real Rust SCTP core on both sides. One custom factory
// leaves chunking to the browser JS shim, giving an independent
// wire implementation for cross-checking the WASM framer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MAX_DC_CHUNK_PAYLOAD, chunkedDataChannel } from "../../../js/index.js";
import { Peer } from "../peer.js";
import { loadSctpWasm } from "../sctp_wasm.js";

const { Association: WasmAssociation } = await loadSctpWasm(
  readFileSync(
    new URL("../../../browser-test/dc_sctp_gen/dc_sctp_wasm_bg.wasm", import.meta.url)
  )
);

const wasmFactory = (role, localPort) =>
  role === "client"
    ? WasmAssociation.newClient(localPort)
    : WasmAssociation.newServer(localPort);

const shimFactory = (...args) => {
  const association = wasmFactory(...args);
  association.setChunkMessages = undefined;
  return association;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function echoPair(offererOpts, answererOpts, chunkMessages, size, policy = {}) {
  const offerer = await Peer.create({ localIps: ["127.0.0.1"], chunkMessages, ...offererOpts });
  const answerer = await Peer.create({ localIps: ["127.0.0.1"], chunkMessages, ...answererOpts });
  try {
    const offer = offerer.createOffer();
    offerer.handleAnswer(answerer.handleOffer(offer));
    const [oEp, aEp] = await Promise.all([offerer.connect(), answerer.connect()]);
    const channel = oEp.openChannel({ label: "echo", ...policy });
    aEp.onchannel = (ch) => {
      ch.onmessage = (e) => ch.send(e.data);
    };
    let reply = null;
    channel.onmessage = (e) => {
      reply = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    };
    const big = Buffer.alloc(size);
    for (let i = 0; i < size; i++) big[i] = i % 251;
    if (policy.ordered === false || policy.reliability) {
      assert.throws(() => chunkedDataChannel(channel), /reliable ordered/);
      big[0] = 0xf0;
      big[1] = 1;
    }
    channel.send(big);
    const deadline = Date.now() + 30000;
    while (!reply && Date.now() < deadline) await sleep(25);
    assert.ok(reply, "no echo");
    assert.ok(reply.equals(big), `echo mismatch at ${size} bytes`);
  } finally {
    await offerer.close();
    await answerer.close();
  }
}

test("wasm-core peers echo small + 1 MiB chunked", { timeout: 90000 }, async () => {
  await echoPair({ assocFactory: wasmFactory }, { assocFactory: wasmFactory }, false, 100);
  await echoPair({ assocFactory: wasmFactory }, { assocFactory: wasmFactory }, true, 1024 * 1024);
});

test("mixed Rust and JS chunking peers interoperate in both directions", { timeout: 90000 }, async () => {
  for (const size of [4096, 1024 * 1024 + 9]) {
    await echoPair({ assocFactory: shimFactory }, {}, true, size);
    await echoPair({}, { assocFactory: shimFactory }, true, size);
  }
});

test("custom JS and Rust preserve unordered and partially reliable messages", { timeout: 90000 }, async () => {
  const shim = { assocFactory: shimFactory };
  for (const [a, b] of [[shim, {}], [{}, shim]]) {
    await echoPair(a, b, true, 3 * MAX_DC_CHUNK_PAYLOAD + 7, { ordered: false });
    // Keep the lossy examples small to exercise policy, not packet loss.
    await echoPair(a, b, true, 41, { reliability: { kind: "lifetime", ms: 3000 } });
    await echoPair(a, b, true, 41, { reliability: { kind: "retransmits", count: 2 } });
  }
});
