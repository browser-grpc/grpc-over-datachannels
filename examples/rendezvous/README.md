# Rendezvous example: browser → fixed server, no signaling

The smallest browser on-ramp when the server's address is
fixed: the server pre-publishes a rendezvous descriptor
(host, port, ICE credentials, DTLS fingerprint), the page
synthesizes the server's WebRTC description locally, and the
Echo calls run over the `grpc` DataChannel. No signaling
server, no signaling POST, no WebSocket — nothing is
exchanged after the descriptor is published.

Run it:

```sh
node examples/rendezvous/server.mjs
# open http://localhost:8080/ in your browser
```

The page runs a unary Echo (`echo: hello`) and a
server-streaming Echo (indexes 0, 1, 2) and prints
`rendezvous example OK`.

Pieces:

| File | What |
|---|---|
| [server.mjs](server.mjs) | HTTP server for the page + descriptor JSON, and `serveRendezvous` (generated, `js/src/rendezvous_server.js`) + generated Echo service on the fixed listener |
| [client.html](client.html) | Page using generated `rendezvousChannel(descriptor)` and the generated Echo client |

## Text message or QR invitation

Use this separate, optional Echo demo when the recipient already has the
browser client. One message carries everything the browser needs to contact
the listener. There is no rendezvous web service, SDP exchange, directory,
TURN fallback or tunnel. The default path uses no STUN discovery service.

From the repository root with Node 22.13+ and the WASM toolchain installed,
prepare the client and run the local checks.

```sh
npm ci --prefix browser-test
npm ci --prefix examples/mesh --ignore-scripts --omit=optional
make test-direct-invite
make direct-invite-client
```

Open `.local-ci/direct/client.html` on the receiving device ahead of time.
The single file includes the generated RPC client and QR reader. Use a
browser that runs local HTML or serve the static file from a trusted HTTPS
origin if the phone only previews files. Invitations are entered locally.

On the server, configure a reachable UDP port. For a home router, map the
external port to UDP port 4001 on the machine running Echo. Set
`PUBLIC_IPV4` to the public address, then run the following command.

```sh
DIRECT_PUBLIC="${PUBLIC_IPV4}:4001" make direct-invite
```

Use `DIRECT_PORT` to change the local port. The server binds all IPv4
interfaces and stops after ten minutes. Press Ctrl+C to stop earlier.
Remove any temporary router forwarding rule after testing.

1. Open the printed `share.html` path on the server. **Compose text message**
   asks the device's messaging app to draft the invite. Alternatively copy
   `message.txt` into a text, choose **Share QR** where available or attach `invite.png` with a picture-capable
   messaging app. The server never sends a message automatically.
2. On the phone, paste the text into the prepared client or save the picture
   and select **QR image**. To read a code on another screen, choose
   **Scan QR** and grant camera access. The camera stops after a scan or
   when the tab is hidden. Check the destination and certificate
   fingerprint before choosing **Connect directly**.
3. The client dials that one UDP endpoint and checks unary, server streaming,
   client streaming and bidirectional Echo. A timeout ends the attempt.
   Test from cellular with Wi-Fi off to avoid relying on NAT loopback.

The `grpc-dc://dial/1/` text carries an IPv4 address, port, expiry, temporary
ICE credentials and a SHA-256 certificate fingerprint. Version 2 carries a bracketed IPv6 address and encodes the
fingerprint in base64url. Both formats fit in 160 ASCII characters.
These codes are distinct from mesh join codes. Treat the files as private and delete them after the run.
Anyone who obtains the message can try the demo until the listener closes.
The fingerprint pins the certificate supplied by the message. Confirm it
independently if the message could have been replaced. This Echo demo
provides no application login.

### Find and maintain an endpoint

Run one command from the repository root. Only the last command can
request a temporary UDP mapping from your router.

```sh
DIRECT_AUTO=1 make direct-invite
DIRECT_AUTO=1 DIRECT_IPV4_ONLY=1 make direct-invite
DIRECT_AUTO=1 DIRECT_IPV4_ONLY=1 DIRECT_MAP=1 make direct-invite
```

- Auto mode prefers a global IPv6 address. Set `DIRECT_INTERFACE` to
  select an interface, or `DIRECT_IPV6` to select an assigned global
  address. Both networks need working IPv6 and the firewall must admit UDP.
- IPv4 auto mode uses Google and Cloudflare STUN from the listener socket.
  To choose the servers yourself, set `DIRECT_STUN` to one to four
  comma-separated numeric IPv4:port endpoints. The observations must agree.
  Supplying `DIRECT_PUBLIC` skips discovery. A public address alone gives
  no assurance that inbound packets will arrive.
- On Linux, `DIRECT_MAP=1` uses `ip` to identify the local gateway. You can
  specify a directly attached private address with `DIRECT_GATEWAY`. The
  listener tries PCP, NAT-PMP and then UPnP if `upnpc` is installed, before
  falling back to configured STUN servers. It requests a 120-second UDP
  lease on an ephemeral port by default, refreshes it and requests removal
  on orderly shutdown. A second NAT can still block inbound packets.
- The server checks STUN and assigned IPv6 addresses every 15 seconds.
  A failed check, changed mapping or failed lease renewal closes the old
  listener. The CLI retries with increasing waits up to 30 seconds and
  prints a new directory when ready. **Send the replacement invite**.
  Automatic recovery preserves the original ten-minute deadline. Set
  `DIRECT_RENEW=1` to keep issuing fresh ten-minute invitations until
  stopped. Old credentials cannot open the new listener.

### Return a code when one message fails

For an IPv4 invitation, expand **Behind two routers?**, enable **Create
a return code** and connect again. This contacts the displayed STUN
service from the browser's peer connection. The browser may allocate a
different UDP socket for traffic to the RPC listener. Share the return text or download
the QR. Have the server operator save it as `reply.txt` or `reply.png`
beside `share.html` before the on-screen countdown ends. Each attempt
allows 120 seconds by default. Choose 10–300 seconds and up to four
setup retries (default two). Resend the latest return code on retry.
Web Share
and camera availability depend on the browser and origin. Paste and
image import also work offline.

The return code includes the browser's public UDP endpoint and a tag
computed with the invite's temporary ICE password. The listener accepts
up to five different endpoints per invitation. It accepts each endpoint
once and sends up to six small STUN indications over about 2.5 seconds.
It stops early when it receives an authenticated ICE check from that endpoint.
ICE and DTLS then establish the direct connection. Anyone with the invite
can create a reply. Share it privately. After five replies, restart the
listener and use a fresh invitation. Networks that assign different mappings by destination or block
UDP can defeat this technique. No relay is attempted.

Use **Check UDP ports** to compare IPv4 mappings in a separate connection
before sending a reply. This button contacts Google and Cloudflare STUN
only when selected. It does not send the invitation. Different ports can
come from the browser itself or from NAT. A single port cannot establish
reachability. If the ports differ and dialing fails, use an invitation
for an already reachable server endpoint. If both devices share Wi-Fi,
run the listener with `DIRECT_LOCAL=lan` and send its new invitation.
The [LAN port comparison](../../scripts/ci-mobile.md#check-udp-port-reuse-without-a-hotspot)
can distinguish port changes already present on the LAN. In particular,
Safari in iOS Simulator can use a different port for each destination.
When the report shows `reuse: none`, neither discovery listener saw the
RPC port. A signed reply proves possession of the invitation but cannot
make the advertised port reachable. Retrying the same code cannot repair
a port mismatch.

Select **Reconnect until this invitation expires** to keep the channel
open. The client waits briefly through transient disconnects, then retries
setup against the pinned endpoint. **Stop** cancels the session. The Echo
demo runs fresh checks on each new channel. Generated apps never replay
unfinished calls. After a server restart or mapping change, import the new
invitation. No directory can silently replace its certificate.

### Dual-stack invitations and mobile apps

Use `DIRECT_AUTO=1 DIRECT_DUAL=1` to publish an IPv6 and IPv4 endpoint
under one certificate. For a known IPv4 endpoint use `DIRECT_PUBLIC`
with `DIRECT_DUAL=1`. The version 3 message can exceed one SMS segment.
Use the original IPv4 or IPv6 format for older clients. To test both
families without public discovery, run the following on one machine.

```sh
DIRECT_LOCAL=1 DIRECT_DUAL=1 node examples/rendezvous/invite-server.mjs
```

The client tries IPv6, IPv4 and, if selected, a coordinated IPv4 return
code. The optional final TURN step accepts a local JSON array of WebRTC
ICE servers in the browser. Never put credentials in the invitation.
A blocked server can still require a reachable listener or server-side
relay. A shared socket cannot force a NAT to preserve its mapping.

After validating an invitation the standalone page offers **Open in the
native RPC app**. Install the [iOS or Android companion](../../apps/invite-ios/README.md)
first. Opening the link requires confirmation. Verify the server in the
app and enter credentials there. In the browser app builder enable the
mobile option to export base64 sample requests for any gRPC-DC service.
The separate Echo option installs the four reference handlers only for
a matching Echo schema.

### Generate an application

In the browser app builder choose a browser client, Node.js server and
either gRPC-DC or Connect mux over WebRTC. Open **Mesh discovery and
recovery** and select **Direct UDP invitation by text or QR**. Set the
return window and retries, download the ZIP, and start the extracted app.

```sh
DIRECT_LOCAL=1 node start.mjs
```

Use the printed loopback URL, choose **Direct invitation**, import the
QR and connect before sending a request. For a LAN-only demo on Linux
use `DIRECT_LOCAL=lan`. Replace that setting with `DIRECT_AUTO=1` to try
public discovery. The generated HTTP development host stays on loopback.
Without these settings the app uses its ordinary signaling path.

The same authorization, trace and monitoring hooks wrap both paths. To
use your own compiled gRPC-DC stdio server, set `DIRECT_STDIO` to a JSON
array of executable and arguments, for example `["./echo_server_stdio"]`.
Set `DIRECT_CWD` to the service directory. Each method invocation starts
a fresh process that must implement the same schema and length-prefixed
gRPC-DC protocol. The server operator chooses this command. Credentials
and commands stay outside the generated ZIP.

### Select a generated Echo server

The default runs Echo in the Node listener. The optional Racket-generated
[server list](servers.mjs) selects any of the 16 native Echo examples via
the local stdio bridge. The client and invite format stay the same.

```sh
DIRECT_LANGUAGE=go DIRECT_BUILD=1 DIRECT_AUTO=1 make direct-invite
make test-invite-matrix
make test-invite-apps
make test-invite-network
make ci-invite-ios
```

The first command needs the selected toolchain. The matrix uses Chromium
and requires all [native dependencies](../../js/test/interop-languages.mjs)
and built example binaries. Set `DIRECT_BUILD=1` to run their build steps.
Build the shared Rust library with
`cargo build --release --manifest-path rust/Cargo.toml` first for FFI users.
The [network test](../../scripts/network-ci.md) runs in isolated Docker
namespaces. The app matrix invokes each native Echo program from both
downloaded transports. The [simulator checks](../../scripts/ci-mobile.md)
use Safari on two iOS versions, import the actual QR PNG, drop the first
connection and verify the replacement channel.

For a manual two-screen test on Linux, run `make invite-display` with a
headed Playwright Chromium installation, or set `DISPLAY_BROWSER` to a
compatible browser executable. On a trusted LAN, scan the first code to
load only the client from a temporary HTTP server. The QR changes after
the download. Photograph the second code, switch networks and open the
image in the same tab. Send the return text to yourself and paste it in
the desktop window. No message is sent automatically. Plain HTTP on the
LAN requires trust in that network. For other environments distribute
the client over HTTPS. Close the window to stop.

## Original HTTP example notes

- The descriptor here is fetched from `/rendezvous.json`
  purely so the example works unedited; hardcoding it in the
  page is equally valid. Serving it over HTTPS from a
  well-known URL with a short cache lifetime is the rotation
  story — see the Rendezvous section of
  [SPEC-WEBRTC.md](../../SPEC-WEBRTC.md).
- The listener's ICE credentials and certificate here are
  ephemeral (they rotate each restart, and the fetched
  descriptor always matches). Fix them via
  `serveRendezvous` options and the published descriptor
  stays stable across restarts.
- Limits: fixed address only (dynamic address → the
  one-POST signaling shape in [../signaling](../signaling));
  the descriptor host is an IP literal, not a DNS name; no
  ICE restart (redial instead). Details in
  [SPEC-WEBRTC.md](../../SPEC-WEBRTC.md).
