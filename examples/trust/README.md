# Optional peer attestations and zero-knowledge RPCs

Try this with two browser profiles on one machine. A passkey signs you into [Vault](../passwordless/README.md). A separate, randomly generated key lets you prove that you belong to an eligible group. Enrollment asks for no name, email, selfie, government ID or browser fingerprint.

This is an experimental Node and browser example. It is off by default. Treat the status as **peer-attested**. People can operate several accounts, coordinate endorsements, share invitations remotely or act for a bot. Avoid making high-stakes decisions on this evidence.

## First meeting in practice mode

Use Node 22.13+ and a passkey-capable browser. Run from the repository root.

```sh
(cd examples/passwordless && npm ci --ignore-scripts)
(cd examples/trust && npm ci --ignore-scripts && npm run build)
AUTH_TRUST=1 TRUST_PRACTICE=1 node examples/passwordless/server.mjs
```

The build downloads the Semaphore depth-10 circuit files from snark-artifacts.pse.dev and checks both SHA-256 digests in `build.mjs`. Keep the verified files in `examples/trust/dist` to repeat the build offline after installing dependencies. Browsers fetch these files from Vault.

1. Open http://localhost:8088 in each profile. Register two different passkeys. Sign in with a different one in each profile, then choose **Join community** on both. Check the two short aliases differ. Confirm each change with a fresh passkey prompt.
2. In the first profile choose **Show invitation**. In the second, scan the QR code or paste the invitation code. Choose **Confirm meeting**. The camera is optional and frames stay in the browser.
3. On the first device choose **Refresh membership**. Compare the two short codes with your peer. Only select **Codes match** when they match. Finish within two minutes. Refresh the other profile.
4. Vote on the daily question. Try the opposite answer from the same profile. Expect permission denied (7). The second profile can still vote. Before withdrawing, try the board and compare the two roster checkpoints below. Then withdraw the attestation and refresh both profiles to see eligibility change.
5. To test delegation, create a bot key, try an automated ping and revoke it. The key is a bearer secret. A new key replaces the previous one.

The practice store is in memory by default. Restarting clears accounts and votes. For a persistent standard deployment trial, use a dedicated private SQLite file outside the checkout. Keep the same origin. Vault listens on loopback.

```sh
umask 077
AUTH_TRUST=1 AUTH_DATABASE="$HOME/grpc-dc-community.sqlite" node examples/passwordless/server.mjs
```

Store practice and standard accounts in separate databases. Each database is bound to one origin and policy. Clustered account storage is unsupported. An install holds up to 1,024 memberships. Ordinary Vault usage needs none of the dependencies in this directory.

## What qualifies

| Check | Standard | Practice |
| --- | --- | --- |
| Time since joining the community | 90 days | Immediate |
| Current mutual endorsements | Two qualifying peers | One peer |
| Eligible commitments needed before a vote | Five | Two |

In standard mode links mature after seven days. At least one of the two qualifying endorsements must be less than 120 days old. The endorsers cannot endorse each other. Each needs an additional witness outside the candidate's immediate contacts, the two witnesses must differ, and at least one endorser needs two outside witnesses. The age check applies to the candidate.

In the [simulation](simulate.mjs) a simple ring of six accounts and a ring of 256 accounts both fail. Two groups of three can still qualify all six accounts by endorsing across groups. Five eligible keys give very little privacy if four owners cooperate.

Both participants spend one of five endorsements per fixed 30-day period. An endorsement expires after 180 days. Either participant may withdraw it immediately. Withdrawal leaves the spent credits in place. Leaving removes relationships and bot access. Rejoining is possible on the next UTC day and starts membership history over. An administrator disabling the account or a recovery changing its credential epoch removes it from the live roster. After recovery use **Leave community** to clear the previous membership before rejoining.

A bot capability authorizes only `community.Automation/Ping`. Responses label automation and include the owner's community alias. A key lasts one hour. The owner gets 30 calls per UTC day across key replacements. Exceeding the quota revokes the capability. A second violation within 30 days withdraws the owner's existing links without refunding credits. The allowance falls to one while at least two strikes remain. Each strike expires after 30 days. Peers receive no strikes. These controls cover declared automation. A person can still automate actions outside this path.

## Anonymous RPCs

Import `grpc_dc_auth.proto` and annotate each method that needs a membership proof. For example, a community could allow 20 posts a day after 90 days of membership.

```proto
service Board {
  rpc PostComment(Comment) returns (Receipt) {
    option (grpc_dc.zk_membership) = true;
    option (grpc_dc.min_account_days) = 90;
    option (grpc_dc.min_endorsements) = 2;
    option (grpc_dc.daily_quota) = 20;
  }
}
```

The [running example](trust.proto) sets a quota of two to make testing easy. Try **Post comment**, then change the text and use the same daily slot. Expect permission denied. Select the second slot and try again. The other profile can read the post with **Load comments**. Comments are public, so keep identifying details out. The example keeps the last ten comments for the UTC day. Older days disappear from reads immediately and are removed on the next successful write.

| Method option | Default when protected | Accepted values |
| --- | --- | --- |
| `min_account_days` | 0 | 0–36,500 days since joining this community |
| `min_endorsements` | 1 | 1 or 2 |
| `daily_quota` | 1 | 1–100 |

The issuer takes the stricter age and peer minimum from the schema and deployment. A standard deployment still requires 90 days and two qualifying peers when the example requests zero days and one peer.

1. Generate JavaScript bindings with the project's JS protoc plugin. The service factory takes a second argument for the proof guard. It registers each protected method's canonical path, message type and policy. Public methods keep their normal handlers.
2. In [server.mjs](server.mjs), pass `membershipGuard(store)` to the generated service factory. Serve the roster RPCs against the same ledger. For a new service, register it inside the module's `mount` function before serving traffic.
3. In a browser open a separate anonymous channel. Get the roster with `Ballot.RosterFor` using the full RPC path, including the leading slash. Call `checkRoster` and `proveRequest` from [anonymous.mjs](anonymous.mjs). Supply the generated input class and request. Send the returned metadata with the request, as shown in [client.mjs](client.mjs). Never attach a bearer token to this channel.
4. The method, origin, UTC day and zero-based slot determine the proof scope. The proof also binds the SHA-256 digest of the generated protobuf encoding. An accepted proof consumes its slot before handler execution, even if the application then returns an error. The JavaScript handler receives no proof metadata. In native servers keep proof metadata out of logs. Keep business operations idempotent where retries matter.

The generator accepts unary JavaScript, Go and Rust methods and JavaScript server streams. Other targets, client streams, bidirectional streams, identity-authenticated services, gateway export and auth config export reject proof-protected methods. Use the updated plugins before relying on these options. Older generators can ignore unknown protobuf extensions.

## Native verification in Go and Rust

The default Node verifier needs no native build. To run the same proofs through gnark or arkworks, use Go 1.26.12+ and Rust with Cargo. From the repository root, after the initial npm installs and build, run

```sh
(cd examples/trust/native/go && go test ./... && go build -o verifier .)
(cd examples/trust/native/rust && cargo test --locked && cargo build --release --locked)
(cd examples/trust && node native.test.mjs)
TRUST_VERIFIER=go AUTH_TRUST=1 TRUST_PRACTICE=1 node examples/passwordless/server.mjs
```

Set `TRUST_VERIFIER=rust` to try Rust. The example launches a short-lived process per proof and passes the expected root, scope and message separately from the candidate proof through stdin. The issuer enforces eligibility, rechecks the live group and atomically consumes the returned nullifier. A missing executable or failed verification denies access. This mode prioritizes isolation over throughput.

A standalone server can use [Go adapter.Guard](native/go/adapter/guard.go) when calling `RegisterBoardServer`, or [Rust community_verifier::guard](native/rust/src/lib.rs) when calling `board_service`. Link the normal WebRTC transport libraries when building a native Go RPC server. The standalone Go verifier has no transport dependency. Both guards accept a resolver that receives the method path, age and endorsement minima, and slot. The generated callback checks the slot against the method quota. The adapter hashes the encoded protobuf request and checks the proof with the depth-10 verification key bundled with the example. The [native test](native.test.mjs) checks that key against the pinned Semaphore distribution.

Your resolver must derive the current eligible root and expected scope from trusted server state. Use the [scope encoding](protocol.mjs) with your configured origin and current UTC day. Return a spend callback bound to that snapshot. In one transaction, recheck the roster, day and scope and insert the nullifier under a unique constraint. Reject duplicates and changes. Share this store across replicas. Proof verification alone cannot enforce a daily limit. The native libraries provide verification and the callback contract. The example's account policy and persistent spend implementation live in [ledger.mjs](ledger.mjs).

## Follow the live feed

After both profiles qualify, choose **Watch for one minute** in one profile. Post a comment in the other. The subscription refreshes every second. Withdraw an endorsement or move a membership key to see the subscription close. Use **Stop watching** to leave early. There are five subscription slots per UTC day.

[Feed.Watch](feed.proto) binds its proof to the opening request. The JavaScript guard checks the group root and UTC day before each delivery and polls once a second during idle reads. Any change closes all affected subscriptions, including those of members who remain eligible. A new subscription consumes another slot. These checks cannot identify which member opened the stream.

## Route proof traffic through TURN

Set both `TRUST_TURN_URL` and `TRUST_TURN_SECRET` on Vault. Use a TURN REST shared secret of at least 32 characters and a URL such as `turns:turn.example.org:5349?transport=tcp`. Keep the secret outside the browser. Use a TURN server with restricted peer access, bandwidth limits and an allocation quota. The relay needs a route to the advertised rendezvous listener. The unmodified lab advertises loopback, so use a local test relay for this walkthrough. Never enable unrestricted loopback access on a public relay.

The browser obtains random, two-minute TURN credentials from the signed-in Route RPC. It requires relay-only ICE for roster, board, ballot and feed connections. A failed relay never triggers direct fallback. Clients without these settings still work when the server leaves the feature disabled.

This protects the WebRTC source address on that path. The relay sees the client address. The page, sign-in, descriptor, credential requests and membership administration still reach Vault directly. The lab cannot provide network anonymity against Vault. A modified client could bypass this browser policy. Use network access controls for transport enforcement.

## Run an independent roster witness

The witness checks issuer signatures and the chain since its last accepted checkpoint. Each response signs a fresh browser nonce, issuer key, origin, method, revision and chain tip. The issuer forwards the request so the witness receives a public roster and a nonce without the passkey, vote or comment. A conflicting history, stale response, key mismatch or unavailable configured witness stops the browser before it creates the proof.

1. Start Vault with a private persistent database. Use **Check ballot roster** and independently authenticate the displayed issuer fingerprint. Preserve that database across restarts.
2. On a separately administered machine with the trust dependencies installed, run the following command. Use a private file path and your exact Vault origin.

```sh
WITNESS_DB="$HOME/community-witness.sqlite" TRUST_ORIGIN=http://localhost:8088 \
  ISSUER_FINGERPRINT="$VERIFIED_FINGERPRINT" node examples/trust/witness.mjs
```

3. The witness prints its public `TRUST_WITNESS_KEY` and listens on loopback port 8092. For a local trial set `TRUST_WITNESS_URL=http://127.0.0.1:8092/attest` and the printed key on Vault. For a remote witness expose only the attestation endpoint over HTTPS and restrict access to the issuer. Restart Vault using the original database.
4. Check the roster again. Expect **Witness signature verified**. Stop the witness and try a new roster request to check outage behavior.

The browser pins the first observed witness key. Initial configuration still comes from Vault. A hostile issuer controlling the client code can change the checks. A witness can detect incompatible histories it observes, but cannot judge eligibility or prevent collusion. Keep its database, key and backups independent from the issuer. The example uses one witness per deployment.

## Interpret the dashboard

The optional admin panel compares active links formed in the past 24 hours with the previous 28 daily counts. It reports volume above twice the 25th-smallest historical count, with a floor of five. It also counts members in groups of at least three accounts that share the same set of at least three peers. The calculations use active relationships and retain no additional identity histories. Withdrawals change the baseline. These are review signals only. A popular event or close community can trigger either signal.

## Benchmark a browser

Run `cd examples/trust && npm run bench` after building the proving assets. Open the printed localhost URL in one browser. A temporary identity joins a two-member fixture. Each sample uses a different slot and the server checks every proof. The process exits after five samples. Use `SAMPLES=10 npm run bench` to increase the count up to 100.

The output reports proof creation and verification milliseconds, proof JSON bytes, combined circuit file size, server peak resident memory in KiB and browser heap bytes when available. A missing heap measurement is reported as null. The first sample includes initialization. This fixture excludes registration, WebRTC setup and device authentication. It uses disposable identities and does not read your Vault account.

On a Mac with a booted iPhone simulator, run the benchmark on the Mac and open its printed URL with `xcrun simctl openurl DEVICE_ID URL`. For an Android emulator use `adb reverse tcp:8091 tcp:8091` and open the same localhost URL in Chrome. Remove that mapping afterward with `adb reverse --remove tcp:8091`. A loopback-only SSH reverse tunnel on the same port can connect a Mac simulator to a benchmark running on a development machine. Simulator timings do not predict phone battery or memory usage.

### Run the mobile matrix over SSH

After installing dependencies and running `npm run build` in this directory, run the following from the repository root. The benchmark stays on the development machine. The Mac needs Bash and Xcode simulators. Optional Android tests on a separate host need an Android SDK with platform tools, the emulator and a Chrome-capable virtual device. Finish Chrome’s first launch once in a dedicated test profile. No Google account is required.

```sh
# Use the booted iPhones on this Mac.
node examples/trust/mobile.mjs

# Start the selected iPhone versions over SSH.
MOBILE_SSH_HOST=my-mac MOBILE_IOS_VERSIONS=18.4,18.5 \
  node examples/trust/mobile.mjs > mobile-results.jsonl
```

- Use a trusted SSH alias with key authentication and loopback forwarding. Set `MOBILE_SSH_CONFIG` for a separate local SSH config. The Mac needs no checkout or Node installation.
- Set `MOBILE_SIMCTL` to the absolute path of an installed simulator tool on the Mac to bypass Xcode component installation during discovery and browser launch.
- Set `MOBILE_SDK` and `MOBILE_AVD_HOME` to absolute paths **on the browser host** for a custom Android installation. The named device must be stopped and emulator port 5584 free. Without a name the runner requires exactly one online emulator. It ignores physical Android devices.
- By default the runner uses one booted iPhone per runtime. Pin `MOBILE_IOS_VERSIONS` for repeatable coverage after reboot. The runner opens a tab in each selected simulator, removes its own Android port mapping and shuts down just the devices it started.
- The default is `MOBILE_TARGETS=ios`. On a separate Android test host, opt in with `MOBILE_TARGETS=android` or `MOBILE_TARGETS=ios,android`. Missing targets, timeouts, incomplete samples and failed checks return a nonzero exit status.

Each browser creates, reopens and deletes a disposable encrypted IndexedDB credential, echoes a protobuf comment over a local WebRTC data channel and checks for WebAuthn APIs. It then generates proofs for the loopback verifier. Each JSON line includes the first sample, median of subsequent proof times and individual verified samples. With `SAMPLES=1` the warm median is null. This checks API availability only for WebAuthn. It leaves passkey creation, biometric approval and provider sync to separate device tests.

### Test two browsers together

Install dependencies in both example directories as described above. Use the same SSH and device variables as for the matrix. Select two iPhone runtimes with `MOBILE_IOS_VERSIONS=18.4,18.5`. The pair uses the last two selected runtimes by default. Explicit `MOBILE_TARGETS=ios,android` selects one iPhone and one Android device.

```sh
node examples/trust/mobile-pair.mjs
MOBILE_PROFILE=1 MOBILE_TARGETS=android SAMPLES=15 node examples/trust/mobile.mjs
```

The first command connects the two browsers to a fresh loopback verifier. Each creates its own encrypted membership wallet. The test registers two accounts, rotates their JWTs, rejects the old tokens, confirms one peer link and verifies two independent proofs. It checks replay denial, adds a distinct passkey on the second device and verifies that only a separate session can approve migration. The new commitment must wait until the next UTC day. Revoked sessions must fail both verification and refresh.

Unattended runs use disposable software authenticators with real signatures and simulated user verification. The test controller holds session tokens in memory and calls the same issuer and ledger as the application. This does not exercise physical biometrics, provider sync or the production pairing UI. For an interactive run on dedicated test devices with platform passkeys and WebAuthn JSON helpers, set `MOBILE_CREDENTIALS=platform`. Tap the prompted button on each device, choosing the indicated credential. This mode needs a visible Android emulator and can leave test passkeys in the device provider. Use a dedicated profile and remove test credentials after the run.

The second command samples Chrome’s proportional set size across the Android processes reported by `adb shell dumpsys meminfo`. Compare `chromePeakPssKiB` across identical emulator settings. It covers the Chrome session, including other open tabs. Browser heap estimates can be coarse and the sampler can miss short peaks. Do not interpret this as the memory cost of a single proof.

## Move membership to a new device

Both devices must be able to sign in to the same account on the same origin. First add another passkey provider in [Vault](../passwordless/README.md) or use an existing synced passkey. For separate physical devices, serve the same HTTPS origin on both. Each device's own localhost points to a different machine.

1. Sign in on the new device and choose **Create replacement on this device**. This creates an independent secret in the new browser. Keep the code private.
2. Sign in separately on the original device. Scan the QR or paste the code within five minutes and choose **Approve replacement**. Confirm both operations with your passkey.
3. Refresh membership on the new device. The original key and bot access stop immediately. Age and relationships carry over. The new key can vote and endorse starting on the next UTC day. This prevents a transfer from granting another set of daily slots.

The transfer conveys a one-use code. Neither private key travels between devices. The original browser checks that it has the old key and deletes its local copy after success. The issuer authorizes replacement through two distinct passkey-verified sessions on one account. It cannot prove that two physical devices were involved or that the old secret was destroyed. Protect your account accordingly. If you lose the original browser, leaving and rejoining resets membership history.

## Check the issuer and review activity

Select **Check ballot roster** on two enrolled profiles. Compare the issuer fingerprint, method, revision and history digest. Different digests at the same revision for the same origin and method indicate conflicting views. Stop submitting proofs and compare with an independently trusted participant if they differ.

The issuer signs each method's roster history with a persistent P-256 key in SQLite. The browser checks the signature, roster root, policy commitment and chained history and stores the first key and latest verified checkpoint locally. The server retains the latest 256 entry digests plus a preceding anchor. A changed key, rollback, conflicting history or gap greater than 256 revisions blocks verification. A new in-memory server creates a fresh issuer. Use a separate browser profile for a fresh trial. Investigate any unexpected reset before trusting a replacement key. Clearing site data can destroy your voting secret.

This checks consistency across observed snapshots. It cannot establish that the issuer selected the right people, guarantee that independent viewers ever compare their checkpoints or protect against a malicious browser bundle.

Enable `AUTH_ADMIN_TOKEN` as described in the [Vault guide](../passwordless/README.md) to see **Community trust** at `/admin`. This also enables invitation-only account creation. The panel shows counts for memberships, eligibility, active relationships, bot access, strikes, accepted proofs and revocations. The existing administration page separately lists accounts and sessions. Restrict access to the entire page.

## Privacy and trust boundaries

- The issuer authenticates `community.Trust` calls with a passkey-issued JWT. Mutations require a one-use WebAuthn challenge bound to the operation, argument, account and session. The issuer sees the pseudonymous account, public commitment, enrollment time and relationship graph. The database stores hashes of invitations and bot tokens. Protect the database, backups and logs accordingly.
- The issuer evaluates age, endorsement and revocation rules and publishes the eligible commitments. Anyone can observe changes to this roster. The browser checks its size, uniqueness, root and daily scope. It uses [Semaphore](https://docs.semaphore.pse.dev/guides/proofs) to prove knowledge of a secret for one member of that group. The circuit proves membership. It relies on the issuer to apply policy honestly.
- The ballot runs on a separate WebRTC connection and rejects login metadata. The server receives the choice in cleartext and verifies the proof against the current group. It checks the roster again inside the transaction. A public value called a nullifier repeats for the same voting key, origin, method and UTC day even if the roster changes. A unique database constraint prevents counting that key twice. The server retains daily aggregate counts and removes previous days' spent nullifiers on the next successful write.
- The voting RPC omits the account and membership identifier. The operator can still correlate timing, IP addresses, signaling, small groups or manipulated rosters. The operator also serves the browser code. Anyone controlling that code can compromise the voting secret. Do not promise anonymity against the operator or use this as a secret election system.
- A non-exportable Web Crypto key wraps the independent voting secret in IndexedDB. Browser data loss or a new device can make it inaccessible even if your passkey syncs. Use the original profile or leave and rejoin. Leaving removes the current local copy when its commitment is available. It cannot erase copies on other devices.

## Reproduce the checks

In the generator checkout run `make trust` to regenerate the Racket templates and protobuf bindings. Run `make test-trust` with Playwright Chromium installed in `browser-test`. In the exported project, after the build above, run the following commands.

```sh
(cd examples/trust && npm test && npm run simulate)
node examples/trust/codegen.test.mjs
node browser-test/trust.test.mjs
```

Use `make test-trust-native` in the generator checkout to include both native builds and browser tests. The tests cover real proofs, changed origins and vote choices, simultaneous submissions, revocation during verification, day rollover, endorsement expiry, bot limits and a simulated camera scan, key rotation, proof quotas, signed history and aggregate administration. The browser test uses virtual CTAP2 authenticators. Physical device testing and independent security review remain open.
