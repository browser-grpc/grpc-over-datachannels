# Connect over DataChannels

## Which Connect package do I need?

Three names, three different jobs — do not use them interchangeably:

- **I want the Connect protocol implementation inside my own
  process** (Rust core, C ABI, Wasm; no gateway) →
  **dc-connect**, the shared Connect envelope/mux/status
  implementation (crates.io `dc-connect`, `dc-connect-ffi`,
  `dc-connect-wasm`). This is a protocol library, not a
  client for a specific service.
- **I want my application or browser to speak Connect over a
  WebRTC DataChannel** → **connect-dc**, the generated
  per-language Connect transports and mux shims (npm/PyPI/
  crates.io/Maven/NuGet/pub.dev/RubyGems/LuaRocks, depending
  on the ecosystem). These are generated clients/shims over
  the dc-connect wire — browsers use them through a
  connect-gateway; Connect-ES users use the JS transport
  (`grpc-dc/connect`, `grpc-dc/connectmux`) today.
- **I need browsers/peers to reach an existing Connect
  backend** → run **connect-gateway**, the Rust gateway
  that terminates Connect-over-DataChannel (dc-connect mux
  framing) and forwards to an untouched Connect HTTP
  backend (connect-go/connect-es). The backend never learns
  WebRTC exists.

Rule of thumb: protocol in-process → `dc-connect`; Connect
client over a data channel → `connect-dc`; existing Connect
server + browser/peer clients → `connect-gateway` in front
of the server.

```text
browser / peer (connect-dc)      connect-gateway        Connect backend
  Connect envelopes over   ────▶   Rust: mux in,    ────▶   connect-go /
  DataChannel / TCP                Connect HTTP out         connect-es
```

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
- **The official Connect conformance suite's HTTP-server
  mode.** Conformance is covered instead by oracle
  differentials: the official connect-go and connect-es
  implementations act as golden clients and servers
  against the mux, the gateway, and the generated
  servers (including reversed differentials, where
  official clients call generated servers). The suite's
  HTTP-server harness is not run.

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

Background: [docs/connect-spike.md](docs/connect-spike.md).
