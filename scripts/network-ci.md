# Network tests on a local Linux host

The network tests use the CI tools in the source checkout. The
[relay example](../examples/relay/README.md) also runs from the generated
repository.

Run `make test-turn-topology` with Docker and BuildKit. The build downloads
the tools. The test runs in a disposable container with `--network none`.
It needs network administration and mount capabilities to create isolated
namespaces. Run it only from a trusted checkout.

| Placement | Browser path | What must pass |
| --- | --- | --- |
| Isolated WAN | Chromium → coturn | Forced TURN/UDP and TURN/TCP |
| Home behind two NATs | Chromium → WAN forwarder → outbound WebSocket → coturn | Same modes, both browser allocations seen at the forwarder |

The two browsers share a simulated client network. Each runs as a client
and server for unary, server streaming, client streaming and bidirectional
streaming. Both must use relay candidates. The second case blocks access
to the first server and the home LAN. Packet counters verify that
unsolicited UDP and TCP sent to the carrier address were dropped. The
home agent opens the connection through both routers.

The WebSocket is a local forwarding fixture. It models the network layout
without measuring any commercial tunnel or carrier. The two allocations
on each run use the same coturn server, so their relay addresses can reach
each other locally. A general internet deployment needs a reachable relay
address and UDP allocation range as well as the client listener. Forwarding
only port 3478 does not provide that.

## Direct QR and text invitations

`make test-invite-network` runs the [direct Echo demo](../examples/rendezvous/README.md#text-message-or-qr-invitation)
with Docker networking disabled. Chromium is behind one NAT, the listener
behind two others. The fixture checks global IPv6 on a synthetic link,
explicit IPv4 forwarding, blocked inbound UDP, successful return QR and
a failed return when the carrier changes ports by destination. STUN runs
inside the fixture. No home router, external relay or phone is involved.
The same stage checks text and image import in WebKit, Firefox and Chromium,
plus simulated camera capture and certificate rejection in Chromium.
The separate `make test-invite-ipad` uses a real phone hotspot and reports
same-network results without counting them as internet passes.

## Nightly suite

Use Linux with Docker, Node 22.13+, npm, Chromium for the locked Playwright
version, Rust with Cargo and the `wasm32-unknown-unknown` target,
`wasm-bindgen`, Git, Make, OpenSSL and coturn. The current
checkout supplies the scripts. The suite extracts the committed HEAD to
a temporary directory and installs browser dependencies there.

```sh
make ci-network
make network-dashboard
```

Open [the dashboard on the test host](http://127.0.0.1:8012/). Reload
after a run. It reads up to 90 completed runs and shows per-stage failures,
setup time, unary round trips, echo payload rate and forced recovery time.
Per-direction unary medians use nine calls. Rates use eight sequential
8 KiB echoes. The chart averages the two directions. Recovery time starts
at the router reset and includes the RPC checks. Keep the private run logs
under `.local-ci/network/runs/` off public servers.

```sh
bash scripts/install-network-timer.sh
systemctl --user start grpc-dc-network.service
systemctl --user list-timers grpc-dc-network.timer
systemctl --user disable --now grpc-dc-network.timer  # remove the schedule
```

The persistent user timer runs at 02:45 local time. Without lingering,
missed runs catch up when the user manager starts. The default stages
cover ICE filtering, the browser dashboard, kernel TCP and smoltcp over
a Linux TUN interface, loopback WebRTC, native TLS,
the two TURN placements, packet loss and router resets, and relay failover.
They do not open external tunnels or control phones.

Run the TUN stage separately with `make test-tcp-tun`. It requires a
Linux Docker host with `/dev/net/tun`. The disposable container starts with
only loopback, a read-only filesystem and the NET_ADMIN capability. Each
stack initiates one TCP connection on IPv4 and another on IPv6. The test
exchanges a 256 KiB body in both directions on each connection and checks
FIN and handshake counters per family. No host routes change.

Optional entries in `~/.config/grpc-dc/network.env` enable external tests.
Use absolute paths and configure only authorized endpoints.

- `INTERNET_SSH_HOST` selects a [prepared offsite Chromium peer](ci-mobile.md#unattended-browser-peer).
- `TURN_ICE_FILE` selects a relay provider. Refresh expiring credentials before
  each run. Use `make test-turn-provider` for a one-off test with two local
  Chromium peers forced through the supplied relay.
- With both options set, `INTERNET_RELAY=1` additionally sends the temporary
  ICE credentials to the trusted SSH peer for a two-host relay test. Leave
  this unset unless both hosts are authorized to use those credentials.

## Internet checks with a temporary server

Use a provisioned, trusted SSH host with the [Chromium peer](ci-mobile.md#unattended-browser-peer)
installed. The commands below do not create, manage or delete cloud resources.
For a disposable host, arrange deletion after the run and verify it in the
provider dashboard. Keep any forwarding endpoint restricted to the test peers.

```sh
export INTERNET_SSH_HOST=offsite
node browser-test/cellular.test.mjs --ssh
TURN_ICE_FILE="$HOME/.config/grpc-dc/ice.json" make test-turn-offsite
```

The first command verifies a direct public path and signed mesh recovery.
The second forces a relay on both browsers. Use an ICE file for the public
listener, then repeat with the forwarded listener. Each must support two
distinct client allocations. Set `INTERNET_REPORT` to a private JSONL path
to capture timings. Only the direct path requires STUN and disjoint public
IPv4 addresses. Both legs check the selected ICE pair.

For native WebRTC Direct, use Python 3 on Linux and set the endpoint to an
IPv4 address and port. The credential file contains the username and password
on separate lines. For a paired relay, provide listener credentials and set
`TURN_DIAL_FILE` to a second file with the dial role. For coturn, one test
credential can work for both roles.

```sh
GRPC_DC_RELAY_ADDR=127.0.0.1:5349 GRPC_DC_RELAY_TRANSPORT=tls \
  GRPC_DC_RELAY_TLS_NAME=turn.example GRPC_DC_RELAY_CA=/private/turn-ca.pem \
  GRPC_DC_RELAY_CREDENTIALS=/private/turn-login make test-turn-native
```

For UDP or plain TCP, use `udp` or `tcp` with the matching listener port.
The native client and server run locally and force the given relay. The
first reply time includes setup. Total time includes all four RPC modes.

## Two phones on different networks

Use two devices on different carriers with Wi-Fi disabled. Run
`npm ci --prefix browser-test` once for the host commands. Point an
authorized HTTPS tunnel with WebSocket support at `127.0.0.1:8098`.
Use its exact HTTPS origin without a path or trailing slash.

```sh
CARRIER_PORT=8098 CARRIER_ORIGIN=https://your-test-host.example make test-carriers
```

Open one complete private link per phone within ten minutes. Leave both
pages visible. Invitations are single-use. Direct mode uses public STUN,
requires different public IPv4 addresses, and checks selected UDP routes.
Different addresses alone do not identify mobile providers. A direct failure
can be expected on restrictive networks. For handoff on a single iPad use
[the separate Safari procedure](ci-mobile.md#internet-checks).

To test relay paths only, use temporary ICE credentials in a private file
outside the checkout. The test distributes them to both admitted browsers.
Never supply provider API keys or a relay signing secret.

```json
{"iceServers":[{"urls":["turn:turn.example:3478?transport=udp","turn:turn.example:3478?transport=tcp","turns:turn.example:5349?transport=tcp"],"username":"temporary-user","credential":"temporary-password"}]}
```

```sh
TURN_ICE_FILE="$HOME/.config/grpc-dc/ice.json" CARRIER_PORT=8098 \
  CARRIER_ORIGIN=https://your-test-host.example \
  node browser-test/carrier.test.mjs --phones-relay
```

The driver tries the first URL for each supplied transport. Include both
UDP and TCP to compare them. To run direct and relay checks together, set
`TURN_ICE_FILE` with `make test-carriers`. Stop any manually opened tunnel
after the run.

### Optional LocalXpose signaling

The separate Docker target pins the CLI and accepts a read-only token
file. Obtain the token through [LocalXpose](https://localxpose.io/docs),
store it outside the checkout with mode 0600 and run in a private terminal.

```sh
LOCLX_TOKEN_FILE="$HOME/.config/grpc-dc/loclx.token" make test-carriers-localxpose
```

The command opens a temporary HTTPS tunnel for the two-phone page and
signaling. It prints two private links and shuts down the tunnel when the
room ends. The dashboard stays local. This target does not forward TURN.
[LocalXpose plans](https://localxpose.io/pricing) distinguish HTTP and HTTPS
from paid raw UDP and TCP forwarding. For manual setup use
`loclx account login`, then `loclx tunnel http --to 127.0.0.1:8098` and
the host commands above.

## Dedicated paired relay

For native Direct peers using the [paired relay](../examples/relay/README.md),
put the matching `dc-relay` binary on PATH. Use a private random signing
secret of at least 32 characters, a service allowlist, and a certificate
chain and key for your relay name.

```sh
PAIRED_BIND=127.0.0.1:3478 PAIRED_PUBLIC=127.0.0.1:3478 \
  PAIRED_SECRET_FILE=/private/relay-secret PAIRED_CERT=/private/chain.pem \
  PAIRED_KEY=/private/key.pem GRPC_DC_RELAY_SCOPES=echo \
  node scripts/paired-listener.mjs
```

This example stays on loopback. On a provisioned host, set the bind address
to the intended interface and advertise its reachable IPv4 endpoint.
Both roles must reach the same worker. UDP and TLS over TCP can share a
port number. For a raw TCP forwarder, configure the externally reachable
endpoint before startup and use the certificate name in
`GRPC_DC_RELAY_TLS_NAME` on both clients. Set `GRPC_DC_RELAY_CA` for a
private CA. This service uses virtual paired allocations. Use coturn for
general WebRTC destinations.
