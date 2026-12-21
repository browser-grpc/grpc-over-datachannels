// Generated native endpoints exchange Connect mux messages over stdio.
// No network services or browser runtime needed.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { endpoints, buildNative, verified } from "./connect-native.mjs";

// The application builder also offers the original gRPC-DC frames directly.
const direct = process.argv.includes("--grpc-dc");
const { MATRIX_CLIENTS, MATRIX_SERVERS, CONNECT_REPORT_DIR,
        CONNECT_ADAPTER, CONNECT_BINDING } = process.env;
function select(names) {
  const langs = names ? names.split(",") : Object.keys(endpoints);
  for (const lang of langs) if (!Object.hasOwn(endpoints, lang)) throw Error("unknown language " + lang);
  return langs;
}
const clients = select(MATRIX_CLIENTS);
const servers = select(MATRIX_SERVERS);
buildNative([...clients, ...servers]);

async function run(client, server) {
  const processes = [];
  const errors = [];
  let log = "";
  let finished = false;
  function stop(reason) {
    if (reason) errors.push(reason);
    if (finished) return;
    finished = true;
    for (const p of processes) p.stdout.unpipe();
    for (const p of processes) p.stdin.end();
    setTimeout(() => processes.forEach(p => p.kill("SIGKILL")), 2500).unref();
  }
  function launch(label, [cmd, ...args]) {
    const p = spawn(cmd, args);
    processes.push(p);
    p.on("error", err => stop(label + ": " + err.message));
    p.stdin.on("error", err => { if (!finished) stop(label + ": " + err.message); });
    p.stderr.on("data", data => {
      if (label === "client") {
        log += data;
        if (verified(log.trim().split(/\r?\n/)) || log.includes("deadline=no error")) stop();
      } else if (!finished) errors.push(label + ": " + String(data).trim());
    });
    p.result = new Promise(resolve => p.on("close", (code, signal) => {
      if (!finished) stop(label + " exited early");
      resolve(code ?? signal);
    }));
    return p;
  }
  const filter = (role, op) => launch(role + " " + op, [CONNECT_ADAPTER, CONNECT_BINDING, role, op]);
  const a = launch("client", endpoints[client].client);
  const b = launch("server", endpoints[server].server);
  for (const [from, role, to, peer] of [[a, "client", b, "server"], [b, "server", a, "client"]]) {
    if (direct) { from.stdout.pipe(to.stdin); continue; }
    const encode = filter(role, "encode");
    const decode = filter(peer, "decode");
    from.stdout.pipe(encode.stdin);
    encode.stdout.pipe(decode.stdin);
    decode.stdout.pipe(to.stdin);
  }
  const timer = setTimeout(() => stop("timeout"), 15000);
  const exits = await Promise.all(processes.map(p => p.result));
  clearTimeout(timer);
  const lines = log.trim().split(/\r?\n/);
  const ok = verified(lines) && exits.every(code => code === 0);
  return {client, server, ok, lines, exits, errors};
}

const queue = clients.flatMap(client => servers.map(server => [client, server]));
const results = [];
async function worker() {
  while (queue.length) {
    const result = await run(...queue.shift());
    results.push(result);
    if (!result.ok) console.error(JSON.stringify(result));
  }
}
await Promise.all(Array.from({length: 4}, worker));
const passed = results.filter(r => r.ok).length;
if (CONNECT_REPORT_DIR) {
  mkdirSync(CONNECT_REPORT_DIR, {recursive: true});
  writeFileSync(resolve(CONNECT_REPORT_DIR, direct ? "native-grpc-dc.json" : "native-mux.json"), JSON.stringify(results, null, 2));
}
console.log(direct ? "gRPC-DC native pairs passed" : "Connect mux native pairs passed", passed, "/", results.length);
if (passed !== results.length) process.exitCode = 1;
