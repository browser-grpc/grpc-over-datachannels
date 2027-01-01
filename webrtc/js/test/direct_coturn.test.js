// WebRTC-Direct over a real TURN server (coturn): the
// symmetric-NAT shape against a production TURN implementation,
// not the repo fake. Skipped when `turnserver` is not on PATH;
// Dockerfile.ci installs coturn, so CI always runs this leg.

import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { hasCoturn, startCoturn, startLoopbackTurn } from "./coturn.js";
import test from "node:test";
import {
  DirectListener,
  directDialTurnMultiaddr,
} from "../direct.js";
import { PASS, USER } from "./fake_turn.js";

// Install cleanup before dialing. A failed allocation may leave accept()
// pending forever, so teardown only awaits endpoints that actually opened.
async function echoViaCoturn(t, fixture, { address = "127.0.0.1", turnOpts } = {}) {
  const { turn, port } = await fixture;
  let listener, client, server;
  t.after(async () => {
    try {
      await Promise.all([client?.closeDirect(), server?.close()]);
    } finally {
      listener?.close();
      turn.kill();
    }
  });
  listener = await DirectListener.bind({ address });
  const target = address === "::1" ? `[::1]:${port}` : `${address}:${port}`;
  await Promise.all([
    listener.accept().then(endpoint => { server = endpoint; }),
    directDialTurnMultiaddr(listener.multiaddr(), {
      turn: { address: target, username: USER, password: PASS, ...turnOpts },
    }).then(endpoint => { client = endpoint; }),
  ]);

  let serverGot;
  server.onchannel = channel => {
    channel.onmessage = event => {
      serverGot = Buffer.from(event.data).toString();
      channel.send(Buffer.from("direct-reply"));
    };
  };
  const channel = client.openChannel({ label: "echo" });
  const replies = [];
  channel.onmessage = e => replies.push(Buffer.from(e.data).toString());
  channel.send(Buffer.from("via-coturn"));
  const deadline = Date.now() + 15000;
  while (!replies.length && Date.now() < deadline) await sleep(10);
  assert.equal(replies[0], "direct-reply");
  assert.equal(serverGot, "via-coturn");
}

test("direct over real TURN (coturn) echo", { skip: !hasCoturn, timeout: 60000 }, async (t) => {
  await echoViaCoturn(t, startLoopbackTurn("udp"));
});

test("direct over TURNS (coturn TLS) echo", { skip: !hasCoturn, timeout: 60000 }, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-turns-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = path.join(dir, "cert.pem");
  const key = path.join(dir, "key.pem");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost",
    ], { stdio: "ignore" });
  } catch (err) {
    if (err.code === "ENOENT") return t.skip("openssl unavailable");
    throw err;
  }
  const fixture = startCoturn((tlsPort, plainPort) => [
    "--listening-ip=127.0.0.1",
    "--relay-ip=127.0.0.1",
    // Pin the plain port too: at the 3478 default it
    // collides with host TURN services and coturn then
    // silently never opens the TLS listener.
    `--listening-port=${plainPort}`,
    `--tls-listening-port=${tlsPort}`,
    "--no-udp", "--no-dtls",
    `--cert=${cert}`,
    `--pkey=${key}`,
    "--realm=dc.test",
    `--user=${USER}:${PASS}`,
    "--lt-cred-mech",
    "--allow-loopback-peers",
    "--no-cli",
  ], { protocol: "tcp" });
  await echoViaCoturn(t, fixture, {
    turnOpts: { transport: "tls", insecureSkipVerify: true },
  });
});

test("direct over IPv6 TURN (coturn) echo", { skip: !hasCoturn, timeout: 60000 }, async (t) => {
  await echoViaCoturn(t, startLoopbackTurn("udp", "::1"), {
    address: "::1", turnOpts: { requestIpv6Relay: true },
  });
});
