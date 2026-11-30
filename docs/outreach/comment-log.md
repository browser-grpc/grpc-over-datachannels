# Outreach comment log

2026-10-26: refreshed awesome-grpc PR #273 body for v0.32.15
(body-only edit, no ping). Status: v0.32.15 published — see
CHANGELOG.md and the GitHub release.

Threads where a grpc-over-datachannels comment has been posted
or drafted. Check this before drafting/posting anywhere new —
never comment twice on the same thread.

Candidate threads not yet engaged live in
[docs/issue-prospects.md](../issue-prospects.md); this log is the
authoritative record once a comment is drafted or posted. When a
prospect is engaged, move it here and mark it `engaged` there.

Posted:

- 2026-10-26 grpc/grpc-web discussion #1416 "has Bidirectional
  streaming been implemented for grpc-web?"
  https://github.com/grpc/grpc-web/discussions/1416#discussioncomment-19205800
  (answer: no as of 2026 + why; alternative: this project)

- 2026-11-25 rbkrabbe/ginnungagap issue #53 "console: Watch
  streams disabled — gRPC-web does not support bidirectional
  streaming"
  https://github.com/rbkrabbe/ginnungagap/issues/53#issuecomment-7188663052
  (Option C pitch: swap transport, keep proto/Watch; disclosed
  maintainership and SSE trade-off)
- 2026-11-25 spring-projects/spring-grpc issue #427 "Support
  for grpc-web"
  https://github.com/spring-projects/spring-grpc/issues/427#issuecomment-7188663583
  ("not grpc-web, possibly out of scope" framing; Java
  data-channel alternative for browser access)

- 2026-11-27 (posted 2026-11-27) grpc/grpc-web issue #1104
  "Multiple server-side streaming calls hangs the browser"
  https://github.com/grpc/grpc-web/issues/1104#issuecomment-7228790788
  Text: "This is the browser's per-host connection limit
  biting grpc-web: each server-streaming call holds an
  HTTP/1.1 connection (or an HTTP/2 stream through the
  proxy), and with 8–10 pending streams everything else
  queues behind them — the UI freeze is head-of-line
  blocking, not anything your server does. Short of
  reducing concurrent streams, the workarounds are a
  proxy-side HTTP/2 setup or a different browser
  transport. Disclosure: I maintain grpc-over-datachannels,
  which sidesteps this class of problem by running gRPC
  over a WebRTC data channel instead of HTTP — one
  peer connection, SCTP-multiplexed streams, no per-host
  connection cap and no grpc-web proxy. If that's too big
  a hammer for this issue, the HTTP/2-through-Envoy route
  is the smaller step; happy to be told this is out of
  scope here. https://browser-grpc.github.io/grpc-over-datachannels/"

- 2026-11-27 (posted 2026-11-27) connectrpc/connect-es issue #669
  "Support Client Streaming for fetch API"
  https://github.com/connectrpc/connect-es/issues/669#issuecomment-7228791138
  Text: "Worth noting for anyone hitting this today: the
  fetch-API limitation is a browser-transport problem,
  not a Connect protocol problem — fetch request bodies
  still can't stream portably, which is why client
  streaming on the web stays stuck. The workaround that
  exists today is a non-HTTP transport: grpc-over-
  datachannels (I maintain it) carries full bidirectional
  streaming from the browser over a WebRTC data channel,
  with generated JS/TS clients from the same .proto, so
  client-streaming works without waiting on fetch. It's
  a different wire transport than Connect's, so it won't
  help if you need Connect protocol compliance
  specifically — flagging it only as an option for the
  underlying 'client streaming in the browser' need.
  https://github.com/browser-grpc/grpc-over-datachannels"

- 2026-11-27 (posted 2026-11-27) improbable-eng/grpc-web
  issue #996 "Server - Client Bidirectional streaming"
  https://github.com/improbable-eng/grpc-web/issues/996#issuecomment-7229009195
  Text: "The blocker here is the browser transport, not
  gRPC: grpc-web cannot carry client/bidi streams over
  fetch/XHR, and grpcwebproxy's WebSocket path is the
  usual workaround. Disclosure: I maintain
  grpc-over-datachannels, which takes the other route —
  a generated JS/TS browser client carries full
  bidirectional streaming over one WebRTC data channel,
  and the server side is a generated grpc-dc server from
  the same .proto (Python included), so your service
  implementation moves over rather than sitting behind a
  translating proxy. Trade-off, plainly: peers connect
  over WebRTC (a small signaling/rendezvous step, STUN/
  TURN as needed), so it is not a drop-in front for an
  HTTP/2-only server — you'd run the generated endpoint
  instead of the proxy. If you want to see the shape,
  the echo example runs the same bidi method from the
  browser and from native clients:
  https://github.com/browser-grpc/grpc-over-datachannels"

- 2026-11-27 (posted 2026-11-27) grpc/grpc-web issue #1563
  "truncated response frame ends a streaming call silently"
  https://github.com/grpc/grpc-web/issues/1563#issuecomment-7229009462
  Text: "A data point from a neighboring runtime that may
  help pin the intended semantics: on the unary path this
  same runtime already treats a truncated body as an
  error ('Incomplete response', code 2), so mirroring that
  on the streaming path would preserve the distinction
  callers need — empty-but-valid ends cleanly, cut
  mid-frame errors. For comparison (disclosure: I maintain
  grpc-over-datachannels, a different transport entirely):
  messages ride framed over a data channel, and a close
  mid-call surfaces as UNAVAILABLE ('data channel
  closed') rather than a silent end, while a truncated
  protobuf body fails decode as INVALID_ARGUMENT. Silent
  `end` for truncation loses information no caller can
  recover; hope the asymmetry gets fixed on the streaming
  parser too."

- 2026-11-28 reply to @StevenACoffman on
  connectrpc/connect-es issue #669 (posted 2026-11-28;
  his comment:
  https://github.com/connectrpc/connect-es/issues/669#issuecomment-7245538857,
  asking whether a WebRTC version of
  sudorandom/connect-bidi-web would be possible)
  https://github.com/connectrpc/connect-es/issues/669#issuecomment-7246242359
  Text: "Yes, in principle — a data channel is a message
  transport, so the Connect envelope framing that
  connect-bidi-web carries over its WebSocket transport
  could ride over an RTCDataChannel instead, with a
  stream-ID prefix for multiplexing just like their
  WebSocket variant. Two honest caveats: (1) what I ship
  today is gRPC, not Connect-protocol — the envelope
  wrapping/metadata/status mapping would need its own
  client transport and Go/Node bridge (that project is
  where I'd expect it to land, not in my repo); (2)
  WebSocket trades WebRTC's peer-to-peer reach for
  traversing whatever infrastructure already carries
  HTTP, which for client–server Connect is often the
  deciding factor — the WebRTC version earns its keep
  when you want the browser peer-connected (NAT
  traversal, no always-on relay, DTLS end to end) rather
  than connected to a public endpoint. If someone builds
  it, the wire piece is the easy half; signaling and
  connection lifecycle are the real work."

- 2026-11-29 follow-up on connectrpc/connect-es issue #669
  (posted 2026-11-29; v0.50.0 shipped the thing: WebRTC
  version of connect-bidi-web, differential-tested)
  https://github.com/connectrpc/connect-es/issues/669#issuecomment-7267077163
  Text:
  "Following up with a shipped version of this: as of
  v0.50.0, grpc-over-datachannels includes a Connect
  envelope transport over WebRTC DataChannels
  (dc-connect mux framing — u32 stream id + Connect
  envelope per message, headers/end-stream JSON), a Rust
  gateway that terminates it and forwards to an
  untouched Connect HTTP backend (your handlers don't
  change), and an in-process bridge that feeds
  Connect-style handlers with no HTTP at all
  (browser-to-browser included). The compatibility bar
  we held it to was Buf's own implementations: the same
  connect-es client runs over official HTTP/2 and over
  the data-channel gateway against connect-go and
  connect-es Eliza backends, asserting identical
  messages, errors, headers, trailers, and forwarded
  metadata. The core is one Rust implementation with
  generated shims in 16 languages. Repos:
  github.com/browser-grpc/dc-connect (core),
  github.com/browser-grpc/connect-gateway (gateway),
  CONNECT.md in the main repo has the 'which package do
  I need?' guide. Happy to be told what would make this
  more useful to connect-bidi-web specifically."

- 2026-11-30 batch 4 tier 2 (posted 2026-11-30, all three
  the same day on the user's explicit exception to the
  spacing plan below — several-days gap after the #669
  follow-up and one-post-per-repo-per-day both waived):
  grpc/grpc-web discussion #1513 "Streaming support over
  HTTP3/QUIC"
  https://github.com/grpc/grpc-web/discussions/1513#discussioncomment-20025631
  grpc/grpc-web discussion #1409 "Server-side streaming
  support clarification"
  https://github.com/grpc/grpc-web/discussions/1409#discussioncomment-20025643
  connectrpc/connect-es discussion #1594 "GRPC over
  HTTP3 via Connect"
  https://github.com/connectrpc/connect-es/discussions/1594#discussioncomment-20025648
  (texts as drafted below)

Drafted batch 4 (discussions sweep 2026-11-27; posting
recommendation at the end; tier 2 posted 2026-11-30 — see
Posted above):

- #1520 "What is the best way to handle errors in gRPC-Web?"
  (posted 2026-11-27)
  https://github.com/grpc/grpc-web/discussions/1520#discussioncomment-19962913
  Text: "Option 1 (native status) is the best practice, and
  it's what the ecosystem tooling assumes. Concretely:
  keep the .proto clean; return a canonical code
  (INVALID_ARGUMENT, UNAUTHENTICATED, NOT_FOUND,
  UNAVAILABLE, ...) plus a human message, and attach
  structured detail as google.rpc.Status packed into the
  grpc-status-details-bin trailer when you need field-level
  errors — clients read code/message/metadata off the err
  object. The envelope (Option 2) causes real problems:
  with streaming it blurs the one distinction callers rely
  on — a mid-stream failure versus another data message —
  because an error becomes indistinguishable payload, and
  often forces buffering until the envelope closes;
  interceptors, retry logic, and codegen all key off
  status codes, so you end up re-implementing trailers
  inside your messages, per method, forever. For the UI
  mapping: INVALID_ARGUMENT (+ field violations from the
  details) → inline form errors; UNAUTHENTICATED → login
  redirect; PERMISSION_DENIED/NOT_FOUND → page-level
  notice; UNAVAILABLE/DEADLINE_EXCEEDED → retryable toast
  with backoff; INTERNAL/UNKNOWN → generic message + a
  correlation id from server metadata for support. That
  gives you clean protos and a mapping table the frontend
  owns."

- #1513 "Streaming support over HTTP3/QUIC"
  https://github.com/grpc/grpc-web/discussions/1513
  (posted 2026-11-30:
  https://github.com/grpc/grpc-web/discussions/1513#discussioncomment-20025631)
  Draft: "Adding to the maintainer's answer (transport-
  agnostic via Envoy): at a 30ms RTT, HTTP/3 mainly buys
  you loss behavior, not base latency — QUIC removes TCP
  head-of-line blocking, so a dropped packet stalls one
  stream instead of all of them, which matters for many
  concurrent streams on lossy links and barely matters on
  clean ones. Your floor is still RTT × round trips plus
  proxy hop. If you measure, measure stream latency under
  packet loss, not idle RTT: that's where H3 shows up.
  Disclosure, one line: I maintain grpc-over-datachannels,
  which takes the no-proxy route (gRPC over a WebRTC data
  channel, SCTP streams) for the same reason — independent
  streams, no HTTP layer at all. But if Envoy is already
  in your path, enabling H3 to it is the smaller step."

- #1409 "Server-side streaming support clarification"
  https://github.com/grpc/grpc-web/discussions/1409
  (posted 2026-11-30:
  https://github.com/grpc/grpc-web/discussions/1409#discussioncomment-20025643)
  Draft: "The limitation you hit in the docs is a
  client-side parsing constraint, not a protocol one.
  grpcwebtext (base64) exists because an XHR client can
  read responseText incrementally as it grows and split
  frames out of a text stream; a binary arraybuffer
  response can't be consumed incrementally in the same
  way, so server streaming in binary mode wasn't offered
  to that client. Nothing on the wire forbids it — which
  matches your finding that a Vert.x backend works in
  both modes: the server can emit either framing, and
  fetch-based clients (ReadableStream) can consume binary
  frames incrementally too. So 'only supported in text
  mode' is really 'only supported for the XHR client in
  text mode'. For your implementation: emitting both
  modes is correct; just document which client/transport
  combinations can consume binary streams."

- #1292 "Maintaining/Re-establishing a ClientReadableStream"
  (posted 2026-11-28)
  https://github.com/grpc/grpc-web/discussions/1292#discussioncomment-19980473
  Text: "There is no resumable-stream primitive in gRPC
  itself (any transport), so resume has to be an
  application-level pattern — we've had to build exactly
  this, and the shape that works is: (1) the server stamps
  every streamed message with a monotonic sequence number;
  (2) the client tracks the last sequence it processed
  and, on reconnect, sends it back in the subscribe
  request or metadata; (3) the server replays from a
  bounded ring buffer starting at sequence+1, or tells
  the client to resync from scratch if it fell off the
  buffer. On the detection side, listen for the status,
  not the error string: code != OK on stream end is the
  reliable trigger; the 'Http response at 400 or 500'
  text is an XHR artifact and changes across versions.
  Reconnect with jittered backoff and treat the
  re-subscribe as idempotent. In our event-bus proto every
  Event carries a broker-assigned seq for exactly this
  bookkeeping (delivery is at-most-once, so the seq is
  also how a client detects a gap). Without server-side
  sequence+replay, a reconnect can only restart the
  stream, not resume it."

- #1193 "BiDi: Support Send/Receive for conversational APIs"
  (posted 2026-11-27)
  https://github.com/connectrpc/connect-es/discussions/1193#discussioncomment-19962919
  Text: "The pattern that makes conversational bidi
  ergonomic in async-iterable APIs is a push-queue behind
  the request iterable, with sending and receiving as two
  independent tasks: ```ts
  const reqQueue = asyncQueue(); // push() + iterable
  const responses = client.converse(reqQueue.iterable, { signal });
  reqQueue.push(new Msg({ text: 'hi' }));
  for await (const res of responses) {
    if (needsReply(res)) reqQueue.push(replyTo(res));
    if (done(res)) { reqQueue.close(); break; }
  }
  ```
  Two pitfalls from doing this in production: never await
  a specific response before pumping requests (the peer
  may be waiting on your next message — that's the classic
  bidi deadlock), and tie the queue's lifetime to the same
  AbortSignal as the call so half-open conversations don't
  leak. The AsyncIterable helper the maintainers showed
  composes fine with this; the missing piece is just the
  queue as a first-class citizen rather than a generator
  you have to drive by hand."

- #1594 "GRPC over HTTP3 via Connect"
  https://github.com/connectrpc/connect-es/discussions/1594
  (posted 2026-11-30:
  https://github.com/connectrpc/connect-es/discussions/1594#discussioncomment-20025648)
  Draft: "Short answer: not today, and the blocker is the
  browser platform rather than Connect. Connect-ES runs on
  fetch, and browsers expose no HTTP/3 API to page code —
  HTTP/3 happens under fetch when the server/Alt-Svc
  negotiate it, but you can't select it, and it doesn't
  change the streaming limits (notably request bodies).
  On the server side, Node's HTTP stack has no stable
  HTTP/3 either. The browser technology actually aimed at
  'QUIC from the page' is WebTransport, which is a
  different API than gRPC framing and not something
  Connect speaks yet. Disclosure: I maintain
  grpc-over-datachannels, which sidesteps this by carrying
  gRPC over a WebRTC data channel (SCTP streams, no HTTP)
  from the browser — different wire transport, not a
  Connect mode, but it's the non-HTTP path that exists
  today if HTTP/3 was a means to that end."

- #2787 "Can tonic-web act as a standalone gRPC-Web
  reverse proxy for non-tonic backends?"
  https://github.com/grpc/grpc-rust/discussions/2787
  Draft: "Your Windows/Android constraints are the deciding
  factor, and they rule the usual answers out in an
  instructive way: Envoy and grpcwebproxy are both separate
  processes (sidecar/binary), which is exactly what you
  can't ship. The in-process shape that works is a
  translation layer hosted inside your own binary — as
  verified above, tonic-web's layer can front a generic
  forwarding service that relays opaque frames to the C++
  backend over a normal gRPC channel, so the browser sees
  gRPC-Web and the backend sees plain HTTP/2 gRPC, all in
  one embeddable library. Watch two things in that design:
  trailers/status must be translated both ways (that's
  where naive forwarders break streaming), and you inherit
  gRPC-Web's browser limits (no client/bidi streaming over
  fetch/XHR) no matter how good the proxy is. Disclosure:
  I maintain grpc-over-datachannels (gRPC over WebRTC data
  channels, Rust core); mentioning it only because its
  proxy exists for the same 'one embeddable Rust process,
  no sidecar' reason — but for a C++ HTTP/2 backend that
  must stay untouched, the tonic-web forwarding layer is
  the closer fit."

- #2413 "How to determine WebRTC dataChannel.send is
  delivered?" (posted 2026-11-27)
  https://github.com/pion/webrtc/discussions/2413#discussioncomment-19962916
  Text: "Depends which 'delivered' you need, and the
  distinction saves a lot of machinery: (1) Delivered to
  the peer's SCTP stack: guaranteed by construction on a
  reliable, ordered channel — SCTP retransmits until acked
  or the channel dies, so if the channel is alive, the
  bytes arrived in order. You don't need an app ACK for
  this. (2) Actually consumable by the peer right now:
  watch your own send buffer — bufferedAmount +
  bufferedamountlow tell you when you've outrun the
  network; treat send() as 'queued', not 'sent', and apply
  backpressure there (this is where most home-grown ACK
  systems are really papering over unbounded buffering).
  (3) Processed by the peer application (parsed, handled,
  persisted): only an application-level reply tells you
  this, and it's worth building only for this meaning —
  e.g. an RPC response, which you'd have anyway. If you
  switch the channel to unordered or maxRetransmits/
  maxPacketLifeTime, you give up (1) and then yes, you
  need your own sequencing/ACKs. Default config + a
  response-shaped protocol covers almost every case
  people reach for ACKs for." (No pitch, per rules.)

- #14 "All peer connections getting closed"
  https://github.com/ciphernom/midstate/discussions/14
  Draft: "A checklist from debugging the same symptom
  class (connects, then drops within seconds), in the
  order I'd rule things out: (1) Get the close reason:
  enable debug logs for the transport and identify layers
  — an immediate post-connect close is almost always an
  application-layer close (identify mismatch, protocol
  negotiation failure, or a ban/rate-limit entry), not a
  network drop; network drops take a timeout to notice.
  (2) If it survives ~30s then dies, suspect UDP NAT
  mapping expiry vs your keepalive/ping interval — compare
  the disconnect interval against the ping cadence; a
  suspiciously constant interval is the fingerprint.
  (3) Check version skew between nodes after upgrades —
  handshake succeeds, first protocol message fails, close
  looks identical from outside. (4) If a node bans peers
  on failed handshakes (as in the earlier fix here), a
  single bad interaction can cascade: check whether your
  own address/behavior is landing on others' deny lists.
  The two timestamps in your log (connected and
  disconnected 200ms apart) point at (1)/(3), not NAT.
  What does the debug-level close reason say?" (No pitch.)

- #19301 "Developing with an Envoy Proxy in between"
  https://github.com/vitejs/vite/discussions/19301
  Draft: "For the Vite-through-Envoy dev setup, the piece
  that makes it click is keeping the prefix identical in
  three places: the browser URL, Vite's base, and the
  Envoy route — no rewriting in dev. ```ts
  // vite.config.ts
  export default defineConfig({
    base: '/app-a/',
    server: {
      host: true,
      hmr: { path: '/app-a/', protocol: 'ws' },
    },
  });
  ```
  with an Envoy route that matches prefix /app-a/ and
  routes to the Vite dev cluster without a prefix_rewrite
  (Vite serves under base itself), plus a websocket upgrade
  for the HMR path. The redirect loop you saw is the
  classic symptom of base set but the prefix stripped (or
  vice versa): Vite redirects / → /app-a/ and Envoy sends
  it back. For gRPC-Web routes behind the same Envoy, give
  them their own route (content-type application/grpc-web)
  so the SPA fallback and dev-server routes never see
  them. If HMR still fails, check the ws upgrade reaches
  Vite — that's the second most common break after the
  prefix mismatch."

- #1106 "WebTransport transport"
  https://github.com/connectrpc/connect-es/issues/1106
  Draft: "A comparison from having shipped a non-HTTP
  browser transport (disclosure: I maintain
  grpc-over-datachannels, gRPC over WebRTC data channels):
  WebTransport and WebRTC data channels solve overlapping
  problems with different shapes. WebTransport: client-
  server only, QUIC streams + unreliable datagrams,
  HTTP/3-based, browser support led by Chrome/Edge with
  others still landing; natural fit if your world is
  already HTTP-shaped. Data channels: peer-to-peer capable
  (no server round-trip after signaling), SCTP streams
  with configurable reliability, everywhere WebRTC is —
  but you take on signaling, NAT traversal, and DTLS.
  For Connect-style RPC specifically, the interesting
  question is whether the value is 'QUIC instead of TCP'
  (WebTransport's home turf) or 'no HTTP at all, including
  peer-to-peer' (data channels). Watching this issue
  because the answer decides which transport is worth
  standardizing on." (Flagged: same repo as #669 posted
  this week — space it out if posted.)

- #714 "Browser CPU increases over time when streaming"
  https://github.com/grpc/grpc-web/issues/714
  Draft: "Things that produce this growth curve in
  grpc-web-style streaming, in rough order of likelihood:
  (1) text mode (grpcwebtext) base64 decode cost per frame
  plus string churn — switching to binary framing removes
  an entire per-message encode/decode layer; (2) many small
  messages per second with no coalescing — per-message
  overhead (frame parse, protobuf decode, event dispatch)
  dominates at high rates, so batching on the producer
  (accumulate for a few ms, send fewer larger messages)
  often beats any client tweak; (3) accumulation rather
  than steady cost — if CPU grows with uptime rather than
  with message rate, look for retained listeners, an
  ever-growing receive buffer awaiting a delimiter, or
  closures kept alive per message in the data handler; a
  heap snapshot an hour apart usually names it. If the
  growth tracks message count even after binary mode and
  batching, that's the point where the HTTP framing itself
  is the cost — disclosure: I maintain grpc-over-
  datachannels, which moves browser streaming onto a
  WebRTC data channel (SCTP-framed, no HTTP parsing) for
  exactly that reason — but I'd rule out (1)-(3) first;
  they're cheaper and usually sufficient." (Flagged:
  2020 thread — necropost risk if posted.)

Posting recommendation: #1520, #2413, #1292, #1193 first
(pure help, live questions); #1513, #1594, #1409 second;
#2787, #14, #19301 third (niche, additive to existing
answers); #1106 and #714 only with spacing — #1106 lands
in a repo we commented in this week, #714 is a 2020
thread. Drafting all 12 is cheap; posting all 12 at once
would be a reach.

Considered and rejected (do not revisit):

- grpc/grpc-web issues #24, #13, #95 — closed 2016-2023,
  necroposting.
- grpc/grpc-web discussion #1531 — maintainers' status
  thread; a pitch there reads as hijacking.
- connectrpc/connect-go discussion #254 — question is
  Connect-specific; a different-transport pitch is off-topic
  in a sibling project's repo.
- google/j2cl discussion #231 — wants j2cl examples
  specifically.
