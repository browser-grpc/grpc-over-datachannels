// Native applications speak their existing framed stdio protocol. Rust
// terminates HTTP/2 in both directions. Only the UDP tunnel uses host UDP.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildNative, endpoints, selectEndpoints } from "./connect-native.mjs";
import { missingResults } from "./interop-languages.mjs";
import {
  address, clientTls, http2Announcement, http2CodecArgs,
  localhostIdentity, networks, udpAnnouncement, virtualLink,
} from "./http2-test-identity.mjs";

process.chdir(fileURLToPath(new URL("../..", import.meta.url)));
const binary = process.env.GRPC_DC_H2 || "proxy/tcp-sidecar/target/debug/grpc-dc-h2";
const clients = selectEndpoints(process.env.MATRIX_CLIENTS);
const servers = selectEndpoints(process.env.MATRIX_SERVERS);
const full = process.argv.includes("--full") || process.env.MATRIX_CLIENTS || process.env.MATRIX_SERVERS;
buildNative([...clients, ...servers]);
const dualStack = process.argv.includes("--dual-stack");
const codecs = process.argv.includes("--both-codecs") ? ["protobuf", "dcs1"] : ["protobuf"];
const {cert, key} = localhostIdentity({ dualStack });

function start(args, onLine) {
  const proc = spawn(binary, args, {stdio: ["ignore", "ignore", "pipe"]});
  const state = {proc, log: ""};
  state.exit = new Promise(resolve => {
    proc.once("error", e => resolve(e.message));
    proc.once("close", (code, signal) => resolve(code ?? signal));
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", text => {
    state.log += text;
    onLine?.(state);
  });
  return state;
}

async function stop(state) {
  if (!state) return;
  state.proc.kill("SIGTERM");
  const timer = setTimeout(() => state.proc.kill("SIGKILL"), 7000);
  try { return await state.exit; } finally { clearTimeout(timer); }
}

async function run(client, server, network, smol, tls, codec) {
  const { family, loopback } = network;
  const row = {client, server, family, stack: smol ? "smoltcp" : "os", tls, codec, ok: false};
  const wire = http2CodecArgs(codec);
  let link, listener, caller, timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error("HTTP/2 pair timed out")), 45000);
  });
  try {
    link = smol ? await virtualLink(network) : null;
    let ready;
    const listening = new Promise(resolve => { ready = resolve; });
    listener = start([
      ...(link?.serverArgs ?? ["--host", loopback]), "--http2", smol ? "8443" : "0", ...wire,
      ...(tls ? ["--tls-cert", cert, "--tls-key", key] : []),
      "--", ...endpoints[server].server,
    ], ({log}) => {
      // A stderr chunk can end in the middle of a port number.
      const addr = log.match(http2Announcement)?.[1];
      const peer = log.match(udpAnnouncement)?.[1];
      if (addr && (!smol || peer)) ready({addr, peer});
    });
    const premature = listener.exit.then(code => { throw Error("server exited early: " + code); });
    const {addr, peer} = await Promise.race([listening, premature, deadline]);
    const expected = address(smol ? network.server : loopback, smol ? 8443 : "");
    if (smol ? addr !== expected : !addr.startsWith(expected)) {
      throw Error("unexpected HTTP/2 listener " + addr);
    }
    await link?.release();
    let finished = false;
    const missing = log => missingResults(log.trim().split(/\r?\n/));
    caller = start([
      ...(link?.clientArgs(peer) ?? []), "--http2-dial", addr, ...wire,
      ...(tls ? clientTls(network, cert) : []),
      "--", ...endpoints[client].client,
    ], ({proc, log}) => {
      // Long-lived readers wait for EOF after the last status. Ask the
      // adapter to close its pipe, then require the actual child exit code.
      if (!finished && !missing(log).length) {
        finished = true;
        proc.kill("SIGTERM");
      }
    });
    const code = await Promise.race([caller.exit, premature, deadline]);
    if (code !== 0 || missing(caller.log).length) {
      throw Error("client exit " + code + ", missing " + missing(caller.log).join(", "));
    }
    const serverCode = await stop(listener);
    if (serverCode !== 0) throw Error("server exit " + serverCode);
    row.ok = true;
  } catch (error) {
    row.error = String(error);
    console.error(row.error, caller?.log, listener?.log);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    await link?.release();
    await Promise.all([stop(caller), stop(listener)]);
  }
  return row;
}

const results = [];
for (const network of dualStack ? networks : networks.slice(0, 1)) {
  for (const codec of codecs) await runMatrix(network, codec);
}

async function runMatrix(network, codec) {
  for (const smol of [false, true]) {
    for (const tls of [false, true]) {
      for (const [index, client] of clients.entries()) {
        const targets = full ? servers : [servers[(index + 1) % servers.length]];
        for (const server of targets) {
          const row = await run(client, server, network, smol, tls, codec);
          results.push(row);
          console.log(row.ok ? "ok" : "FAIL", row.family, codec, row.stack, tls ? "tls" : "h2c", client, "->", server);
        }
      }
    }
  }
}
const passed = results.filter(row => row.ok).length;
console.log("HTTP/2 native matrix", passed + "/" + results.length);
if (process.env.HTTP2_MATRIX_REPORT) {
  writeFileSync(process.env.HTTP2_MATRIX_REPORT, JSON.stringify(results, null, 2) + "\n");
}
