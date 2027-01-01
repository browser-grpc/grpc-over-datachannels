# Choosing a payload encoding

grpc-dc uses **protobuf by default**. Keep it for independent deployments,
third-party endpoints and rolling upgrades. **DCS1** is an optional packed
struct encoding for peers with matching method schemas. The schema still
comes from a `.proto` file. Selecting gRPC, Connect, WebRTC, HTTP/2 or a
WebSocket changes how messages travel. It does not add a third encoding.
Connect's JSON mode is separate from the grpc-dc binary codec selection.

| Selection | Generated output | Use it when |
|---|---|---|
| Default | Typed protobuf messages and RPC stubs | You need the broadest compatibility |
| `codec=dcs1` | The usual stubs plus a local `.dcs1.json` binding | You want checked layouts across languages or a translating gateway |
| `struct_codec=true` | Legacy per-message struct helpers | Both existing peers already use the unqualified `struct-v1` protocol |

The last two rows use the same [DCS1 layout](SPEC.md#struct-codec-opt-in).
They have different negotiation and presence rules. Choose one at a given
boundary. Do not enable the legacy runtime switch inside a DCS1 adapter.

For legacy Swift peer input, use `try msg.UnmarshalStruct(bytes)` or
`try EchoRequestStruct.UnmarshalChecked(bytes)`. The RPC runtime uses
the throwing methods and reports invalid DCS1 input as `INVALID_ARGUMENT`.
The original nonthrowing `Unmarshal` helper assumes a valid buffer and can
trap on malformed input. Native and pure Swift builds both share one
descriptor per generated schema.

## Try Echo in a browser

In the app builder, select Echo and **Two browser peers**. Set **Payload** to **DCS1 · matched schemas**. Run
the preview or download the project. The RPC console offers the same
choice. The JavaScript backend loads the shared Rust/Wasm codec on
demand. The Rust backend uses that same codec. gRPC-Web uses protobuf.

For a standalone SDK, select **DCS1 binding** next to each desired
language. The ZIP contains the schema under `gen/<language>/` and the
runtime sources under `runtime/`. Browser projects include local Wasm
assets. The ZIP also includes a standalone Cargo project for native
stdio adapters. The `codec-stdio` feature builds the process launcher on
Unix and Windows. In a browser, use the Wasm codec directly on the
DataChannel. See the included README for the build commands.

In a browser module in the SDK root, pass an ordered, reliable
`RTCDataChannel` to the following function. Give the result to the usual
grpc-dc `Channel` or server on each peer.

```js
import { loadDcs1Schema, adaptDcs1DataChannel } from "./runtime/js/rust_backend.js";

export async function echoChannel(dc) {
  const response = await fetch(new URL("./gen/js/echo.dcs1.json", import.meta.url));
  if (!response.ok) throw Error("Could not load the Echo binding");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const schema = await loadDcs1Schema(new URL("./assets/app/", import.meta.url), bytes);
  try {
    return adaptDcs1DataChannel(dc, schema);
  } finally {
    schema.free(); // Each channel owns its adapter until close.
  }
}
```

The browser loader accepts the UTF-8 JSON file shown above, an already
parsed binding object, or binary `FileDescriptorSet` bytes. The shared
Rust loader checks the binding version, encoding and descriptor.

For Connect mux, supply `{dcs1: schema}` as the options argument to
`createConnectMuxChannel` and `serveGeneratedService`, or to
`createConnectMuxTransport` and `serveConnectService`. Keep the schema
alive until those calls and handlers finish. The mux adapter expects
binary protobuf and identity compression. It already handles Connect
frames, so give it the original frame channel. The browser can serve
over DataChannels. A native process owns any HTTP listener.

## Generate a binding with protoc

From the source checkout, build the plugins with `make plugins`. The
following command produces Go stubs, `echo.connect.json` and
`echo.dcs1.json`. The other language plugins accept the same options.

```sh
mkdir -p gen
protoc -I proto --plugin=protoc-gen-grpc-dc-go=bin/protoc-gen-grpc-dc-go \
  --grpc-dc-go_out=transport=all,codec=dcs1:gen proto/echo.proto
```

Each file that defines RPC methods gets its own binding. It includes
imported message and enum descriptors. Generate stubs for your imported
files too, so the language runtime can load their types.

The binding is configuration. Generating it leaves calls on protobuf
until you enable an adapter. A version 1 binding embeds the descriptor
set in `descriptorHex`. Codecs can also use a binary `FileDescriptorSet`
built by `protoc --include_imports --descriptor_set_out=...`. Keep the
binding local to each application. Wire metadata only identifies a layout.

## Run a Connect listener and client

These commands exercise all four RPC shapes between an ordinary
JavaScript server and Python client. Their stdio messages use protobuf.
Only the HTTP and WebSocket hop carries DCS1. Use the repository's Go,
Cargo and Node toolchains plus Python 3. The helper builds the Go edge
with the optional `dc_dcs1` cgo tag and links the shared Rust library.

```sh
bash scripts/build-connect-cores.sh
export CONNECT_EDGE="$PWD/gen/connect-edge"
source scripts/codec-test-lib.sh
build_dcs1_edge http
gen/connect-edge -mode listen -binding gen/echo.dcs1.json \
  -http-codec dcs1 -listen 127.0.0.1:8081 -websocket -- \
  node js/examples/echo_stdio.mjs server
```

Run the client from a second terminal in the same directory.

```sh
gen/connect-edge -mode client -binding gen/echo.dcs1.json \
  -http-codec dcs1 -backend http://127.0.0.1:8081 -websocket -- \
  python3 python/examples/echo_client_stdio.py
```

Look for `unary=echo: hello`, three ticks, `client_stream=a+b+c` and
`bidi=x,y`. The example also checks metadata, deadline status 4 and an
intentional invalid argument. Without `-websocket` the native client can
use HTTP/2 for client streaming and bidi. See [Connect](CONNECT.md) for
TLS, browser origin checks, authentication, tracing, monitoring and TURN.

### Put DCS1 on just the local side

For a stock Connect backend, leave out `-http-codec dcs1`. Select
`-dc-codec dcs1` only on the side facing the DCS1 peer. For example, with
the listener above still running, use a standard Connect request on the
network and DCS1 on the framed pipe between the edge and the Rust adapter.

```sh
cargo build --manifest-path rust/Cargo.toml --locked --features codec-stdio --bin grpc-dc-codec
gen/connect-edge -mode client -binding gen/echo.dcs1.json \
  -dc-codec dcs1 -backend http://127.0.0.1:8081 -websocket -- \
  rust/target/debug/grpc-dc-codec --dcs1 gen/echo.dcs1.json -- \
  python3 python/examples/echo_client_stdio.py
```

Wrap a server command in the same way for `-mode listen`. The native
adapter works with any generated endpoint that exchanges four-byte
big-endian length-prefixed grpc-dc frames on stdin and stdout. Keep
logs on stderr. To use the WebRTC gateway, build with
`build_dcs1_edge gateway` and follow the
[gateway instructions](CONNECT.md#run-the-webrtc-gateway).

## Bridge gRPC over HTTP/2

Build the native proxy with
`cargo build --manifest-path rust/Cargo.toml --locked --features webrtc,http2-tls --example grpc_dc_proxy`.
Use `--http2 PORT` to accept gRPC calls or `--http2-dial HOST:PORT` to
call a gRPC server. Select the two sides independently.

| Peer on the framed side | gRPC client or server | Proxy options besides `--dcs1-descriptor FILE` |
|---|---|---|
| DCS1 | Standard protobuf | `--dc-codec dcs1` |
| Protobuf | Custom DCS1 | `--http2-codec dcs1` |
| DCS1 | Custom DCS1 | `--dc-codec dcs1 --http2-codec dcs1` |

Omit the descriptor and both options for ordinary protobuf on both
sides. These controls are shared with the `grpc-dc-h2` sidecar. TCP
selection, TLS, compression and RPC status handling are independent.

For example, run a standard gRPC client against this local ingress.
The Echo handler receives protobuf through its existing stdio API.
The proxy and its child adapter exchange DCS1 frames.

```sh
rust/target/debug/examples/grpc_dc_proxy --http2 8082 \
  --dcs1-descriptor gen/echo.dcs1.json --dc-codec dcs1 -- \
  rust/target/debug/grpc-dc-codec --dcs1 gen/echo.dcs1.json -- \
  node js/examples/echo_stdio.mjs server
```

The [grpc-go Echo oracle](oracle/go-interop/dcs1-oracle/main.go)
implements a custom codec independently for this fixture. Its default
mode uses grpc-go protobuf. The [Node tests](browser-test/dcs1-node.test.mjs)
show `grpcClient`, `adapter` and `enableSockets` with and without a
Wasm schema. Use the standard hop when the other endpoint has no
DCS1 implementation.

## Use the runtime in process

- Rust applications load `Dcs1Schema::from_binding(bytes)` once and clone
  the schema into a new `Dcs1Transport` per connection. For a message
  conversion, `to_struct(path, request, bytes)` and `to_protobuf` take
  the full RPC path and a boolean. Use `true` for input messages and
  `false` for output messages on **both** peers.
- The [C ABI](rust/include/grpcdc_dcs1.h) exposes schema loading,
  per-connection cloning, conversion and release. Go callers built with
  `dc_dcs1` and cgo use `OpenDCS1` and `Wrap`. Close the schema when
  done. The normal Go build does not need the DCS1 library.
- The Rust Connect gateway accepts `--dcs1-descriptor FILE` when built
  with `--features dcs1`. Its Connect HTTP backend remains standard.
  The Go edge handles the custom HTTP and WebSocket profiles above.

### What crosses the wire

| Hop | Explicit encoding signal |
|---|---|
| grpc-dc v1 or Connect mux | Request metadata `dc-codec: struct-v1/<id>` |
| gRPC over HTTP/2 | `application/grpc+dcs1` |
| Connect unary POST | `application/dcs1` |
| Connect streaming POST | `application/connect+dcs1` |
| Connect WebSocket | `connectrpc.1+dcs1` |

The custom HTTP and WebSocket profiles carry the method ID in
`dc-struct-schema` metadata. The receiver checks the ID against the
local method. An unmarked protobuf request can still use a dual-codec
listener. An explicit mismatch fails the call. Clients never replay a
failed RPC in another encoding. Keep these metadata names reserved.

The ID is a SHA-256 digest of the method and reachable type graph.
It catches layout skew. Continue to authenticate peers and authorize
each method separately. Changes to a referenced type, even a new field
that protobuf could skip, can change the ID. Reordering declarations
or editing unrelated messages leaves the layout unchanged. During an
upgrade, move affected calls to protobuf, update both peers and their
local bindings, then opt in again.

The checked path retains explicitly encoded zero values, including
required proto2 fields. It rejects missing required fields, duplicate
singular values, multiple oneof arms, groups and unknown fields on map
entries. Ordinary unknown fields travel in a trailing protobuf segment.
A round trip can change field order and packed representation. Use the
original bytes if byte-for-byte identity matters. Inputs and outputs
are limited to 16 MiB and nesting to 64 levels. The legacy helper
presence rules and the repeated fixed32 migration are in [SPEC.md](SPEC.md#struct-codec-opt-in).

## Measure the tradeoff

`CODEC_CPU=1 make -s bench-codecs > codecs.json` pins the benchmark
to logical CPU 1 on Linux. Choose an available CPU or omit `CODEC_CPU`.
`make test-codec-bench` checks the wire fixtures without timing gates.

The separate `stream_framing` section compares coalescing a DATA message
before sending with passing the prefix, frame header and original payload
to the same vectored Rust writer. Both paths use an in-memory sink. This
measures framing, allocations and queue locking. Network, kernel and
encryption costs are outside the measurement. The stream adds 13 bytes
on either path. Browser DataChannels still send one whole message.

The Rust Connect adapter can replace a plain DATA header while retaining
the original payload. It rewrites an exclusively owned receive buffer in
place and copies a shared buffer. Control frames still use the full
adapter. [The scatter benchmark](examples/scatter/README.md) compares
the resulting wire sizes and allocations on both transports.

The following example used three optimized Linux arm64 runs on a
shared host. Each timing is the median of three per-run medians, in
**thread CPU nanoseconds per message**. Encoders operate on an existing
Rust dynamic message. Decoders read wire bytes. The last two columns
include parsing, validation and re-encoding. Byte counts exclude all
transport headers, compression and framing.

| Message | protoc bytes | DCS1 bytes | PB encode / decode | DCS1 encode / decode | PB → DCS1 | DCS1 → PB |
|---|---:|---:|---:|---:|---:|---:|
| Echo | 7 | 45 | 49 / 114 | 127 / 118 | 318 | 245 |
| Sparse | 2 | 132 | 39 / 96 | 282 / 142 | 558 | 360 |
| Numeric | 41 | 132 | 207 / 666 | 423 / 518 | 1,302 | 968 |
| 256 small integers | 259 | 2,180 | 1,603 / 5,266 | 1,031 / 4,076 | 6,667 | 5,946 |
| 256 negative integers | 2,563 | 2,180 | 3,761 / 6,077 | 1,040 / 4,086 | 7,439 | 8,037 |
| Nested | 68 | 310 | 829 / 2,320 | 1,242 / 1,877 | 4,203 | 3,453 |
| 64 KiB blob | 65,540 | 65,668 | 4,067 / 2,505 | 1,903 / 1,555 | 6,413 | 6,691 |

The dynamic protobuf writer emits unpacked integers, so its timed
output in those two rows is 512 and 2,816 bytes. The table uses
protoc's smaller packed sizes for the wire comparison. The nested
DCS1 encoder allocated three times per operation and the dynamic
protobuf encoder allocated 23 times. The report separates allocation
counts from latency samples and includes user and system CPU time,
context switches, time off CPU and wall p50, p95 and p99 on Linux.
Affinity does not reserve a core. Other workloads can still affect
frequency and cache behavior.

For small or sparse messages, protobuf saved bytes and CPU in these
samples. A direct DCS1 codec helped on dense numeric arrays, particularly
negative integers. The extra conversions can dominate at a gateway.
Measure representative traffic before enabling it.

## Verify interoperability

Use Node.js 24.22 with its bundled npm for the browser tests. From a source
checkout, install the Playwright dependencies and build the language bundles
with `make artifacts`. Then run the following commands.

```sh
export CONNECT_REPORT_DIR="$(mktemp -d)"
CONNECT_BROWSER=all MATRIX_JOBS=1 make test-codec-matrix
CONNECT_BROWSER=all node browser-test/compatibility.test.mjs --codecs
```

Open `codecs-all.html` in the report directory, or select **All three**
in the compatibility viewer. The combined report checks 5,120 pairings
and 20,480 RPC modes across both encodings. Set `CONNECT_BROWSER` to
`chromium`, `firefox` or `webkit` for a single engine. Chromium is the default.

For each encoding, the native grid has 256 pairs and the browser grid
has 768 more across browser to browser, browser to native and native
to browser. Each grid checks both directions of DATA for unary, server
streaming, client streaming and bidi, plus status, cancellation,
metadata and deadlines. A browser result counts the same 256 native
pairs once per encoding. See [Connect coverage](CONNECT.md#checking-a-compatibility-report)
for the separate HTTP, WebSocket, mux and upstream checks. The upstream
runners speak their standard protocols. They do not certify the custom
DCS1 content types.
