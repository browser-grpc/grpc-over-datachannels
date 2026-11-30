# v0.50.0 release post — prepared 2026-11-30 for publication

Status: v0.50.0 is live on GitHub / npm / PyPI / GHCR /
NuGet / Maven Central / GitHub Maven / pub.dev /
crates.io / RubyGems / LuaRocks / JSR, plus the new
repos browser-grpc/dc-connect and
browser-grpc/connect-gateway (CI green) and the new
packages dc-connect* (crates.io) and connect-dc
(npm/PyPI).

Published 2026-11-30 (verified): dev.to
https://dev.to/unicomp21/connect-from-the-browser-without-the-fetch-compromise-grpc-over-datachannels-050-18k
· Blogger https://c100k.blogspot.com/2026/11/connect-from-browser-without-fetch.html
· YouTube long https://youtu.be/pG-AuKQhKSs (118s, custom
thumbnail, Public) · YouTube Short
https://youtube.com/shorts/7maTQ54GMBE (related-video
linked to the long video, Public)

Links:
- Release: https://github.com/browser-grpc/grpc-over-datachannels/releases/tag/v0.50.0
- CONNECT.md: https://github.com/browser-grpc/grpc-over-datachannels/blob/main/CONNECT.md
- dc-connect repo: https://github.com/browser-grpc/dc-connect
- connect-gateway repo: https://github.com/browser-grpc/connect-gateway
- npm: https://www.npmjs.com/package/connect-dc
- crates.io: https://crates.io/crates/dc-connect

---

## dev.to article (primary, long form)

Title: **Connect from the browser, without the fetch compromise — grpc-over-datachannels 0.50**

Tags: connect, webrtc, rust, grpc

Body:

Connect's browser story has a hard edge: fetch can't stream request bodies portably, so client and bidirectional streaming from the browser stay stuck (connect-es#669 is the long-running thread). 0.50 of grpc-over-datachannels ships the answer we built for it: the Connect protocol carried over a WebRTC DataChannel, with Buf's own implementations as the compatibility bar.

**The shape.** One Rust implementation, `dc-connect`, owns the Connect envelope codec, stream multiplexing, and status mapping. On top of it:

- `connect-gateway` — a Rust gateway that terminates Connect-over-DataChannel and forwards to an *untouched* Connect HTTP backend. Your connect-go/connect-es handlers don't change; unary rides HTTP/2 (h2c) unframed, streaming rides it enveloped, client metadata is forwarded, and response headers/trailers are surfaced back to the client.
- Generated transports and shims — a Connect-ES transport for browsers (`grpc-dc/connectmux`), an in-process bridge that feeds Connect-style handlers with no HTTP at all (browser-to-browser included), and mux shims generated from Racket templates for all sixteen languages, every one tested against the Rust core.
- `dc-connect` itself, if you want the protocol in-process (Rust crate, C ABI, Wasm).

**The compatibility bar.** We didn't grade our own homework. The test that matters is a differential harness: the *same* connect-es client code runs twice against the *same* Eliza backend — once over the official HTTP/2 transport, once over the data-channel gateway — and must produce identical messages, errors, headers, trailers, and forwarded metadata. It runs against both Buf backends (connect-go and connect-es servers), and the generated per-language parity suite (reset mid-stream, error details, >64 KiB frames, concurrent streams, close-without-end) is generated from one Racket scenario spec into sixteen test trees.

**Naming, de-confused.** There are three artifacts and CONNECT.md opens with which one you need: protocol in-process → `dc-connect`; Connect client over a data channel → `connect-dc`; existing Connect server + browser/peer clients → `connect-gateway` in front of it. Separate repos (`browser-grpc/dc-connect`, `browser-grpc/connect-gateway`), separate packages (`dc-connect` crates, `connect-dc` on npm/PyPI), boundary gates in the generator so they can't re-merge by accident.

If you've been waiting on browser bidi for Connect: it's here, it's boring on purpose, and the handlers you already wrote are the ones that serve it.

---

## Blogger version (c100k.blogspot.com)

Title: Connect from the browser without the fetch compromise — grpc-over-datachannels 0.50

Body (HTML, first paragraphs + links):

<p>Connect's browser story has a hard edge: fetch can't stream request bodies portably, so client and bidirectional streaming from the browser stay stuck. grpc-over-datachannels 0.50 ships the answer: the Connect protocol carried over a WebRTC DataChannel, with Buf's own implementations as the compatibility bar.</p>
<p>One Rust implementation, <code>dc-connect</code>, owns the Connect envelope codec, stream multiplexing, and status mapping. On top of it: <strong>connect-gateway</strong>, a Rust gateway that terminates Connect-over-DataChannel and forwards to an untouched Connect HTTP backend (your connect-go/connect-es handlers don't change); generated Connect-ES transports and mux shims for all sixteen languages; and an in-process bridge that feeds Connect-style handlers with no HTTP at all, browser-to-browser included.</p>
<p>The compatibility test is a differential harness: the same connect-es client runs over official HTTP/2 and over the data-channel gateway against connect-go and connect-es Eliza backends, asserting identical messages, errors, headers, trailers, and forwarded metadata. Which package do you need? Protocol in-process → <code>dc-connect</code>; Connect client over a data channel → <code>connect-dc</code>; existing Connect server + browser clients → <code>connect-gateway</code>. Full guide in CONNECT.md.</p>
<p>Links: <a href="https://github.com/browser-grpc/grpc-over-datachannels/releases/tag/v0.50.0">v0.50.0 release</a> · <a href="https://github.com/browser-grpc/grpc-over-datachannels/blob/main/CONNECT.md">CONNECT.md</a> · <a href="https://github.com/browser-grpc/dc-connect">dc-connect repo</a> · <a href="https://github.com/browser-grpc/connect-gateway">connect-gateway repo</a> · <a href="https://www.npmjs.com/package/connect-dc">connect-dc on npm</a> · <a href="https://crates.io/crates/dc-connect">dc-connect on crates.io</a></p>
