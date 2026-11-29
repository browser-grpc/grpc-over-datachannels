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

## Verdict for the #669 thread

What we can already say truthfully: full bidi from the
browser over a data channel exists today with generated
clients/servers (grpc-dc), and — now proven — Connect-ES
clients can drive it without leaving the Connect client
API. What we should not claim: Connect-protocol or
Connect-handler compatibility. That is V2, above.
