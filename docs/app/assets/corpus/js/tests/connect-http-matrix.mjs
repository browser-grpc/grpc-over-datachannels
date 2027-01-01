// Generated stdio peers communicate over Connect HTTP via separate edge processes.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endpoints, buildNative, verified, selectEndpoints } from "./connect-native.mjs";

const { CONNECT_EDGE, CONNECT_BINDING, CONNECT_REPORT_DIR, CONNECT_CERT, CONNECT_KEY } = process.env;
const codec = process.env.CONNECT_CODEC || "protobuf";
const jobs = Number(process.env.MATRIX_JOBS ?? 4);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw Error("invalid MATRIX_JOBS");
const clients = selectEndpoints(process.env.MATRIX_CLIENTS);
const servers = selectEndpoints(process.env.MATRIX_SERVERS);
buildNative([...clients, ...servers]);

async function run(client, server, tls) {
  const children = [];
  const row = { client, server, codec, transport: tls ? "TLS + WebSocket" : "h2c", ok: false };
  function start(args) {
    const p = spawn(CONNECT_EDGE, ["-binding", CONNECT_BINDING, "-http-codec", codec, ...args], {stdio:["ignore", "ignore", "pipe"]});
    children.push(p);
    p.exited = new Promise(resolve => {
      p.on("error", e => resolve(e.message));
      p.on("close", (code, signal) => resolve(code ?? signal));
    });
    return p;
  }
  let timer;
  try {
    const listener = start(["-mode", "listen", ...(tls ? ["-tls-cert", CONNECT_CERT, "-tls-key", CONNECT_KEY, "-websocket"] : []),
                            "--", ...endpoints[server].server]);
    await Promise.race([
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("pair timed out")), 20000); }),
      listener.exited.then(code => { throw Error("listener exited " + code); }),
      (async () => {
        const backend = await new Promise(resolve => {
          row.serverLog = "";
          listener.stderr.on("data", chunk => {
            row.serverLog += chunk;
            const url = row.serverLog.match(/^listening (https?:\/\/127\.0\.0\.1:\d+)$/m);
            if (url) resolve(url[1]);
          });
        });
        const caller = start(["-mode", "client", "-backend", backend, ...(tls ? ["-ca", CONNECT_CERT, "-websocket"] : []),
                              "--", ...endpoints[client].client]);
        row.clientLog = "";
        caller.stderr.on("data", chunk => {
          row.clientLog += chunk;
          // Some language harnesses keep an input loop open until EOF.
          if (verified(row.clientLog.trim().split(/\r?\n/))) caller.kill("SIGTERM");
        });
        const code = await caller.exited;
        if (code !== 0 || !verified(row.clientLog.trim().split(/\r?\n/))) throw Error("client exited " + code);
      })(),
    ]);
    row.ok = true;
  } catch (e) { row.error = String(e); process.exitCode = 1; }
  finally {
    clearTimeout(timer);
    for (const p of children) p.kill();
    await Promise.all(children.map(p => p.exited));
  }
  return row;
}
const queue = clients.flatMap(a => servers.flatMap(b => [[a,b,false],[a,b,true]]));
const results = [];
async function worker() {
  while (queue.length) {
    const row = await run(...queue.shift());
    results.push(row);
    console.log(row.transport, row.client, "->", row.server, row.ok ? "OK" : JSON.stringify(row));
  }
}
await Promise.all(Array.from({length:jobs},worker));
if (CONNECT_REPORT_DIR) {
  mkdirSync(CONNECT_REPORT_DIR,{recursive:true});
  writeFileSync(join(CONNECT_REPORT_DIR,codec === "protobuf" ? "native-http.json" : "native-http-dcs1.json"),JSON.stringify(results,null,2));
}
console.log("Native Connect HTTP pairs passed",results.filter(row => row.ok).length,"/",results.length);
