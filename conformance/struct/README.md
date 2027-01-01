# Struct-codec conformance corpus

Two shapes: one wide proto3 shape (`msgs.proto`: nested message, enum,
packed repeated scalars, both maps, oneof, bytes, fixed32/fixed64,
sint) and one proto2 shape (`msgs2.proto`: required/optional presence,
explicit defaults, unpacked repeated, an extension field), each with a
golden byte string (`golden.hex` / `golden2.hex`, produced by the Go
generated codec) that every language's struct codec must reproduce
byte-for-byte, in both directions. The proto2 shape locks the
presence semantics documented in SPEC.md (proto3-style presence;
extension bytes ride the unknown-fields tail). A language joins the
struct-codec rollout only by passing
`scripts/test-struct-corpus.py <lang>` (run by the `Makefile`
`test-struct-corpus` target, part of `make test`).

Use `make test-struct-shared` to compile the same two schemas together
in each supported sharing mode and run the same byte checks. Use
`python3 scripts/test-struct-corpus.py --mode shared java` to test a
companion file, or `--mode runtime java` to link the SDK instead. The
default remains inline. The supported modes come from
[`fixtures/shared-pb.json`](../../fixtures/shared-pb.json), which also
drives the native and browser plugin parity tests.

In the source checkout, `make test-linked-wasm-corpus` runs both schema
variants in all 16 SDKs under Node. The C, C++, Lua, Swift and Zig fixtures
link the Rust wire archive. Rust calls the same core directly. JavaScript
and the other nine runtimes use the Rust Wasm bindings. The check requires
a protobuf scan and write plus DCS1 encoding and decoding for each SDK and
schema. It records those operations in `typed-wasm.json` under
`CONNECT_REPORT_DIR` (default `.local-ci/linked`). The separate
`make test-linked-browser-matrix` exercises live RPCs in browsers.

Run `make test-struct-linked` to exercise the optional Rust wire path in
all 16 SDKs. Each driver reads and writes the same valid and malformed
protobuf fixtures. The Go driver first checks the expected output with
Google's dynamic and generated protobuf implementations. The fixtures
include unknown fields, maximum tags, wrong wire types, mixed packing,
signed limits and truncated lengths.

For direct execution evidence on Linux, install the matching Rust LLVM
tools with `rustup component add llvm-tools-preview` and run
`make test-struct-linked-coverage CONNECT_REPORT_DIR=/tmp/grpc-dc-reports`.
The job instruments both libdc_connect and libgrpc_dc, runs each schema
in a fresh process and writes `protobuf-linked.json`. It requires DCS1 encode
and decode calls in addition to protobuf scans and writes. It checks LLVM counters
for the native ABI or direct Rust functions and counts actual calls to
the JavaScript SDK's Wasm exports. A zero count or a writer that only
initialized its small-value cache fails the test. Counts include rejected
fields and initialization. Use an uninstrumented release build for timing.

The runner also changes `nums` in a temporary copy of the proto3
schema from `repeated int32` to `repeated sfixed32`. Both versions
use the same drivers and the same values. The slot at byte 32 must
hold offset 165 and count 3 even though the new elements are only
four bytes wide. The next field starts at byte 40 in both layouts.

`golden-sfixed32.hex` was derived independently from `golden.hex`.
Replace bytes [165, 189) with three little-endian signed 32-bit
values (1, −2, 300). Subtract 12 from the total size (477 to 465),
the offsets at bytes 40, 48, 64, 72, 80 and 88, and each absolute
offset in the `names` and `inners` element tables. Offsets within
nested messages are relative to those messages and stay unchanged.

The shared C, C++ and Zig drivers also link a separate allocator fixture.
It returns static storage and checks that only the matching release call
receives it. The C++ driver throws while copying, and the Zig driver uses a
failing allocator. These fixtures test ownership independently of the real
Rust codec and the Go goldens.

Run `make test-struct-sanitize` on Linux to check C and C++ with address,
leak and undefined behavior sanitizers. This includes the pure C++ DCS1
transcoder. Run `make test-c-dispatch-sanitize` to exercise generated
request adapters and partial-decode cleanup.

## Admitted languages

`make test-struct-corpus` runs the 16 language drivers, the
shared descriptor-driven Rust implementation (`rust-shared`) and
the six standalone implementations (`cpp-pure`, `dart-pure`,
`kotlin-pure`, `scala-pure`, `swift-pure` and `zig-pure`).
The two source files go through one protoc request to exercise
shared support files as well as the codecs.

## Adding a language

1. Emit the struct codec from the language's Racket template behind
   the `struct_codec=true` proto-plugin option.
2. Add a driver under `drivers/<lang>/` that decodes `golden.hex`,
   re-encodes it, and exits nonzero unless the re-encoded bytes equal
   the golden bytes (self-consistency through the golden input also
   covers decode).
3. Register the driver in `CHECKS` in `scripts/test-struct-corpus.py`
   and run it against all three goldens.

All 16 language drivers decode and re-encode the same protobuf inputs
using the generated `Inner`
and `WireSample` types. The cases include non-minimal varints, incorrect
wire types, the largest legal field number, 32,768 unknown fields, truncated
input, integer overflow, repeated bytes, mixed packed and unpacked values,
oneofs and mismatched map entry types.

The [Google protobuf oracle](../../oracle/go-interop/protobuf-oracle/main.go)
checks the fixtures with dynamicpb for `Inner` and the official protoc-gen-go
output for `WireSample`. The Go driver builds the plugin from the pinned
oracle module. The reference checks import no grpc-dc code.
Run the drivers with each supported packaging mode.

Generated RPCs in C, Swift and Zig propagate decoder failures before
invoking a handler. For direct protobuf reads, use `Name_unmarshal_checked`
in C (returns a boolean), `try message.UnmarshalDcChecked(bytes)` in Swift
and `try message.unmarshalDcChecked(alloc, bytes)` in Zig. Use a per-call
arena in Zig. Older non-throwing convenience methods remain available.
