// Native Echo endpoints for the Connect matrix.
import { spawn, execSync } from "node:child_process";
import { StreamDataChannel } from "../src/stdio.js";
import { echoEndpoints as endpoints, missingResults } from "./interop-languages.mjs";
export { endpoints };

export function selectEndpoints(names) {
  const langs = names ? names.split(",").map(name => name.trim()) : Object.keys(endpoints);
  for (const lang of langs) if (!Object.hasOwn(endpoints, lang)) throw Error("unknown language " + lang);
  return langs;
}

// Full cross-product by default. A cycle is a quick smoke test in which
// every language initiates and serves in each applicable environment.
// Browsers use the native/ prefix. Native-only runs use bare names.
export function matrixPairs(clients, servers, pairing = process.env.MATRIX_PAIRING || "all") {
  const native = name => name.startsWith("native/");
  if (pairing === "all") {
    return clients.flatMap(a => servers.filter(b => !(native(a) && native(b))).map(b => [a, b]));
  }
  if (pairing !== "cycle") throw Error("expected MATRIX_PAIRING=all or cycle");
  const pairs = [];
  for (const [from, to] of [[false, false], [true, false], [false, true]]) {
    const left = clients.filter(n => native(n) === from);
    const right = servers.filter(n => native(n) === to);
    if (!left.length || !right.length) continue;
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      pairs.push([left[i % left.length], right[(i + 1) % right.length]]);
    }
  }
  return pairs;
}

export function buildNative(langs) {
  if (process.env.MATRIX_PREBUILT === "1") return;
  for (const name of new Set(langs)) {
    const { build } = endpoints[name];
    if (build) execSync(build, { stdio: "inherit", shell: "/bin/bash" });
  }
}

export function verified(lines) {
  return missingResults(lines).length === 0;
}

// A client can exit after a local deadline while the server's last reply
// is in flight. Its stdin can break before Node delivers the final status
// on stderr. Defer only that pipe error until the transcript has drained.
// The normal completion checks still require every result and clean exits.
function watchInput(child, isClient, fail) {
  child.stdin.on("error", error => {
    if (isClient && error.code === "EPIPE" && !child.stderr.readableEnded) {
      child.stderr.once("end", () => fail(error));
    } else {
      fail(error);
    }
  });
}

// A stdio adapter may have spawned its own endpoint. Killing just the
// adapter can leave a blocked endpoint holding stderr, preventing close
// forever. Put only our test child and its descendants in a private group.
export function startPeer(cmd, args) {
  const group = process.platform !== "win32";
  const child = spawn(cmd, args, {detached:group});
  let closed = false;
  child.once("close", () => { closed = true; });
  child.stopTree = () => {
    if (closed || !child.pid) return;
    if (!group) { child.kill("SIGKILL"); return; }
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  return child;
}

// The SDK reassembles whole IPC records between peers. Close only the input
// here. EOF must propagate through decoder -> endpoint -> encoder in order:
// unpiping any intermediate stream can cut off a partially written record.
function transport(endpoint, filter, receive, fail) {
  let {stdin: writable, stdout: readable} = endpoint;
  if (filter) {
    const encode = filter("encode");
    const decode = filter("decode");
    readable.pipe(encode.stdin);
    decode.stdout.pipe(writable);
    readable = encode.stdout;
    writable = decode.stdin;
  }
  // A stdio client can exit after its last status independently of stdin.
  // Keep reading stdout until EOF even when the write side has closed.
  const input = new StreamDataChannel(writable);
  const output = new StreamDataChannel(readable);
  let ending = false;
  output.addEventListener("error", event => fail(event.error));
  output.addEventListener("message", event => receive(event.data));
  return {
    send(frame) {
      if (!ending) input.send(frame);
    },
    end() {
      ending = true;
      input.close();
    },
  };
}

// Use the same shutdown and completion checks for raw gRPC-DC and Connect.
// Only the direct Lua and PHP stdio clients check deadlines cooperatively
// between blocking reads. Connect adapters must always enforce the deadline.
export async function runPair(client, server, direct, codec) {
  const tools = codec && await import("./codec-wire.mjs");
  const monitor = tools && tools.codecObserver(codec);
  const command = (cmd, role) => tools ? tools.codecCommand(cmd,codec,role) : cmd;
  const { CONNECT_ADAPTER, CONNECT_BINDING } = process.env;
  const cooperative = !codec && direct && (client === "lua" || client === "php");
  const processes = [];
  const peers = {};
  const errors = [];
  let log = "";
  let finished = false, killTimer, failed = false;
  function stop(reason) {
    if (reason) { failed = true; errors.push(reason); }
    if (finished) return;
    finished = true;
    for (const peer of Object.values(peers)) peer.end();
    killTimer = setTimeout(() => processes.forEach(p => p.stopTree()), 2500).unref();
  }
  function launch(label, [cmd, ...args]) {
    const p = startPeer(cmd, args);
    processes.push(p);
    p.on("error", err => stop(label + ": " + err.message));
    watchInput(p, label === "client", err => { if (!finished) stop(label + ": " + err.message); });
    let diagnostic = "";
    p.stderr.setEncoding("utf8");
    p.stderr.on("data", data => {
      if (label === "client") {
        log += data;
        if (!missingResults(log.trim().split(/\r?\n/), true).length) stop();
      } else {
        // A final partial record only surfaces when the filter reads EOF.
        diagnostic = (diagnostic + data).slice(-4096);
      }
    });
    p.result = new Promise(resolve => p.on("close", (code, signal) => {
      if (diagnostic.trim()) errors.push(label + ": " + diagnostic.trim());
      if (!finished) stop(label + " exited early");
      if (code !== 0) errors.push(label + " exited " + (code ?? signal));
      resolve(code ?? signal);
    }));
    return p;
  }
  const a = launch("client", command(endpoints[client].client, "client"));
  const b = launch("server", command(endpoints[server].server, "server"));
  for (const [endpoint, role, peer] of [[a, "client", "server"], [b, "server", "client"]]) {
    const filter = op => launch(role + " " + op, [CONNECT_ADAPTER, CONNECT_BINDING, role, op]);
    peers[role] = transport(endpoint, direct ? null : filter, frame => {
      try {
        monitor?.observe(role === "client",frame);
        peers[peer].send(frame);
      } catch (err) { stop(String(err)); }
    }, err => stop(role + ": " + err.message));
  }
  const timer = setTimeout(() => stop("timeout"), 15000);
  const exits = await Promise.all(processes.map(p => p.result));
  clearTimeout(timer);
  clearTimeout(killTimer);
  const lines = log.trim().split(/\r?\n/);
  const missing = missingResults(lines, cooperative);
  if (missing.length) errors.push("missing " + missing.join(", "));
  let wire;
  try { wire = monitor?.finish(); }
  catch (err) { failed = true; errors.push(String(err)); }
  const ok = !failed && !missing.length && exits.every(code => code === 0);
  return {client, server, ok, lines, exits, errors, wire};
}

// Keep a native client's stdin open until the final status has arrived.
// The caller installs both directions of the WebRTC relay before run().
export function nativePeer(lang, role, cleanup, codec, tools) {
  const { CONNECT_ADAPTER, CONNECT_BINDING } = process.env;
  let listener, channel, stopped = false, log = "";
  const children = [];
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const failures = [];
  function stop(error) {
    if (error) failures.push(String(error));
    if (stopped) return;
    stopped = true;
    channel?.end();
    const timer = setTimeout(() => children.forEach(p => p.stopTree()), 3000);
    Promise.all(children.map(p => p.result)).then(codes => {
      clearTimeout(timer);
      if (codes.some(code => code !== 0)) failures.push("exits " + codes.join(","));
      if (failures.length) rejectDone(Error(failures.join(" ") + " " + log));
      else resolveDone({lines: log.trim().split(/\r?\n/)});
    });
  }
  function launch([cmd, ...args], isClient = false) {
    const p = startPeer(cmd, args);
    children.push(p);
    p.once("error", stop);
    watchInput(p, isClient, err => { if (!stopped) stop(err); });
    p.result = new Promise(resolve => p.once("close", (code, signal) => {
      if (!stopped) stop(cmd + " quit before completion");
      resolve(code ?? signal);
    }));
    return p;
  }
  cleanup.push(() => { stop(); return done; });
  return {
    frames: {
      onMessage: fn => listener = fn,
      send: frame => { if (!stopped) channel.send(frame); },
    },
    run() {
      if (stopped) throw Error("native peer already closed");
      const cmd = endpoints[lang][role];
      const endpoint = launch(codec ? tools.codecCommand(cmd,codec,role) : cmd, role === "client");
      channel = transport(endpoint, codec ? null : op => {
        const p = launch([CONNECT_ADAPTER, CONNECT_BINDING, role, op]);
        p.stderr.on("data", stop);
        return p;
      }, listener, stop);
      endpoint.stderr.on("data", data => {
        log += data;
        if (role === "client" && (verified(log.trim().split(/\r?\n/)) || log.includes("deadline=no error"))) stop();
      });
      if (role === "client") return done;
      // Startup errors and shutdown status are checked on cleanup.
      done.catch(() => {});
    },
  };
}
