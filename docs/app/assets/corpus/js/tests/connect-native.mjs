// Native Echo endpoints for the Connect matrix.
import { spawn, execSync } from "node:child_process";
import { Duplex } from "node:stream";
import { StreamDataChannel } from "../src/stdio.js";
import { LANGS } from "./interop-languages.mjs";

const js = role => [process.execPath, "js/examples/echo_stdio.mjs", role];
export const endpoints = { ...LANGS, js: {client: js("client"), server: js("server")} };

export function buildNative(langs) {
  if (process.env.MATRIX_PREBUILT === "1") return;
  for (const name of new Set(langs)) {
    const { build } = endpoints[name];
    if (build) execSync(build, { stdio: "inherit", shell: "/bin/bash" });
  }
}

const expected = ["unary=echo: hello", "server_stream=tick#0,tick#1,tick#2",
                  "client_stream=a+b+c", "bidi=x,y", "metadata=echo: hello [meta]"];
export function verified(lines) {
  return expected.every(line => lines.includes(line)) &&
    lines.includes("deadline=4") &&
    lines.some(line => /^error_case=.*(INVALID|asked to fail)/.test(line));
}

// Keep a native client's stdin open until the final status has arrived.
// The caller installs both directions of the WebRTC relay before run().
export function nativePeer(lang, role, cleanup) {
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
    for (const p of children) p.stdout.unpipe();
    for (const p of children) p.stdin.end();
    const timer = setTimeout(() => children.forEach(p => p.kill("SIGKILL")), 3000);
    Promise.all(children.map(p => p.result)).then(codes => {
      clearTimeout(timer);
      if (codes.some(code => code !== 0)) failures.push("exits " + codes.join(","));
      if (failures.length) rejectDone(Error(failures.join(" ") + " " + log));
      else resolveDone({lines: log.trim().split(/\r?\n/)});
    });
  }
  function launch([cmd, ...args]) {
    const p = spawn(cmd, args);
    children.push(p);
    p.once("error", stop);
    p.stdin.on("error", err => { if (!stopped) stop(err); });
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
      const endpoint = launch(endpoints[lang][role]);
      const encode = launch([CONNECT_ADAPTER, CONNECT_BINDING, role, "encode"]);
      const decode = launch([CONNECT_ADAPTER, CONNECT_BINDING, role, "decode"]);
      for (const p of [encode, decode]) p.stderr.on("data", data => stop(data));
      channel = new StreamDataChannel(Duplex.from({readable: encode.stdout, writable: decode.stdin}));
      channel.addEventListener("message", event => listener(event.data));
      endpoint.stdout.pipe(encode.stdin);
      decode.stdout.pipe(endpoint.stdin);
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
