# Tracing examples

Multi-service tracing for grpc-dc: one W3C trace across a
client, a callee, and the downstream service the callee calls.

- `multiservice.mjs` — client → front callee → downstream
  service over in-memory DataChannels. The front handler parents
  its outbound call with `Channel.withTraceContext`, so all four
  spans (client, server, client, server) share one trace id.
  Run: `node examples/tracing/multiservice.mjs`
- `otlp.mjs` — the same nested trace, exported as OTLP/JSON by
  the example `OtlpTracer` observer. With no collector it is
  self-verifying (throwaway local collector, checks the
  four-span payload, prints `OTLP_EXAMPLE_OK`); set
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to export to a real
  OpenTelemetry collector instead.
  Run: `node examples/tracing/otlp.mjs`

Per-language API names (registrar, handler span context,
context binding, root contexts) are generated into each
language's `TRACING.md` (for example `../../js/TRACING.md`,
`../../python/TRACING.md`, `../../go/TRACING.md`). The wire
contract is in `../../SPEC.md` (Tracing).

Single-service demos also live with the runtimes:
`tracing_demo` (span printing) and `otlp_tracer` (OTLP/JSON
export with only the standard library) in the Python and JS
example sets.

## Checking an export

Run `bash examples/tracing/collector.sh` with Docker and Node installed.
The script runs a pinned Collector on a loopback port and checks the
four exported IDs, parent links, kinds and statuses in its debug log.
It removes the container on exit. Only send synthetic data to this test.
An explicit `await tracer.flush()` returns false on transport or HTTP
failure. The example drops failed batches and has no delivery retries.

## Measuring overhead

Run `node examples/tracing/benchmark.mjs` on an idle machine. It measures
serial unary calls over an in-memory channel after warm-up. Each mode
runs 12,000 calls, rotating their order between batches. The results
include both ends of the RPC. The observer counts starts and ends.
The unsampled case still generates span IDs and propagates a header.
Network time, storage and OTLP export are excluded.

## Correlating JS transports and Kafka records

Use one root per workflow and pass it explicitly. The optional adapters
are available from `grpc-dc/tracing`. The runtime has no SDK dependency.

```js
import { newTraceContext, traceEnd } from "grpc-dc";
import { peerTrace, produceWithTrace, consumeWithTrace,
         connectTraceHeaders, handleConnectTrace } from "grpc-dc/tracing";

// Register an observer first. Use a peer dedicated to this workflow.
const root = newTraceContext("internal", "/example.Workflow/Publish");
let status = "INTERNAL";
try {
  const peer = await Peer.create({ ...peerOptions, traceStep: peerTrace(root) });
  try {
    const client = await connectKafkaClient(peer);
    await produceWithTrace(client, request, root);
    status = "OK";
  } finally {
    await peer.close();
  }
} finally {
  traceEnd("internal", "/example.Workflow/Publish", root, status);
}

// On a consumer, explicitly join the record to an outbound Connect RPC.
await consumeWithTrace(record, async ctx => {
  const headers = connectTraceHeaders("/echo.Echo/Unary", ctx);
  await echo.unary({ message: "received" }, { headers });
});

// At the Connect handler, pass the context to nested work.
await handleConnectTrace("/echo.Echo/Unary", incomingHeaders, ctx => handle(ctx));
```

The example assumes your application supplies the peer configuration,
Kafka connection, request, fetched record, Connect client and handler.
The Connect transport over a grpc-dc Channel can also use
`channel.withTraceContext(ctx)` directly. Use only one server hook per RPC.

Transport spans time local TURN allocation and permissions, ICE nomination
and DTLS negotiation. No trace headers go to the TURN server. The Kafka
helper deliberately writes a W3C traceparent into each record and replaces
any previous traceparent on the copied record. Only use it where correlation
and retention are permitted. Leave tracing off for anonymous workflows.
Connect adapters require the real method path. Standalone bridges with
custom protected paths must register them before accepting traffic.

To exercise the complete example with a local test relay and a generated
Kafka service, run `GRPC_DC_TRACE_RELAY=1 node --test js/test/tracing_boundaries.test.js`
after building the WebAssembly transport cores.
