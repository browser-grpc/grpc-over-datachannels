import { cpus } from "node:os";
import { Server, Channel, memoryDataChannelPair } from "../../js/index.js";
import { EchoRequest, EchoResponse } from "../../js/examples/echo_pb.js";
import { EchoClient, createEchoService } from "../../js/examples/echo_grpc_dc.js";
const [a, b] = memoryDataChannelPair();
const server = new Server();
const echo = createEchoService({ async unary(req) { return new EchoResponse({ message: req.message }); } });
server.addService({ name: echo.name, methods: { Unary: echo.methods.Unary } });
server.serve(b);
const client = new EchoClient(new Channel(a));
for (const bytes of [32, 1024, 16384]) {
  const request = new EchoRequest({ message: "a".repeat(bytes) });
  const call = async () => {
    const reply = await client.unary(request);
    if (reply.message !== request.message) throw new Error("Echo mismatch");
  };
  for (let i = 0; i < 250; i++) await call();
  const times = [];
  const start = performance.now();
  for (let i = 0; i < 3000; i++) {
    const before = performance.now();
    await call();
    times.push((performance.now() - before) * 1000);
  }
  const elapsed = performance.now() - start;
  times.sort((a,b) => a - b);
  const percentile = p => +times[Math.ceil(times.length * p) - 1].toFixed(2);
  console.log(JSON.stringify({ transport: "memory", node: process.version, cpu: cpus()[0]?.model,
    platform: process.platform, arch: process.arch, bytes, calls: times.length,
    callsPerSecond: Math.round(1000 * times.length / elapsed), p50us: percentile(.5), p95us: percentile(.95), p99us: percentile(.99) }));
}
a.close();
