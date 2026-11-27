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

Drafted batch 3 (not posted — awaiting approval):

- 2026-11-27 improbable-eng/grpc-web issue #996 "Server -
  Client Bidirectional streaming" (OP explicitly asks for
  "any other ideas" for browser bidi vs a Python server)
  https://github.com/improbable-eng/grpc-web/issues/996
  Draft: "The blocker here is the browser transport, not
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

- 2026-11-27 grpc/grpc-web issue #1563 "truncated response
  frame ends a streaming call silently" (fresh 2026-11-21,
  0 comments; a behavior question, kept pitch-light)
  https://github.com/grpc/grpc-web/issues/1563
  Draft: "A data point from a neighboring runtime that may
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
