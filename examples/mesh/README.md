# Mesh discovery and recovery

This optional, experimental Node 22.13+ controller coordinates native servers,
browser clients and the Rust paired relay. It is off by default. Each of the
16 native runtimes can use the same controller and sidecar. The application
continues to own authentication, TLS, discovery consent and RPC retry policy.

## Try two nodes locally

Run from the extracted project or repository root. Install QR dependencies
once, then start the two processes in separate terminals. Choose separate
private state directories and keep them outside any served tree.

```sh
npm ci --prefix examples/mesh --ignore-scripts --omit=optional
export GRPC_DC_MESH_ENABLED=1 GRPC_DC_MESH_ADVERTISE=1 GRPC_DC_MESH_QR=1
GRPC_DC_MESH_STATE="$HOME/.grpc-dc/a" GRPC_DC_MESH_PORT=3478 node examples/mesh/main.mjs
```

```sh
export GRPC_DC_MESH_ENABLED=1 GRPC_DC_MESH_ADVERTISE=1 GRPC_DC_MESH_QR=1
GRPC_DC_MESH_STATE="$HOME/.grpc-dc/b" GRPC_DC_MESH_PORT=3479 node examples/mesh/main.mjs
```

Open both printed loopback dashboards. On A, select **Show invitation**.
On B, scan a photo or paste the code, review the public key and compare
it with A over a trusted channel. Select **Trust and join**. Repeat in the
other direction. Select **Recheck now** if needed. An initial bootstrap
hint lets a node try a fresh handshake. Only verified records go into the
shared directory. A loopback check demonstrates the protocol locally.
Internet reachability requires a peer on another network.

The dashboard shows the last verified TCP and UDP addresses, relay state,
misses, recoveries and active contacts. Filter the topology and select a
peer to inspect its route and connection health. The recovery history keeps
the latest 64 events in memory. Heartbeat changes last until restart.
When launched under grpc-dc-monitor the controller emits aggregate counts
on stdout. The dashboard URL goes to stderr. Keys and addresses stay out of
the monitor stream.

## Joining through a single seed

Set `GRPC_DC_MESH_SEEDS` to a private file containing one invitation from
a reachable TCP member, a saved `.png` QR of that invitation, or join it through
the dashboard. A PNG needs `npm ci --prefix examples/mesh --omit=optional`.
Use a signed mesh join code, distinct from a direct RPC endpoint invitation. In invite mode
the seed must also trust the joining key. In a private or ZK group both
participants need the same membership configuration.

One authenticated connection exchanges both nodes' current directories.
By default a snapshot carries up to 128 signed records in pages of 16. The exchange
signature covers all pages in order. Each recipient checks the original
publisher's signature, membership, expiry and sequence before accepting a
record. Later withdrawals replace older addresses. Unverified bootstrap
hints are never forwarded. Browser and native client assistance remains
limited to 16 recent records per call.

In invite mode, compare unfamiliar keys under **Suggested by peers** with
their owners. Select **Trust this key** to pin a contact. Pending suggestions
stay in memory and are never dialed or forwarded. Private and ZK groups
accept valid member records automatically.

One seed can introduce everyone it knows. Nodes periodically exchange
updates with up to three rotating peers so that changes propagate beyond
one hop. Inbound reachability checks use separate probes. A partitioned
or stale seed may have an incomplete view. Discovery cannot guarantee
that every known address is reachable from every other network. Each
node counts replay state against its peer limit.

For larger groups set `GRPC_DC_MESH_MAX_PEERS` on each node (16–2048).
Above 128 the controller enables incremental sync. For smaller groups set
`GRPC_DC_MESH_INCREMENTAL=1` to opt in. Two compatible nodes exchange a
snapshot and then only changes, including withdrawals. A changed sync
epoch triggers a fresh snapshot. Allow for the smallest peer limit when
planning the group. The default `GRPC_DC_MESH_SYNC_LIMIT=120` limits sync
requests per source IPv4 address per minute. Devices behind one NAT share
this budget.

## Reachability

Each environment name below takes the prefix `GRPC_DC_MESH_`.

| Setting | Default | Purpose |
| --- | --- | --- |
| ENABLED | 0 | Set to 1 to run the controller. The builder can set this in app.json. Set to 0 to override the generated setting. |
| ID / STATE | local / ~/.grpc-dc/mesh/ID | Mesh label and private directory for a pseudonymous signing key, sequence numbers, pinned keys and cached contacts. Use one process per directory. |
| BIND / PORT | 127.0.0.1 / 3478 | IPv4 listener. TCP and UDP share the local port. Set 0 to choose a free port. |
| DASHBOARD | 0 | Loopback HTTP dashboard port. |
| CERT / KEY | unset | TLS certificate chain and private key paths. Required on non-loopback interfaces. Peers pin the signed certificate digest. |
| ADVERTISE / QR / CLIENT_ASSIST | 0 | Separate consent switches for sharing addresses, showing and importing invitations, and exchanging contacts via an application client. |
| SEEDS | unset | Private text file with one trusted invitation per line or a single QR PNG. |
| DISCOVERY | auto | Use configured STUN servers or explicit addresses. Choose static, stun, pcp or pmp to force a mechanism. |
| STUN / TCP_STUN | unset | Up to four comma-separated IPv4:port UDP servers and one optional TCP STUN server. |
| UDP / TCP | unset | Explicit candidate IPv4:port for a manually forwarded listener. |
| GATEWAY | unset | Router IPv4:port, usually port 5351. PCP and NAT-PMP require explicit selection and advertising consent. |
| HEARTBEAT / TCP_HEARTBEAT | 15 / 30 | UDP refresh and signed peer sync intervals in seconds. |
| VERIFY_INTERVAL / FAILURE_THRESHOLD | 60 / 3 | Seconds between inbound challenges and consecutive failures before recovery. |
| TTL | 120 | Record lifetime in seconds. Keep clocks synchronized. |
| RELAY / BINARY | off / dc-relay | Choose serve, external or auto. Supply the binary path if needed. |
| TARGET | unset | Loopback UDP listener to expose through a separately configured relay. |
| RPC | 0 | Share the generated authenticated HTTP or signaling route over the verified TLS endpoint. |
| PRIVACY | invite | Manually pin contacts, configure a private group or require ZK membership. |

Example for two distinct IPv4 networks with manually forwarded ports.
Supply real addresses and a TLS certificate. Ensure both hosts can reach
one another for the initial exchange, or use a reachable seed.

```sh
export GRPC_DC_MESH_ENABLED=1 GRPC_DC_MESH_ADVERTISE=1 GRPC_DC_MESH_QR=1
export GRPC_DC_MESH_BIND=0.0.0.0 GRPC_DC_MESH_PORT=3478
export GRPC_DC_MESH_CERT=/secure/fullchain.pem GRPC_DC_MESH_KEY=/secure/privkey.pem
export GRPC_DC_MESH_UDP=203.0.113.8:3478 GRPC_DC_MESH_TCP=203.0.113.8:3478
node examples/mesh/main.mjs
```

The example address is reserved for documentation and will be rejected.
UDP STUN uses the listener socket. Inconsistent replies suppress the
automatic UDP candidate. TCP STUN tries to reuse the listener's local port.
Some operating systems reject that bind. In that case, the controller can
test the same port on the observed IP, or use an explicit mapping. No TCP
mapping is inferred from the UDP port. PCP and NAT-PMP renew each lease
independently and request deletion on orderly shutdown.

A peer opens a fresh TCP connection or sends a new UDP challenge to the
requester's observed source IP and candidate port. It must return the
corresponding random value held by that listener. Same-public-IP witnesses
are excluded. Verification describes a point in time and a particular path.
Firewalls, carrier NAT and endpoint-dependent mappings can still prevent
other clients from reaching it. TCP-only peers can bootstrap discovery.
UDP-only nodes still need an outbound connection to a TCP mesh peer.

When a mapping changes the controller drops the old address and checks the
new candidate. Repeated failed checks invalidate leases, restart the relay
worker as needed and retry with backoff capped at 60 seconds. Signed
withdrawals supersede older advertisements. Disconnected contacts age out.
A pinned seed can still be tried privately after its record expires. A
fresh authenticated response is required. An isolated server needs a
reachable seed or a client with a working route to it. In-flight streams
may fail during outages. Reconnect the application without automatically
replaying writes.

## Carrier-grade NAT

A home gateway may have a shared IPv4 address in `100.64.0.0/10`. The
controller filters out that range. A UDP STUN response can still show a
public carrier address. The mesh advertises a listener only after a fresh
inbound check from a peer succeeds. A silent return path leaves outbound
directory sync available. A local router mapping cannot open the carrier's
firewall.

For a WebRTC Direct listener behind both NATs, start the Direct sidecar on
loopback and give the mesh controller the following settings in addition to
the TLS, membership, advertising and seed settings above.

```sh
export GRPC_DC_MESH_DISCOVERY=stun GRPC_DC_MESH_STUN="$STUN_ADDRS"
export GRPC_DC_MESH_RELAY=auto GRPC_DC_MESH_TARGET=127.0.0.1:4001
export GRPC_DC_RELAY_ADDR="$PUBLIC_RELAY" GRPC_DC_RELAY_CREDENTIALS="$LISTEN_FILE"
```

Use numeric IPv4:port values for the public paired relay and one or more
comma-separated STUN servers. Use a short-lived listen credential file.
Keep the Direct sidecar's own relay supervisor disabled when the mesh
controller owns the allocation. The remote client needs the same public
relay, its own dial credential file, the original Direct certificate pin
and the latest signed `allocation` from the directory. Set
`GRPC_DC_RELAY_ENDPOINT` to that allocation for a fresh dial. The default
transport requires outbound UDP. A relay-only node still needs an outbound
path to a TCP seed for the directory.

## Trusted relay selection and Direct recovery

Build the workers in a source checkout or a generated kit with relay or
reconnection support. Put the binaries on the controller's search path.

```sh
cargo build --release --manifest-path webrtc/rust/Cargo.toml --bin dc-relay --example direct_sidecar
export PATH="$PWD/webrtc/rust/target/release:$PWD/webrtc/rust/target/release/examples:$PATH"
```

Keep a private JSON file on each host. Add one entry for each authorized
provider (up to 32). Replace the placeholder with its verified 59-character
mesh public key. Use the provider's TLS name and optionally its private CA
bundle. Give the server a `listen` file and the client a separate `dial`
file. Both must authorize the same service at that provider. For example,
the server's file could contain

```json
[
  {
    "id": "REPLACE_WITH_PROVIDER_PUBLIC_KEY",
    "listen": "/secure/relay-a.listen",
    "name": "relay-a.example",
    "ca": "/secure/relay-a.pem"
  }
]
```

On the client, replace the `listen` property with `"dial": "/secure/relay-a.dial"`.
Provision and rotate the two-line credentials outside the mesh. Trust the
provider records locally or use a membership group. A signed suggestion
alone cannot authorize a new provider.

For the server, start the Direct listener on loopback port 4001 with
`GRPC_DC_RELAY_MODE=direct`. Add the following settings to the advertising
controller's configuration. Omit the static relay address and credentials.

```sh
export GRPC_DC_MESH_PROVIDERS=/secure/server-providers.json
export GRPC_DC_MESH_POOL=1 GRPC_DC_MESH_RELAY=external
export GRPC_DC_MESH_TARGET=127.0.0.1:4001 GRPC_DC_MESH_TRANSPORT=auto
```

The pool scores available providers by measured latency, reported occupancy
and recent failures. It skips full providers for new allocations and keeps
a healthy lease. A withdrawal or failed lease triggers reselection with
backoff. Use `RELAY=auto` to prefer a verified direct UDP listener when
available. Advertisements include the provider, transport and allocation
address. Keep the providers' secrets and credential files out of the ZIP.

On a client with access to the same directory, pin the service's mesh key
and original Direct multiaddr including its certificate hash.

```sh
export GRPC_DC_MESH_PROVIDERS=/secure/client-providers.json
export GRPC_DC_MESH_RECONNECT=1 GRPC_DC_MESH_TRANSPORT=auto
export GRPC_DC_MESH_FOLLOW="$SERVER_KEY" GRPC_DC_MESH_MULTIADDR="$SERVER_MULTIADDR"
export GRPC_DC_MESH_DIAL=127.0.0.1:50062
```

Connect the native framed TCP client to port 50062. The controller starts
`direct_sidecar` (override with `GRPC_DC_MESH_SIDECAR`) and prepares a fresh
DTLS connection when a replacement paired allocation is announced. The local
port stays fixed. Existing streams can close and the application decides
which calls to retry. Browser HTTP and DataChannel clients manage their
own connection lifecycle.

### Transports and admission

`GRPC_DC_MESH_TRANSPORT` defaults to `udp`. Set `auto` to try UDP then
certificate-verified TLS on public providers, or `tls` to require TLS.
Loopback tests can use TCP without a certificate. A dedicated static relay
can explicitly select `tcp` or `udp-tcp` for plaintext TCP or UDP followed
by plaintext TCP. Use these only on trusted paths. Public mesh directory
connections require TLS. For standalone Rust workers select one transport
with `GRPC_DC_RELAY_TRANSPORT=udp|tls|tcp`. For TLS set
`GRPC_DC_RELAY_TLS_NAME` and, for a private CA, `GRPC_DC_RELAY_CA`.

| Controller setting | Default | Worker override |
| --- | ---: | --- |
| `GRPC_DC_MESH_CAPACITY` | 256 allocations | `GRPC_DC_RELAY_LIMIT` |
| `GRPC_DC_MESH_PER_CREDENTIAL` | 4 allocations | `GRPC_DC_RELAY_PER_CREDENTIAL` |
| `GRPC_DC_MESH_BANDWIDTH` | 4194304 bytes/s per allocation | `GRPC_DC_RELAY_BYTES_PER_SECOND` |

To admit only named services, set `GRPC_DC_RELAY_SCOPES=echo,chat` on
the provider. Each allocation still requires a valid scoped credential.

## Local recovery tests

From the Linux source checkout with Docker and Cargo, run
`make test-mesh-cgnat`. The image build installs test tools. The test runs
offline with a read-only checkout and five isolated network namespaces.
It needs Docker network and namespace administration capabilities.

The test routes a subscriber through home and carrier NATs, drops inbound
probes and checks a separate client can learn the relay allocation from
one seed. It then clears both routers' connection tables, changes the
carrier's public IP and assigns different UDP ports for two STUN
destinations. It also blocks outbound TURN/UDP. The client must learn a
fresh allocation over verified TURN/TLS. To test a dedicated plaintext TCP
relay instead, run `CGNAT_TRANSPORT=tcp make test-mesh-cgnat`.
All four Echo RPC modes run before and after the change
with new connections. The test uses a 10-second TURN lease and shorter
heartbeat intervals. Its timings describe the fixture only.

* `MESH_FAULT_ROUNDS=20 make test-mesh-soak` alternates providers through
  outages and withdrawals. The default is 12 rounds, with a range of 1–20.
* `make test-mesh-home` needs the Rust WASM build tools, Node on both
  machines and a trusted LAN peer reachable over SSH as `grpc-dc-mobile`.
  Override with `MOBILE_SSH_HOST` and `MOBILE_SSH_CONFIG`. Google and
  Cloudflare STUN see the source address of three probes from one UDP
  socket over 30 seconds. SSH transfers temporary files and signaling.
  RPC data travels over LAN DataChannels in both directions. The test
  leaves router settings alone. Matching mappings cannot establish inbound
  Internet reachability or rule out carrier NAT.
* `make ci-mesh-mobile` checks signed contact transfer and recovery in
  mobile browsers on the local Mac test host. The full `make ci-mobile`
  includes this check. Simulators do not test a carrier connection.

### Physical iPad over cellular

Run these optional checks from a source checkout on the home network.
Install the browser dependencies with `npm ci --prefix browser-test` and
install Chromium and WebKit with Playwright. The local fixture
`make test-mesh-cellular-local` tests the address filters and both RPC
directions without a device or public STUN.

1. Pair one physical iPad over USB with the Mac configured for
   local mobile CI (SSH alias `grpc-dc-mobile`). The Mac needs Python 3,
   SafariDriver and the `idevice_id` and `ideviceinfo` tools from
   libimobiledevice. Enable Safari remote automation on the Mac and
   [Web Inspector and Remote Automation on the iPad](https://developer.apple.com/documentation/safari-developer-tools/ios-enabling-webdriver).
2. Leave the iPad unlocked. With both hosts on home Wi-Fi,
   `make test-mesh-ipad-wifi` checks that Safari can reach Chromium and
   both see a common public IPv4 address. Then connect the iPad to the
   iPhone's Personal Hotspot. This uses cellular data. Both browsers
   send STUN requests to Google and Cloudflare.
3. Run `make test-mesh-cellular` or set `CELLULAR_ROUNDS=3` to negotiate
   three fresh connections in one session (range 1–10). The test requires
   different public IPv4 addresses and exchanges only UDP server-reflexive
   candidates. IPv6-only networks and networks blocking STUN cannot pass.
4. For a network change, make sure the iPad can auto-join home Wi-Fi.
   Start `make test-mesh-handoff` on the hotspot. When prompted, turn
   off Personal Hotspot on the **iPhone**. Leave Safari running on the
   iPad. [Safari can block system gestures during automation](https://webkit.org/blog/9395/webdriver-is-coming-to-safari-in-ios-13/).
   Press Enter within four minutes once the iPad rejoins home Wi-Fi.
   The second connection requires a shared public IPv4 address and
   permits LAN candidates. The test retries ICE gathering for up to
   90 seconds while the home connection settles. It never replays an RPC.

SSH and USB carry the test code, signaling and driver commands. Chromium
and Safari each run all four Echo RPC modes. Safari holds a signed test
contact in memory between calls and sends it back over the DataChannel.
An isolated controller on the home host uses it to rejoin a local mesh.
The handoff check creates a fresh peer connection. In-flight streams can
close. These tests do not establish unsolicited inbound reachability,
identify a carrier NAT type or exercise a public TURN relay. The test
closes its Safari session and deletes the temporary mesh state on exit.

## Authentication and privacy

Invitations use `grpc-dc://join/` followed by a base64url encoded protobuf
with an Ed25519 signature. They contain the mesh label, public key, endpoints,
sequence, timestamps and optional membership material. Use trusted channels
to compare public keys. A signature alone cannot establish trust in an
unfamiliar identity. Treat QR images and caches as sensitive. The QR code
does not contain credentials, signing keys, a JWT or a roster. Disclosure of
an IP address or a stable pseudonym can link sessions.

* **invite** requires a local trust decision for each new peer. An assisting
  client can update previously trusted identities.
* **private** accepts records authenticated by a shared random
  `GRPC_DC_MESH_SECRET` of at least 32 characters. Provision it out of band.
  Any holder can introduce keys. Keep this secret separate from TURN credentials.
* **zk** uses a Semaphore proof that binds a pseudonymous node key to a
  configured group root. The proof is reusable only for that node key.
  The mesh-specific nullifier is linkable within a group. This proves group
  membership, without attesting to personhood or uniqueness.

To use ZK, install optional dependencies and create one identity per participant.
The last command prints the public commitment. Exchange only commitments.

```sh
npm ci --prefix examples/mesh --ignore-scripts
node examples/mesh/zk.mjs "$HOME/.grpc-dc/circuits"
node examples/mesh/main.mjs enroll "$HOME/.grpc-dc/member"
```

The installer checks both pinned artifact digests. Set `GRPC_DC_MESH_IDENTITY`
to the private member file, `GRPC_DC_MESH_ARTIFACTS` to the circuit directory
and `GRPC_DC_MESH_ROSTER` to the same ordered JSON array of 2–1024 distinct
decimal commitment strings on every member. Set `GRPC_DC_MESH_PRIVACY=zk`.
Restart with an updated roster to change group membership.

## Relay and generated applications

Build the shared worker from the repository or a relay-enabled ZIP.

```sh
cargo build --release --manifest-path webrtc/rust/Cargo.toml --bin dc-relay
export GRPC_DC_MESH_BINARY="$PWD/webrtc/rust/target/release/dc-relay"
```

For **serve**, configure a separate `GRPC_DC_RELAY_SECRET` and issue short-lived
listen and dial credentials as described in the relay guide. The verified
listener handles TURN over UDP and TLS on the same numeric port. Plain TCP
is available in loopback tests. Both sides use paired UDP allocations on
the same instance. This does not provide general TCP allocations. Use
network-level ingress limits. For **external**, set `GRPC_DC_RELAY_ADDR`,
`GRPC_DC_RELAY_CREDENTIALS` and the loopback `GRPC_DC_MESH_TARGET`. The
existing supervisor renews the allocation and republishes its virtual
endpoint. **auto** serves when authorized and reachable and uses the
configured external fallback when inbound UDP is unavailable. No relay
secret or allocation password is sent through discovery.

In **Build an app**, enable mesh discovery on a native listener. The generated
Node host starts the controller. **Share RPC over TLS** additionally requires
application authentication, advertising consent and a valid certificate.
The signed TCP address accepts HTTP/1.1 via TLS ALPN for Connect, gRPC-Web
or WebRTC signaling. The browser still needs a trusted certificate matching
the address and an allowed origin. Set `RPC_ORIGIN` to the exact client
origin. App files and metrics stay local. The mesh contact is a discovery
record. Pass the verified service URL to a compatible client.

Enable client assistance only for trusted users. In the generated WebRTC
browser client, enable sharing in Call options, call a connected service,
then call a recovering service in the same tab. The native JS client can
carry records between calls using `GRPC_DC_MESH_CLIENT_CACHE` pointing to
a private file. The generated Discovery.Sync RPC uses the same token check as
the application. All authorized clients of this example can exchange records.
Receivers check signatures, membership, times and sequences locally.
Support for the sidecar across languages does not add automatic browser
cache behavior to arbitrary application code.
