# gRPC over WebRTC DataChannels — Wire Protocol v1

A single ordered, reliable `RTCDataChannel` carries many concurrent gRPC
calls (streams). Signaling, ICE, and peer connection setup are out of scope:
the caller hands an already-open channel to this library (Rust:
`grpc_dc::channel_pair` / any `DcTransport`; JS: any object with the
`RTCDataChannel` message interface — browser `RTCDataChannel`, `werift`,
`node-datachannel`, or the bundled memory loopback).

## Local observability

Server handler monitoring is opt-in and independent of sampling. It adds no
frames, headers or service methods to the protocol. The [monitoring guide](examples/monitoring/README.md)
defines the local event format shared by the runtime adapters.

## Frame format

Every DataChannel binary message is exactly one frame. DataChannels preserve
message boundaries, so no length-prefixed message framing (gRPC LPM) and no
reassembly layer are needed:

```
 byte 0      : frame type (see table)
 bytes 1..5  : stream id, uint32 big-endian
 bytes 5..9  : payload length, uint32 big-endian
 bytes 9..   : payload
```

| Type | Name       | Direction       | Payload |
|------|------------|-----------------|---------|
| 0x01 | HEADERS    | both, first     | UTF-8 JSON: `{"path":"/pkg.Service/Method","metadata":{"k":"v"}}` (client→server); `{"metadata":{...}}` for server initial metadata |
| 0x02 | DATA       | both            | one serialized message, protobuf by default or DCS1 when selected |
| 0x03 | TRAILERS   | server→client   | UTF-8 JSON: `{"code":0,"message":""}` — terminal, carries the gRPC status; with trailing metadata: `{"code":0,"message":"","metadata":{...}}` |
| 0x04 | HALF_CLOSE | client→server   | empty — client will send no more DATA |
| 0x05 | RST        | both            | UTF-8 JSON: `{"code":1,"message":"..."}` — aborts the stream |

Status codes are the standard gRPC codes 0–16 (`OK` … `UNAUTHENTICATED`);
the canonical table lives in the generator's protocol specification and
is generated into every language's codec from that one source.

Metadata values are strings. Keys ending in `-bin` carry binary
values base64-encoded (standard alphabet, with padding) — the
same convention the gRPC HTTP/2 transport uses, so bridges and
HTTP/2 transports forward `-bin` values unchanged. Status
frames that predate trailing metadata simply omit the
`metadata` member, and parsers ignore it when present, so old
and new peers inter-operate.

## Stream lifecycle

- The initiating peer allocates stream ids: odd ids (1, 3, 5, …) when it
  created the channel, even ids when it answered — so two peers that both
  act as client never collide. A `Channel`/`Server` pair over one channel
  therefore supports bidirectional calling (`DcPeer` in Rust).
- The client sends HEADERS, zero or more DATA frames and HALF_CLOSE.
  The server can send initial HEADERS and DATA while the request is
  still open. A successful unary call carries one DATA in each direction.
- Server TRAILERS end the call, including a trailers-only error returned
  before the client finishes writing. For example, an unknown method can
  return `UNIMPLEMENTED` on HEADERS alone. The DCS1 adapter preserves
  this status when queued request DATA or HALF_CLOSE crosses it.
- Either side may send RST at any time to abort; unknown stream ids,
  malformed frames, and calls to unregistered methods close with
  `UNIMPLEMENTED` / `INTERNAL` trailers instead of crashing the endpoint.
- Unknown frame types are ignored for forward compatibility. A DATA payload
  over 16 MiB is rejected with `RESOURCE_EXHAUSTED`.

## Deadlines

Deadlines propagate as the `grpc-timeout` HEADERS metadata key, using
the standard gRPC timeout grammar (`<digits><unit>`, units `H`/`M`/`S`/
`m`/`u`/`n`, at most 8 digits). The value is the time *remaining* when
the HEADERS frame is sent, so each hop that forwards a call recomputes
it. Clients enforce the deadline while waiting for responses: on
expiry they abort the stream with RST and surface `DEADLINE_EXCEEDED`.
Servers expose the received budget on the call context (remaining
time / deadline instant) and may check it in handlers; the wire has
no separate deadline frame. All 15 runtimes implement this (in each
language's idiom: Python `timeout=`, JS `{timeout}`, Go
`context.Context`, Rust `CallOptions`, Java/Kotlin `Duration`, C#
`TimeSpan`, C++ `std::chrono::milliseconds`, Swift/Dart
`Duration`/`TimeInterval`, Ruby and PHP `timeout:`, Scala `Duration`, Lua seconds argument,
Zig `timeout_ms`). On wasm32, Rust enforces deadlines through
the host JavaScript `setTimeout`, and the native Zig runtime
through a host monotonic-clock hook installed by its browser
transport (`performance.now()` in the worker). The native C++
wasm32 runtime enforces through `std::chrono::steady_clock`,
backed by the worker's WASI `clock_time_get` (monotonic), with
the endpoint in inline pump mode: Transports may offer a
bounded `TryRecv`, in which case no read/dispatch threads are
spawned and stream waits pump the transport. The native Swift
(Embedded Swift, `wasm32-unknown-none-wasm`) and Kotlin
(Kotlin/Wasm) runtimes — like the native Zig and C++ wasm
runtimes — use the same inline pump mode in both client and
server roles (a server-only worker drives its endpoint with
PollOnce/pollOnce); the Lua WASM runtime serves the same
way, and the async Dart/Rust WASM runtimes serve
event-driven on the page thread: Swift
deadlines run on a monotonic `Double` millisecond clock
(`GrpcTime.NowMs()`, `performance.now()` in the worker via
`js_now_ms`, Foundation wall clock natively), and Kotlin/Wasm
deadlines run on `performance.now()` through the generated
`grpcdcNowNanos()`, with stub timeouts as `Long` nanoseconds
(the JVM keeps `java.time.Duration`). One caveat is an
implementation limit, not a wire difference: in cooperative
pump runtimes (Lua single-threaded, Zig, C++, Swift, and
Kotlin/Wasm inline mode) a handler already running inline
cannot be preempted — the deadline is checked between
messages.

## Tracing (opt-in)

The tracing hooks and propagation contract are stable as of v0.53.0.
A valid `traceparent` uses lowercase hexadecimal fields and nonzero
trace and parent IDs. Version `00` requires exactly four fields. Version
`ff` is reserved. On later versions, runtimes read the four known
fields and ignore extensions after the flags delimiter. An invalid
header provides no parent. The least significant flag bit controls
sampling. See [W3C Trace Context](https://www.w3.org/TR/trace-context/#traceparent-header).

Runtimes carry W3C Trace Context propagation without any
dependency: when the application registers a span observer
(`set_tracer`/`setTracer`/`SetTracer`/`grpcdc_set_tracer`,
depending on language), the client writes a `traceparent`
metadata entry (`00-<trace-id>-<span-id>-01`) into HEADERS —
continuing an incoming `traceparent` from call metadata when
present — and the server parents its span to it. Observers
receive `on_start`/`on_end` callbacks with kind (`client` /
`server`), method path, trace/span ids, and the terminal status
name. With no observer registered the wire is unchanged: no
header is written and no ids are minted. An upstream
not-sampled decision (traceparent flags `00`) is honored and
propagated: context crosses the wire, but no span is
recorded. `tracestate` and `baggage` headers ride as ordinary
metadata and reach server handlers unchanged. The JS and
Python reference runtimes and the Go, Rust, and generated
Java, Kotlin, Scala, C#, C++, Swift, Dart, Zig, C, Lua,
Ruby, and PHP runtimes additionally pass each span's duration
(milliseconds) to `on_end`; Zig reports `0` on
single-threaded targets, where no monotonic clock is
available. The HTTP/2 proxy
contributes a `proxy` span when a tracer is registered in
its process (`--trace` on the proxy CLI prints spans as JSON
lines), so server spans parent to the proxy hop instead of
the original client. Sampling policy, batching, and export
(OTLP or otherwise) are deliberately out of scope — this is
propagation plus hooks, not an OpenTelemetry SDK.

A sampled span finishes on the observer that started it, even when the
application changes or removes the registered observer. In C, C++ and Zig
keep the callback state alive until all outstanding calls finish. Rust
isolates observer panics on unwind builds. An aborting panic still exits
the process. Both Node and Rust HTTP/2 bridges add a proxy span in either
direction when tracing is enabled.

The optional trust protocol reserves the anonymous Ballot, Board and Feed
methods listed in the generated JS, Go and Rust runtimes. These runtimes
and the Node and Rust bridges also recognize calls with `zk-proof` or
`zk-slot`. They omit automatic spans and trace headers for these calls.
Before forwarding a request they reject metadata other than `grpc-timeout`,
`zk-proof` and `zk-slot`. The service still checks its narrower allowlist
and verifies each proof. For other private methods configure a positive
method filter on every hop and exclude identity metadata separately.
See [W3C Trace Context privacy considerations](https://www.w3.org/TR/trace-context/#privacy-considerations).

Nested propagation is automated by the runtimes. The server
attaches its span context to the handler context
(`ctx.traceContext` / `CallCtx.trace_context` /
`ctx.trace_context`, per language); while the handler runs,
outbound calls are parented to that span with no manual
metadata handling — via an ambient context where the
platform has one (Python `contextvars`, Go
`context.Context`, and equivalents), or via an explicitly
context-bound channel/client where it does not (notably
browser JS/Wasm, e.g. `Channel.withTraceContext`). A client
call with no parent starts a root span automatically; a
root context (`new_trace_context` and per-language
equivalents) groups several calls under one workflow span.
Explicit `traceparent` call metadata always wins over the
bound or ambient context. Per-language API names and
examples are generated into each language's `TRACING.md`.

The protoc plugins accept `trace=off|hooks` (default `off`).
The option controls stub convenience, not capability: the
runtime tracing engine above is always present and dormant,
and `off` simply means the generated stubs carry no tracing
wiring (no registrar re-export, no baked filter). `hooks`
additionally wires the registrar into generated stubs:
every native template re-exports or delegates to the runtime
registrar (JS and the Wasm wrappers excepted, below); any
other value is a plugin error. The runtime API itself is
always present and dormant. The option is covered by
`racket/tests/trace_option_test.rkt` (registrar present with
`hooks`, absent with `off`, `trace_methods` baked, bad values
rejected through real protoc) and by per-language observer
tests (JS, Python, Go, and Rust end to end, including nested
callee calls and a real-browser leg for JS).

`set_trace_filter(patterns)` restricts which methods produce
spans: `;`-separated method paths, a trailing `*` meaning
prefix match (`/echo.Echo/*`); empty traces everything. The
plugin parameter `trace_methods=<patterns>` (requires
`trace=hooks`) bakes the filter into generated stubs;
malformed patterns are a plugin error. Two stub exceptions:
JS stubs never import the runtime (its location is a
deployment choice), so JS applications import `setTracer` /
`setTraceFilter` from the runtime entry point; the Wasm
wrapper stubs likewise use the JS runtime they wrap.

Examples live outside the runtimes: `tracing_demo` (Python and
JS) prints one parented trace per call, and `otlp_tracer`
(Python and JS) is an observer that batches ended spans and
POSTs OTLP/JSON to a collector with only the standard library /
platform fetch — proof the hooks suffice for a real backend,
with export failures swallowed by design. The browser
generator offers a per-language `trace` select that feeds the
same plugin parameter.

## Backpressure

SCTP applies its own flow control per channel. Senders must still respect
the channel queue: the JS runtime pauses on `bufferedAmount` above a
threshold and resumes on `bufferedAmountlow`; the Rust runtime applies
backpressure through its transport trait (the loopback transport uses
bounded queues). Per-stream flow-control windows are a v2 concern.

## Deliberate divergence from gRPC-over-HTTP/2

Each DataChannel DATA frame carries one serialized message.
DataChannel message boundaries replace the HTTP/2 length prefix.
HEADERS and TRAILERS carry JSON. Paths, methods, streaming shapes,
status codes, metadata and deadline cancellation map to gRPC.

## Struct codec (opt-in)

Protobuf is the default. The optional DCS1 encoding has two entry
points. `codec=dcs1` generates a local binding for the checked Rust
and Wasm adapters. `struct_codec=true` adds legacy typed helpers for a
packed layout per message (`MarshalStructDC` / `UnmarshalStructDC`
in Go, `marshal_struct` / `unmarshal_struct` in Rust, companion
`*Struct` types elsewhere). One shared, descriptor-driven
implementation lives in the Rust runtime (`grpc_dc::structdc`,
generated from `racket/runtime-rust.rkt`); every generated codec
must match its bytes exactly, proven by the conformance corpus
in `conformance/struct` (Go golden bytes, one driver per language;
run `scripts/test-struct-corpus.py`):

- header: magic `DCS1`, total length, FNV-1a schema fingerprint
  of the message full name, presence bitmap words;
- fixed area: one slot per field in field-number order. Singular
  fixed32, sfixed32 and float take 4 bytes. All other slots take
  8 bytes, including every repeated field. Strings, bytes and
  messages store a 32-bit offset and byte length. Repeated fields
  and maps store a 32-bit offset and element count;
- variable area: raw strings/bytes, nested struct encodings,
  packed repeated scalars, element tables, and map entries with
  sorted keys; unknown-fields bytes form the tail.

**DCS1 upgrade note for v0.60.0.** Older implementations could
reserve only four bytes for the offset and count of a repeated
fixed32, sfixed32 or float, letting the next field overwrite the
count. Each such element still occupies four bytes in the variable
area. Regenerate and upgrade both endpoints together for schemas
with these fields, or use standard protobuf during migration.
Damaged counts cannot reliably be recovered from old messages.

### Checked DCS1 adapters

Each initiating adapter sets request metadata `dc-codec` to
`struct-v1/<id>`. The ID consists of 64 lowercase hexadecimal digits
from SHA-256 over the canonical method layout. It includes the RPC
path and shape, both message types, reachable fields, presence and
oneof rules, defaults and enum definitions. See the
[canonical encoding](rust/src/dcs1.rs) and
[independent Echo implementation](oracle/go-interop/dcs1-oracle/main.go).
The embedded per-message name fingerprint still occupies its original
slot. It cannot detect layout changes on its own.

Before interpreting DATA the receiver checks the marker against its
own schema. A mismatched method ID fails with `FAILED_PRECONDITION`.
An unsupported marker fails with `UNIMPLEMENTED`. A request without
a marker uses protobuf. The reply uses the request encoding. Endpoints
must never infer an encoding from the first four bytes of DATA or retry
a call in a different encoding. The marker is reserved for the adapter
and is removed before dispatch. It conveys no authorization.

A checked conversion retains explicitly encoded defaults and requires
all proto2 required fields. Callers must supply at most one value for
a singular field and at most one arm per oneof. See the
[encoding guide](DCS1.md) for migration, limits and the separate HTTP
profiles. The transport, stream IDs, non-DATA frames and statuses keep
their original framing.

### Legacy typed helpers

Presence uses proto3-style defaults. A singular field is
present iff its value is non-default (nonzero / non-empty).
Proto2 messages transcode with the same rule — an explicitly
set proto2 field whose value equals its default (e.g. an
optional bool set to `false` against a `true` default) has no
struct presence and is dropped by a protobuf -> struct ->
protobuf round trip; decode targets must therefore be
zero-value messages, not defaults-applied ones (applying
defaults at decode would manufacture presence). Extension
fields are not model fields: their protobuf bytes ride the
unknown-fields tail verbatim. Proto2 `group` fields are not
supported by any plugin (generation rejects TYPE_GROUP). The
corpus locks these semantics with a second proto2 shape
(`conformance/struct/msgs2.proto`, `golden2.hex`).

For the legacy protocol, both channel
and server opt in with `SetStructCodec` / `setStructCodec` /
`set_struct_codec` (Go, JS-style, and Rust/Dart spellings per
language): the client sends HEADERS `dc-codec: struct-v1`, the
server decodes and answers in kind only when it is also enabled;
an explicit marker against a protobuf-only server (or any other
`dc-codec` value) fails `UNIMPLEMENTED`. Messages generated
without `struct_codec=true` have no struct codec and fail
`INTERNAL` if one is negotiated for them. For examples see
`go/struct_codec_test.go`,
`rust/tests/struct_codec.rs`, `rust/tests/structdc_corpus.rs`,
`rust/tests/structdc_negotiation.rs`, and a `TestStructCodec`
negotiation test in every other tier-1 language's suite (Java,
Kotlin, Scala, C#, Dart, Swift, C, C++, Zig).

## Host/plugin deployments (issue #2)

A long-lived host can serve one public endpoint while
out-of-process plugins provide services behind it, in any
language with a generated runtime:

- **IPC transports.** Stdio and Unix domain socket
  `DcTransport`s (Rust `StreamDc`/`stdio_dc`/`uds_dc`, JS
  `grpc-dc/stdio`, Go `NewStdioTransport`/`DialUds`) frame
  messages as a 4-byte big-endian length prefix plus the
  frame, so a plugin process speaks grpc-dc to the host
  without a WebRTC stack. The Rust and Go RPC endpoints and the C and Lua stdio examples can discard
  an oversized DATA frame in bounded chunks and reset only that RPC.
  Recovery requires matching IPC and DATA lengths, a complete body
  and at most 64 MiB including the header. A lost boundary closes
  the reader. Raw IPC readers still get an immediate limit error
  before any body allocation.
- **Runtime registration.** Services register and unregister
  after serve (`Server::serve_handle` + endpoint registry in
  Rust, `addService`/`removeService` in JS, mutex-guarded
  `RegisterService`/`UnregisterService` in Go); later calls
  observe the change immediately, and unregistered paths
  fail UNIMPLEMENTED.
- **Interceptors.** One pre-dispatch chain per stack runs in
  install order after rendezvous auth, which is the built-in
  first interceptor; a rejection ends the call and the
  handler never runs. JS interceptors may return claims
  (exposed as `ctx.claims`), Go interceptors may replace the
  call context, Rust interceptors see path + metadata.
- **Discovery.** The well-known `grpcdc.registry.v1.Registry`
  service (proto/registry.proto, descriptor set embedded in
  each runtime) answers ListServices from live registrations
  plus a descriptor store, and GetDescriptor returns the
  FileDescriptorSet bytes a dynamic client needs to call a
  discovered service without codegen.
- **DC-to-DC routing.** `route_prefix` (Rust) installs a
  fallback handler forwarding calls under a path prefix to a
  plugin endpoint frame-by-frame (headers/metadata
  preserved, terminal status propagated). The host's
  interceptors and auth apply to routed calls exactly as to
  local ones.

Reference deployment: examples/plugin-host (Rust host, Node
plugin, discovery + routed Echo). Plugin lifecycle (spawn,
health, restart) remains the host application's job.

### Declaring anonymous methods

Import `grpc_dc_auth.proto` and set `option (grpc_dc.anonymous) = true;`
inside a method declaration. This controls tracing and metadata only.
Authentication and proof checks are separate. The generator rejects an
anonymous method on a service requiring identity. Membership protection
implies anonymous handling and cannot opt out. The JavaScript, Go and Rust
targets implement this option. Other targets report a generation error.

The generated services and clients register exact paths in their runtime
for the life of the process. A standalone bridge using a custom schema
must also register those paths when it starts. Use
`registerAnonymousMethod(path)` in JavaScript, `RegisterAnonymousMethod(path)`
in Go or `status::register_anonymous_method(path)` in Rust. The bundled
trust service paths are compiled from protobuf descriptors for bridges
that run independently. Distinct services must use distinct method paths.
