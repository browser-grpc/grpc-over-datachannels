# Run concurrent RPCs on one event loop

Use an optional Rust session for a single connection. A Lua coroutine, a
browser worker or a native event loop can handle overlapping calls without
calling a host VM from multiple threads. The session uses the bounded Rust
inbox from the blocking C dispatcher. It never opens sockets or reads a
clock. Existing generated clients and servers keep their original defaults.

Run `make test-session` to build the native and Wasm cores and compare
the [16 executable bindings](steps) with the [shared fixture](../../fixtures/session.json).
For a full server, see the [Lua interop example](../../lua/examples/interop_server_stdio.lua)
and `make test-lua-session`. The core handles frame order, per-call buffering,
cancellation, timer wakeups and call admission. Handlers and transports
stay in the host language.

## Use the low-level API

Here is a client processing a received packet in a browser. The same
wrapper runs in Node with a file URL.

```js
import { loadRpcSession, SessionOp as op } from "../../js/src/rust_backend.js";

const s = await loadRpcSession(new URL("../../browser-test/dc_connect_gen/", import.meta.url), false, 32);
try {
  const {code: id} = s.step(op.Open);
  if (!id) throw new Error("call limit reached");
  const trailer = new TextEncoder().encode('{"code":0}');
  const {bytes} = s.step(op.Frame, id, 3, trailer);
  const received = s.step(op.Push, 0, 0, bytes);
  if (received.bytes.length) throw new Error("peer reset needed");
  const ready = s.step(op.Ready).code;
  const result = s.step(op.Take, ready);
  console.assert(ready === id && result.code === 1);
  s.step(op.Release, id);
} finally {
  s.close();
}
```

Use the generated [C header](../../crates/dc-connect-ffi/include/dc_session.h)
for the full command contract. The native C ABI accepts one owner per
handle. Copy any output before another step. Dispose the handle exactly once.
The high-level wrappers copy results inside the call. Rust applications can
use `grpc_dc::session` with the `connect` feature or `dc_connect::session`
directly. Go uses the `dc_connect` build tag. Swift imports a Clang module
named `DcSessionC` containing `dc_session.h`. JVM bindings share
`java/jni/connect_jni.c`. The [build driver](../../scripts/test-scatter.py)
shows compiler and loader options for each target.

## Use shared frame and metadata codecs

The [typed examples](../control/steps) use each SDK's regular API to
send a binary message, check its stream ID, reject a malformed packet,
parse a deadline and forward trace context. These operations work
independently of session queues. Only the nine-byte header needs to
cross the native or Wasm boundary for frame validation. The host owns
the payload and may copy it to match the SDK's ownership contract.

The writer checks the kind, wire range and 16 MiB DATA limit. The reader
validates both lengths before enforcing the DATA limit. It keeps unknown
kinds so existing dispatchers can handle them. A session or Connect
adapter can apply stricter limits and stream rules on top.

Use matching versions of the SDK and shared library. Browser builds can
bind Rust in the SDK itself or in the JS bridge that owns the channel.
Initialize each worker separately. See [browser setup](#bind-a-browser-sdk)
for the per-language entry points.

For the linked build, provide the headers in
[dc-connect-ffi/include](../../crates/dc-connect-ffi/include) and link
`libdc_connect`. The [stateless functions](../../crates/dc-connect-ffi/include/dc_session.h)
do not need a session or a host clock. The standalone builds need neither
the headers nor that library.

| Runtime | Select shared frame and metadata functions |
| --- | --- |
| Rust | Built in, including builds without the Connect feature |
| C | Define `GRPCDC_RUST_CORE` when compiling `grpcdc.c`. `GRPCDC_CONCURRENT` enables it too. |
| C++ | Define `GRPCDC_RUST_CORE` consistently for all translation units. |
| Go | Build with cgo and `-tags dc_connect`. Set `CGO_CFLAGS` and `CGO_LDFLAGS` for a custom install. |
| Swift | Supply the `DcSessionC` Clang module when compiling the runtime. |
| JavaScript | Await `installRustControl(baseURL)` from `grpc-dc/rust`. Call the returned function to restore the JS codec. |
| Java, Kotlin, Scala | Call `grpcdc.RustControl.install()`. Use the shared JNI library, optionally located with `GRPC_DC_CONNECT_JNI`. |
| C# | Call `Grpcdc.RustControl.Install()` before starting calls. |
| Dart | Import `grpcdc/connectmux.dart` on native hosts and call `useRustControl()` per isolate. |
| Lua | Build `dc_session.so` and call `require("grpcdc.codec").useRustControl()` per VM. |
| Python | Call `grpcdc.use_rust_control()`. |
| Ruby | Call `Grpcdc.use_rust_control`. |
| PHP | Use 64-bit PHP, enable the FFI extension and call `Grpcdc\RustControl::enable()`. |
| Zig | Declare `pub const grpcdc_rust_core = true;` in the root file. |

For Python, Ruby and PHP, pass an optional library path to the selector or
set `GRPC_DC_CONNECT_LIB`. Select the backend before starting any calls.

Run `make test-control` for both builds. The test checks fixed vectors
against Rust and every host, including high stream IDs, binary payloads,
incorrect lengths, timeout rounding, future trace versions and the
sampling bit. On Linux it also inspects linked symbols for C, C++, Go,
Swift and Zig. The Connect adapter rejects timeouts
above its ten-digit millisecond range. The gRPC codec accepts up to
`99999999H`, subject to saturation in the host's own deadline clock.

## Use Rust for the optional DCS1 struct codec

Generate messages with `struct_codec=true`. On Linux build the native
descriptor codec with `cargo build --locked --release --lib --manifest-path rust/Cargo.toml`.
Python, Ruby and PHP can load it alongside the control library.

```sh
export GRPCDC_STRUCTDC_LIB="$PWD/rust/target/release/libgrpc_dc.so"
```

Set the variable before calling the selector above, or pass `struct_path`
in Python or Ruby, or `structPath` in PHP. For Lua, compile
`lua/native/session_lua.c` with `-DGRPCDC_STRUCT_CODEC` and link
`-lgrpc_dc` as well as `-ldc_connect`. Enable the module with the same
`useRustControl()` call. Without this opt-in the four interpreters keep
their local struct codecs. A configured library must load successfully.
The SDK reports an invalid message as `INVALID_ARGUMENT`.

Typed Rust messages share DCS1 layout checks with the descriptor codec
using `shared_pb=runtime`. They read and write slots directly. Use
`shared_pb=true` to put the standalone layout in `grpc_dc_protobuf.rs`,
or omit the option to embed the helpers in each generated file. The shared
companion stays identical when a later schema uses only protobuf. A
protobuf-only program has no runtime dependency on DCS1.

## Use Rust for typed protobuf

Select the backend above before creating a reader, writer or service. Then
choose the generator option for your application.

| Targets | Generator option for the linked path |
| --- | --- |
| Rust, Go, JavaScript, Java, C#, Kotlin, Scala, Dart | `shared_pb=runtime`, with the matching SDK |
| C, C++, Zig, Swift | `shared_pb=true` or inline. Compile the message sources with the same definitions or module as the runtime. Swift also supports `shared_pb=runtime`. |
| Python, Ruby, PHP, Lua | `shared_pb=true` or inline. Enable the native codec in the same interpreter before use. |

For example, run the generated Go codec against the corpus on Linux.

```shell
make shared-rpc-cores
python3 scripts/test-struct-corpus.py --mode linked go
```

Use `-tags dc_connect,dc_go_protobuf` to keep the Go wire helper while
linking other Rust components. Crossing cgo can cost more than encoding
a short value in Go. The linked Go and Python writers reuse Rust encodings
of the first 256 unsigned values. For a deployment decision, measure your
own message mix using a release build of the library.

For JavaScript, `installRustControl` binds the SDK helper imported by the
messages. If you override `pb_runtime_import`, point it at that same module.
The restore function releases the wire reader along with the control
codecs. This selection is independent of `installRustStructCodec` for DCS1.
Generated types continue to own field access. A linked browser SDK calls
the same wire operations as its native build, using either static linking
or a host callback.

The reader hands Rust up to 20 bytes and the number of bytes remaining.
This covers even two ten-byte varints. Rust checks the tag, width and
length and returns a payload range and scalar bits. The host owns the
payload and preserves the original bytes of unknown fields. The
[linked checks](../../conformance/struct/README.md) exercise typed messages
in both directions. The session protobuf guard below is a separate
option for checking raw DATA before dispatch.

## Drive the loop

1. Create a server session with `incoming=true` or a client session with
   `incoming=false`. Choose a concurrency limit between 1 and 256.
2. Use `Open` on the client. Send and receive canonical grpc-dc frames.
   Apply any Connect mux or DCS1 translation outside this boundary.
3. Pass received messages to `Push`. Send a returned reset to the peer.
   Use `Ready` to choose a task, then `Take` until pending, done or paused.
   Empty DATA is a packet, distinct from a pending read.
4. Use `Wait` for a timed read or `Sleep` for a periodic response. Feed
   elapsed monotonic milliseconds to `Advance`. Its return value is the
   maximum wait before polling again. Negative one permits an indefinite
   wait. A zero wait still allows transport input.
5. Use `Release` in the handler cleanup path. On transport EOF, `Close`
   wakes blocked tasks. Drain them before disposing the session.

Session operations use local API numbers only. There is no negotiation
or new network encoding.

## Reuse metadata and status handling

The Rust runtime, Connect adapter and the bindings share timeout parsing.
Lua's session server uses it for the handler clock and uses the shared
trace parser for parent and sampling decisions. The original standalone
Lua server is still available.

```js
const utf8 = new TextDecoder();
const payload = new TextEncoder().encode(JSON.stringify({
  path: "/echo.Echo/Unary",
  metadata: {"grpc-timeout": "1001u"},
}));
const remainingMs = s.step(op.TimeoutRead, 0, 1, payload).code; // 2
const error = s.step(op.ConnectError, 0, 4);
console.assert(error.code === 504 && utf8.decode(error.bytes) === "deadline_exceeded");
```

| Operation | Input | Result |
| --- | --- | --- |
| `TimeoutRead` | Raw timeout or a HEADERS payload with `arg=1` | Milliseconds rounded up. A missing or malformed budget returns −1. |
| `TimeoutWrite` | Unsigned milliseconds split into high and low words in `id` and `arg` | A gRPC timeout value limited to eight digits |
| `TraceRead` | Raw traceparent or HEADERS payload with `arg=1` | Canonical parent bytes and a sampling bit. Missing or invalid parents return −1. |
| `StatusRead` | RST or TRAILERS payload | gRPC status number and UTF-8 message |
| `StatusWrite` | gRPC code in `arg` and a UTF-8 message | Encoded status payload without metadata |
| `ConnectError` | Error number 1–16 in `arg` | Connect HTTP response status and error name |
| `ConnectCode` | Connect error name | gRPC code |
| `HttpError` | HTTP response status in `arg` | Connect client fallback for an untyped error response |

An HTTP 404 without a Connect error payload maps to UNIMPLEMENTED.
A typed NOT_FOUND error carries a 404 with the name `not_found`.

Enable `s.step(op.ControlGuard, 0, 1)` on an idle session to check the
direction of HEADERS, the types of metadata fields, timeout grammar and
terminal status payloads. An invalid traceparent has no parent and the
call continues. Rust exposes `SessionTransport::check_control()`. On the
stdio adapter add `--check-control` after the session role. This can be
used independently of `--check-protobuf`.

## Attach to an existing client or server

If the generated endpoint already owns the read loop and buffers, keep
them. Use a dedicated session in inline mode on each side. It checks
calls in both directions, enforces a limit on live streams, sends a reset
when a stream is rejected and ignores late data. The Rust core retains no
accepted payloads. The transport still owns flow control and the host
still enforces deadlines. An inline session and the queued loop above
cannot share the same handle.

```js
import { adaptRpcSession, loadRpcSession } from "../../js/src/rust_backend.js";

const client = adaptRpcSession(channel, await loadRpcSession(
  new URL("../../browser-test/dc_connect_gen/", import.meta.url), false, 32,
));
// Give client to the normal generated stubs. Closing it frees the session.
```

For the server, pass `true` for incoming calls. Each connection has one
initiating side. Use separate connections if both peers initiate calls.
The generated Rust transport is
`grpc_dc::session_transport::SessionTransport::new(transport, incoming, 32)`
with the `connect` feature. It preserves scatter writes. Use
`grpc-dc-codec [--dcs1 FILE] --session client|server -- PROGRAM [ARGS...]`
with `--features codec-stdio,connect` to run an existing stdio endpoint.
The session sees canonical grpc-dc frames above any DCS1 conversion.
Native hosts using their own I/O can use `Encode` and `Decode` directly.
Forward the original frame for 1, discard for 0 and relay the returned
reset for −1. A rejected receive also delivers the reset locally.

Run `make test-session-matrix` for a cycle through the native and browser
endpoints as clients and servers in both encodings. Set
`CONNECT_BROWSER=all` for Chromium, Firefox and WebKit. Set
`MATRIX_PAIRING=all` for the full Cartesian product. Ordinary codec and
Connect runs still use all pairings by default.

## Verify real applications

On Linux run `make test-linked-coverage` with the Rust toolchain's
`llvm-tools-preview` component. It runs generated Echo clients and servers
over protobuf, DCS1 and Connect mux. Each exchange checks the four RPC
modes, metadata, error handling and deadline behavior. The wire observer
stays independent of the client and server SDKs.

The results in `.local-ci/linked/linked-coverage.json` include both roles
for every language and transport. Only the application receives the
profiling environment. Native counts come from LLVM. The Node preloader
records the first completed call to each Wasm export, so its ones mean
presence. Go and Python precompute small varints. The
[typed corpus](../../conformance/struct/README.md) also checks that their
encoders ran beyond that warmup.

Run `make test-linked-native-matrix` for the same cycle without profiling.
For browser checks, install both Rust targets with
`rustup target add wasm32-wasip1 wasm32-unknown-unknown` and build the
regular language bundles with `make browser-bundles`. Then run
`make test-linked-browser-matrix` for browser peers,
`make test-linked-mixed-matrix` to include native peers, or
`make test-linked-matrix` for both plus native-to-native calls.
Set `CONNECT_BROWSER=all MATRIX_PAIRING=all` for the full product.
The original `make test-session-matrix` still checks the default SDKs.

### Check a complete linked build

In the source tree, `make test-shared-rust` builds the browser bundles, checks
typed protobuf and DCS1 profiles for both schemas, profiles the native apps
and runs the linked application matrix. Its default Chromium cycle covers
192 pairings. To run all 7,680 pairings on Linux, use the following commands.

```sh
export CONNECT_BROWSER=all MATRIX_PAIRING=all
export CONNECT_REPORT_DIR="$PWD/.local-ci/shared-rust"
make test-shared-rust
# Recheck the saved reports with the same environment
node scripts/connect-report.mjs --linked
```

The final check rejects missing or duplicate roles, partial browser sessions,
standalone profiles and missing RPC modes. Native execution counts come
from a separate instrumented cycle. The full matrix identifies the linked
native build and checks the Wasm exports for each browser peer. Setup
retries appear in the summary. Keep separate report directories for
different runs.

## Bind a browser SDK

Rust builds use the shared codecs directly. For JS-hosted runtimes,
initialize the Wasm module in each worker and create one host per SDK
instance. With generated Struct types, also load the descriptor converter.

```js
import init, * as core from "./dc_connect_gen/dc_connect_wasm.js";
import { createRustHost, installGoStructCodec } from "./js/src/rust_backend.js";

await init();
await installGoStructCodec(new URL("./dc_bridge_gen/", import.meta.url));
const host = createRustHost(core, globalThis.grpcDcStructTranscode);
```

These paths assume the two generated bundles and JS SDK are served next
to the app. The [linked browser fixture](../../browser-test/linked-control.mjs)
shows how to give a worker its own instance. The SDK inherits no global
binding from a parent window.

The Go browser facade can opt in with the build tag `dc_wasm_core`.
Before `go.run`, initialize `dc_connect_wasm.js` and set
`globalThis.grpcDcRust = createRustHost(wasm)` with its module namespace.
Call `bindRustControl(wasm)` in the JS channel host too. Both helpers live
in `js/src/rust_backend.js`. The tag `dc_go_protobuf` retains the local
wire implementation as on native Go. Run the same external corpus
with `make test-linked-wasm-corpus`.

Scala.js uses the same host through the exported `bindRustWire(host)`.
The JS channel runs `bindRustControl(wasm)`. For generated Struct types,
install `installGoStructCodec(bridgeURL)` once in the host and pass
`globalThis.grpcDcStructTranscode` as the second argument to
`bindRustWire`. Without it Scala.js keeps the pure Scala transcoder.
The JVM and Scala.js use one lazy descriptor per generated schema.

In Pyodide, pass the host to `grpcdc.use_rust_control(host=host)`.
Create it inside the worker with `createRustHost(wasm, transcode)`.
The optional `transcode` callback is the same Rust descriptor converter
used by Go and Scala.js. Omitting that argument keeps Python's Struct
codec. Both Pyodide and native Python use the same SDK entry points and
frame validation. Only native Python needs `ctypes` for this option.

Ruby/WASI uses `Grpcdc.use_rust_control(host: JS.global[:grpcDcRust])`
after the worker supplies the same host with its Struct callback.
String-only hosts call `host.invoke(name, text, a, b, c)`. The three
numbers are individual 32-bit words. Binary buffers cross as base64,
including just the prefix for a field read. Native Ruby keeps Fiddle.

In php-wasm, supply `onMessage: async data => host.invoke(...JSON.parse(data))`
to the loader and call `\Grpcdc\RustControl::enableBrowser()` once at
startup. The optional backend uses `post_message_to_js` and requires
64-bit PHP integers. The native PHP binding still uses FFI.

TeaVM compiles `wasm/java/BrowserControl.java` and the browser
`StructDc.java` in place of JNI Struct conversion. Call
`grpcdc.BrowserControl.install()` after setting `self.rpc.linked`
and `self.rpc.control` in the worker. The latter uses `host.invoke`.
The generated `Codec.Control` interface shares its JSON implementation
between Java and TeaVM. Each schema keeps one descriptor.

For .NET WebAssembly, set the `rpc` module imports `linked` to a function
returning `true` and `control` to `host.invoke` before starting the program.
[WorkerControl.cs](../../wasm/csharp/WorkerControl.cs) shows the two JS
imports and the call to `Grpcdc.RustControl.Install`. In runtime mode the
descriptor stays in the generated schema and `GrpcDcStructCodec` owns FFI.

For Kotlin/Wasm, call the module export `bindRustControl(host)` before
running the client or server. The JVM and Wasm variants share their
protobuf helper. Kotlin/Wasm uses the portable Struct converter when
no binding has been installed.

For Dart/Wasm, import `grpcdc/rust_web.dart` and pass the JS object to
`useRustWebControl(host)` at startup. Alternatively set
`globalThis.grpcDcRust` before calling `useRustWebControl()`. The call
returns `false` when no host is available. The native and web wrappers
share a descriptor for every message in one schema.

## Verify browser execution

The C, C++ and Lua workers use a Rust static library built for WASI.
Swift and Zig use the freestanding Rust target. Both variants reuse
the native C ABI and live under `browser-test/linked_gen`. The Rust SDK
and these static builds use the same counters inside the shared codecs.
Only test builds enable `wasm-coverage`. JS hosts observe completed calls
on the SDK's own Wasm module. The browser matrix requires evidence for
every browser role across all 16 languages. Check the separate `sdk` entry
in each result. The value 31 means both frame directions,
control JSON, protobuf scan and varint write executed. The `session`
entry covers the outer Wasm session for gRPC-DC. Connect mux uses its
own adapter.

For generated `struct_codec=true` helpers, the
[static wire crate](../../wasm/wire-core/Cargo.toml) combines the C
control and DCS1 functions in `libdc_wire.a`. Use `wasm32-wasip1` for
WASI or `wasm32-unknown-unknown` for freestanding workers. Compile C++
and the Lua module with `GRPCDC_STRUCT_CODEC` in addition to the control
flag. In Embedded Swift, compile `StructDcBridge.swift` with the Extern
feature. In Zig, link the archive and omit the pure Struct ABI shim.
The [typed corpus](../../conformance/struct/README.md) records which
SDKs called both codecs independently of the session adapter.

`GRPC_DC_RUST_CORE=1` selects the linked implementation in the managed
and scripting examples' stdio transports. Build-time options for compiled
languages are listed above. SDK callers can choose their own setup.
For JavaScript, `bindRustControl(core)` accepts an already initialized
dc-connect-wasm module and returns a restore function.

## Inspect a protobuf message

The same bindings expose the Rust wire reader and writer. Use `PbValidate`
to check structure without allocating a cursor. For forwarding or editing,
use `PbBegin`, then `PbNext` until it returns zero. A positive result is
the full tag. Divide by eight for the field number and take the low three
bits for the wire type. `PbRaw` returns the original field including tag and
length. `PbCopy` keeps its exact bytes, including unknown fields and
non-minimal varints.

This example replaces bytes field 1 and forwards other fields unchanged.
It uses the `s` and `op` bindings above, before closing the session.

```js
function replaceName(s, message, name) {
  function step(command, ...args) {
    const result = s.step(command, ...args);
    if (result.code < 0) throw new Error("invalid protobuf edit");
    return result;
  }
  step(op.PbBegin, 0, 0, message);
  for (;;) {
    const {code: tag} = step(op.PbNext);
    if (tag === 0) break;
    if (tag !== 10) step(op.PbCopy);
  }
  step(op.PbPut, 1, 2, new TextEncoder().encode(name));
  return step(op.PbFinish).bytes;
}
```

Wire types 0 and 1 use eight little-endian bytes and type 5 uses four.
Type 2 uses the payload without its length prefix. The cursor holds one
input and one output, each limited to 16 MiB. A field error returns −1
and discards the edit. Start another with `PbBegin`. Interleaving these
steps with RPCs is safe for one owner. Use separate handles for concurrent
edits.

Enable structural checking on an idle session with
`s.step(op.PbGuard, 0, 1)`, Rust's `SessionTransport::check_protobuf()`
or `grpc-dc-codec --session server --check-protobuf -- PROGRAM`. A malformed
DATA message resets only its call with `INVALID_ARGUMENT`. Install this
check on the protobuf side of a DCS1 or Connect adapter. It treats embedded
messages and packed fields as opaque bytes, rejects deprecated groups and
does not check a schema. Leave it off for opaque payloads or other codecs.
The matrix above enables it in both directions.
