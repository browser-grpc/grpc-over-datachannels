#!/usr/bin/env bash
# Connect coverage gate: builds the dc-connect FFI lib,
# the connect-go + connect-es Eliza oracles, and the
# gateway, then runs every Connect leg:
#   - Rust core + generated parity (cargo)
#   - gateway binary e2e vs the connect-go oracle
#   - JS: spike transport, mux transport, generated
#     parity, in-process bridge, Wasm core parity
#   - differential harness vs BOTH oracles (go + es)
#   - generated shim parity in Go, Python, Ruby, PHP,
#     Dart, C#, Kotlin, Scala, Lua, Zig, Swift, Java, C
# Expects the CI image toolchains (Dockerfile.ci). Each
# leg accumulates; the script exits nonzero if any leg
# failed. Legs print one "ok:"/"FAIL:" line each.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export GOFLAGS=-buildvcs=false
FAILED=0
leg() {
  local name="$1"
  shift
  echo "== $name"
  if "$@" >"/tmp/test-connect-$name.log" 2>&1; then
    echo "ok: $name"
  else
    echo "FAIL: $name (log: /tmp/test-connect-$name.log)"
    tail -5 "/tmp/test-connect-$name.log"
    FAILED=1
  fi
}

echo "== building dc-connect FFI + gateway + oracles"
(cd crates/dc-connect-ffi && cargo build) || FAILED=1
(cd crates/dc-connect-wasm && cargo build --release --target wasm32-unknown-unknown) || FAILED=1
(cd apps/connect-gateway && CARGO_NET_OFFLINE=false cargo build) || FAILED=1
(cd oracle/connect-eliza && go build -o /tmp/eliza-oracle .) || FAILED=1
FFI="$ROOT/crates/dc-connect-ffi/target/debug/libdc_connect.so"
GW="$ROOT/apps/connect-gateway/target/debug/connect_gateway"

leg rust-core bash -c "cd crates/dc-connect && cargo test"
leg rust-connect-server bash -c "cd rust && cargo test --features connect --test connect_server_generated"
leg gateway-e2e bash -c "ELIZA_ORACLE_BIN=/tmp/eliza-oracle CARGO_NET_OFFLINE=false cargo test --manifest-path apps/connect-gateway/Cargo.toml --test gateway_e2e"
leg js-connect bash -c "cd js && node --test test/connectdc.test.js test/connectbridge.test.js test/connectmux_parity.test.js test/connectserver.test.js"
leg js-differential bash -c "ELIZA_ORACLE_BIN=/tmp/eliza-oracle CONNECT_GATEWAY_BIN='$GW' ELIZA_ES_ORACLE='$ROOT/oracle/connect-eliza-es/server.mjs' node --test js/test/connectmux.test.js"
leg js-wasm bash -c "rm -rf browser-test/dc_connect_gen && mkdir -p browser-test/dc_connect_gen && wasm-bindgen --target web --out-dir browser-test/dc_connect_gen crates/dc-connect-wasm/target/wasm32-unknown-unknown/release/dc_connect_wasm.wasm && node --test js/test/connectwasm.test.js js/test/connectwasm_parity.test.js"
leg go-parity bash -c "cd go && CGO_LDFLAGS='-L$ROOT/crates/dc-connect-ffi/target/debug' LD_LIBRARY_PATH='$ROOT/crates/dc-connect-ffi/target/debug' go test -tags dc_connect ./connect/ -run 'Parity|TestMux|TestCode'"
leg go-reversed bash -c "cd go && CGO_LDFLAGS='-L$ROOT/crates/dc-connect-ffi/target/debug' LD_LIBRARY_PATH='$ROOT/crates/dc-connect-ffi/target/debug' go test -tags dc_connect ./connect/ -run 'TestConnectGoClientVsGeneratedServer' -count=1"
leg python-parity bash -c "GRPC_DC_CONNECT_LIB='$FFI' PYTHONPATH='$ROOT/python' python3 -m unittest python.tests.test_connectmux python.tests.test_connectmux_parity python.tests.test_connectserver_generated"
leg ruby-parity bash -c "GRPC_DC_CONNECT_LIB='$FFI' ruby ruby/tests/main.rb TestConnectMuxParity && GRPC_DC_CONNECT_LIB='$FFI' ruby ruby/tests/main.rb TestConnectServerGenerated"
leg php-parity bash -c "GRPC_DC_CONNECT_LIB='$FFI' php -d ffi.enable=1 php/tests/test_connectmux_parity.php && GRPC_DC_CONNECT_LIB='$FFI' php -d ffi.enable=1 php/tests/test_connectserver_generated.php"
leg dart-parity bash -c "GRPC_DC_CONNECT_LIB='$FFI' dart dart/tests/test_connectmux_parity.dart && GRPC_DC_CONNECT_LIB='$FFI' dart dart/tests/main.dart TestConnectMux"
leg c-parity bash -c "cc -I crates/dc-connect-ffi/include c/tests/test_connectmux_parity.c -L crates/dc-connect-ffi/target/debug -ldc_connect -Wl,-rpath,'$ROOT/crates/dc-connect-ffi/target/debug' -o /tmp/connect_parity_c && /tmp/connect_parity_c && cc -I crates/dc-connect-ffi/include -I c c/tests/test_connectserver_generated.c c/grpcdc/grpcdc.c c/grpcdc/connect_server.c c/grpcdc/memory_transport.c -L crates/dc-connect-ffi/target/debug -ldc_connect -L rust/target/release -lgrpc_dc -lpthread -o /tmp/connect_server_generated_c && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug:rust/target/release timeout 120 /tmp/connect_server_generated_c"
leg cpp-connect bash -c "g++ -std=c++17 -pthread -O1 -Icpp -I. -Icrates/dc-connect-ffi/include cpp/tests/test_connectmux_parity.cpp -L crates/dc-connect-ffi/target/debug -ldc_connect -Wl,-rpath,'$ROOT/crates/dc-connect-ffi/target/debug' -o /tmp/connect_parity_cpp && /tmp/connect_parity_cpp && g++ -std=c++17 -pthread -O1 -Icpp -I. -Icrates/dc-connect-ffi/include cpp/tests/test_connectserver_generated.cpp -L crates/dc-connect-ffi/target/debug -ldc_connect -L rust/target/release -lgrpc_dc -Wl,-rpath,'$ROOT/rust/target/release' -o /tmp/connect_server_generated_cpp && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug timeout 120 /tmp/connect_server_generated_cpp"
leg swift-parity bash -c "mkdir -p /tmp/connect-swiftmod && printf 'module DcConnectC [system] {\n  header \"$ROOT/crates/dc-connect-ffi/include/dc_connect.h\"\n  link \"dc_connect\"\n  export *\n}\n' > /tmp/connect-swiftmod/module.modulemap && swiftc swift/tests/TestConnectMuxParity.swift -I /tmp/connect-swiftmod -L crates/dc-connect-ffi/target/debug -ldc_connect -o /tmp/swift_connect_parity && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug /tmp/swift_connect_parity && swiftc -swift-version 5 -parse-as-library -I /tmp/connect-swiftmod -L crates/dc-connect-ffi/target/debug -ldc_connect -L rust/target/release -lgrpc_dc swift/grpcdc/*.swift swift/examples/Pb.swift swift/examples/EchoMessages.swift swift/examples/EchoRequestStruct.swift swift/examples/EchoResponseStruct.swift swift/examples/StructDcBridge.swift swift/examples/EchoGrpcDc.swift swift/examples/EchoServiceImpl.swift swift/examples/StdioTransport.swift swift/tests/TestConnectServerGenerated.swift -o /tmp/swift_connect_server_generated && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug:rust/target/release timeout 120 /tmp/swift_connect_server_generated"
leg java-parity bash -c "JH=\$(dirname \$(dirname \$(readlink -f \$(which javac)))); cc -shared -fPIC -I\$JH/include -I\$JH/include/linux -Icrates/dc-connect-ffi/include java/jni/connect_jni.c -Lcrates/dc-connect-ffi/target/debug -ldc_connect -o /tmp/libdc_connect_jni.so && mkdir -p /tmp/connect-jclasses && javac -d /tmp/connect-jclasses java/grpcdc/ConnectMux.java java/tests/TestConnectMuxParity.java && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug java -cp /tmp/connect-jclasses TestConnectMuxParity && cd java && mkdir -p /tmp/connect-sclasses && javac -encoding UTF-8 -d /tmp/connect-sclasses \$(find grpcdc examples tests -name '*.java') && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH='$ROOT/crates/dc-connect-ffi/target/debug' timeout 120 java -cp /tmp/connect-sclasses TestConnectServerGenerated && timeout 120 java -cp /tmp/connect-sclasses tests.TestClientInterceptors"
leg kotlin-parity bash -c "printf 'import tests.testConnectMuxParity\nfun main() { testConnectMuxParity() }\n' > /tmp/KParityMain.kt && kotlinc kotlin/tests/TestConnectMuxParity.kt /tmp/KParityMain.kt -cp /tmp/connect-jclasses -include-runtime -d /tmp/kparity.jar && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug java -cp /tmp/kparity.jar:/tmp/connect-jclasses KParityMainKt && kotlinc kotlin/grpcdc/*.kt kotlin/examples/Pb.kt kotlin/examples/EchoMessages.kt kotlin/examples/EchoRequestStruct.kt kotlin/examples/EchoResponseStruct.kt kotlin/examples/EchoGrpcDc.kt kotlin/examples/EchoServiceImpl.kt kotlin/examples/StdioTransport.kt kotlin/examples/DynamicEchoService.kt kotlin/examples/interop/*.kt kotlin/tests/*.kt -cp /tmp/connect-jclasses -include-runtime -d /tmp/kserver.jar && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug timeout 120 java -cp /tmp/kserver.jar:/tmp/connect-jclasses tests.MainKt TestConnectServerGenerated && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug timeout 120 java -cp /tmp/kserver.jar:/tmp/connect-jclasses tests.MainKt TestClientInterceptors"
leg scala-parity bash -c "printf 'object SParityMain { def main(args: Array[String]): Unit = tests.TestConnectMuxParity.run() }\n' > /tmp/SParityMain.scala && scala-cli run scala/tests/TestConnectMuxParity.scala /tmp/SParityMain.scala --classpath /tmp/connect-jclasses 2>&1 | tail -2 && mkdir -p /tmp/sbuild && scalac -d /tmp/sbuild \$(find scala/grpcdc scala/examples scala/tests -name '*.scala' | grep -v ServerStdio) -cp /tmp/connect-jclasses && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug timeout 120 scala -cp /tmp/sbuild:/tmp/connect-jclasses tests.Main TestConnectServerGenerated && GRPC_DC_CONNECT_JNI=/tmp/libdc_connect_jni.so LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug timeout 120 scala -cp /tmp/sbuild:/tmp/connect-jclasses tests.Main TestClientInterceptors"
leg lua-parity bash -c "cc -O2 -fPIC -shared -I/usr/include/lua5.4 lua/native/connect_lua.c -Lcrates/dc-connect-ffi/target/debug -ldc_connect -o /tmp/dc_connect_core.so && LUA_CPATH='/tmp/?.so;;' GRPC_DC_CONNECT_LIB=x LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug lua5.4 lua/tests/main.lua TestConnectMuxParity && LUA_CPATH='/tmp/?.so;;' GRPC_DC_CONNECT_LIB=x LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug lua5.4 lua/tests/main.lua TestConnectServerGenerated"
leg zig-parity bash -c "zig build-exe --dep grpcdc_connectmux -Mroot=zig/tests/test_connectmux_parity.zig -Mgrpcdc_connectmux=zig/grpcdc/connectmux.zig -I crates/dc-connect-ffi/include -L crates/dc-connect-ffi/target/debug -ldc_connect -lc -femit-bin=/tmp/zig_connect_parity && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug /tmp/zig_connect_parity && zig build-exe --dep grpcdc --dep examples -Mroot=zig/tests/test_connectserver_generated.zig -Mgrpcdc=zig/grpcdc/grpcdc.zig --dep grpcdc -Mexamples=zig/examples/examples.zig -I crates/dc-connect-ffi/include -L crates/dc-connect-ffi/target/debug -ldc_connect -L rust/target/release -lgrpc_dc -lc -femit-bin=/tmp/zig_connect_server_generated && LD_LIBRARY_PATH=crates/dc-connect-ffi/target/debug:rust/target/release timeout 120 /tmp/zig_connect_server_generated"
leg csharp-parity bash -c "cd csharp && GRPC_DC_CONNECT_LIB='$FFI' dotnet run --project tests -- TestConnectMuxParity && GRPC_DC_CONNECT_LIB='$FFI' dotnet run --project tests -- TestConnectServerGenerated && GRPC_DC_CONNECT_LIB='$FFI' dotnet run --project tests -- TestClientInterceptors"

exit "$FAILED"
