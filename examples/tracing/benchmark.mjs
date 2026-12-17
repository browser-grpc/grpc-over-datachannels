// Same serial unary RPC and memory transport in each mode. Excludes network
// time and exporting. Rotate the order each round to reduce warm-up bias.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Channel, Server, memoryDataChannelPair, setTracer } from "../../js/index.js";
import { EchoClient, createEchoService } from "../../js/examples/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "../../js/examples/echo_pb.js";

const [a, b] = memoryDataChannelPair();
const server = new Server();
let traceparent, starts = 0, ends = 0;
const observer = { onStart() { starts++; }, onEnd() { ends++; } };
server.addService(createEchoService({
  unary(req, ctx) {
    traceparent = ctx.metadata.traceparent;
    return new EchoResponse({ message: req.message });
  },
  serverStream() {}, clientStream() {}, bidi() {},
}));
server.serve(b);
const channel = new Channel(a);
const request = new EchoRequest({ message: "hello" });
const modes = ["disabled", "unsampled", "sampled"];
const samples = Object.fromEntries(modes.map(mode => [mode, []]));
const batch = 1000, rounds = 12;

async function measure(mode, count) {
  const sampled = mode === "sampled";
  const client = new EchoClient(channel.withTraceContext({
    traceId: "a".repeat(32), spanId: "b".repeat(16), sampled,
  }));
  setTracer(mode === "disabled" ? null : observer);
  starts = ends = 0;
  let result;
  const elapsed = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    result = await client.unary(request);
    elapsed.push((performance.now() - start) * 1000);
  }
  assert.equal(result.message, request.message);
  assert.equal(starts, sampled ? 2 * count : 0);
  assert.equal(ends, starts);
  if (mode === "disabled") assert.equal(traceparent, undefined);
  else {
    assert.match(traceparent, /^00-a{32}-[0-9a-f]{16}-0[01]$/);
    assert.equal(traceparent.slice(-2), sampled ? "01" : "00");
  }
  return elapsed;
}

try {
  for (const mode of modes) await measure(mode, 2000);
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(round + i) % modes.length];
      samples[mode].push(...await measure(mode, batch));
    }
  }
} finally {
  setTracer(null);
}
const results = {};
for (const [mode, times] of Object.entries(samples)) {
  times.sort((a, b) => a - b);
  const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
  results[mode] = { p50_us: percentile(0.5), p95_us: percentile(0.95) };
}
console.log(JSON.stringify({ node: process.version, arch: process.arch, callsPerMode: rounds * batch, results }, null, 2));
