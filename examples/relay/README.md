# Reach a listener behind NAT

Use this when the server cannot receive the first ICE check or Direct
handshake. The listener opens an outbound UDP allocation before it has any
clients. Each dialer opens another allocation on the same relay IP. The
application still authenticates RPCs, and the client still pins the original
DTLS certificate.

The built-in service implements a paired IPv4 UDP subset of TURN. Its relay
addresses are virtual. Only opposite roles in the same service can exchange
data, and both allocations must live on the same instance. Standalone
`dc-relay serve` needs a reachable IPv4 address and one public UDP port.
For general TURN destinations use a separate TURN deployment and the
existing client APIs.

The optional [mesh controller](../mesh/README.md) can front the paired
service with TCP/TLS and UDP on one port. Allocations still relay UDP.
This mode requires the Node controller and a `dc-relay` build with `pipe`.
For networks that block outbound UDP, see the
[transport options](../mesh/README.md#transports-and-admission).
The [dedicated paired listener](../../scripts/network-ci.md#dedicated-paired-relay)
can also serve UDP and TLS without a mesh directory.

## Run a local relay

Build from the repository root. Use separate shells for the relay, listener
and dialer. For a public deployment, replace the relay IP with a reachable
address on the relay host. Keep the service target on loopback.

```sh
cargo build --release --manifest-path webrtc/rust/Cargo.toml --bin dc-relay --example direct_sidecar
export PATH="$PWD/webrtc/rust/target/release:$PATH"
umask 077
export GRPC_DC_RELAY_SECRET="$(openssl rand -hex 32)"
keys=$(mktemp -d)
echo "$keys"
dc-relay issue echo listen 3600 > "$keys/listen"
dc-relay issue echo dial 900 > "$keys/dial"
dc-relay serve 127.0.0.1:3478
```

Keep the signing secret on the trusted issuer and relay only. Issue separate
credentials for each client. Deliver the two-line files over an authenticated
channel and keep them out of the repository. Credential lifetime is 1 to
86400 seconds and limits session duration. Rotate the listener file by atomic
rename before expiry. Rotation replaces the allocation and requires clients
to reconnect. The dialer reads its file for each relay attempt.

The defaults are 256 allocations, four allocations per credential, a 600 s
lease and 4194304 payload bytes/s per allocation counting both directions.
Configure `GRPC_DC_RELAY_LIMIT`, `GRPC_DC_RELAY_LIFETIME` (2 to 3600 seconds)
and `GRPC_DC_RELAY_BYTES_PER_SECOND` on the relay. Set
`GRPC_DC_RELAY_PER_CREDENTIAL` to change the allocation limit per credential
and `GRPC_DC_RELAY_SCOPES=echo,chat` to restrict services. The server drops excess
payload and rejects excess allocations. These limits only cover allocated
traffic. Apply network rate limiting at public ingress.

## Expose a listener

For an existing UDP rendezvous or Direct server on port 4001 run

```sh
export GRPC_DC_RELAY_ADDR=127.0.0.1:3478
export GRPC_DC_RELAY_CREDENTIALS=/path/to/listen
dc-relay expose 127.0.0.1:4001
```

Alternatively the shared Rust sidecar can manage the allocation itself for
any of the 16 generated runtimes. Start the language server on a framed TCP
transport at 127.0.0.1:50061. Set the same two variables as above and run

```sh
export GRPC_DC_RELAY_MODE=auto
direct_sidecar listen --udp 0.0.0.0:4001 --tcp 127.0.0.1:50061
```

Use `rendezvous` in place of `listen` for browsers. Bind loopback to restrict
direct access to local callers. Otherwise publish a reachable host in place
of the wildcard. Both `auto` and `relay` enable listener allocation. Unset
mode keeps the original behavior. The shared policy lives in
`webrtc/rust/src/relay/config_gen.rs`.

Publish each `RELAY ip:port` as a separate endpoint alongside the original
descriptor or multiaddr through your authenticated discovery service.
Remove it on `WITHDRAW` or process exit. The supervisor refreshes the lease
and permission, retries with backoff, and emits a new address on recovery.
Discovery updates are the application's responsibility. Up to 128 peers
share one listener allocation. Each has a connected local UDP socket which
expires after 90 seconds of inactivity. Keep long-lived sessions active.
A local server sees loopback addresses, so enforce application authentication
even for loopback callers.

## Dial

For native clients use the original multiaddr and its certificate hash.
Replace the sample endpoint with the latest RELAY value.

```sh
export GRPC_DC_RELAY_ADDR=127.0.0.1:3478
export GRPC_DC_RELAY_CREDENTIALS=/path/to/dial
export GRPC_DC_RELAY_ENDPOINT=127.0.0.1:49152
export GRPC_DC_RELAY_MODE=auto
direct_sidecar dial --multiaddr "$MULTIADDR" --tcp 127.0.0.1:50062
```

Connect the generated client to the local framed TCP port. For browsers,
provide only temporary dial credentials, read from the two lines in order.

```js
const channel = await rendezvousChannel(descriptor, {
  mode: "auto", directTimeoutMs: 3000,
  relay: { host, port, iceServers: [{ urls: "turn:127.0.0.1:3478", username, credential }] },
});
console.log(channel.route);
```

`auto` tries direct first. `relay` skips that attempt. Fallback happens during
connection setup and never replays RPCs. Existing browser options continue
to work when mode is omitted. Browser stats may show a peer-reflexive local
candidate because the bridge changes the mapped address during ICE.

For coturn, use its credentials on both sides, allow relay-to-relay traffic
on the same IP, and publish the actual allocated endpoint. Coturn enforces
its own access policies. Service and role isolation described above apply
only to the built-in relay.

## Observe and verify

Prefix a command with `grpc-dc-monitor --` to see allocation capacity,
traffic and denials on the relay, control latency on the listener, or setup
time and fallback reason on the native dialer. Under supervision, address
announcements move to stderr. See [local monitoring](../monitoring/README.md).
The relay library can also be embedded by driving `Relay::poll` and reading
`Relay::usage` from one thread.

Run `cargo test --manifest-path webrtc/rust/Cargo.toml --test relay` for
authorization and quota checks.
