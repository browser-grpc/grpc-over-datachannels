# Testing gRPC on virtual links

Generated grpc-dc stubs use the transport you give the channel. WebRTC
DataChannels carry messages on SCTP over DTLS. A regular gRPC HTTP/2
connection uses the host TCP stack by default. This optional Rust crate
lets the HTTP/2 connection use smoltcp on a Tokio byte stream.

## Run the tests

For a two-ended HTTP/2 test on Linux, install Rust and OpenSSL and run

```sh
make -f proxy/tcp-sidecar/tests.mk test-http2-virtual
```

The [generated Echo client and server test](tests/http2_pair.rs) runs all
four RPC shapes in cleartext and with verified TLS. Each path runs on a
clean cable and with every 23rd data segment dropped. It checks metadata,
flow control across a 64 KiB message, a remote error, remote cancellation
and reuse of the connection. Both TCP stacks run in the same process.
OpenSSL creates a temporary identity. Rustls verifies the trust bundle,
server name and negotiated `h2` protocol.

From the repository root, use Rust with the two cross targets and the
Go version named in `oracle/go-interop/go.mod`. The first build may
download dependencies. Test traffic stays on virtual links or loopback.

```sh
rustup target add wasm32-unknown-unknown thumbv7em-none-eabihf
make -f proxy/tcp-sidecar/tests.mk test-virtual-network
```

For just the TCP and live wrapper tests, use `test-tcp-sidecar` in the
same command. The target builds the pinned grpc-go reference server
and requires it to run. The live test checks all four RPC modes,
server errors, cancellation, privacy and reuse over both OS and
userspace TCP. It uses real WebRTC peers. On the virtual path the
server side copies the bytes to a loopback TCP socket for grpc-go.

| Test link | What it exercises |
| --- | --- |
| `ManualClock`, `SeededRng`, `MemoryNetwork` | Deterministic protocol ticks on an in-memory datagram network |
| `EthernetCable` | IPv4 and IPv6 discovery and UDP, plus generated Echo calls on raw Ethernet with `EthDc` |
| `Sidecar::new()` or `Sidecar::with_drop(n)` | Two TCP stacks on a virtual Ethernet pair. A positive `n` discards every nth transmission |
| `Sidecar::with_data_drop(n)` | The same cable discards every nth TCP segment with a payload across both directions. Pure ACKs do not change which data segments are lost. Zero disables loss |
| `Stack::udp_from_socket` | Ethernet frames carried by a pair of UDP sockets. No TUN device or routing changes |
| `Stack::tun` on Linux | Smoltcp over raw IP packets on an explicitly configured TUN interface |

The in-process pair uses one poll thread. Each Tokio stream has a
64 KiB pipe per direction. Each stack admits up to 128 connections
and queues up to 32 for acceptance. The listener defaults to port 50051
on the simulated network. `Stack::udp_with_listener` accepts another
port or `None` for a client-only stack. The sidecar requires `std`. For a target
without an OS, use the `dc-webrtc` protocol core and injected ports
instead. The cross-build checks compilation only.

## Run the Rust WebRTC stack inside a browser

Install the Playwright browsers from `browser-test`, generate the Wasm modules
and run the in-memory transport check from the source root.

```sh
npm ci --prefix browser-test
(cd browser-test && npx playwright install chromium firefox webkit)
make wasm-cores-gen
node browser-test/wasm-webrtc-cores.test.mjs all
```

Each page loads the Rust ICE, DTLS and SCTP modules with the same Web Crypto
adapter used in Node. Two in-memory peers nominate an IPv6 candidate pair,
verify fresh DTLS identities, transfer 32 KiB in each direction, and run all
four generated Echo modes plus metadata, deadline and status checks. The
fixture routes packets in memory and needs no STUN, TURN or host IPv6 route.
The browser interoperability tests separately use native `RTCPeerConnection`.

## Exercise IPv6 locally

The default build uses IPv4. Run `make -f proxy/tcp-sidecar/tests.mk test-tcp-ipv6`
to enable `smoltcp/proto-ipv6` and test concurrent IPv4 and IPv6 connections,
handshakes, half-closes, retransmits and loss. Both families share one listener
on port 50051 of the virtual server. The UDP tests also need IPv6 loopback (`::1`).
They do not need routable IPv6 or a router change. To repeat the generated
Echo tests on both IP families, including the lossy TLS runs, use

```sh
make -f proxy/tcp-sidecar/tests.mk test-http2-virtual H2_DUAL_STACK=1
```

* With Cargo feature `ipv6`, `Sidecar::connect_v6()` reaches the same server
  as `Sidecar::connect()`. Use `server_addr_v6()` to obtain the bracketed
  socket address for the HTTP/2 dialer.
* Use `Stack::udp_with_addresses` for one virtual IPv4 address (/24),
  one IPv6 address (/64) or both. The outer UDP socket can independently
  use IPv4 or IPv6. On Linux, `Stack::tun_with_addresses` configures
  the same virtual addresses for raw IP. The kernel end still needs setup.
* Use `Stack::connect_to` to buffer while connecting or
  `Stack::connect_established_to` to wait for the handshake. Both accept a
  `SocketAddr`. Virtual peers must be on-link. There is no DNS or router
  on the virtual network.
* Both families share the socket limit and counters. The observer tracks
  TCP sequence numbers separately by address and port. Fragments and IPv6
  extension chains count toward frame totals only.

## Measure a small RPC on Linux

From the repository root, run the same generated Echo client, service
and HTTP/2 pair on each transport. OpenSSL supplies the temporary TLS
certificate. All traffic stays in this process or on loopback.

```sh
cd proxy/tcp-sidecar
for stack in os smoltcp udp; do
  for protocol in h2c tls; do
    cargo run --release --locked --features http2-tls --example http2_timing \
      -- "$stack" "$protocol" 16 128 400
  done
done
```

`os` uses host TCP. `smoltcp` uses an in-memory Ethernet cable. `udp`
tunnels the same virtual Ethernet over two UDP sockets. The last three
arguments select warmup calls, measured calls and milliseconds to observe
the open connection at idle. They default to 16, 128 and 0. Zero skips the
idle sample. Each run checks every reply on one connection and prints one
JSON record.

* `ns` contains the elapsed nanoseconds for each sequential unary RPC.
  Connection setup and warmup are excluded. Delays waiting for a CPU
  still affect these samples.
* `user_us` and `sys_us` are Linux `getrusage(RUSAGE_SELF)` deltas for
  the measured batch, in microseconds. Divide each by `calls` for CPU
  time per call. This covers the client, service and driver threads.
  `cs` and `preempt` count voluntary and involuntary context switches.
  `idle` measures the whole process separately after a 50 ms pause.
* `h2sent` and `h2recv` count HTTP/2 frames at the client. `tcp` contains
  the smoltcp observer's link frame counts and inferred retransmissions.
  For host TCP this field is null.

For a comparison on a shared machine, pin both builds to the same CPUs,
alternate their order and repeat the pair. Report elapsed and CPU time
separately. Other tasks can still affect scheduling, caches and clock
speeds. These measurements describe a small, local, single-stream call.

## Run the adapter

From the repository root build the optional driver. It starts a generated
stdio client or server as a child. The child speaks the usual framed
grpc-dc messages. The driver handles HTTP/2, so application handlers and
stubs are identical for both stacks. Only pass a trusted local command
after `--`. Its stdout carries frames and its stderr carries diagnostics.

```sh
make -f proxy/tcp-sidecar/tests.mk grpc-dc-h2
H2=proxy/tcp-sidecar/target/debug/grpc-dc-h2
```

For OS TCP, start a server and run a client in another terminal. Set
`H2` in each shell. The default listener binds to loopback.

```sh
"$H2" --http2 50051 -- node js/examples/echo_stdio.mjs server
"$H2" --http2-dial 127.0.0.1:50051 -- node js/examples/echo_stdio.mjs client
```

To run both TCP stacks in userspace, choose distinct virtual IPv4
addresses in one /24 or virtual IPv6 addresses in one /64 with the
`ipv6` feature. The UDP endpoints here carry Ethernet frames over
loopback. Use a trusted private link for the tunnel. It has no peer
authentication or encryption of its own.

```sh
"$H2" --tcp-stack smoltcp --virtual-ip 10.0.0.2 \
  --udp-bind 127.0.0.1:44002 --udp-peer 127.0.0.1:44001 \
  --http2 8443 -- node js/examples/echo_stdio.mjs server
"$H2" --tcp-stack smoltcp --virtual-ip 10.0.0.1 \
  --udp-bind 127.0.0.1:44001 --udp-peer 127.0.0.1:44002 \
  --http2-dial 10.0.0.2:8443 -- node js/examples/echo_stdio.mjs client
```

For IPv6, build with `make -f proxy/tcp-sidecar/tests.mk grpc-dc-h2 H2_DUAL_STACK=1`.
Use `--virtual-ip fd00:dc::2` on the server, `--virtual-ip fd00:dc::1` on
the client and `--http2-dial '[fd00:dc::2]:8443'`. Keep both UDP endpoints
on IPv4 or change both to IPv6 such as `'[::1]:44001'` and `'[::1]:44002'`.
Bracket IPv6 literals only when a port follows. With TLS, omit
`--tls-server-name` to check the dialed IP against an IP subject alternative
name on the certificate.

Both examples use h2c. To enable TLS add `--tls-cert chain.pem --tls-key key.pem`
to the server and `--http2-tls --tls-server-name echo.example --tls-ca ca.pem`
to the client before `--`. Use the DNS name on the certificate. Omit
`--tls-ca` for the system trust bundle. Both ends require ALPN `h2`.
Port numbers never enable TLS. For a WebRTC-Direct proxy replace the
server command including `--` with `--dc-dial MULTIADDR` or the client
command with `--dc-listen 4001`. TCP selection applies to the HTTP/2
leg only. Browser DataChannels keep using their WebRTC transport.

Some demo clients wait for stdin EOF after printing their final status.
Signal the adapter with SIGTERM after the last RPC to close its pipe and
collect the child exit status. The source checkout includes
`make test-http2-stack-matrix` to rotate all 16 languages through both
roles over h2c and TLS, and `make test-http2-stack-full` for all 1,024
IPv4 and protobuf combinations. Add `H2_DUAL_STACK=1` for both IP families
and `H2_BOTH_CODECS=1` to include [DCS1](../../DCS1.md) on the HTTP/2 leg.
Using both options with `test-http2-stack-full` runs 4,096 combinations.
The generated stdio peers still exchange the same protobuf messages.
Filter the matrix with `MATRIX_CLIENTS` and `MATRIX_SERVERS` or set
`HTTP2_MATRIX_REPORT` to a JSON output path.

## Monitor a proxy locally

Both Rust drivers accept `--monitor` before the peer command. To run the
same server with the [loopback dashboard](../../examples/monitoring/README.md),
build the monitor from the repository root and use it to start the driver.

```sh
go -C go build -o ../proxy/tcp-sidecar/target/debug/grpc-dc-monitor ./cmd/grpc-dc-monitor
proxy/tcp-sidecar/target/debug/grpc-dc-monitor -listen 127.0.0.1:0 -- \
  "$H2" --monitor --http2 50051 -- node js/examples/echo_stdio.mjs server
```

Open the loopback URL printed on stderr. The driver writes events to
stdout only with `--monitor`. This option enables W3C trace propagation
and exports valid method names, trace and span IDs, statuses and shared
link counters for sampled proxy spans. It excludes headers, payloads,
addresses and error details. Keep logs separate from the event pipe.
A slow reader can cause whole spans to be omitted. A stalled reader
never holds up RPCs. The collector measures arrival times, so a busy pipe
can distort durations. Private and unsampled calls produce no span or
link event. Link counters can include traffic from all calls.

## Select the TCP stack

The generated Rust runtime uses `OsTcp` for `H2ClientConn::connect`.
For a virtual link use `H2ClientConn::connect_on(cable.dialer(), &address)`
and `proxy::serve_http2_on(cable.listener(), endpoint)`. The selected
dialer waits for the TCP handshake. Keep the stack alive for the whole
connection. Enable the optional `http2-tls` feature to use
`http2_tls::Client::http2_on` and `http2_tls::Server::serve_http2_on`
with the same dialer and listener. The TLS name can differ from the
virtual address. The lower-level `Sidecar::connect` and `Stack::connect`
still allow buffering during the handshake.

Rust's default HTTP/2 dialer and listener use `TCP_NODELAY` because
HEADERS, DATA and trailers can be separate small writes. Custom streams
keep their own policy. The sidecar also disables Nagle and delayed ACKs.
This can increase packet counts. On a virtual cable the poll thread wakes
on pipe activity and TCP timers, and drains queued frames before parking.
On Unix it can also wait on UDP or TUN input. If device readiness is
unavailable, standalone devices fall back to a 1 ms receive tick.

## Pass an existing h2c stream to the HTTP/2 client

Start a listener or a byte bridge on the accepting side. Here both
ends of the HTTP/2 connection use the virtual cable.

```rust
use grpc_dc::http2::{accept_h2_on, H2ClientConn};
use tcp_sidecar::Sidecar;

let cable = Sidecar::new();
let address = cable.server_addr().to_string();
let (client, server) = tokio::try_join!(
    H2ClientConn::connect_on(cable.dialer(), &address),
    accept_h2_on(cable.listener())
)?;
let before = client.link_stats();
// Run the RPCs while servicing server.incoming.
let delta = client.link_stats().since(&before);
```

See [the wrapper fixture](tests/support/mod.rs) for a runnable bridge
and [the live test](tests/link_stats_live.rs) for all three layers.

## Read counters and traces

- `WebRtcDc::link_stats()` reports SCTP packets, DATA chunks and retries.
  A control packet and a DATA chunk are different units.
- `Sidecar::link_stats()` and `Stack::link_stats()` report observed frames
  and bytes, including link headers where present. The virtual pair counts
  both directions together. A simulated drop counts at transmission only.
  Overlapping TCP payload ranges indicate retransmission. The observer
  keeps up to 256 ranges per direction for 128 recent flows. The split
  between fast and timeout retransmits uses arrival order and a 20 ms
  heuristic. It cannot identify a sender's internal recovery decision.
- `H2ClientConn::wire_stats()` and `H2ServerConn::wire_stats()` count
  completed HTTP/2 frames and bytes, including the nine-byte frame header.
  The client preface, TLS records and TCP overhead are excluded. Active
  streams and queued reads and writes are instantaneous gauges.
- With OS TCP, the TCP leg is absent. Combine only measured layers of
  the same link with `merge`. Take `since` deltas on the same connection.
  Concurrent calls share the counters. Use spans for per-call status and
  timing. Browser-native WebRTC and Node's HTTP/2 adapter expose different
  statistics. Node counts logical frame events at its adapter boundary.

The selected TCP stack supplies its counters to `connect_on` and
`accept_h2_on`, and to the TLS methods `http2_on` and `accept_http2_on`.
Passing an arbitrary stream directly to the HTTP/2 codec leaves TCP
unmeasured. A stack may serve multiple connections.

Both proxy directions call `Tracer::on_proxy_link` before ending a
sampled span. Its snapshot closure reads SCTP, TCP and HTTP/2 only on
demand. A sample contains cumulative measurements, including concurrent
traffic. Do not infer a particular RPC's payload size from it.

Install a [gRPC tracer](../../rust/TRACING.md) to follow W3C trace
parents from the client through the DataChannel server and the proxy.
The test-only grpc-go flag `-echo_traceparent` confirms the final header
without logging it. Private calls suppress tracing. Unsampled calls
propagate the trace ID and sampling decision without observer callbacks.
The separate WebRTC stack observer reports ICE nomination, handshake and
endpoint readiness. Its ICE detail can include an address. Omit that
detail from telemetry when addresses are private.
