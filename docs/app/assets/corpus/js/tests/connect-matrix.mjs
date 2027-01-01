// Generated native endpoints exchange Connect mux messages over stdio.
// No network services or browser runtime needed.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { matrixPairs, selectEndpoints, buildNative, runPair } from "./connect-native.mjs";

// The application builder also offers the original gRPC-DC frames directly.
const direct = process.argv.includes("--grpc-dc");
const { CONNECT_REPORT_DIR, MATRIX_CODEC:codec } = process.env;
if (codec && !direct) throw Error("codec matrix requires --grpc-dc");
const clients = selectEndpoints(process.env.MATRIX_CLIENTS);
const servers = selectEndpoints(process.env.MATRIX_SERVERS);
buildNative([...clients, ...servers]);

const queue = matrixPairs(clients, servers);
const results = [];
async function worker() {
  while (queue.length) {
    const result = await runPair(...queue.shift(), direct, codec);
    if (codec && process.env.MATRIX_SESSION === "1") result.session = "rust";
    if (process.env.MATRIX_CORE_DIR) result.nativeCore = "linked";
    results.push(result);
    if (!result.ok) console.error(JSON.stringify(result));
  }
}
await Promise.all(Array.from({length: Number(process.env.MATRIX_JOBS || 4)}, worker));
const passed = results.filter(r => r.ok).length;
if (CONNECT_REPORT_DIR) {
  mkdirSync(CONNECT_REPORT_DIR, {recursive: true});
  writeFileSync(resolve(CONNECT_REPORT_DIR, codec ? "native-" + codec + ".json" : direct ? "native-grpc-dc.json" : "native-mux.json"), JSON.stringify(results, null, 2));
}
console.log(direct ? "gRPC-DC native pairs passed" : "Connect mux native pairs passed", passed, "/", results.length);
if (passed !== results.length) process.exitCode = 1;
