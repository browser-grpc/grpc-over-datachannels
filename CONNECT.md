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
