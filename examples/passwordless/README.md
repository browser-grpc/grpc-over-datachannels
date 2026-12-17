# Optional passkeys, JWTs and server administration

The public Health service and the protected Vault service share one WebRTC DataChannel. Only Vault requires a token. Unannotated services keep their usual factory signatures. They need no auth packages, login endpoints, keys or database.

The [optional community example](../trust/README.md) adds expiring peer attestations,
revocable bot access and a daily zero-knowledge membership proof. It requires
a separate install and `AUTH_TRUST=1`.

## Try it

Use Node 22.13+ with a recent passkey-capable browser. From the repository root run

```sh
cd examples/passwordless
npm ci --ignore-scripts
npm start
```

Open http://localhost:8088/ on that machine. Use the exact hostname `localhost` for WebAuthn. Allow access to a platform authenticator or security key that supports user verification.

1. Check public health. Try Read vault before login and expect UNAUTHENTICATED (16).
2. Choose **Register passkey**. Then use **Sign in with a passkey** and select the account in the system picker. No name or email is requested.
3. Read vault. You should see your random subject ID. Try writing and expect PERMISSION_DENIED (7).
4. Refresh the token. The previous token stops working. Sign in a second time and list the two sessions. Revoke either session.
5. Sign out. Read fails again and Health still works. Stop the server with Ctrl+C.

Registration and login each require a separate user-verified WebAuthn ceremony. The issuer consumes the challenge once and checks the origin, relying party and credential. Successful login returns an ES256 JWT access token with a five-minute lifetime. The page keeps it in memory and passes it through the channel's `getToken` callback. The browser's private passkey never signs access tokens.

## How sign-in finds the account

Registration requires a discoverable passkey and user verification. The issuer generates a random display label and a UUID user handle. No device fingerprint, email, cookie or remembered browser ID is needed. On a shared device, use the picker to choose the right label.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Authenticator
    participant I as Vault issuer
    participant D as Account store
    B->>I: Request a single-use challenge
    I-->>B: Relying party and challenge, no credential list
    B->>A: Choose a passkey and verify the user
    A-->>B: Credential ID, user handle and signed assertion
    B->>I: Return the assertion
    I->>D: Find credential ID in the SQLite or Redis index
    D-->>I: Public key, subject and counter
    I->>I: Check handle, signature, origin, challenge, user verification and counter
    I-->>B: Issue short-lived access token
```

Use `AUTH_DATABASE=/private/path/users.sqlite npm start` to keep registrations across restarts. Without persistence the browser can retain a passkey after the demo forgets the account. Registering again creates a different account. A synced passkey may work on another device. Without a backup passkey or previously saved account recovery code, losing all copies means losing access. TOTP recovery codes only replace the second factor.

Use a secure context with a compatible password manager or security key. [Chrome supports Android 9+ and iOS/iPadOS 16+](https://developers.google.com/identity/passkeys/supported-environments). Check the [browser and provider matrix](https://passkeys.dev/device-support/) for Safari, Edge, Firefox and embedded browsers. Sign-in uses an explicit button and supports browsers without the newer WebAuthn JSON helpers. The example publishes a loopback WebRTC descriptor. A phone cannot reach a laptop's loopback address. A remote deployment also needs reachable signaling and ICE configuration.

## Add another provider to an account

Start the demo with the options you want. The following example assumes the directory containing the database is private and writable.

```sh
AUTH_DATABASE="$HOME/vault.sqlite" AUTH_PASSKEYS=1 AUTH_RECOVERY=1 \
  AUTH_AUTO_RENEW=1 AUTH_LIVE_SECONDS=1 npm start
```

1. Sign in on the same site with the current passkey. If it is on a nearby phone, use the browser's [cross-device sign-in](https://support.apple.com/en-euro/guide/iphone/iphf538ea8d0/ios) when offered.
2. Choose **Add passkey**. Confirm with a passkey for the signed-in account. A bearer token alone cannot add a passkey.
3. Choose **Choose where to save the new passkey** within two minutes. Select a different password manager, phone or security key in the system prompt. The site cannot force a provider. If the prompt only offers your current provider, try the flow on the other device.
4. Select **List passkeys** and rename the new entry. Sign in with it and compare the subject returned by **Read vault** before revoking an old credential. Registration from the main **Register passkey** button creates a separate account.

[Apple Passwords and iCloud Keychain](https://support.apple.com/en-us/109016) and [Google Password Manager](https://developers.google.com/identity/passkeys/supported-environments) each synchronize within their own configured accounts. Synchronization can produce several copies of the same credential. Revoking it blocks every copy at this service. Distinct passkeys can be removed independently. One credential must remain. A user confirms removal with a fresh assertion. An administrator with the operator key can also revoke from the dashboard. Revocation removes access on the server. A stale entry may still appear in the operating system picker.

### Lost passkeys

With account recovery enabled, sign in and select **Generate recovery codes**. Verify your passkey and store the four codes offline. Each code includes an opaque account identifier and 192 bits of randomness. Only hashes are stored. Creating a new set invalidates every previous code.

To recover, enter a saved account code and, if enrolled, a TOTP or unused second-factor recovery code. Select **Recover with a new passkey**. A successful registration replaces all existing passkeys, invalidates the old code set and sessions, and displays fresh codes. Save them before signing in. An account with TOTP still requires it at the next login. There is no email reset or device fingerprint fallback. Protect these codes as account credentials.

## Protect your own service

Import [the options](../../proto/grpc_dc_auth.proto) and annotate only the services you want to protect. The complete example is [vault.proto](vault.proto).

```proto
import "grpc_dc_auth.proto";

service Vault {
  option (grpc_dc.auth) = "passkey";
  rpc Read(Request) returns (Reply) {
    option (grpc_dc.scope) = "vault.read tenant:member";
  }
}
```

Every method on an annotated service requires authentication, including methods without a scope. Separate required scopes with a single space. The caller must have all of them. A scope without a service policy fails generation. For a mix of public and private methods, put them on separate services. All 16 generators require an authorization adapter or callback on protected services. JavaScript uses a guard. Go and Rust accept callbacks that can return a status. The other 13 targets require your verifier to check the bearer metadata, provider, scopes and role and return a boolean. A rejection returns status 16. This hook runs before dispatch for all four RPC shapes. Use the private gateway below if you prefer central verification. Existing clients can call protected methods with the same wire schema and bearer metadata.

To regenerate the example stubs, install protoc with its standard include files and run from the repository root

```sh
protoc -I proto -I examples/passwordless \
  --plugin=protoc-gen-grpc-dc-js=bin/protoc-gen-grpc-dc-js \
  --grpc-dc-js_out=examples/passwordless examples/passwordless/vault.proto
```

For a secret-free machine-readable list of protected paths and grants, generate [vault_auth.json](vault_auth.json) with any language plugin. This separate invocation emits only the manifest. The normal service build still requires an authorization callback. Public methods are absent from the list.

```sh
protoc -I proto -I examples/passwordless \
  --plugin=protoc-gen-grpc-dc-js=bin/protoc-gen-grpc-dc-js \
  --grpc-dc-js_opt=auth_config=json \
  --grpc-dc-js_out=examples/passwordless examples/passwordless/vault.proto
```

Pass the selected adapter as the second argument to the generated service factory. For example, in a Node module here

```js
import { passkeyIssuer } from "./passkeys.mjs";
import { createVaultService } from "./vault_grpc_dc.js";

const issuer = await passkeyIssuer({
  origin: "https://vault.example.org",
  audience: "example.Vault",
  database: "/var/lib/vault/users.sqlite",
  allowRegistration: () => enrollmentApproved(),
  grants: sub => lookupGrantedScopes(sub),
});
server.addService(createVaultService(handlers, issuer.auth));
```

Supply your server, handlers and enrollment and grant callbacks. The library defaults to closed registration and zero grants. Use verified identity and invitation checks before enrollment. The demo gives newly enrolled subjects read access to dummy data. Use the verified subject for grants. See [server.mjs](server.mjs) for the HTTP routes and [client.mjs](client.mjs) for browser calls.

## Choose one verifier per protected service

| Service option | Adapter | Trust source |
|---|---|---|
| `passkey` | `passkeyIssuer(...).auth` after awaiting the issuer | Local signing key and active session |
| `oidc` | `await oidcAuth({ issuer, audience, jwksURI })` | A configured HTTPS JWKS, cached by jose. Accepts RS256 or ES256 access tokens with type `at+jwt` and a space-delimited `scope` claim |
| `rendezvous` | `await rendezvousAuth({ secret, issuer, audience })` | The existing HMAC protobuf bearer format, with expiry, issuer and audience required |

Import the latter two adapters from [authorization.mjs](authorization.mjs). OIDC login and token renewal belong to your identity provider and client. Supply an access token, never an ID token. The compact-token adapter uses the built-in verifier without loading jose, SQLite or WebAuthn. The original [rendezvous flow](../rendezvous-auth/) still works independently. No verifier falls back to another format.

Vault uses the standard compact JWT format. The header and claims are JSON, signed with ES256 by the issuer. The channel carries the token in `authorization` metadata. The separate rendezvous format signs protobuf claims with HMAC. WebAuthn uses COSE for the passkey public key. Vault accepts no CWT access tokens.

## Optional features

The demo starts with self-enrollment for read-only accounts and in-memory sessions. It binds to IPv4 loopback. Set only the flags you need. No other server inherits them.

| Setting | Effect |
|---|---|
| `AUTH_PASSKEYS=1` | Enable managing up to ten credentials per account. The operator dashboard lists labels and exposes revocation when enabled. |
| `AUTH_RECOVERY=1` | Enable passkey management and optional single-use account recovery codes. |
| `AUTH_AUTO_RENEW=1` | Renew a foreground session with activity in the last two minutes about 60 seconds before expiry, with up to five seconds of jitter. |
| `AUTH_LIVE_SECONDS` | Recheck pending JS stream reads every 1–300 seconds. The default of zero keeps per-message checks only. |
| `AUTH_ADMIN_TOKEN` | Enables /admin and requires single-use invitations for new accounts. Use 32 random bytes encoded as 64 lowercase hex digits. |
| `AUTH_TOTP=1` | Lets a signed-in user add an authenticator and save eight recovery codes. |
| `AUTH_DATABASE` | Path to a private SQLite file for users, grant changes and second factors. Keep this file outside your checkout. |
| `AUTH_REDIS_URL` | Shares session records and atomic refresh and revocation through Redis 7.4+. Use a private authenticated TLS connection outside local tests. |
| `AUTH_INTROSPECT=1` | Allows an authenticated POST to /auth/inspect to return the caller’s subject, roles and scopes. The cross-language test uses it for online verification. |
| `AUTH_CLUSTER_KEY` | With Redis, share encrypted issuer state across replicas. Use the same independent 32-byte secret in lowercase hex on each replica. |
| `AUTH_ORIGIN` | Exact shared HTTPS origin or local `http://localhost:PORT`. Preserve the Host header through a proxy. |
| `AUTH_ROTATE_SECONDS` | Automatic ES256 signing key rotation. Disabled by default. Minimum 60 seconds when enabled. |
| `AUTH_MONITOR_ORIGIN` | Show TURN statistics in /admin from a trusted local monitor at `http://127.0.0.1:PORT/api/stats`. Set only the origin. |
| `AUTH_LEGACY_LOGIN=1` | Allow the optional name prompt for preexisting named SQLite credentials. New registrations always require discoverable passkeys. Back up older databases before the automatic schema upgrade. |
| `AUTH_AUDIT=1` | Writes structured authorization decisions and account changes to stderr. |
| `AUTH_ECHO_COMMAND` | JSON argument array for a trusted private Echo backend. The same login and administrator manage Vault and Echo. |

To try administration from this directory, start a fresh demo with the following commands. Keep the locally displayed administrator key private.

```sh
export AUTH_ADMIN_TOKEN="$(openssl rand -hex 32)"
printf '%s\n' "$AUTH_ADMIN_TOKEN"
AUTH_AUDIT=1 AUTH_TOTP=1 npm start
```

1. Open http://localhost:8088/admin, paste the administrator key and connect. Create a single-use invitation. Give the intended user the code privately. It expires after five minutes.
2. On the Vault page, register with the code. Sign in and try both Read and Write. Check the live decisions in the other tab.
3. Select **editor** for the newly generated account label. Sign in again. The role grants `vault.read` and `vault.write`. Write also requires the `editor` role declared in [vault.proto](vault.proto). Select **reader** to restore read access or **disabled** to block login. Every role change revokes that user's sessions.
4. Revoke one session or rotate the local signing key to sign out everyone. Press **Lock** to clear the administrator key from the page. The dashboard includes local method counts, errors, active calls, mean duration and optional relay statistics. It polls every three seconds and shows up to 200 recent events.
5. To add TOTP, request the setup key while signed in. Add it to your authenticator, enter its current code and confirm with a fresh passkey ceremony. Save the recovery codes before signing in again. Each substitutes for the second factor once. The passkey remains required. Switching off TOTP leaves enrolled accounts locked until it is reenabled.

## Local containers and multiple issuers

Run from this directory on Linux with the browser WASM assets built. Compose uses host networking for the dynamic UDP port. Its default Vault stores SQLite data in a named volume.

```sh
docker compose up -d vault
docker compose down
# Optional shared sessions
docker compose --profile redis up -d --wait redis
AUTH_REDIS_URL=redis://127.0.0.1:16379 docker compose up -d vault
docker compose --profile redis down
```

Redis alone shares session records. To share accounts, grant revisions, signing keys, invitations, second factors and challenges too, set `AUTH_CLUSTER_KEY` with `AUTH_REDIS_URL` and `AUTH_DATABASE=:memory:`. In that mode the shared records use AES-256-GCM. Session metadata, indexes and rate counters remain visible to Redis. Keep the wrapping secret outside Redis. Use identical origin, access rules, admin and factor configuration on all replicas. Configure a private authenticated Redis with TLS, persistence and protected backups. Keep any WebRTC connection routed to its own endpoint. The dashboard shows local counters and events.

## Native servers and the gateway

The [Go](native/go/main.go) and [Rust](native/rust/src/main.rs) examples run the generated Vault service over framed standard input and output. Both take `VAULT_ISSUER` and a pinned public P-256 JWK in `VAULT_JWK` from a trusted operator. The example issuer exposes its public key at `/public-key`. Never take a verification key from a token. Generated registration requires an authorization callback for each protected service. The examples supply ES256 passkey verification. Supply your own verifier for a different provider. Build from this directory with the repository's Go and Rust toolchains. The Go runtime links three Rust libraries. Use Go 1.26.12 or a later patched release for the Vault example.

```sh
for lib in sctp dtls ice; do
  (cd "../../crates/dc-$lib-ffi" && cargo build --release)
done
(cd native/go && go build -o ../vault-go .)
(cd native/rust && cargo build --locked)
```

For live revocation, enable `AUTH_INTROSPECT=1` on Vault and use `VAULT_ONLINE=1` and `VAULT_ISSUER` on the native examples. They check /auth/inspect for each new RPC, recheck Collect and Chat input while idle every second and on receipt, reject redirects and fail closed on errors. Watch sends a single reply. Other applications must implement live checks in their own streaming handlers. Use HTTPS outside the localhost demo. In offline mode distribute a trusted `VAULT_JWK` to each verifier and update it on rotation.

For any of the 15 non-JavaScript Echo servers, keep the backend private and put [the JavaScript gateway](gateway.mjs) at the only public entry point. For example, from the repository root after building those libraries, run

```sh
(cd go && go build -o ../examples/passwordless/private-echo ./examples/echo_server_stdio)
cd examples/passwordless
AUTH_ECHO_COMMAND='["./private-echo"]' npm start
```

The gateway uses the same descriptor as Vault. Select **Call private Echo** before and after signing in. The second call should return the greeting from the child process. The child receives typed requests over private pipes. It receives no caller bearer metadata. Use absolute paths for other backends and their resources. The example passes only PATH to the child by default.

For your own backend, keep the existing wire schema for the child. In a separate compilation, annotate a matching schema as in [echo_auth.proto](echo_auth.proto). Each of the 16 plugins can generate a policy module with `auth_gateway=policy`. This mode emits only the policy. For example, from the repository root run

```sh
protoc -I proto -I examples/passwordless \
  --plugin=protoc-gen-grpc-dc-python=bin/protoc-gen-grpc-dc-python \
  --grpc-dc-python_opt=auth_gateway=policy \
  --grpc-dc-python_out=examples/passwordless examples/passwordless/echo_auth.proto
```

Register `gatewayService(createEchoService({}), backend.channel, issuer.auth, policy)` using the unannotated JavaScript service definition and the emitted policy map. Missing policies stop registration. There is no native verifier in the other 13 languages. Do not expose the private backend directly. The dashboard controls calls through this gateway. Standalone offline verifiers have no live session connection.

## Service accounts

Run `bash keycloak.sh` or `bash keycloak.sh --compose` here to launch a disposable Keycloak test. The [machine client and server](machine.mjs) use generated [service definitions](machine.proto) to exercise an allowed RPC and a denied method over private pipes.

For a machine client use `serviceToken({ tokenURL, clientId, secret, scope })` on a trusted server. It requests an OAuth client-credentials access token over HTTPS. Attach it as bearer metadata and obtain a new token before expiry. Set the protected service provider to `oidc`. The default adapter requires an access-token header of `at+jwt`. Set `keycloak: true` explicitly for the tested Keycloak profile, which requires a JWT header and the signed Bearer token marker. The example reads space-delimited scopes and a top-level roles array. Configure issuer mappers for the intended audience and required grants.

## Security review and limits

- A bearer token can be replayed by anyone holding it while valid. Browser tokens stay in memory. Refresh replaces the token ID atomically and reevaluates grants. Concurrent refreshes have one winner. Logout, forced revocation, changes to access and rotation invalidate online sessions. Tokens last five minutes by default. Refresh is manual by default and requires a still-valid token. Opt-in automatic renewal uses the same endpoint and never extends the absolute deadline. A background tab may need a fresh sign-in. After expiry or the eight-hour absolute session limit, sign in again. Configure these in the issuer with `tokenSeconds` and `sessionSeconds`.
- JavaScript checks access at dispatch and before delivering each subsequent stream message. Set `AUTH_LIVE_SECONDS` to interrupt idle stream reads too. Handlers that do long-running work should honor `ctx.signal` and check authorization before sensitive side effects. Already executed operations cannot be undone. Use deadlines for long calls. Session deletion takes effect on the next online check, including on other replicas using the same Redis primary. Online native examples also monitor idle input as described above. Renewing replaces the old token, so callers must reopen streams that used it. Offline verifiers may accept revoked tokens until expiration.
- Read the issuer and JWKS URI at `/.well-known/oauth-authorization-server`. The public key set at `/jwks.json` includes the active key and retired keys for one access token lifetime during scheduled rotation. The administrator's emergency rotation discards earlier keys and revokes online sessions immediately.
- The dashboard is a local example with one shared operator key. Restrict access to the host, use a dedicated HTTPS origin in deployment and provision secrets through a secret manager. Never log authorization metadata. Protect the SQLite file and backups as secrets. TOTP seeds are readable by the issuer. Recovery codes are stored as hashes. Second-factor attempts are limited to five per minute per account. Add ingress rate limits and durable audit storage before exposing a service.
- Without cluster mode, signing keys, invitations and challenges are process-local. A restart invalidates locally issued tokens even with file-backed credentials.
- The standalone demo is for a trusted local machine. Starting it without administration permits open self-registration with read access to dummy data. The library defaults to closed enrollment. Do not use demo grants for real data.

## Native examples and verification

Run from the repository root with the corresponding language tools installed. Build the shared runtime first with `cargo build --release --manifest-path rust/Cargo.toml` for the compiled targets that link it. The JavaScript, Go and Rust examples use the Vault verifier. For the other 13 targets, the [native examples](native-examples.mjs) generate, build and call a temporary Echo service. They test all four RPC shapes with valid, invalid and missing fixture metadata. Replace the fixed test-only bearer comparison with a real verifier before deploying.

```sh
AUTH_KEEP_EXAMPLES=1 node examples/passwordless/native-examples.mjs python
node examples/passwordless/native-examples.mjs
```

Omit `AUTH_KEEP_EXAMPLES` to delete the temporary projects on exit. Supply one or more of `java kotlin csharp cpp swift scala dart python ruby php lua c zig` to select a subset.

### Verification

After installing dependencies, run `npm test` here. With Playwright Chromium and the repository's browser assets installed, run the following from the repository root.

```sh
node examples/passwordless/test-policies.mjs
AUTH_NATIVE=1 node browser-test/passwordless.test.mjs
AUTH_MOBILE_PROFILES=1 AUTH_MANAGED=1 node browser-test/passwordless.test.mjs
bash examples/passwordless/keycloak.sh
bash examples/passwordless/test-redis.sh
```

Build the native examples first. The last two tests use temporary Docker containers on loopback. Keycloak uses a temporary TLS certificate and defaults to port 18443. After building all 15 standard Echo harnesses, add `AUTH_MATRIX=1` to the native test to exercise the gateway.


### Measure local overhead

From the repository root, use Node 22.13+ and the browser test dependencies.

```sh
BENCH_AUTH_LOAD=1 node browser-test/passwordless.test.mjs
BENCH_AUTH_LOAD=1 bash examples/passwordless/test-redis.sh
BENCH_CALLS=3000 node examples/passwordless/bench.mjs
BENCH_REVOKE=1 AUTH_MOBILE_PROFILES=1 AUTH_MANAGED=1 node browser-test/passwordless.test.mjs
BENCH_REVOKE=1 bash examples/passwordless/test-redis.sh
```

The load tests use 16 concurrent requests and 512 authenticated inspections per measured batch. The second test cuts the disposable Redis connection, requires all 64 outage requests to fail closed and verifies reconnection. Redis command timeouts do not establish whether a write committed. Never retry a credential change blindly.

The Echo benchmark times sequential in-memory Echo calls, ES256 signature verification and the gateway. It excludes live sessions and network latency. The final two commands time 100 revocations after five warmups. Each trial verifies a live session, times the administrator's HTTP revoke request and immediately checks the token again. The Redis variant sends the second check to another issuer through a loopback proxy. Reported rejection time includes both HTTP exchanges. A single successful replay fails the test.

### Checks requiring real devices and independent review

The mobile profiles check layout and touch controls in desktop engines. Virtual CTAP2 testing uses separate authenticators. For physical acceptance use one reachable HTTPS relying party, a test account and a private operator endpoint. The loopback demo alone cannot provide the remote WebRTC path.

- Register on iPhone with Apple Passwords. Confirm sign-in after restarting the browser. Repeat on Android with Google Password Manager.
- On the second device, use nearby sign-in where available, add a separate provider and compare the returned subject. Verify that removing one passkey denies its sessions and leaves the other usable.
- Confirm recovery with and without TOTP on disposable accounts. Check that a used code fails, that no old credential works and that the new passkey loads the same account.
- Have a separate reviewer examine enrollment binding, replay protection, concurrent recovery and key changes, recovery code secrecy, session cutoff, Redis outage handling and operator isolation. Document the tested device, version, provider and results without storing credentials.
