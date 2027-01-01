# Local mobile CI

The simulator jobs use scripts from the source checkout. To build an
app from the generated repository, see the [iOS example](../apps/invite-ios/README.md).

## iOS release coverage

For iOS, count only Safari running in iPhone Simulator on the Mac mini.
Use `make ci-mobile` for the full local run or `make ci-invite-ios` for
the direct connection check. Neither requires a signed app, an Apple
developer account, a physical device or a cellular plan. Native app and
physical iPad results are separate experiments. Android coverage is
tracked independently.

The local Safari run checks invitation image import, all four Echo RPC
modes, reconnection after closing the peer, signed mesh contact transfer
and the authentication and proof flows described below. The eight
samples per runtime measure proof generation. They do not measure
connection reliability.

### macOS download check

On a Mac or a release host with the Mac SSH configuration below,
`scripts/release-e2e.sh` also runs `bash scripts/test-macos-download.sh`.
It sends the generated public export to a temporary directory, installs
the browser test dependencies, and exercises the Chromium tutorial and
npm download. The Mac needs Node.js and npm on PATH or a default nvm
installation. The Mac mini covers Apple silicon. The generated GitHub
workflow runs the same tutorial on Intel macOS and Windows.

### Safari release check

Run `make ci-safari` on the Linux host with the Mac mini SSH alias.
It uses a committed archive and the private LAN only. The job disables
hotspot routing, public discovery, physical devices and Android. It
requires both simulator versions, a LAN IPv4 path and a global IPv6
address on the Linux host that the Mac can send checks to.

Each runtime performs 20 fresh invitation dials. Every dial runs four
Echo RPCs, closes the peer and repeats the calls after reconnection.
Setup runs from the dial action to DataChannel open. Recovery runs from
peer loss to the replacement channel opening. The report uses the median
and nearest-rank p95 across these 20 sessions. Separate scenarios check
the following behavior on each runtime.

- A silent IPv6 socket receives authenticated checks. The same dual-stack
  QR must connect and reconnect via IPv4. The independent LAN IPv6 probe
  remains diagnostic because the return route can fail.
- A local UDP filter withholds packets until Safari returns a signed code
  after at least 1.5 seconds. It discards the existing mapping and changes
  the translated port. Safari must reconnect automatically. The test uses
  the observed LAN endpoint supplied over SSH. This isolates loss and
  recovery from the separate question of public STUN port reuse.
- A generated Connect-DC Echo client must receive an unauthenticated error
  without a token and complete all four modes with a temporary bearer
  token. Each server span must carry the client trace ID and a parent.
  Reconnection must produce a separate trace. The test runs once for
  protobuf and once for DCS1 with the same generated client and server.
  Each DCS1 connection must carry five checked request markers, seven
  request messages and seven response messages in the packed format.
  Only the local DCS1 fixture embeds and initializes the Wasm codec.
- The mesh, proof and paired software authenticator tests must pass.

Open `.local-ci/mobile/safari.html` to compare up to 90 local runs.
`make check-safari-release` validates the latest run for HEAD from its
raw evidence. A failed or incomplete rerun supersedes any previous pass
for that revision. The publishing script also checks the source commit
recorded in the export before making changes. Use `make ci-mobile` for
a shorter development run.

## Running local CI

For the [two-phone carrier test, isolated TURN comparison and nightly dashboard](network-ci.md),
use the network suite from a Linux host.

Run `make ci-mobile` from the source checkout with Node 22.13+ and npm.
The command tests the current commit in a temporary directory. It installs
locked dependencies, builds the proof assets, runs the harness tests and
checks eight samples each in Safari on iOS 18.5 and 27.3. It then runs the paired authentication, proof and transfer
checks with disposable software authenticators. The same gate checks that
each mobile browser transfers a signed contact over a WebRTC DataChannel
and displays the recovered mesh route. Use `make ci-mesh-mobile` to run
only that check.

For live traffic see [Internet checks](#internet-checks). They are opt-in
and can use cellular data.

On Linux, use a trusted SSH alias named `grpc-dc-mobile` in your SSH config
or in `~/.config/grpc-dc/mobile-ssh`. The latter takes precedence for the
default alias. Set `MOBILE_SSH_HOST` and optionally `MOBILE_SSH_CONFIG` to
choose another host. On macOS the command defaults to local simulators.
Keep the host key and identity configuration outside version control.

Install both iPhone simulator runtimes. The default job leaves Android emulators alone. The Mac needs loopback SSH
forwarding for remote runs. See the [mobile setup](../examples/trust/README.md#run-the-mobile-matrix-over-ssh)
for focused checks. Run one job at a time on
the Mac. A lock in the source checkout prevents overlapping local runs.

Each invocation prints its private report directory under `.local-ci/mobile/`.
It retains the run log and any completed JSONL results on failure. Use the
exit status to detect failures. A successful run produces two browser
rows in `mesh-results.jsonl`. The full run also writes two invitation rows to `invitation-results.jsonl`, two device rows
and one paired result to `mobile-results.jsonl`. The command never uploads reports or starts a
hosted pipeline.

## Direct invitations in iOS Simulator

Run `make ci-invite-ios` to test only this path. The full `make ci-mobile`
suite includes it. Install Cargo with the `wasm32-unknown-unknown` target,
the matching `wasm-bindgen` command and npm. On Linux, the test selects
the default private LAN address with `ip route`. Set `DIRECT_LAN` to an
assigned LAN address on other hosts. Allow UDP from the simulator host.

SSH delivers a temporary page and returns test results. Safari imports an
invitation PNG, runs four Echo methods, closes its peer, verifies the same
four methods after reconnection and stops. Inspect
`invitation-results.jsonl`. A simulator shares the Mac network. The LAN
test requires no external STUN service or relay.

For an opt-in cellular check, leave Ethernet connected for SSH and route
the Mac's internet traffic through the phone's Personal Hotspot. Verify
that the Mac and server have distinct public addresses first. Run
`DIRECT_HOTSPOT=1 make ci-invite-ios`. The browser returns its code over
the SSH control link and must establish a direct channel. No SMS is sent.
Add `DIRECT_DIAGNOSE_IPV6=1` to count IPv6 STUN confirmations and ICE
traffic. These diagnostics use Google and Cloudflare STUN and do not
require a successful IPv6 connection for the IPv4 gate. Cellular data
charges can apply.

### Native invitation checks

Run `make ci-invite-native` separately on the Linux runner with a Mac mini.
Follow the [Direct Echo setup](../apps/invite-ios/README.md#local-ci) for
the Rust targets and dedicated signed-out Android emulator. Local CI tests
iOS 18.4 and 18.5 using disposable simulators, then an ARM64 Android APK
on a read-only AVD. Each of the three targets must pass 20
consecutive fresh connections. Check `native-results.jsonl` for the
mode count, UDP port comparison and duration. No account or hotspot is
required.

### Safari IPv6 on the simulator host

Run `make ci-safari-ipv6` for an independent local check on both iOS
versions, or `SAFARI_LOOPBACK_IPV6=1 make ci-safari` to include it in
the full run. With the same environment flag, `make check-safari-release`
also requires that evidence. Standalone results in `loopback.json` never
replace the full report.

The CI host prepares the invitation pages, Wasm cores and dependencies.
The simulator Mac needs Node 22.13+ on PATH or installed under nvm. The
test uses a temporary directory, binds the Echo listener only to `::1`
and sets an empty ICE server list. It requires no external STUN, relay,
network configuration or physical device. Each version must import
three invitation images and reconnect once per image. The check requires
authenticated IPv6 ICE traffic, DTLS packets and all four RPC modes for
direct Echo and for Connect with protobuf and DCS1. The Connect runs also
check bearer rejection, trace parents and DCS1 wire markers.

Loopback and routed LAN IPv6 have separate columns on the dashboard.
Loopback confirms the local IPv6 stack. It cannot establish that two
different hosts can exchange packets through a router.

### Safari LAN IPv6 diagnostic

For a LAN IPv6 diagnosis use `DIRECT_LOCAL_IPV6=1 make ci-invite-ios`.
On a dual-stack LAN with a shared /64, the SSH helper sends twelve
numbered packets each way using the advertised socket. Compare
`native6.toMac` and `native6.toServer` against `ipv6Evidence.authenticated`,
`v6.responses` and `v6.opened`. The returnRoute fields record the prefix length and whether Linux routes replies through a gateway. An IPv4 pass can coexist with a failed
IPv6 diagnostic. No public STUN service is contacted in this mode.
The Safari dashboard separates authenticated ICE requests seen at the
server from responses observed by Safari. If the native probe also shows
traffic only to the server and a gateway return route, check the server's
on-link IPv6 route and the LAN gateway before diagnosing WebRTC.

On a Linux host managed by NetworkManager, use
`DIRECT_LAN_IPV6_ROUTE=1 make ci-safari` to require an IPv6 channel on
both simulators. This opt-in check needs permission to modify the active
interface. When the Mac can reach the server but replies go via a gateway,
it adds an on-link /128 route for the Mac address reported over SSH, waits
for the interface to settle and repeats the probe. It refuses to replace an
existing host route and removes its route after the round. The dashboard
labels this workaround and the report preserves the original packet counts.
It leaves the saved profile and routers alone. After a forced process kill,
check for a remaining host route before retrying.

With `make ci-invite-native`, the same flag **requires** an additional
successful IPv6 session on each iOS runtime.

### Check UDP port reuse without a hotspot

`lanPorts.discoveryShared` counts ports used with both STUN listeners.
A positive count with `reuse: "none"` means discovery agreed across the
two listeners but the authenticated RPC used a different port. Treat a
STUN mapping as a hint until an authenticated check succeeds.

Run `make ci-invite-ports` or include the separate signed-out Android
emulator with `DIRECT_ANDROID_AVD=grpc-dc-api35 make ci-invite-ports`.
Use private IPv4 addresses on the same LAN, with SSH directly to the Mac.
This mode leaves service order and router settings alone. It uses two
local STUN listeners bound on the same host as the RPC listener. They
only answer the SSH host and close with the test. No public STUN service
is used.

Each browser uses the same peer connection for discovery and the RPCs.
The test repeats after reconnecting. In `invitation-results.jsonl`,
`lanPorts.discovery` counts the distinct source ports each STUN listener
observed. `lanPorts.ice` counts source ports on authenticated ICE requests
to the RPC listener. `shared` counts how many of those appeared at both
STUN listeners. No addresses or port numbers are stored in these fields.

A result of `none` means neither STUN listener observed any of the RPC
ports. On this LAN the return code would describe a different endpoint
even before crossing a home or carrier NAT. `observed` means both
listeners saw all of the RPC ports. An intervening NAT can still change
them. Missing observations fail the diagnostic. The LAN test requires
all four RPC modes and reconnection regardless of port reuse.

### Repeatable hotspot test on the Mac mini

Run `make ci-invite-hotspot` from the Linux listener host to require **20
consecutive connections per simulator** on iOS 18.5 and 27.3. The command
uses an archive of HEAD. A first failure ends that simulator's streak,
continues with the next target and fails the job. For every connection
the server binds a fresh UDP socket, generates fresh credentials and
embeds a new invitation as a PNG file in the test page. The browser
imports that file and returns a code over the SSH control link when
needed. It has one 15-second setup attempt. Each connection must complete
unary, server-streaming, client-streaming and bidirectional RPCs. The
listener must see authenticated ICE and DTLS application traffic from
a public endpoint outside its own NAT. A submitted return code must
match that endpoint. No TURN, external signaling service, camera access
or real text message is used.

This opt-in command changes the **Mac's default route** during each target.
Other applications on the Mac may use mobile data. Join the iPhone
hotspot manually on Wi-Fi (en1, 172.20.10.x), with Ethernet (en0) first
and SSH over Ethernet. Use a Mac admin account that can run
`networksetup` without a password prompt, and Python 3 on the Mac.
The helper records the original service order, checks both routes and
restores the order on completion, failure, SSH EOF or a ten-minute
watchdog timeout. A failed restoration check fails the run. After a hard
shutdown, verify the original order under Network → Set Service Order.
No hotspot credentials are required by the test.

To add Android, use a dedicated bootable AVD with Chrome already
initialized in signed-out mode. The SDK must be installed on the Mac
under `~/Library/Android/sdk` or specified with `MOBILE_SDK`. For the
existing test AVD run one of the following commands.

```sh
DIRECT_ANDROID_AVD=grpc-dc-api35 make ci-invite-hotspot
DIRECT_ANDROID_ONLY=1 DIRECT_ANDROID_AVD=grpc-dc-api35 make ci-invite-hotspot
```

The harness boots a disposable read-only instance on emulator port 5584,
requires zero Android accounts, and shuts down only this instance. It
does not sign in to Google. The test fails if port 5584 is occupied.
Android-only checks do not count as iOS coverage.

Inspect each target and round in `invitation-results.jsonl` under the
printed report directory. The first round also runs these diagnostics.

- Native Mac UDP sends 12 numbered packets in each direction against
  the same published listener. The Mac sends first. The listener waits
  40 ms before sending to allow outbound state to form. Compare
  `toMac`, `toServer`, `firstMs`, `stable` (Google and Cloudflare STUN
  agree) and `portPreserved` (the observed source port matches STUN).
- A separate browser peer counts IPv4 mappings across both STUN providers.
  Two public ports alone cannot identify a NAT type. The browser may
  use separate sockets and may hide its local ports.
- IPv6 is diagnostic. Native IPv6, public STUN, incoming ICE checks
  and browser channel opening are reported separately. If the browser
  reports the same global IPv6 address as the native Mac probe, the
  test may send a STUN indication to that candidate to open the return
  path. An IPv4 pass does not establish IPv6 reachability.

For a single managed attempt per target set
`DIRECT_HOTSPOT=1 DIRECT_MAC_WIFI=1 DIRECT_DIAGNOSE_IPV6=1 make ci-invite-ios`.
Leave these options unset for ordinary LAN CI.

## Internet checks

Run from a trusted source checkout. The CI commands use the same local
lock, committed revision and private reports as mobile CI. No hosted
runner is needed.

| Command | Required setup | What a pass establishes |
| --- | --- | --- |
| `make test-mesh-cellular-local` | Browser test dependencies, Playwright Chromium and WebKit | Offline address filtering, browser RPCs and mesh recovery |
| `make ci-internet-stun` | Public IPv4 UDP egress | Google and Cloudflare STUN return usable mappings on one socket over 30 seconds |
| `make ci-internet` | Chromium and a second network | Two-way Echo RPCs over a verified public UDP path |
| `MOBILE_INTERNET=1 make ci-mobile` | Same plus mobile simulator setup | Requires the live RPC check before the simulator suite |
| `make ci-internet-handoff` | Physical iPad, iPhone hotspot and home Wi-Fi | A contact received over the internet survives reconnection on the home network |

Install the browsers once on the controller with
`(cd browser-test && npm ci && npx playwright install chromium webkit)`.
The live RPC jobs install locked Node dependencies in the temporary checkout.
Use `CELLULAR_ROUNDS=3 make ci-internet` for three fresh negotiations.
Only the handoff job fixes the count at one.

The internet leg exchanges public IPv4 server-reflexive candidates only.
The browsers must have disjoint public addresses. Chromium must report a
successful selected UDP pair with traffic in both directions and a remote
address matching the other browser's public network. Missing or masked
statistics, a shared address, failed RPCs and failed mesh recovery fail
the gate. Both browsers act as clients for all four RPC modes. The remote
browser returns a signed contact from memory over a DataChannel. A local
mesh controller uses it to come online. Each completed round adds an
`internet-results.jsonl` row with the route type, RPC modes, return path,
recovery result and duration. The rows omit addresses, SDP and keys.
Always check the command exit status since a later round can fail.

Public STUN alone cannot verify inbound connectivity. These checks do
not require router changes and do not cover public TURN or IPv6-only paths.

### Unattended browser peer

Use a trusted SSH host on a different internet connection with working
STUN and UDP, Node 22.13+ on the noninteractive PATH and Playwright
Chromium installed. On that host, prepare the following directory once
using the Playwright version in `browser-test/package-lock.json`.

```sh
mkdir -p "$HOME/.local/share/grpc-dc-internet"
cd "$HOME/.local/share/grpc-dc-internet"
npm install --save-exact playwright@1.64.1
npx playwright install chromium
```

On the controller, set `INTERNET_SSH_HOST` to the trusted SSH alias and
optionally `INTERNET_SSH_CONFIG` to its config file. For example, run
`INTERNET_SSH_HOST=offsite CELLULAR_ROUNDS=3 make ci-internet`.
The peer runs the committed browser test in a temporary browser profile.
SSH carries the harness and signaling. RPC data uses WebRTC. A peer
behind the same home router will fail the public address check.

### iPhone hotspot and physical iPad

Without `INTERNET_SSH_HOST`, use the
[USB iPad setup](../examples/mesh/README.md#physical-ipad-over-cellular).
The iPad must be unlocked, paired and on the iPhone hotspot before
starting CI. For a normal run, leave the hotspot on. For an interactive
handoff use `make test-mesh-handoff`.

For a timed handoff, configure the iPad to auto-join home Wi-Fi. On the
iPhone, create a Shortcut with **Set Personal Hotspot On**, **Wait 90
seconds** and **Set Personal Hotspot Off**. To build the equivalent file
on a Mac, the optional [Apple signing command](https://support.apple.com/guide/shortcuts-mac/apd455c82f02/mac)
sends the three-action workflow to Apple for validation.

```sh
python3 scripts/hotspot-shortcut.py > unsigned.shortcut
shortcuts sign --mode anyone --input unsigned.shortcut --output "grpc-dc Hotspot 90s.shortcut"
```

Import it on the iPhone. Run the Shortcut, immediately connect the iPad
to the hotspot and start `make ci-internet-handoff`. Leave Shortcuts in
the foreground on the phone and Safari untouched on the tablet. The
hotspot switch can disconnect other devices. CI waits up to three minutes
for each expected network path without asking for input. After the phone
turns off the hotspot, Safari must negotiate a new peer connection on
the shared home network before returning the contact. The return leg can
use the LAN. The job neither controls the iPhone over USB nor migrates
in-flight streams.
