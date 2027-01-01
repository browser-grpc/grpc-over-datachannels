# One unary request across several targets

Use the [Rust planner](../../crates/dc-connect/SCATTER.md) to choose
destinations and gather results. Each attempt is an ordinary unary RPC
on the client's existing transport. No server changes are required.
Keep credentials on each selected client and propagate the parent deadline.

## Use typed clients in JavaScript

Run `make wasm-connect-gen` once. With Node 22 or later, run this from
the repository root or import the same modules from an ES module on a
local web server.

```js
import {loadScatter} from "./js/src/rust_backend.js";
import {memoryDataChannelPair} from "./js/index.js";
import {replica, gather} from "./examples/scatter/echo.mjs";

const scatter = await loadScatter(new URL("./browser-test/dc_connect_gen/", import.meta.url));
const pairs = [memoryDataChannelPair(), memoryDataChannelPair()];
try {
  const clients = pairs.map(pair => replica(pair, "connect"));
  const result = await gather(scatter, clients, ["one", "two", "three"]);
  if (result.code !== 0) throw Error(JSON.stringify(result.outcomes));
  console.log(result.responses.map(r => r.message)); // ["one two", "three"]
} finally {
  for (const [dc] of pairs) dc.close();
}
```

The example serves both endpoints in one process. Pass `"grpc-dc"`
to switch transports. To contact remote services, use your existing
typed clients and keep their channels open. The npm import for
`loadScatter` is `grpc-dc/rust`. Point the loader at an absolute URL for
the generated Wasm and JS files, with a trailing slash.

```js
const result = await scatter(clients, {
  mode: "first_success", idempotent: true, hedge_ms: 40, timeout_ms: 750,
}, (client, attempt, call) => client.unary(request, call), {
  signal, path: "/echo.Echo/Unary", onTrace: event => console.log(event),
});
```

Forward `call` to propagate the timeout, abort signal and optional trace
metadata. With tracing enabled, `path` starts a parent span. Omit it for
anonymous calls. Use `inspect(response, attempt)` to return numeric
`value`, `sentBytes` or `receivedBytes` fields for the planner. The
driver keeps the actual response objects in JavaScript. Inspect `code`
even when `responses` is nonempty. Configuration and inspection errors
reject the promise, as does an already aborted parent. Once started,
parent cancellation returns a summary with code CANCELLED.

## Run a Rust client

Run `cargo run --locked --manifest-path rust/Cargo.toml --features connect --example scatter`.
The [example](../../rust/examples/scatter.rs) sends a typed request to
a loopback gRPC-DC server and a loopback Connect server, reads standard
`endpoint-load-metrics-bin` trailers, and chooses the less loaded server
for the next request. It uses the generated ORCA message decoder. The
servers supply fixed example loads. In an application, measure sample
age and supply `None` for unavailable metrics.

The native Tokio driver takes a slice of existing clients. Keep the
target count in the configuration equal to the length of the slice.

```rust
use grpc_dc::scatter::{unary, Config, Mode, Options};

let mut config = Config::new(Mode::FirstSuccess, 2, 750);
config.idempotent = true;
config.hedge_ms = Some(40);
let answer = unary(
    &clients, config,
    |peer, _, call| peer.unary_with_options(request.clone(), call),
    Options { path: Some("/echo.Echo/Unary"), ..Default::default() },
).await?;
```

Set `cancel` to a future that resolves on cancellation. Pass the caller’s
trace context via `parent` using `status::trace_parent_of`. Use `inspect` to return
a `Reply` with an integer vote or reduction value and byte counts.
`on_trace` receives the planner's attempt events. Forward `call` through
the generated method to preserve the deadline and tracing metadata.
Cancellation returns a final summary. Dropping the entire operation
drops each active future and resets its RPC. Check `answer.summary.code`
before using `answer.responses`. On Wasm use the planner directly or
the JS host above.

## Inspect a plan

The [step examples](steps/) take one JSON command per argument. This lets
you inspect the scheduler without a broker, network or generated service.
From the repository root on Linux, run the following example.

```sh
cargo build --locked --manifest-path crates/dc-connect-ffi/Cargo.toml
export GRPC_DC_CONNECT_LIB="$PWD/crates/dc-connect-ffi/target/debug/libdc_connect.so"
PYTHONPATH=python python3 examples/scatter/steps/steps.py \
  '{"op":"start","config":{"mode":"partition","targets":2,"timeout_ms":500,"items":5}}' \
  '{"op":"complete","now_ms":7,"id":2,"code":0}' \
  '{"op":"complete","now_ms":9,"id":1,"code":0}'
```

Target 0 handles items 0 through 2. Target 1 handles items 3 and 4.
The second response arrives first. The final result selects IDs 1 and 2
in input order.

## Choose a host

| Runtime | Entry point |
| --- | --- |
| Rust | `grpc_dc::scatter::Scatter` with feature `connect`, or `dc_connect::scatter::Session` for JSON |
| JavaScript on Node or in a browser | `loadScatter(baseURL)` from `grpc-dc/rust` or `Scatter` from the initialized `dc-connect-wasm` module |
| Go | `connectmux.NewScatter()` in `go/connect` with build tag `dc_connect` |
| C | `dc_scatter_new()` and `grpcdc_scatter_step()` in `grpcdc/scatter.h` |
| C++ | `grpcdc::Scatter` in `grpcdc/scatter.hpp` |
| Zig | `Scatter.init()` from `grpcdc/scatter.zig` |
| Swift | `try Scatter()` with module `DcConnectC` |
| Java, Kotlin, Scala | `grpcdc.Scatter` via the shared `dc_connect_jni` library |
| C# | `Grpcdc.Scatter` with `using` |
| Dart | `Scatter()` in `grpcdc/connectmux.dart` |
| Python | `with grpcdc.scatter.Scatter() as planner` |
| Ruby | `Grpcdc::Scatter.open` |
| PHP | `new Grpcdc\Scatter()` with FFI enabled |
| Lua 5.4 | `require("dc_connect_core").new_scatter()` with `<close>` |

Native bindings use `dc-connect-ffi` except for Rust and Node. Build it
from the same revision as the host. The planner is optional. Existing
clients do not create one automatically. Use a fresh instance per operation
and close it when the operation ends.

Run `make test-scatter` in the repository CI image to build all examples.
The test compares every batch to Rust and verifies independent expectations
from [the shared scenarios](../../fixtures/scatter.json). The
[build driver](../../scripts/test-scatter.py) shows the compiler and loader
options for each target.

## Exercise three browser links

After building the language bundles with `make artifacts`, run
`GRPC_DC_WEBKIT=1 make test-scatter-browser` to exercise Chromium, Firefox
and WebKit. Use `CONNECT_BROWSER=firefox SCATTER_LANGUAGES=python` for
one client row. The full browser and mixed Connect matrix targets also
run these checks. A filter on the ordinary pair matrix skips this extra
suite so a focused run needs only the selected pair.

A generated client sends a unary request to the coordinator in another
tab over Connect. The coordinator calls two generated Echo servers over
independent WebRTC connections, one gRPC-DC and one Connect. Both must
return the same message. The [example](echo.mjs) maps distinct messages
to integers before calling the Rust quorum logic. The JS coordinator
uses the same Wasm planner for all 16 languages. Each language acts as
client and as both kinds of server in the rotation. The other probes
in the Echo suite use local coordinator handlers.

Playwright exchanges session descriptions and checks the results. RPCs
stay on the DataChannels. These tests run locally and do not require
a signaling server or public relay. Set `CONNECT_REPORT_DIR` to save
one JSON report per engine.

## Measure coordination overhead

`make test-codec-bench` checks that serial calls, concurrent `join_all`
and the broadcast planner return identical payloads and exchange equal
DataChannel byte counts on each transport. For measurements on Linux use
`CODEC_CPU=1 make -s bench-scatter > scatter.json`, choosing an allowed
logical CPU. The process runs at low priority. Pinning a thread does not
reserve the CPU.

Each operation covers all targets, including the servers. One Tokio
thread runs both ends of each in-memory link. The messages contain opaque
bytes, so the test excludes schema conversion and network delay. The
untimed byte counters sit below the transport adapters. Timed passes
remove those counters and rotate operation order. The report includes
median thread CPU time, Linux user and system time per batch, context
switches, off-CPU fraction, wall p50/p95/p99 and allocation requests
including reallocations. It does not measure peak resident memory.
Compare repeated runs on the same host. No elapsed time threshold gates CI.
