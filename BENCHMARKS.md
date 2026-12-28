# Unary Echo benchmark

Run from the repository root with Node 22 or newer.

    node examples/beginner/benchmark.mjs

This measures one sequential in-memory JavaScript RPC at a time, including message encoding, handler dispatch, decoding and a reply check. Each payload gets 250 warm-up calls followed by 3,000 measured calls. Payload size is the number of ASCII bytes in the message field. Each JSON line includes the platform and nearest-rank latency percentiles in microseconds.

## Example run for v0.57.0

Median of each metric across five separate processes on Linux arm64, NVIDIA GB10, Node v26.1.0. The host was also building containers. These figures describe that environment. They exclude network, ICE and DTLS costs.

| Bytes | Calls/s | p50 µs | p95 µs | p99 µs |
|---:|---:|---:|---:|---:|
| 32 | 37,671 | 19.52 | 51.04 | 115.68 |
| 1,024 | 26,464 | 28.50 | 65.97 | 105.30 |
| 16,384 | 12,103 | 69.46 | 146.24 | 259.12 |

For a separate WebRTC measurement, serve [the playground](examples/deploy/README.md), open the two-tab lab and compare RPC duration with and without added delay. Report the selected path alongside your results.

## SCTP retry traffic under repeatable loss

Run the [loss example](webrtc/rust/examples/sctp_loss.rs) from the repository root.

    cargo run --release --manifest-path webrtc/rust/Cargo.toml --example sctp_loss

Two in-memory associations exchange 1,000 flights of ten ordered 128-byte messages. The simulated link takes 20 ms each way. Every tenth flight loses its first chunk. The sender sees nine new gap reports before the first retry can arrive. The example checks the content and order of every delivery.

| Shared SCTP core | Delivered | Dropped | Fast retries | SCTP retry bytes | Duplicate chunks |
|---|---:|---:|---:|---:|---:|
| v0.58.1 | 10,000 | 100 | 300 | 46,800 | 200 |
| v0.59.0 | 10,000 | 100 | 100 | 15,600 | 0 |

To repeat the baseline, copy the same example into a v0.58.1 checkout. These byte counts cover retransmitted SCTP packets before DTLS and IP framing. They describe this specific loss schedule. A lost retry can still trigger timeout recovery.

The [browser network trials](docs/network.json) use Chromium's own SCTP implementation. They measure end-to-end RPC latency through direct ICE and TURN with Linux netem. See [the network harness](browser-test/network-bench.mjs) for the timing and route checks.
