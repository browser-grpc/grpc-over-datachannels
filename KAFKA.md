# Kafka over gRPC

## Broker compatibility

The native client and proxy require Kafka Metadata API 3 version 9.
Integration tests passed with Apache Kafka 4.3.1 and Redpanda 26.3.2.
Redpanda 25.2.12-rc1 advertised a maximum of version 8 and rejected
the Metadata request. Check broker support if you see `broker max 8`.

## Which Kafka package do I need?

Three names, three different jobs — do not use them interchangeably:

- **I want Kafka inside my own process** (Rust, C, or Python; no
  gRPC, no extra processes) → **kafka-native**, the in-process
  Kafka protocol client library (crates.io/PyPI `kafka-native`).
- **I want my application or browser to call Kafka through
  generated clients in my language** → **kafka-grpc**, the
  generated `grpcdc.kafka.v1` client stubs for your ecosystem
  (`kafka-grpc` on npm/PyPI/crates.io/Maven/NuGet/pub.dev/
  RubyGems/LuaRocks/Packagist, depending on `grpc-dc`). These are
  client stubs only — not the Kafka protocol implementation.
- **I need to expose a broker to those clients** → run
  **kafka-proxy**, the gateway that serves the `grpcdc.kafka.v1`
  gRPC service and speaks the Kafka binary protocol to Apache
  Kafka or Redpanda.

Rule of thumb: embedded application → `kafka-native`; service
access from any language or browser → `kafka-grpc` clients plus
a `kafka-proxy` to connect them to the broker.

`proto/kafka.proto` (`grpcdc.kafka.v1.Kafka`) exposes a Kafka
cluster through the generated gRPC clients of every supported
language, browser and native. A single Rust proxy terminates
the generated service and speaks the Kafka binary protocol to
Apache Kafka (KRaft) or Redpanda, negotiating API versions per
connection.

## Getting libkafka_native

Every language's native wrapper loads one shared library,
`libkafka_native` (the Rust `kafka-service` cdylib). Get it
for your platform from the kafka-native repo's release
assets — `libkafka_native-<linux-x64|linux-arm64|darwin-arm64>.tar.gz`
(library + `kafka_native.h`):

https://github.com/browser-grpc/kafka-native/releases

Or build it: `cargo build --release` in `crates/kafka-service`
of that repo (artifact is `libkafka_service.*`; rename/copy
to `libkafka_native.*`). Python (PyPI) and Node (npm
`@browser-grpc/kafka-native`) bundle it per platform; other
wrappers find it via `GRPC_DC_KAFKA_NATIVE_LIB` /
`GRPC_DC_KAFKA_NATIVE_JNI` or the loader path.
## Run the proxy

```sh
docker build -f docker/kafka-proxy.Dockerfile -t kafka-proxy .
docker run --rm kafka-proxy --tcp 0.0.0.0:50201 --broker kafka:9092
```

Or from the published image:

```sh
docker run --rm ghcr.io/browser-grpc/kafka-proxy:latest \
  --tcp 0.0.0.0:50201 --broker kafka:9092
```

Modes: `--stdio` (length-prefixed framing on stdin/stdout),
`--tcp ADDR` (the same framing over TCP, for any generated
client's sidecar transport), and `--webrtc-direct ADDR`
(gRPC over a WebRTC DataChannel).

Broker security: `--sasl-plain USER PASS`,
`--sasl-scram-sha-256 USER PASS`, or
`--sasl-scram-sha-512 USER PASS`; TLS via `--tls-ca-cert PEM`
or `--tls-insecure-skip-verify` (the image is built with TLS
support enabled).

## Service surface

- `Metadata`, `ListOffsets`, `CreateTopics`, `DeleteTopics`.
- `Produce` / `Consume` (server-streaming): per-partition
  ordering, offset resume, null-vs-empty record keys,
  `read_committed`, gzip/snappy/LZ4/zstd compression.
- Producer sessions: idempotent produce and transactions
  (commit/abort, transactional consume-produce).
- Consumer groups: range/roundrobin assignment, static
  membership with fencing, committed-offset resume,
  out-of-range auto-reset, and transparent reconnect after
  a broker restart.
- Multi-broker clusters route produce/fetch to the partition
  leader discovered from metadata.
