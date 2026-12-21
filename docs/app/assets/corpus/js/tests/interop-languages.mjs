import { fileURLToPath } from "node:url";
// ROOT is interpolated into Bash build commands, including in extracted apps.
const ROOT = "'" + fileURLToPath(new URL("../..", import.meta.url)).replaceAll("'", `'"'"'`) + "'";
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

export const LANGS = {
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
    build: `mkdir -p kotlin/build && ${KOTLINC} -include-runtime kotlin/grpcdc/*.kt kotlin/examples/Pb.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/EchoServerStdio/Main.kt -d kotlin/build/echo_server_stdio.jar && ${KOTLINC} -include-runtime kotlin/grpcdc/*.kt kotlin/examples/Pb.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/EchoClientStdio/Main.kt -d kotlin/build/echo_client_stdio.jar`,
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
