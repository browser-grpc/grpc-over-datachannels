// Cross-language interop matrix: every language's stdio Echo
// client against every language's stdio Echo server (15 x 15
// ordered pairs), connected by a raw byte pump. Both harnesses
// speak the same length-prefixed stdio transport and print one
// stderr line per call shape (stdout carries frames), so a pair
// passes when the client exits 0 with the canonical lines:
//   unary=echo: hello
//   server_stream=tick#0,tick#1,tick#2
//   client_stream=a+b+c
//   bidi=x,y
// Builds each harness once (same commands as the per-language
// Makefile recipes). Focus with MATRIX_CLIENTS / MATRIX_SERVERS
// (comma-separated language names). Run via `make
// test-interop-matrix`.

import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { Channel, setTracer } from "../index.js";
import { EchoClient } from "../examples/echo_grpc_dc.js";
import { EchoRequest, EchoResponse } from "../examples/echo_pb.js";
import { StreamDataChannel } from "../src/stdio.js";
import { FrameType, MAX_DATA_PAYLOAD, StatusCode, decodeFrame, encodeFrame, headersFrame, statusFrame } from "../src/codec.js";
import { execSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SWIFTC = process.env.SWIFTC || "swiftc";
const KOTLINC = process.env.KOTLINC || "kotlinc";
const DART = process.env.DART || "dart";
const LUA = process.env.LUA || "lua";
const RUBY = process.env.RUBY || "ruby";
const PHP = process.env.PHP || "php";
const SCALAC = process.env.SCALAC || "scalac";
const SCALA3_HOME = process.env.SCALA3_HOME || "/usr/local/scala3";
const SCALA_LIBS = `${SCALA3_HOME}/lib/scala3-library_3-3.3.6.jar:${SCALA3_HOME}/lib/scala-library-2.13.16.jar`;
const CXX = process.env.CXX || "g++";

const LANGS = {
  go: {
    build: "cd go && mkdir -p build && go build -o build/echo_server_stdio ./examples/echo_server_stdio && go build -o build/echo_client_stdio ./examples/echo_client_stdio",
    client: ["go/build/echo_client_stdio"],
    server: ["go/build/echo_server_stdio"],
  },
  rust: {
    build: "cd rust && cargo build --examples",
    client: ["rust/target/debug/examples/echo_client_stdio"],
    server: ["rust/target/debug/examples/echo_server_stdio"],
  },
  python: {
    build: null,
    client: ["python3", "python/examples/echo_client_stdio.py"],
    server: ["python3", "python/examples/echo_server_stdio.py"],
  },
  java: {
    build: "cd java && mkdir -p build && javac -encoding UTF-8 -d build $(find grpcdc examples -name '*.java')",
    client: ["java", "-cp", "java/build", "echo.EchoClientStdio"],
    server: ["java", "-cp", "java/build", "echo.EchoServerStdio"],
  },
  csharp: {
    build: "cd csharp && dotnet build examples/EchoServerStdio/EchoServerStdio.csproj --nologo -v q && dotnet build examples/EchoClientStdio/EchoClientStdio.csproj --nologo -v q",
    client: ["dotnet", "csharp/examples/EchoClientStdio/bin/Debug/net8.0/EchoClientStdio.dll"],
    server: ["dotnet", "csharp/examples/EchoServerStdio/bin/Debug/net8.0/EchoServerStdio.dll"],
  },
  cpp: {
    build: `mkdir -p cpp/build && ${CXX} -std=c++17 -pthread -O1 -Icpp -I. cpp/examples/echo_server_stdio.cpp -L ${ROOT}rust/target/release -lgrpc_dc -Wl,-rpath,${ROOT}rust/target/release -o cpp/build/echo_server_stdio && ${CXX} -std=c++17 -pthread -O1 -Icpp -I. cpp/examples/echo_client_stdio.cpp -L ${ROOT}rust/target/release -lgrpc_dc -Wl,-rpath,${ROOT}rust/target/release -o cpp/build/echo_client_stdio`,
    client: ["cpp/build/echo_client_stdio"],
    server: ["cpp/build/echo_server_stdio"],
  },
  swift: {
    build: `mkdir -p swift/build && ${SWIFTC} -swift-version 5 -O -L ${ROOT}rust/target/release -lgrpc_dc -Xlinker -rpath -Xlinker ${ROOT}rust/target/release swift/grpcdc/*.swift swift/examples/Pb.swift swift/examples/EchoMessages.swift swift/examples/EchoRequestStruct.swift swift/examples/EchoResponseStruct.swift swift/examples/StructDcBridge.swift swift/examples/EchoGrpcDc.swift swift/examples/EchoServiceImpl.swift swift/examples/StdioTransport.swift swift/examples/EchoServerStdio/main.swift -o swift/build/echo_server_stdio && ${SWIFTC} -swift-version 5 -O -L ${ROOT}rust/target/release -lgrpc_dc -Xlinker -rpath -Xlinker ${ROOT}rust/target/release swift/grpcdc/*.swift swift/examples/Pb.swift swift/examples/EchoMessages.swift swift/examples/EchoRequestStruct.swift swift/examples/EchoResponseStruct.swift swift/examples/StructDcBridge.swift swift/examples/EchoGrpcDc.swift swift/examples/EchoServiceImpl.swift swift/examples/StdioTransport.swift swift/examples/EchoClientStdio/main.swift -o swift/build/echo_client_stdio`,
    client: ["swift/build/echo_client_stdio"],
    server: ["swift/build/echo_server_stdio"],
  },
  kotlin: {
    build: `${KOTLINC} -include-runtime kotlin/grpcdc/*.kt kotlin/examples/Pb.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/EchoServerStdio/Main.kt -d kotlin/build/echo_server_stdio.jar && ${KOTLINC} -include-runtime kotlin/grpcdc/*.kt kotlin/examples/Pb.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/EchoClientStdio/Main.kt -d kotlin/build/echo_client_stdio.jar`,
    client: ["java", "-jar", "kotlin/build/echo_client_stdio.jar"],
    server: ["java", "-jar", "kotlin/build/echo_server_stdio.jar"],
  },
  dart: {
    build: `mkdir -p dart/build && ${DART} compile exe dart/examples/EchoServerStdio/main.dart -o dart/build/echo_server_stdio && ${DART} compile exe dart/examples/EchoClientStdio/main.dart -o dart/build/echo_client_stdio`,
    client: ["dart/build/echo_client_stdio"],
    server: ["dart/build/echo_server_stdio"],
  },
  zig: {
    build: `cd zig && ${process.env.ZIG || "zig"} build --prefix build`,
    client: ["zig/build/bin/echo_client_stdio"],
    server: ["zig/build/bin/echo_server_stdio"],
  },
  c: {
    build: `mkdir -p c/build && gcc -std=c99 -Wall -Wextra -pthread -O1 -Ic -Ic/examples c/grpcdc/grpcdc.c c/grpcdc/memory_transport.c c/examples/stdio_transport.c c/examples/echo_server_stdio.c -L ${ROOT}rust/target/release -lgrpc_dc -Wl,-rpath,${ROOT}rust/target/release -o c/build/echo_server_stdio && gcc -std=c99 -Wall -Wextra -pthread -O1 -Ic -Ic/examples c/grpcdc/grpcdc.c c/grpcdc/memory_transport.c c/examples/stdio_transport.c c/examples/echo_client_stdio.c -L ${ROOT}rust/target/release -lgrpc_dc -Wl,-rpath,${ROOT}rust/target/release -o c/build/echo_client_stdio`,
    client: ["c/build/echo_client_stdio"],
    server: ["c/build/echo_server_stdio"],
  },
  lua: {
    build: null,
    client: [LUA, "lua/examples/echo_client_stdio.lua"],
    server: [LUA, "lua/examples/echo_server_stdio.lua"],
  },
  ruby: {
    build: null,
    client: [RUBY, "ruby/examples/echo_client_stdio.rb"],
    server: [RUBY, "ruby/examples/echo_server_stdio.rb"],
  },
  php: {
    build: null,
    client: [PHP, "php/examples/echo_client_stdio.php"],
    server: [PHP, "php/examples/echo_server_stdio.php"],
  },
  scala: {
    build: `mkdir -p scala/build && ${SCALAC} -d scala/build/echo_server_stdio.jar scala/grpcdc/*.scala scala/examples/EchoMessages.scala scala/examples/EchoRequestStruct.scala scala/examples/EchoResponseStruct.scala scala/examples/EchoGrpcDc.scala scala/examples/EchoServiceImpl.scala scala/examples/StdioTransport.scala scala/examples/EchoServerStdio/Main.scala && ${SCALAC} -d scala/build/echo_client_stdio.jar scala/grpcdc/*.scala scala/examples/EchoMessages.scala scala/examples/EchoRequestStruct.scala scala/examples/EchoResponseStruct.scala scala/examples/EchoGrpcDc.scala scala/examples/StdioTransport.scala scala/examples/EchoClientStdio/Main.scala`,
    client: ["java", "-cp", "scala/build/echo_client_stdio.jar:" + SCALA_LIBS, "echo.EchoClientStdio"],
    server: ["java", "-cp", "scala/build/echo_server_stdio.jar:" + SCALA_LIBS, "echo.EchoServerStdio"],
  },
};

const EXPECTED = [
  "unary=echo: hello",
  "server_stream=tick#0,tick#1,tick#2",
  "client_stream=a+b+c",
  "bidi=x,y",
  "metadata=echo: hello [meta]",
];

// Deadline waiver: the Lua and PHP clients' stdio transports
// block inside recvMessage, and their deadlines are only
// checked between messages (the documented cooperative-
// transport caveat in SPEC.md), so a slow-call deadline cannot
// fire mid-wait over stdio. Lua and PHP clients may report
// "deadline=no error"; every other client must report 4.
const DEADLINE_WAIVED = new Set(["lua", "php"]);

function hasDeadline(lines, clientLang) {
  if (lines.includes("deadline=4")) return true;
  return DEADLINE_WAIVED.has(clientLang) && lines.includes("deadline=no error");
}

// The fail call's line format varies per language (status
// name vs exception text); any error_case line carrying the
// INVALID_ARGUMENT name or the canonical message counts.
function hasErrorCase(lines) {
  return lines.some(
    (line) =>
      line.startsWith("error_case=") &&
      (line.includes("INVALID") || line.includes("asked to fail")),
  );
}

function runPair(clientLang, serverLang) {
  return new Promise((resolve) => {
    const clientCmd = LANGS[clientLang].client;
    const serverCmd = LANGS[serverLang].server;
    const server = spawn(serverCmd[0], serverCmd.slice(1), { cwd: ROOT });
    const client = spawn(clientCmd[0], clientCmd.slice(1), { cwd: ROOT });
    let stderr = "";
    let finishing = false;
    const linesComplete = () => {
      const lines = stderr.split("\n").map((s) => s.trim());
      return EXPECTED.every((line) => lines.includes(line)) && hasErrorCase(lines) && hasDeadline(lines, clientLang);
    };
    client.stderr.on("data", (d) => {
      stderr += d;
      // Once every call shape has reported, EOF both pipes so
      // the harnesses' reader threads can shut down.
      if (!finishing && linesComplete()) {
        finishing = true;
        client.stdout.unpipe(server.stdin);
        server.stdout.unpipe(client.stdin);
        client.stdin.end();
        server.stdin.end();
        setTimeout(() => { client.kill("SIGKILL"); server.kill("SIGKILL"); }, 5000).unref();
      }
    });
    server.stderr.on("data", () => {});
    client.stdout.pipe(server.stdin);
    server.stdout.pipe(client.stdin);
    const timer = setTimeout(() => {
      client.kill("SIGKILL");
      server.kill("SIGKILL");
      resolve({ ok: false, why: "timeout" });
    }, 60000);
    client.on("error", (err) => {
      clearTimeout(timer);
      server.kill("SIGKILL");
      resolve({ ok: false, why: String(err) });
    });
    // Wait for stderr to drain and require a clean exit even after the
    // last expected line. A shutdown crash or forced kill is a failure.
    client.on("close", (code, signal) => {
      clearTimeout(timer);
      server.kill("SIGKILL");
      const lines = stderr.split("\n").map((s) => s.trim()).filter(Boolean);
      const missing = EXPECTED.filter((line) => !lines.includes(line));
      if (!hasErrorCase(lines)) missing.push("error_case=<INVALID_ARGUMENT>");
      if (!hasDeadline(lines, clientLang)) missing.push("deadline=4");
      if (missing.length) resolve({ ok: false, why: `missing ${missing.join(", ")} in: ${lines.join(" | ")}` });
      else if (code !== 0) resolve({ ok: false, why: `client exit ${code ?? signal}: ${lines.join(" | ")}` });
      else resolve({ ok: true });
    });
  });
}

function pick(env, all) {
  if (!env) return all;
  const selected = env.split(",").map((s) => s.trim());
  for (const lang of selected) {
    if (!all.includes(lang)) throw new Error(`Unknown matrix language: ${JSON.stringify(lang)}`);
  }
  return selected;
}
const names = Object.keys(LANGS);
const clients = pick(process.env.MATRIX_CLIENTS, names);
const servers = pick(process.env.MATRIX_SERVERS, names);

for (const name of new Set([...clients, ...servers])) {
  const { build } = LANGS[name];
  if (build) {
    console.log(`building ${name} stdio harnesses`);
    execSync(build, { cwd: ROOT, stdio: "inherit", shell: "/bin/bash" });
  }
  const exe = LANGS[name].client[0];
  if (!exe.includes("/") || existsSync(join(ROOT, exe))) continue;
  if (exe.includes("/")) throw new Error(`${name} client binary missing after build: ${exe}`);
}

// Verify actual span ancestry and sampling across two runtimes. The
// Python service echoes the context seen by its handler and observer.
async function checkTracePropagation() {
  const server = spawn("python3", ["python/tests/trace_stdio.py"], {
    cwd: ROOT, stdio: ["pipe", "pipe", "inherit"],
  });
  const dc = new StreamDataChannel(Duplex.from({ readable: server.stdout, writable: server.stdin }));
  const client = new EchoClient(new Channel(dc));
  const starts = [];
  setTracer({ onStart: (_, method, trace, span, parent) => starts.push({ trace, span, parent }) });
  try {
    const trace = "a".repeat(32);
    const parent = "b".repeat(16);
    for (const sampled of [true, false]) {
      const metadata = { traceparent: `00-${trace}-${parent}-${sampled ? "01" : "00"}`, tracestate: "test=v1" };
      const reply = await client.unary(new EchoRequest(), { metadata, timeout: 5000 });
      const seen = JSON.parse(reply.message);
      assert.equal(seen.trace, trace);
      assert.equal(seen.state, metadata.tracestate);
      assert.equal(seen.sampled, sampled);
      assert.equal(seen.recorded, sampled);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].parent, parent);
      assert.equal(starts[0].trace, trace);
      assert.match(seen.parent, /^[0-9a-f]{16}$/);
      assert.notEqual(seen.parent, parent);
      if (sampled) assert.equal(seen.parent, starts[0].span);
    }
  } finally {
    setTracer(null);
    server.kill();
  }
}

if (servers.includes("python")) {
  await checkTracePropagation();
  console.log("ok JS -> Python trace propagation and sampling");
}

// Exercise the receive limit independently of the client's outbound guard.
// Wait for the reset before HALF_CLOSE so a dropped DATA cannot pass.
async function checkStreamRecovery(name) {
  const [exe, ...args] = LANGS[name].server;
  const server = spawn(exe, args, { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] });
  const dc = new StreamDataChannel(Duplex.from({ readable: server.stdout, writable: server.stdin }));
  const path = "/echo.Echo/Unary";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(name + " recovery timed out")), 15000);
      timer.unref();
      server.once("exit", () => reject(new Error(name + " exited during receive limit check")));
      server.once("error", reject);
      let reset = false;
      let response = false;
      let current = 5;
      // Exercise one- and multi-byte length prefixes, empty strings and UTF-8.
      const messages = ["", "hi", "δ/東京", ...[1, 127, 128, 255, 16383, 16384].map(n => "x".repeat(n))];
      let index = 0;
      function sendNext() {
        response = false;
        dc.send(headersFrame(current, path));
        const request = new EchoRequest({ message: messages[index] });
        dc.send(encodeFrame(FrameType.DATA, current, EchoRequest.encode(request)));
        dc.send(encodeFrame(FrameType.HALF_CLOSE, current));
      }
      dc.addEventListener("message", ({ data }) => {
        try {
          const frame = decodeFrame(data);
          if (frame.type === FrameType.HEADERS) return;
          if (frame.streamId === 1) {
            // The server handler may also finish with error trailers, in either order.
            assert.ok(frame.type === FrameType.RST || frame.type === FrameType.TRAILERS);
            assert.equal(JSON.parse(new TextDecoder().decode(frame.payload)).code, StatusCode.RESOURCE_EXHAUSTED);
            if (frame.type === FrameType.TRAILERS) return;
            assert.ok(!reset);
            reset = true;
            // Cancel an incomplete request. Repeated terminal frames and
            // malformed envelopes must not reach the next stream.
            dc.send(headersFrame(3, path));
            const cancelled = { code: StatusCode.CANCELLED, message: "cancelled" };
            dc.send(statusFrame(FrameType.RST, 3, cancelled));
            dc.send(statusFrame(FrameType.RST, 3, cancelled));
            dc.send(statusFrame(FrameType.TRAILERS, 3, cancelled));
            dc.send(Buffer.from([1, 2]));
            const truncated = encodeFrame(FrameType.DATA, current, Buffer.from([1]));
            dc.send(truncated.subarray(0, 9));
            sendNext();
          } else if (frame.streamId === 3) {
            assert.ok(frame.type === FrameType.RST || frame.type === FrameType.TRAILERS);
          } else if (frame.type === FrameType.DATA) {
            assert.equal(frame.streamId, current);
            assert.ok(reset && !response);
            const actual = EchoResponse.decode(frame.payload).message;
            assert.equal(actual, "echo: " + messages[index], name + " echo case " + index);
            response = true;
          } else {
            assert.equal(frame.streamId, current);
            assert.equal(frame.type, FrameType.TRAILERS);
            assert.equal(JSON.parse(new TextDecoder().decode(frame.payload)).code, StatusCode.OK);
            assert.ok(response);
            if (++index < messages.length) {
              current += 2;
              sendNext();
              return;
            }
            clearTimeout(timer);
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });
      dc.send(headersFrame(1, path));
      const data = Buffer.alloc(9 + MAX_DATA_PAYLOAD + 1);
      data[0] = FrameType.DATA;
      data.writeUInt32BE(1, 1);
      data.writeUInt32BE(MAX_DATA_PAYLOAD + 1, 5);
      dc.send(data);
    });
  } finally {
    server.kill();
  }
}

for (const name of servers) {
  await checkStreamRecovery(name);
  console.log("ok receive limit, cancellation and codec recovery " + name);
}

let failures = 0;
for (const clientLang of clients) {
  for (const serverLang of servers) {
    const result = await runPair(clientLang, serverLang);
    if (result.ok) {
      console.log(`ok ${clientLang} -> ${serverLang}`);
    } else {
      failures++;
      console.log(`FAIL ${clientLang} -> ${serverLang}: ${result.why}`);
    }
  }
}
console.log(`interop matrix: ${clients.length * servers.length - failures}/${clients.length * servers.length} pairs passed`);
if (failures) process.exit(1);
