import { fileURLToPath } from "node:url";
// ROOT is interpolated into Bash build commands, including in extracted apps.
const quote = value => "'" + value.replaceAll("'", `'"'"'`) + "'";
const ROOT = quote(fileURLToPath(new URL("../..", import.meta.url)));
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

// The linked matrix keeps optional binaries separate from normal SDK builds.
// Never replace a default binary with one that needs the private test library.
const core = process.env.MATRIX_CORE_DIR;
const profiles = process.env.MATRIX_CORE_PROFILES;
const link = core ? `-L${quote(core)} -ldc_connect` : "";
const include = `-I${ROOT}crates/dc-connect-ffi/include`;
const cFlags = core ? `-DGRPCDC_RUST_CORE ${include}` : "";
const structs = `-L ${ROOT}rust/target/release -lgrpc_dc -Wl,-rpath,${ROOT}rust/target/release`;
const zig = process.env.ZIG || "zig";
const title = role => role === "client" ? "Client" : "Server";
function duo(lang, compile, {suffix = "", run = path => [path]} = {}) {
  const dir = core ? core + "/bin" : lang + "/build";
  const file = role => `${dir}/${core ? lang + "_" : ""}echo_${role}_stdio${suffix}`;
  const build = [`mkdir -p ${quote(dir)}`, ...["server", "client"].map(role => compile(role, quote(file(role))))];
  return {build:build.join(" && "), client:run(file("client"), "client"), server:run(file("server"), "server")};
}

export const LANGS = {
  go: duo("go", (role, out) =>
    `go build -C go ${core ? "-tags=dc_connect" : ""} -o ${core ? out : "../" + out} ./examples/echo_${role}_stdio`),
  rust: profiles && core ? {
    build: null,
    client: [core + "/bin/rust_echo_client_stdio"],
    server: [core + "/bin/rust_echo_server_stdio"],
  } : {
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
  cpp: duo("cpp", (role, out) =>
    `${CXX} -std=c++17 -pthread -O1 -Icpp -I. ${cFlags} cpp/examples/echo_${role}_stdio.cpp ${structs} ${link} -o ${out}`),
  swift: duo("swift", (role, out) =>
    `${SWIFTC} -j 1 -swift-version 5 -O ${core ? "-I " + quote(core) : ""} ${link} -L ${ROOT}rust/target/release -lgrpc_dc -Xlinker -rpath -Xlinker ${ROOT}rust/target/release swift/grpcdc/*.swift swift/examples/EchoMessages.swift swift/examples/EchoRequestStruct.swift swift/examples/EchoResponseStruct.swift swift/examples/StructDcBridge.swift swift/examples/EchoGrpcDc.swift swift/examples/EchoServiceImpl.swift swift/examples/StdioTransport.swift swift/examples/Echo${title(role)}Stdio/main.swift -o ${out}`),
  kotlin: duo("kotlin", (role, out) =>
    `${KOTLINC} -include-runtime kotlin/grpcdc/*.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/Echo${title(role)}Stdio/Main.kt -d ${out}`,
    {suffix:".jar", run:path => ["java", "-jar", path]}),
  dart: duo("dart", (role, out) =>
    `${DART} compile exe dart/examples/Echo${title(role)}Stdio/main.dart -o ${out}`),
  zig: core ? duo("zig", (role, out) =>
    `${zig} build-exe -lc -L ${ROOT}rust/target/release -lgrpc_dc ${link} --dep echo -Mroot=examples/control/linked.zig --dep grpcdc ${include} -Mecho=zig/examples/echo_${role}_stdio.zig ${include} -Mgrpcdc=zig/grpcdc/grpcdc.zig -femit-bin=${out}`) : {
    build: `cd zig && ${zig} build --prefix build`,
    client: ["zig/build/bin/echo_client_stdio"],
    server: ["zig/build/bin/echo_server_stdio"],
  },
  c: duo("c", (role, out) =>
    `gcc -std=c99 -Wall -Wextra -pthread -O1 -Ic -Ic/examples ${cFlags} c/grpcdc/grpcdc.c c/grpcdc/memory_transport.c c/examples/stdio_transport.c c/examples/echo_${role}_stdio.c ${structs} ${link} -o ${out}`),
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
  scala: duo("scala", (role, out) =>
    `${SCALAC} -d ${out} scala/grpcdc/*.scala scala/examples/EchoMessages.scala scala/examples/EchoRequestStruct.scala scala/examples/EchoResponseStruct.scala scala/examples/EchoGrpcDc.scala ${role === "server" ? "scala/examples/EchoServiceImpl.scala" : ""} scala/examples/StdioTransport.scala scala/examples/Echo${title(role)}Stdio/Main.scala`,
    {suffix:".jar", run:(path, role) => ["java", "-cp", path + ":" + SCALA_LIBS, `echo.Echo${title(role)}Stdio`]}),
};

// Auth fixtures use LANGS for the native subprocesses and run JS in process.
// Echo interop exercises the Node endpoint as a subprocess in both roles too.
const js = role => [process.execPath, "js/examples/echo_stdio.mjs", role];
const actors = {...LANGS, js:{build:null, client:js("client"), server:js("server")}};

function linkedCommand(lang, role, [program, ...args]) {
  // Set the coverage environment inside the outer stdio adapter. Its own
  // decoding must never count as SDK activity in the application.
  const cmd = ["env", "GRPC_DC_RUST_CORE=1"];
  if (profiles) {
    const prefix = `${profiles}/${lang}-${role}`;
    if (lang === "js") cmd.push(`GRPC_DC_JS_PROFILE=${prefix}.log`);
    else cmd.push(`LLVM_PROFILE_FILE=${prefix}-%p-%m-%c.profraw`);
  }
  cmd.push(program);
  if (lang === "php") cmd.push("-d", "ffi.enable=1");
  if (lang === "js") cmd.push("--import", "./js/test/linked-runtime.mjs");
  return [...cmd, ...args];
}

export const echoEndpoints = core ? Object.fromEntries(Object.entries(actors).map(([lang, actor]) =>
  [lang, {build:actor.build, client:linkedCommand(lang, "client", actor.client),
          server:linkedCommand(lang, "server", actor.server)}])) : actors;

const expected = [
  "unary=echo: hello", "server_stream=tick#0,tick#1,tick#2",
  "client_stream=a+b+c", "bidi=x,y", "metadata=echo: hello [meta]",
];

export function missingResults(lines, cooperativeDeadline = false) {
  const missing = expected.filter(line => !lines.includes(line));
  if (!lines.some(line => /^error_case=.*(INVALID|asked to fail)/.test(line))) {
    missing.push("error_case=<INVALID_ARGUMENT>");
  }
  if (!lines.includes("deadline=4") && !(cooperativeDeadline && lines.includes("deadline=no error"))) {
    missing.push("deadline=4");
  }
  return missing;
}
