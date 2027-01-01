# Monitor a server locally

Run this from the repository root to see real unary and streaming calls on
an in-memory Python Echo service. Every seventeenth unary call fails on
purpose. Shut down the demo with Ctrl+C.

```sh
(cd go && go run ./cmd/grpc-dc-monitor -- python3 ../examples/monitoring/echo.py)
```

Open [the local dashboard](http://127.0.0.1:9090/). To choose a free port,
add `-listen 127.0.0.1:0` and use the URL printed to stderr. The sidecar
reads a dedicated stream on stdin and exits on EOF. Keep logs and stdio RPC
traffic on separate streams.

## Call Echo from a browser

In a public checkout, with Node 22+ and Go 1.26+, run

```sh
(cd go && go run ./cmd/grpc-dc-monitor -listen 127.0.0.1:0 -- node ../examples/monitoring/browser.mjs)
```

Open the **Echo client** URL in Chromium, click **Connect**, then open the
server dashboard from the page. Both HTTP listeners and the UDP listener
use loopback. This demo needs a browser on the same machine. Some browsers
exclude loopback candidates. Disconnect to stop calls and release the peer.

The client dials a real WebRTC data channel from a local descriptor. Only
the selected ICE pair's RTT and state are reported back over HTTP. The
server counts each completed handler independently. Compare the latest
browser RTT with the per-method p95 in the dashboard. The packet loss
figure measures deliberate drops of outbound DTLS application packets
when the delay and drop checkbox is enabled. That setting affects all
clients of this demo. Changing it resets the loss counters. It does not
estimate loss elsewhere on a network.
The demo reports UDP byte counts, leaves retransmissions unavailable and
uses the most recent browser sample when multiple peers are connected.

## Launch your own server

Use Go 1.26 or newer. From a checkout, one command builds the dashboard,
starts your server, and imports its events. Replace the example program
with your own executable and arguments.

```sh
(cd go && go run ./cmd/grpc-dc-monitor -listen 127.0.0.1:0 -- python3 ../examples/monitoring/echo.py)
```

For a reusable installation, run `(cd go && go install ./cmd/grpc-dc-monitor)`
once and put Go's bin directory on PATH. From any project run
`grpc-dc-monitor -- ./my-server`. Without a checkout, Go can download and
run the published module in one command.

```sh
go run github.com/browser-grpc/grpc-over-datachannels/go/cmd/grpc-dc-monitor@v0.56.1 -- ./my-server
```

The supervisor passes arguments directly and supplies the dashboard URL
in `GRPC_DC_MONITOR_URL`. It inherits stdin, shares stderr for logs, and
reserves the child's stdout for the event protocol. Enable the matching
[adapter](#sidecar-adapters) in the server first. A server using stdout for
RPCs or logs needs a separate event pipe into `grpc-dc-monitor` without
command arguments. A malformed event stops the supervised process and
returns an error without printing the line. The monitor exits when the
server exits. A server failure also fails the launcher.

## Embedded Go server

Configure the server before attaching any endpoints. No HTTP listener starts
unless you request one. The embedded server needs the native Go module.
For Wasm or other constrained targets, forward events to a host instead.

```go
srv := grpcdc.NewServer()
monitor, err := srv.EnableMonitoring(grpcdc.MonitoringOptions{
    Address: "127.0.0.1:9090", Dashboard: true, Metrics: true,
})
if err != nil {
    return err
}
defer monitor.Close()
monitor.SetReady(false)
// Register services and start accepting connections here.
monitor.SetReady(true)
```

Only numeric loopback addresses are accepted. Use the exact address printed
by the server. Requests with an unexpected Host or cross-origin Origin are
rejected. Anyone with local access can still read this interface. Do not
expose it through a public tunnel. The server has no administration routes.

| GET path | Response |
| --- | --- |
| `/` | Self-contained HTML dashboard when Dashboard is enabled |
| `/healthz` | 200 while the monitoring listener is serving |
| `/readyz` | 200 by default, 503 while the application has set readiness false |
| `/metrics` | Prometheus text when Metrics is enabled |
| `/api/stats` | JSON snapshot |
| `/api/events` | Server-sent JSON snapshots immediately and once per second, up to eight subscribers |

Calls count completed handlers, including non-OK results. Active calls include
open streams. Requests rejected before dispatch never enter these counters.
Percentiles use the latest 256 completions per method. At most 256 method
paths are retained plus one overflow group. The dashboard keeps the latest
32 sampled span IDs with method, status and timing. It receives no request
bodies, application headers, credentials or error messages.

The embedded Go adapter counts attached endpoint read loops and gRPC frame
bytes. Transport statistics depend on the host. Supply aggregate observations
with `SetICE`, `SetTransport` and `SetNAT` on the returned monitor. A STUN
mapping count describes observed addresses, never verified reachability.

## Sidecar adapters

Install one observer per server before serving. The start hook takes a method
path and returns a completion callback for that call. This keeps overlapping
calls separate. Emit complete lines using a dedicated, serialized sink.
Production sinks should hand off work to a bounded queue without blocking the
RPC handler. The example uses synchronous writes for the local demo.

| Runtime | Registration |
| --- | --- |
| JS | `server.monitorTo(line => stream.write(line))` or assign `server.monitor` |
| Python | `server.monitor_to(emit)` or assign `server.monitor` |
| Rust | `server.set_monitor(Some(grpc_dc::endpoint::monitor_to(emit)))` where `emit` is an `Arc<dyn Fn(String) + Send + Sync>` |
| Go | `srv.SetMonitor(m)` for a custom `ServerMonitor` |
| C++ | `server.SetMonitor(begin)` |
| C# | `server.Monitor = begin` |
| Java, Kotlin, Scala, Swift, Dart, Ruby, Lua | `server.monitor = begin` |
| PHP | `$server->monitor = $begin` |
| C | `grpcdc_server_set_monitor(server, callback, context)` |
| Zig | `server.monitor = callback` |

C and Zig callbacks receive an opaque call key, path and optional status.
C also passes the supplied context first. A null status starts a call.
Allocate a local numeric ID for the key and retire it on completion.
Keep pointer values private. The other completion callbacks receive a status
name. JS additionally receives sampled IDs or null. Go passes two ID strings,
empty for unsampled calls. Handler counters work even when tracing is off.

### Event stream

Separate fields with spaces and end each record with a newline. Use unique
in-flight IDs of up to 64 characters on each pipe. Keep lines below 1024
bytes and concurrent calls below 16,385. Malformed input stops the sidecar
with a line number. Latency measures elapsed time between events at the
collector, so flush promptly.

```text
ready 1
peer +
ice connected
begin 17 /echo.Echo/Unary
end 17 OK
bytes 248 156
transport 1 0 3 12500 25
link 1 41,38,12,11,0,0,0 - 14,13,3
nat 1 7 0 0
peer -
```

- `ready` takes 0 or 1. `peer` takes + or - for an open or closed connection.
- `ice` takes a standard connection state such as checking or connected.
- `end` can append a 32-hex-digit trace ID, 16-hex-digit span ID and optional
  16-hex-digit parent ID for a sampled span.
- `bytes` adds sent and received frame byte counts.
- `transport` replaces the direct and relayed peer counts, cumulative retransmissions,
  RTT in microseconds and loss in basis points. Use `-` for unavailable
  retransmissions or RTT. `transport clear` removes a stale snapshot. The example reports 12.5 ms and 0.25%.
- `nat` replaces the observed mapping count, probe count, timeout count and
  inconsistent-mapping flag. Only the host knows these values.

### Transport measurements

Use Rust `LinkStats::monitor_line()` or `ProxyLinkStats::monitor_line()`,
Go `LinkStats.MonitorLine()`, or JavaScript `linkMonitorLine(stats)`.
Write the result and a newline to the event pipe. Each `link 1` record
replaces the previous sample. It has three comma-separated groups of
unsigned counters in SCTP, TCP and HTTP/2 order. Use `-` for an unmeasured
group and `link 1 - - -` to clear all three. The
[generated field order](../../go/monitoring/link_stats_gen.go) includes
an optional extension for HTTP/2 wire bytes, resets and queue depths.

The dashboard, `Link` in `/api/stats` and `grpc_dc_link_*` in `/metrics`
show the latest sample. Values can fall when the observed connection
changes. HTTP/2 counts frames on a connection, SCTP counts packets and
chunks on an association, and smoltcp counts frames on its interface.
These resources can carry many RPCs at once. OS sockets leave TCP absent.
The collector retains 64-bit integers. Use the text metrics endpoint for
exact values above the browser's safe integer range.

For a Rust rendezvous server, pass a monitor to
`grpc_dc::rendezvous::serve_rendezvous_monitored`. Use a dedicated line sink
for the sidecar and a different channel to publish descriptors. On each
discovery notification and periodically while idle, forward observations
from the listener without disclosing addresses.

```rust
if let Some(s) = listener.discovery() {
    let mappings = s.observations.iter().filter_map(|(_, addr)| *addr)
        .collect::<std::collections::HashSet<_>>();
    emit(format!("nat {} {} {} {}\n", mappings.len(), s.refreshes,
                 s.timeouts, u8::from(s.inconsistent)));
}
```

## Stress and recovery test

Install the browser dependencies once with
`(cd browser-test && npm ci && npx playwright install chromium)`.
The quick version runs in the browser suite. For a longer local run, use

```sh
DC_SOAK_SECONDS=120 DC_SOAK_PEERS=8 DC_SOAK_ROUNDS=25 \
  node --expose-gc browser-test/monitoring_webrtc.test.mjs
```

The test holds eight data channels open for two minutes, then reconnects
eight clients at a time for 25 rounds. It verifies a distinct payload on
each call, checks handler counts and peer cleanup, enables the same delay
and drop profile as the demo, and verifies recovery on a clean link.
The impairment applies only to this test's UDP socket.

After a warm-up and again after recovery, the test requests garbage
collection and measures Node heap plus external memory and Chromium's
JavaScript heap. Growth of 32 MiB or more in either sample fails the
test. Adjust `DC_SOAK_MEMORY_MB` for a different budget. This check catches
large retention regressions. It does not measure browser native allocations,
prove the absence of leaks or model a WAN.

## Trace waterfall

Set `GRPC_DC_DEMO_TRACING=1` when launching the browser demo to see sampled
calls. Tracing stays off by default. The dashboard groups up to 32 recent
completed spans by trace ID. Choose a trace to hold it on screen, or
choose **Latest** to follow completions. A bent arrow marks a child with
a retained parent. Red bars mark non-OK outcomes. Timing starts at this
monitor, so the chart shows local overlap and excludes remote clock skew.

With a current sidecar, JS servers can use `server.monitorTo(emit, { parents: true })`.
This appends a parent span ID to the existing sampled `end` event when present.
Older senders can keep using the three- or five-field form. Go servers
automatically supply parent IDs to monitors that support `BeginSpanRPC`.
