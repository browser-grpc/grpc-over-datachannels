// Test-only localhost identity. Fresh for every run, never exported as an asset.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function localhostIdentity({ dualStack = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "grpc-dc-h2-"));
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const cleanup = () => rmSync(dir, {recursive: true, force: true});
  process.once("exit", cleanup);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert,
    "-days", "1", "-nodes", "-subj", "/CN=localhost",
    "-addext", "basicConstraints=critical,CA:FALSE",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1" +
      (dualStack ? ",IP:" + networks[1].loopback + ",IP:" + networks[1].server : ""),
  ], {stdio: "ignore"});
  return {cert, key};
}

// Loopback UDP and virtual TCP share no ports. Each caller owns a fresh
// reservation until its server announces the other end of the tunnel.
export const networks = [
  { family: "ipv4", loopback: "127.0.0.1", client: "10.0.0.1", server: "10.0.0.2" },
  { family: "ipv6", loopback: "::1", client: "fd00:dc::1", server: "fd00:dc::2" },
];
export const udpAnnouncement = /tcp-stack=smoltcp udp-bind=(\S+)\r?\n/;
export const http2Announcement = /ingress http2=(\S+) /;

export function address(host, port) {
  return (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
}

export async function virtualLink({ loopback, client, server }) {
  const socket = createSocket(loopback.includes(":") ? "udp6" : "udp4");
  socket.bind(0, loopback);
  await once(socket, "listening");
  const bind = address(loopback, socket.address().port);
  const args = (ip, local, remote) => [
    "--tcp-stack", "smoltcp", "--virtual-ip", ip, "--udp-bind", local, "--udp-peer", remote,
  ];
  let closed;
  return {
    serverArgs: args(server, address(loopback, 0), bind),
    clientArgs: peer => args(client, bind, peer),
    release: () => closed ??= new Promise(resolve => socket.close(resolve)),
  };
}

export function http2CodecArgs(codec) {
  if (codec === "protobuf") return [];
  if (codec !== "dcs1") throw Error("unexpected HTTP/2 test codec " + codec);
  return ["--http2-codec", codec, "--dcs1-descriptor", "fixtures/echo_descriptor_set.bin"];
}

// Exercise both the DNS override and certificate verification against the
// unbracketed IPv6 IP SAN inferred from the bracketed HTTP/2 authority.
export function clientTls(network, cert) {
  return ["--http2-tls", "--tls-ca", cert,
    ...(network.family === "ipv4" ? ["--tls-server-name", "localhost"] : [])];
}
