// Local coturn lifecycle shared by native and browser interoperability suites.
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { StunMessageType } from "../proto_gen.js";
import { StunMessage } from "../stun.js";
import { USER, PASS } from "./fake_turn.js";

export const hasCoturn = spawnSync("turnserver", ["-h"], { encoding: "utf8" }).error == null;

// Probe-close free port: coturn takes a numeric port
// argument, so bind(0), read the allocated port, close, and
// let coturn rebind it. Verify the requested listener after startup.
export async function freePort(address = "127.0.0.1", protocol = "udp") {
  if (!["udp", "tcp"].includes(protocol)) throw new Error("Expected udp or tcp");
  if (!["127.0.0.1", "::1"].includes(address)) throw new Error("Expected loopback");
  const socket = protocol === "tcp"
    ? net.createServer(peer => peer.destroy()).listen(0, address)
    : dgram.createSocket(net.isIPv6(address) ? "udp6" : "udp4").bind(0, address);
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

// A coturn child may stay alive while blocked on another listener.
// Check our own loopback fixture with the same codec as the dialer.
async function udpAnswers(address, port) {
  const socket = dgram.createSocket(net.isIPv6(address) ? "udp6" : "udp4");
  const request = new StunMessage(StunMessageType.BINDING_REQUEST);
  let timer;
  try {
    return await new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 800);
      socket.once("error", () => resolve(false));
      socket.on("message", (data, peer) => {
        if (peer.address !== address || peer.port !== port) return;
        const reply = StunMessage.decode(data);
        if (reply?.type === StunMessageType.BINDING_SUCCESS &&
            reply.transactionId.equals(request.transactionId)) resolve(true);
      });
      socket.send(request.encode(), port, address);
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

async function tcpAccepts(address, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, address);
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
    sock.setTimeout(2000, () => { sock.destroy(); resolve(false); });
  });
}

export async function startCoturn(buildArgs, { protocol = "udp", address = "127.0.0.1" } = {}) {
  if (!hasCoturn) throw new Error("This suite needs coturn (turnserver on PATH)");
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort(address, protocol);
    const plainPort = protocol === "tcp" ? await freePort(address, protocol) : undefined;
    if (port === plainPort) {
      failure = "could not reserve distinct plain and TLS ports";
      continue;
    }
    const turn = spawn("turnserver", ["-n", "--log-file=stdout", "--pidfile=", "--relay-threads=1", ...buildArgs(port, plainPort)], { stdio: "ignore" });
    await sleep(800);
    if (turn.exitCode !== null || turn.signalCode !== null) {
      failure = `turnserver exited during startup (${turn.signalCode ?? turn.exitCode})`;
      continue;
    }
    const ready = protocol === "tcp" ? tcpAccepts : udpAnswers;
    if (!(await ready(address, port))) {
      failure = `turnserver did not answer on ${protocol} port ${port}`;
      turn.kill();
      continue;
    }
    return { turn, port };
  }
  throw new Error(`coturn failed to start after 3 attempts: ${failure}`);
}

// Offer exactly one listener transport. Some browsers omit relayProtocol
// from getStats. A successful relay-only call then still proves the path.
export function startLoopbackTurn(protocol, address = "127.0.0.1") {
  return startCoturn(p => [
    `--listening-ip=${address}`,
    `--listening-port=${p}`,
    `--relay-ip=${address}`,
    "--no-tls", "--no-dtls", protocol === "udp" ? "--no-tcp" : "--no-udp",
    "--realm=dc.test",
    "--user=" + USER + ":" + PASS, "--lt-cred-mech",
    `--allowed-peer-ip=${address}`, "--allow-loopback-peers", "--no-cli",
  ], { protocol, address });
}
