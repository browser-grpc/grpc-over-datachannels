# Connect over DataChannels

For optional [parallel unary calls](crates/dc-connect/SCATTER.md), use the
shared Rust planner from native or Wasm hosts. It supports broadcast,
partitioned requests, the first successful reply, quorum and reductions.

## Which Connect package do I need?

* Use `dc-connect` for the shared envelope, stream mux and status
  implementation in Rust, through the C ABI or in Wasm.
* Use the generated clients and service registrations directly on an
  ordered, reliable DataChannel with the Connect mux adapters.
* Use `apps/connect-edge` to call an HTTP backend, expose a generated
  service over HTTP or serve a browser over WebRTC. The optional
  process uses Connect-Go v2 for HTTP, TLS and Connect WebSocket.
* The original Rust `apps/connect-gateway` accepts length-prefixed
  Connect mux frames over TCP and forwards them to an h2c backend.
  It remains the TCP gateway exercised by the upstream runner.

## Browser tools

Open the generator locally with `make webapp-serve` and visit
<http://localhost:8006/>. A public checkout serves the same tools from
`docs/app/`. The following workflows work independently of the optional
native Connect edge.

For calls with private metadata, open <http://localhost:8006/?rpc=1>
before loading a schema. This view skips ads and Drive. Import a binary
FileDescriptorSet with its dependencies (for example, use protoc with
`--include_imports`) or compile proto files in the editor. An edit switches
the console back to the compiled schema. Use short-lived credentials and a
trusted service.

| Task | Where to start | What runs in the browser |
| --- | --- | --- |
| Build an application | [App builder](http://localhost:8006/?app=1) | Choose a client, server and protocol. Try a local call and download a runnable project or a standalone example. |
| Generate code | Generator | Compile local proto files, browse services, choose a transport, download route files, stubs and runtime code, or save a binary descriptor set. |
| Inspect and call RPCs | Services → Call a method with this schema | Enter protobuf JSON, set metadata, deadlines or ICE servers, send or cancel, repeat calls, inspect trace IDs and save timings. Local Echo handles the bundled Echo schema. |
| Run a client and server | Two-tab WebRTC lab | Exchange signaling between tabs and try all four methods on gRPC-DC or Connect mux. |
| Try another language | [Browser Echo](examples/browser/README.md) | Choose one of 16 clients or servers. Server mode keeps both peers in one tab. Client mode calls Node over WebRTC. |
| Test authorization | Access lab | Try scoped temporary tokens and revocation locally. The [passkey example](examples/passwordless/README.md) uses a trusted issuer and credential store. |
| Monitor a service | [Monitoring example](examples/monitoring/README.md) | Inspect calls and errors on the dashboard hosted by the local monitor. |
| Inspect CI results | Check a Connect compatibility report | Select an extracted report directory to validate its counts and inspect the pairing tables locally. |

The browser generator uses the built-in JS plugins by default when the
optional development runtime is absent. For local Racket execution, build
`make webapp-racket-runtime webapp-plugins` before serving. The runtime
needs cross-origin isolation. Each worker uses an in-memory home directory
and discards it on exit. If your runtime predates v0.60.0, rebuild it
before running `make test-webapp`. The parity suite checks full plugin
execution in every enabled browser, including WebKit, and tests the JS
fallback separately. Public exports use the JS generators and exclude
the development plugins.

The console supports direct Connect HTTP, Connect WebSocket for request
streaming, gRPC-Web unary and server streaming, and both WebRTC protocols.
Remote calls require a reachable endpoint, appropriate origin permissions
and trusted credentials. Keep signing keys with the issuer. Browser code
can use a TURN server but cannot bind its public UDP socket. Native TCP,
raw HTTP/2 gRPC listeners, TLS keys, the gateway, the upstream test runner
and native language toolchains stay on a host or CI worker.

### Build an application

Open <http://localhost:8006/?app=1> to skip ads and Drive. The editor
compiles schemas locally. Start with Echo or add your own proto files,
including imports. Choose both endpoints or select an existing peer to
generate just the other side. Set the service, edit protobuf JSON samples
and try **Run local sample**. This checks the message codecs and sample
handler in memory. Authentication, forwarding and networking run in the
extracted project.

Choose **Download application ZIP**, extract it, and follow the commands
shown in the builder and in the ZIP's README. The default project needs
Node 22.13+ and a browser. Run `node start.mjs`, open
<http://127.0.0.1:8090/> and send a request. No npm install is needed.
For browser servers, leave the server tab running. For native callers,
`node client.mjs` exercises each selected method.

For native Node listeners, [mesh discovery](examples/mesh/README.md) adds
optional peer checks, QR invitations and a local dashboard. Authenticated
WebRTC clients can carry signed contacts between servers. To expose a Connect
route on a verified TCP listener, enable **Share RPC over TLS**.

| Endpoints | Available transports |
| --- | --- |
| Any browser or Node pairing | gRPC-DC or Connect mux on an ordered WebRTC DataChannel |
| Browser or Node to a native HTTP listener | Connect HTTP with WebSocket request streams, or gRPC-Web for unary and server streaming |
| Node to Node | Also gRPC over HTTP/2 or a child process over stdio |
| Same process or tab | In-memory gRPC-DC or Connect mux |

The sample uses a descriptor-driven JavaScript runtime, editable
`handlers.mjs`, and request and response fixtures in `app.json`.
Replace the handlers with application logic. **Additional language
bindings** adds SDK sources for up to 23 generator targets. Those
sources need the matching language toolchains and application wiring.

The host binds to loopback. Treat schemas, samples and browser code as
public to that app. Provide credentials at run time. Native servers can
verify a token or ask the passkey issuer to check each new call, forward
requests to a trusted Connect backend, and publish recent method timings
at `/metrics`. Use TLS for remote calls, restrict allowed origins and add
your own authorization checks, including checks on long-lived streams.

**Example applications** uses bundled schemas. The native Echo launcher
connects any two of 16 installed languages over stdio. The browser Echo
example offers both roles in 16 runtimes when the prebuilt assets are
available. Other projects include passkeys, anonymous membership, events,
tracing, monitoring, signaling, rendezvous, Direct, TURN, plugins and Kafka.
Each download shows its own dependency and startup commands. External
services such as Kafka and TURN require separate configuration.

### Checking a compatibility report

Use a fresh directory for each build. After building the language bundles
and installing test dependencies, run the source gates from the repo root.

```sh
export CONNECT_REPORT_DIR="$(mktemp -d)"
make test-connect test-connect-conformance-browser test-connect-matrix \
  test-connect-http test-connect-mixed-matrix test-connect-edge
node scripts/connect-report.mjs
node browser-test/compatibility.test.mjs
```

Open `compatibility.html` in that directory for a standalone summary.
The full profile expects 2,264 checks. These cover 1,024 mux pairs,
1,024 native HTTP pairs, 192 browser edge checks and 24 conformance
runs. The public `--browser-only` profile checks 256 browser mux pairs,
the same 192 edge checks and all 24 conformance runs, for 472 checks.
The HTTP and edge counts include both protobuf and DCS1. Each complete
67-case conformance run counts once. Missing, duplicate, skipped or
failed checks fail the gate. The mux grid uses Chromium and the edge
checks use Chromium, Firefox and WebKit. The summary excludes request
data. Treat raw JSON as test output that may contain logs.

The separate `make test-codec-matrix` target checks actual protobuf
and DCS1 payloads in both directions over grpc-dc. Select a browser
with `CONNECT_BROWSER`. Set it to `all` to run Chromium, Firefox and
WebKit and count the shared native grid once per codec. See the
[full matrix instructions](DCS1.md#verify-interoperability).
Run `node scripts/connect-report.mjs --codecs`
with the same environment to rebuild its report. A star identifies an
endpoint that needed another setup attempt before sending any frames.

## Generating a service for Connect

```sh
mkdir -p gen
protoc -I proto --plugin=protoc-gen-grpc-dc-go=bin/protoc-gen-grpc-dc-go \
  --grpc-dc-go_out=transport=all:gen proto/echo.proto
```

Each protoc plugin accepts `transport=connect` or `transport=all`.
Both keep the typed client and service stubs and add one
`<schema>.connect.json` file per schema containing services. It lists
the procedure paths, streaming shapes and qualified protobuf types.
Use this file to configure a Connect transport. The `all` selection
also allows using the same stubs on ordinary grpc-dc channels.
Omitting the option keeps the original output. A file describes
routing only. Authentication checks stay in the service or gateway.

### Optional DCS1 payloads

Add `codec=dcs1` to the plugin options to also emit a local
`.dcs1.json` binding. The edge built with the optional `dc_dcs1` tag
takes that file as `-binding`. Use `-dc-codec dcs1` on the framed
side or `-http-codec dcs1` on the HTTP and WebSocket side. Enable
both only for two matching custom peers. Leave the HTTP side on
protobuf for an existing Connect service. The
[DCS1 guide](https://github.com/browser-grpc/grpc-over-datachannels/blob/main/DCS1.md)
includes commands for both configurations.

### Run a native HTTP listener and client

From the repository root, generate the binding above, then run the
following in two terminals. The edge launches the indicated program.
The same commands accept any generated language's stdio endpoints.
Each endpoint sends whole grpc-dc frames with a four-byte big-endian
length on stdout and writes logs to stderr.

```sh
bash scripts/build-connect-cores.sh
(cd apps/connect-edge && go build -o ../../connect-edge .)
./connect-edge -mode listen -binding gen/echo.connect.json \
  -listen 127.0.0.1:8081 -websocket -- node js/examples/echo_stdio.mjs server
```

```sh
./connect-edge -mode client -binding gen/echo.connect.json \
  -backend http://127.0.0.1:8081 -websocket -- python3 python/examples/echo_client_stdio.py
```

The HTTP client defaults to h2c on a cleartext backend. For TLS, use
`-tls-cert` and `-tls-key` on the listener and an HTTPS backend URL.
Use `-ca file.pem` to trust a specific upstream CA bundle. The WebSocket
option selects one upgraded connection per client-streaming or bidi
RPC. Unary and server streaming continue over HTTP. By default the edge uses binary
protobuf, one value per metadata key on the grpc-dc side, and a 16 MiB
message limit. Use a separate path for Connect JSON and repeated metadata
that must retain independent values.

### Run the WebRTC gateway

```sh
cargo build --locked --manifest-path crates/dc-connect-ffi/Cargo.toml
lib="$PWD/crates/dc-connect-ffi/target/debug"
(cd apps/connect-edge && CGO_LDFLAGS="-L$lib -Wl,-rpath,$lib" \
  go build -tags dc_connect -o ../../connect-edge .)
./connect-edge -mode gateway -binding gen/echo.connect.json \
  -listen 127.0.0.1:8082 -backend http://127.0.0.1:8081 \
  -origin http://localhost:8080 -websocket
```

POST a complete offer to `/grpc-dc/signal`. The gateway serves the
`connect` and `grpc` DataChannel labels. Only procedures in the binding
are forwarded. Use a secure origin for remote browsers. Set `-origin`
on the listener for direct cross-origin HTTP and WebSocket access.
Set it on the gateway for cross-origin signaling. Protect the signaling
endpoint separately for deployments requiring admission control.

* Enable TURN gathering with `-turn host:port`, `TURN_USERNAME` and
  `TURN_PASSWORD`. Configure browser ICE servers separately.
* `-trace` logs span IDs and statuses. `-monitor 127.0.0.1:0` prints the
  address of the loopback dashboard and metrics.
* `-passkey -issuer https://issuer.example -audience example.Vault`
  checks each call's bearer token at the issuer's `/auth/inspect`
  endpoint. Services remain responsible for authorization and ongoing
  session checks during long streams. Alternatively `-auth-env SECRET_VAR`
  with issuer and audience checks the existing rendezvous token format.
  These are opt-in policies. Keep credentials on the trusted host.

Run `make test-connect-http` for all 256 native pairs on both h2c and
TLS with WebSocket streaming. After building the browser bundles,
`make test-connect-edge` runs the direct Connect-Web and gateway
examples in Chromium, Firefox and WebKit. Set `CONNECT_REPORT_DIR`
for per-pair JSON results. The public export includes the equivalent
`scripts/test-connect-http.sh` and `scripts/test-connect-edge.sh`.

### Using the generated stubs with the shared adapter

A client or server using a grpc-dc message transport can opt into
Connect mux framing at its transport boundary. Configure the adapter
with the generated binding and the endpoint role. Encode each outbound
frame before sending it, then decode each incoming message before
delivering it to the endpoint. The endpoint retains its protobuf
types, interceptors, deadlines and call lifecycle.

* Rust exposes `dc_connect::adapter::Adapter`. Pass `request=true`
  for client output and server input.
* The C interface in `crates/dc-connect-ffi/include/dc_connect.h`
  exposes `dc_connect_adapter_new`, `dc_connect_adapter_frame` and
  `dc_connect_adapter_free`.
* Wasm exports `new ConnectAdapter(bindingJson, isClient)` with
  `encode(bytes)`, `decode(bytes)` and `free()`.
* For stdio, build with `cargo build --manifest-path crates/dc-connect/Cargo.toml`.
  Run `dc-connect-adapt gen/echo.connect.json client encode` on
  client stdout and `dc-connect-adapt gen/echo.connect.json client decode`
  on the return path. Use `server` for a server. Each pipe uses a
  four-byte big-endian length before each message. Strip that length
  when sending the message on a DataChannel.

The adapter targets uncompressed protobuf messages up to 16 MiB
and single-valued metadata. Repeated metadata and compressed frames
require the full mux API. Connect HTTP requires an HTTP transport or
gateway. A DataChannel peer must understand the Connect mux format.

Run `make test-connect-matrix` from a source checkout with the native
toolchains installed. It exercises 16 generated Echo clients against
16 servers through the native adapter. The 256 ordered pairs check
all four RPC shapes, metadata, deadline status, error propagation and
clean process exits. This is a mux interoperability test over pipes.
The official HTTP conformance suite runs separately.

* Set `MATRIX_CLIENTS=go,js MATRIX_SERVERS=rust,swift` to narrow the run.
* Set `CONNECT_REPORT_DIR=results` for a per-pair `native-mux.json`.
* Set `MATRIX_PREBUILT=1` to reuse the built language examples.
* The blocking Lua stdio example needs LuaSocket or Linux
  `/proc/uptime` for reliable subsecond deadline measurements.

Connect requires the protobuf codec. Policy-only and packed struct
output must be generated separately.

### Browser interoperability

In the browser, the JS client and server speak Connect directly.
A runtime that accepts a grpc-dc DataChannel can instead load the
Rust adapter in the page. Supply a separate adapter per channel.

```js
import init, { ConnectAdapter } from "./dc_connect_wasm.js";
import { adaptConnectDataChannel } from "grpc-dc/connectmux";

await init();
const routes = await (await fetch("./echo.connect.json")).text();
const clientDC = adaptConnectDataChannel(dc, new ConnectAdapter(routes, true));
// Give clientDC to the generated client runtime or worker bridge.
// Use false on the server. Closing the channel releases its adapter.
```

The cross-language browser tests run generated JS, Go, Scala.js,
Rust, Lua, Dart, C, C++, Kotlin, Swift, Zig, Python, Ruby, PHP, Java and C#
endpoints. Each browser
endpoint uses a real RTCPeerConnection. A Node WebRTC peer relays
the binary Connect mux messages. The C, C++, Python, Ruby, PHP, Java and C# endpoints
run in a worker using a 256 KiB SharedArrayBuffer mailbox. Serve
these pages on a secure, cross-origin isolated origin, including
localhost with COOP and COEP headers. Install the pinned Pyodide, PHP and
Ruby Wasm runtimes with `npm ci --prefix browser-test`. The worker transports
process calls serially without native threads or sockets. Java uses
TeaVM with a worker queue and protobuf bindings. C# uses the .NET 8
WebAssembly SDK. Both can queue up to 256 overlapping calls. The
examples use a 16 MiB budget for queued frames during dispatch.

* Build the language bundles with `make artifacts`. Use
  `make test-connect-browser-matrix` for browser pairs and
  `make test-connect-mixed-matrix` to also include both directions
  between browsers and the 16 native languages.
* Full browser and mixed runs also exercise the optional
  [scatter example](examples/scatter/README.md) across the browser
  runtimes. The ordinary pair matrix keeps its existing totals.
* The default pair matrix browser is Chromium. Select another installed engine
  with `CONNECT_BROWSER=firefox` or `CONNECT_BROWSER=webkit`.
  Browser support for the required Wasm features varies by runtime.
* For a focused run, set `MATRIX_CLIENTS=scala,c MATRIX_SERVERS=c,native/c`
  on the mixed target. Each report records the actual client, server,
  engine, results and failures under `CONNECT_REPORT_DIR`.
* The C server runs blocking handlers serially. It queues up to 1,024
  frames or 16 MiB of work for other calls before reporting resource
  exhaustion. Applications that require concurrent handler execution
  should use separate channels.

## Serving and calling from the same browser tab

Open an ordered, reliable DataChannel. Give its creator odd stream IDs
and the receiving peer even IDs by setting `creator` to `true` and
`false` respectively. Both peers can then call the same generated
service and respond concurrently.

```js
import { connectDuplexChannel } from "grpc-dc/connectmux";
import { EchoClient, createEchoService } from "./echo_grpc_dc.js";
import { EchoRequest } from "./echo_pb.js";

export function attach(openDataChannel, creator, handlers) {
  const service = createEchoService(handlers);
  const channel = connectDuplexChannel(openDataChannel, service, { creator });
  const client = new EchoClient(channel);
  return signal => client.unary(new EchoRequest({ message: "hello" }),
    { timeout: 5000, signal });
}
```

The timeout is in milliseconds. A positive value is sent to the peer as
`connect-timeout-ms`. A local deadline reports code 4. An AbortSignal
reports code 1. Generated handlers can stop work on `ctx.signal` abort,
including when the caller stops reading a response stream.

## What lives where

| Name | Kind | Repo / package home |
|---|---|---|
| `dc-connect` | Rust core library (+ C ABI, Wasm) | `crates/dc-connect*`, generated repo `browser-grpc/dc-connect` |
| `connect-dc` | generated clients/shims per language | split packages where the ecosystem splits: `connect-dc` on npm (+ GitHub Packages/JSR) and PyPI; the other languages' shims ship bundled inside their `grpc-dc` trees (same generated code) |
| `connect-gateway` | runnable gateway binary | generated repo `browser-grpc/connect-gateway` |

The wire contract is the dc-connect mux framing:
`[u32 stream id][Connect envelope]` per message, headers
frames carrying `:path` + metadata, end-stream frames
carrying the EndStreamResponse JSON (trailers and error
details included). One Rust implementation
(`crates/dc-connect`) defines it; every generated shim is
tested against it.

## buf/connect user surface: what is covered

- **JSON codec.** The JS Connect transport takes the
  codec from connect-es (`createConnectMuxTransport(dc,
  codec)`); a JSON codec (`application/json` /
  `application/connect+json`) is signaled through the mux
  headers metadata `content-type`, and connect-gateway
  maps it to the Connect HTTP content type of the call
  (unary vs streaming). Envelope-level concerns (framing,
  the compressed flag, end-stream JSON) live in the Rust
  dc-connect core, so every generated shim inherits them;
  payload codecs stay with each ecosystem's message
  implementation (protobuf-ES JSON, protojson, dynamic
  JSON), which is where descriptor-driven JSON exists.
  Differential tests run the same connect-es client with
  proto and JSON codecs against the official connect-go
  oracle, over HTTP and over the mux/gateway, and compare.
- **Compression.** gzip is negotiated end to end: the JS
  transport compresses envelopes (`compress: "gzip"`),
  and the envelope compressed flag (the Connect streaming
  compression mechanism) is carried through the mux and
  forwarded by connect-gateway to the backend and back
  untouched — including the compressed end-stream
  envelope, which the gateway inflates only to parse its
  JSON. Differentials assert byte-identical results with
  gzip on and off.
- **Client interceptors.** Every generated grpcdc client
  runtime has a uniform client interceptor hook mirroring
  the server-interceptor shape: `addInterceptor` /
  `AddInterceptor` /
  `add_interceptor` / `grpcdc_channel_add_interceptor` /
  `Channel::add_client_interceptor`, depending on the
  language. Interceptors run before every call (unary
  and streaming, in install order), may mutate the call
  metadata, and may reject the call with a status before
  any frame is sent. Per-language tests assert install
  order, rejection, and streaming coverage; the JS suite
  additionally asserts the mutated metadata reaches the
  server.

## Deliberate non-goals

These are consciously out of scope; the positioning is
"protocol-complete, not API-identical":

- **Drop-in `protoc-gen-connect-*` API compatibility.**
  Generated clients/servers here expose the grpcdc /
  connect-dc API shapes, not the connect-go/connect-es
  generated-type surface. Code written against
  `protoc-gen-connect-go` handlers or connect-es service
  definitions is not expected to recompile unchanged;
  the wire protocol interoperates, the source API does
  not pretend to.
- **protovalidate.** No generated validation hooks;
  validation stays in application code or the official
  libraries behind the gateway.

## Conformance coverage

The source repository generates a JavaScript client and service from
the official [Connect conformance schemas](https://github.com/connectrpc/conformance/tree/v1.0.8/proto/connectrpc/conformance/v1).
The upstream runner checks Basic, Errors and Duplicate Metadata over
cleartext HTTP/2 with binary protobuf and identity compression. This
profile exercises unary, client and server streaming, both duplex modes,
trailers, error codes and protobuf error details.

- Client mode sends generated calls through the Rust gateway to the
  reference server. The gateway accepts length-prefixed TCP frames.
- Server mode sends the official reference client through a Connect-Node
  HTTP adapter and the mux to generated service handlers.
- Paired mode exercises both implementations together.

Both payload profiles run all three roles on Node, Chromium, Firefox
and WebKit. The DCS1 profile checks the internal mux frames. The
official client and server see ordinary protobuf over HTTP/2.

The Go and ES Eliza comparisons also cover JSON and gzip. The selected
upstream cases do not establish full HTTP protocol conformance.

## Relationship to grpc-dc and Connect

- grpc-dc remains the gRPC-over-DataChannel stack. The
  Connect-ES *client* transport that targets grpc-dc
  servers (the spike, `grpc-dc/connect`) stays in grpc-dc:
  it is a grpc-dc client feature, not a Connect-protocol
  endpoint.
- Connect handlers (connect-es/connect-go) are never
  re-implemented here. `connect-gateway` fronts them;
  the in-process bridge (`serveConnectService`) feeds
  Connect-style handler objects where an HTTP stack
  cannot run (e.g. a browser peer).

In a checkout of the main repository with Go 1.26, Node 22+, Cargo
and protoc installed, run the following commands.

```sh
npm ci --prefix js --include=dev
CONNECT_REPORT_DIR=/tmp/connect-results bash scripts/test-connect-conformance.sh
```

The browser CI job also runs the three modes with `CONNECT_BROWSER` set
to `chromium`, `firefox` and `webkit`. The generated JS stubs run in
the browser using real DataChannels with a Node peer. This peer forwards
frames to the gateway over TCP or to the Connect-Node HTTP adapter.
The CI artifact contains a per-case JSON report for each mode and engine.
