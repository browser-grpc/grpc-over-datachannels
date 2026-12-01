# Manual vs generated code — audit

What is hand-written in this repository, and why. Everything
else is generated from the Racket templates (`racket/*.rkt`)
and must never be edited in its generated form (the
`check-generated` gate enforces byte-stability).

## Generated (do not hand-edit)

- Every per-language runtime tree: `js/src`, `go` (grpcdc),
  `python/grpcdc`, `ruby/grpcdc`, `php/grpcdc`,
  `dart/grpcdc`, `java/grpcdc`, `kotlin/grpcdc`,
  `scala/grpcdc`, `csharp/grpcdc`, `lua/grpcdc`,
  `zig/grpcdc`, `swift/grpcdc`, `cpp/grpcdc`,
  `c/grpcdc`, and the Rust crate's `rust/src`.
- Generated service stubs and messages for every example
  and service (echo, eventbus, kafka, kafka-streams,
  OTLP) in all languages.
- Generated test suites: BDD scenarios/schemas
  (bdd-gen), oracle scenarios (oracle-gen), interop cases
  (interop-gen), Connect parity (connect-gen), Connect
  server reversed differentials (integration-gen), kafka
  streams scenarios, corpus manifest, per-language
  TESTS.md/TRACING.md inventories, generated-repo
  Dockerfiles and packages (releasegen).

## Hand-written on purpose

- **The generators themselves** (`racket/`): they are the
  source of truth the generated code comes from.
- **Shared Rust components** (`crates/dc-connect`,
  `dc-connect-ffi`, `dc-connect-wasm`, `kafka-native`,
  `kafka-service`, `dc-*-ffi`, `dc-*-wasm`, `webrtc/rust`):
  the one implementation each domain has; every language
  binds to it. Hand-written Rust here is the architecture,
  not a gap.
- **App binaries** (`apps/connect-gateway`,
  `apps/kafka-proxy`, `proxy/`): deployables, not
  per-language code.
- **External oracles** (`oracle/`: buf connect-go /
  connect-es Eliza servers, google grpc interop drivers):
  reference stacks from other projects. Generating them
  from our spec would make the differential circular.
- **Differential anchors**: `js/test/connectserver.test.js`
  and `go/connect/connectserver_test.go` drive the
  *official* connect-es/connect-go clients against our
  generated servers. They stay hand-written for the same
  anti-circularity reason.
- **Per-language test runners and e2e glue** (each
  language's `test_echo`-style suites, runner mains,
  webrtc/sidecar/process harnesses): these assert
  language-specific behavior beyond the shared scenario
  specs (stream-break, metadata, counting producers,
  stdio transports, TURN/rendezvous setup). The shared
  observables are covered by the generated suites; the
  runners stay manual where their content is genuinely
  per-language. New shared observables belong in a
  generator spec, not in 16 hand edits.
- **Build/CI plumbing**: Makefile, Dockerfile.ci,
  scripts, workflow YAML. Tooling, not product code.
