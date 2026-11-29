# Connect-ES over DataChannel — spike report

Date: 2026-11-28. Question (from connectrpc/connect-es#669
follow-up): is a WebRTC version of connect-bidi-web
possible, and do we already address it? This spike built
the client half and measured the rest. Bounded scope:
JS only, no Connect-handler implementation, no publishing.

## What was built

- `js/src/connectdc.js` (emitted from
  `racket/runtime-js.rkt`, package export `grpc-dc/connect`):
  `createConnectDcTransport(channel, codec)` implementing
  the @connectrpc/connect `Transport` interface — unary,
  server-streaming, client-streaming, bidi — over the
  existing grpc-dc `Channel`. The far end is a generated
  grpc-dc server from the same `.proto`. This is Connect
  *clients* onto the grpc-dc stack, not a Connect-protocol
  endpoint.
- `js/test/connectdc.test.js`: a real `createClient`
  (@connectrpc/connect 2.3.0, @bufbuild/protobuf 2.17.0,
  devDependencies only) whose service descriptor is built
  at runtime from `fixtures/echo_descriptor_set.bin` — the
  same echo.proto the generated server serves. Two
  independent stacks, one wire. Dev-only deps; the shipped
  runtime stays dependency-free (the transport takes
  caller-supplied `serialize`/`deserialize` codecs).

## Results (all 6 tests pass)

- Unary roundtrip; request headers reach the handler as
  call metadata (`x-echo` visible server-side).
- Error mapping: server `INVALID_ARGUMENT` surfaces to
  the Connect client as code 3 with the raw message —
  no translation table needed, because Connect codes are
  numerically the gRPC codes (verified in @connectrpc/
  connect's `Code` enum vs our `StatusCode`).
- Server-streaming (3 messages), client-streaming
  (joined result), and *conversational* bidi: push-queue
  input, reply-driven follow-up sends, clean half-close.
  The conversational shape is the one connect-es#1193
  asks about; it works.

Two implementation facts worth recording:

1. The queued HEADERS frame is only processed when the
   responses generator is pulled, and Connect copies
   response headers the moment `stream()` returns. The
   transport therefore pre-pulls one item (buffering it)
   before returning; trailers are a live `Headers` object
   mutated in place when the server sends them (Connect
   copies trailers after iteration completes).
2. Message conversion is the only per-call overhead the
   layer adds: serialize on send, deserialize on receive,
   both caller codecs around standard protobuf bytes.

## What this does NOT do

- Speak Connect wire protocol: no envelope framing
  (flag + u32 length + end-stream JSON), no Connect
  content-encoding negotiation, no compression.
- Feed Connect handlers (connect-es/connect-go routers).
  A Connect service implementation cannot be plugged in;
  the server side is our generated server.
- Run anywhere but JS, and only against our servers.

## Go / no-go for Version 2 (connect-bidi-web over WebRTC)

**Go, with the gateway shape. No-go for per-language
handler bridges.**

Rationale: the valuable half of V2 is "Connect handlers
untouched, browser peer-connected." The per-language
bridge version requires re-implementing envelope +
stream-ID mux + status mapping inside each Connect
handler ecosystem (connect-es, connect-go, …) — foreign
dependencies in every generated runtime, against the
project's dependency-free rule, multiplied per language.

The shared-component version follows the kafka pattern
exactly:

- **One Rust core** (`dc-connect`, sans-IO like the
  WebRTC cores): Connect envelope codec, stream-ID
  multiplexer, Connect↔gRPC status/metadata mapping,
  end-stream JSON. Unit-tested in Rust once.
- **Service level (primary):** a Rust-hosted gateway —
  the kafka-proxy shape — terminating Connect-over-
  data-channel from browsers and forwarding to an
  untouched Connect HTTP backend (or hosting handlers
  via connect-go's HTTP stack behind it). Every language
  with a Connect client benefits; no handler changes.
- **Library level (later, if wanted):** the same core
  via C ABI / Wasm (`libdc_connect`, `dc-connect-wasm`)
  with generated thin shims per language — the
  kafka-native wrapper pattern, generated from Racket
  with a roundtrip test per language.
- **JS shim stays generated:** the Connect-ES
  `Transport` interface (protobuf-es, `Headers`,
  `AbortSignal`) is intrinsically JS; this spike's
  transport is its first draft, re-pointed at the Rust
  core's envelope mode when the gateway exists.

Estimated V2 effort: Rust core + gateway 1–2 weeks;
JS transport re-point days; per-language shims a
template each after that.

## Program progress (2026-11-28, post-spike)

The go decision was taken and the shared-component
program is underway:

- **Step 1 — Rust core** (`crates/dc-connect`): envelope
  codec + EndStreamResponse JSON, stream-ID mux,
  Connect<->gRPC status mapping. 13 unit tests. The
  gateway e2e immediately caught a real semantics bug
  (client end-stream is a half-close, not termination);
  fixed in the core with a regression test.
- **Step 2 — Gateway** (`apps/connect-gateway`): mux
  over TCP/DataChannel in, Connect HTTP out — unary
  unframed over HTTP/1.1, streaming over h2c (Connect
  bidi cannot run over HTTP/1.1). 3/3 e2e against the
  connect-go Eliza oracle (`oracle/connect-eliza`),
  including backend error mapping.
- **Step 3 — JS envelope mode + bridge**
  (`js/src/connectmux.js` from the Racket template):
  differential harness green — the same connect-es
  client over official HTTP/2 vs mux/gateway produces
  identical Say/SayMany/Chat results and errors (4/4) —
  plus an in-process bridge feeding Connect-style
  handlers with no HTTP (3/3), the browser-to-browser
  shape.
- **Step 4 — shims (complete)**: C ABI
  (`crates/dc-connect-ffi`), a wasm32 build of the core
  (`crates/dc-connect-wasm`, parity asserted from JS),
  and generated shims for every remaining language —
  Go (cgo), Python (ctypes), Ruby (Fiddle), C (direct
  ABI), Swift (direct C ABI), Java (JNI), PHP (FFI),
  Zig (@cImport), Dart (dart:ffi), C# (P/Invoke),
  Kotlin + Scala (shared JVM JNI), Lua (C bridge) —
  each running the same mux conversation parity test
  against the Rust core, green locally or in the CI
  image. All sixteen languages now have a Connect mux
  shim over the one Rust implementation.

Conformance-suite assessment: `connectrpc/conformance`
exercises full client/server implementations over HTTP
against its own test service; our transport, gateway,
and bridge are not drop-in conformance implementations
(the runner needs an HTTP-speaking implementation under
test). The differential harness above is therefore the
operative compatibility oracle for the transport layer;
the conformance suite becomes applicable if/when the
Rust core grows an HTTP-facing Connect server mode, and
the envelope codec was written against the reference
implementation's framing (flag/length, end-stream JSON)
rather than invented.

## Verdict for the #669 thread

What we can already say truthfully: full bidi from the
browser over a data channel exists today with generated
clients/servers (grpc-dc), and — now proven — Connect-ES
clients can drive it without leaving the Connect client
API. What we should not claim: Connect-protocol or
Connect-handler compatibility. That is V2, above.
