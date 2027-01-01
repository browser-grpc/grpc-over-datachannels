// LinkStats live (JS): DcEndpoint.linkStats() fills the SCTP
// leg on a live peer connection (TCP/HTTP2 legs stay null on
// a plain DataChannel).

import assert from "node:assert/strict";
import test from "node:test";

import { Peer } from "../peer.js";
import { associationStats, linkStatsSince, linkMonitorLine } from "../link_stats_gen.js";

test("link event contains only complete, exact counters", () => {
  const sctp = associationStats([1, 2, 3, 4, 5, 6, 7]);
  const http2 = { framesSent: 10, framesReceived: 9, streamsOpened: 2 };
  assert.equal(linkMonitorLine({sctp, tcp: {rttSamples: 1}, http2}), "link 1 1,2,3,4,5,6,7 - 10,9,2");
  for (const invalid of [-1, 1.2, Number.MAX_SAFE_INTEGER + 1, "unexpected", undefined]) {
    assert.equal(linkMonitorLine({sctp: {...sctp, packetsSent: invalid}}), "link 1 - - -");
  }
});

test("SCTP ABI and interval snapshots keep missing legs and gauges distinct", () => {
  const sctp = associationStats([1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(sctp, {
    packetsSent: 1, packetsReceived: 2, chunksSent: 3, chunksReceived: 4,
    retransmits: 5, fastRetransmits: 6, dupChunks: 7,
  });
  const before = { sctp, tcp: { rttSamples: 3, handshakeRttMs: 11 } };
  const now = { sctp: { packetsSent: 4, retransmits: 0 }, tcp: { rttSamples: 4, handshakeRttMs: 5 }, http2: {} };
  assert.deepEqual(linkStatsSince(now, before), {
    sctp: { packetsSent: 3, retransmits: 0 }, tcp: { rttSamples: 1, handshakeRttMs: 5 }, http2: null,
  });
  assert.equal(linkStatsSince(now, now).tcp.handshakeRttMs, 0);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  return null;
}

test("DcEndpoint.linkStats fills the SCTP leg on a live call", { timeout: 60000 }, async (t) => {
  const offerer = await Peer.create({ localIps: ["127.0.0.1"] });
  const answerer = await Peer.create({ localIps: ["127.0.0.1"] });
  t.after(async () => {
    await offerer.close();
    await answerer.close();
  });
  const offer = offerer.createOffer();
  const answer = answerer.handleOffer(offer);
  offerer.handleAnswer(answer);
  const [offererEp, answererEp] = await Promise.all([offerer.connect(), answerer.connect()]);

  const channel = offererEp.openChannel({ label: "grpc" });
  answererEp.onchannel = (ch) => {
    ch.onmessage = (event) => {
      const data = Buffer.isBuffer(event.data) ? event.data : Buffer.from(event.data);
      ch.send(data);
    };
  };
  let reply = null;
  channel.onmessage = (event) => {
    reply = Buffer.isBuffer(event.data) ? event.data.toString() : String(event.data);
  };
  const before = offererEp.linkStats();
  channel.send(Buffer.from("hello-stats"));
  const got = await waitFor(() => reply);
  assert.equal(got, "hello-stats");

  const stats = offererEp.linkStats(before);
  assert.ok(stats.sctp, "sctp leg missing");
  assert.ok(stats.sctp.chunksSent > 0, JSON.stringify(stats.sctp));
  assert.ok(stats.sctp.chunksReceived > 0, JSON.stringify(stats.sctp));
  assert.equal(stats.tcp, null);
  assert.equal(stats.http2, null);
});
