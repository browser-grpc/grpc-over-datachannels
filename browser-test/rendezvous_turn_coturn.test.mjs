// A production TURN implementation with a single listener transport at
// a time. The relay still sends UDP to the Rust/Go rendezvous listener.
// Coturn also needs --allow-loopback-peers for this isolated fixture.
import {execFileSync, spawn} from "node:child_process";
import {join} from "node:path";
import {ROOT} from "./harness.mjs";
import {buildGoServer, firstStdoutLine} from "./rendezvous_server.mjs";
import {runRendezvousRelay} from "./turn-fixture.mjs";
import {startLoopbackTurn} from "../webrtc/js/test/coturn.js";

execFileSync("cargo", ["build", "--features", "webrtc", "--example", "rendezvous_echo"], {
  cwd: join(ROOT,"rust"), stdio: "inherit",
});
const binaries = {
  rust: join(ROOT, "rust", "target", "debug", "examples", "rendezvous_echo"),
  go: buildGoServer(),
};

const children = [], cases = [];
try {
  const listeners = [];
  for (const [stack, bin] of Object.entries(binaries)) {
    const proc = spawn(bin, [], {stdio:["ignore","pipe","inherit"]});
    children.push(proc);
    const descriptor = JSON.parse(await firstStdoutLine(proc));
    listeners.push({stack,descriptor:{...descriptor,host:"127.0.0.1"}});
  }
  for (const protocol of ["udp","tcp"]) {
    const {turn, port} = await startLoopbackTurn(protocol);
    children.push(turn);
    for (const {stack, descriptor} of listeners) cases.push({
      descriptor, protocol,
      turn: "127.0.0.1:" + port + "?transport=" + protocol,
      label: "coturn/" + protocol + " (" + stack + " listener)",
    });
  }
  await runRendezvousRelay(cases);
  console.log("rendezvous-over-coturn browser test passed");
} finally {
  for (const child of children) child.kill();
}
