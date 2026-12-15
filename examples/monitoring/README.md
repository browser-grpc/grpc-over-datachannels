# Monitor a server locally

Run this from the repository root to see real unary and streaming calls on
an in-memory Python Echo service. Every seventeenth unary call fails on
purpose. Shut down the demo with Ctrl+C.

```sh
python3 examples/monitoring/echo.py | (cd go && go run ./cmd/grpc-dc-monitor)
```

Open [the local dashboard](http://127.0.0.1:9090/). To choose a free port,
add `-listen 127.0.0.1:0` and use the URL printed to stderr. The sidecar
reads a dedicated stream on stdin and exits on EOF. Keep logs and stdio RPC
traffic on separate streams.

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
nat 1 7 0 0
peer -
```

- `ready` takes 0 or 1. `peer` takes + or - for an open or closed connection.
- `ice` takes a standard connection state such as checking or connected.
- `end` can append a 32-hex-digit trace ID and 16-hex-digit span ID for a sampled span.
- `bytes` adds sent and received frame byte counts.
- `transport` replaces the direct and relayed peer counts, cumulative retransmissions,
  RTT in microseconds and loss in basis points. The example reports 12.5 ms and 0.25%.
- `nat` replaces the observed mapping count, probe count, timeout count and
  inconsistent-mapping flag. Only the host knows these values.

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
