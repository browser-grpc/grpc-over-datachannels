#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
flags=()
if [[ ${1:-} == corpus ]]; then
  out=$2
  src="$out/classes/worker-src"
  mkdir -p "$src/shapes" "$src/grpcdc"
  cp conformance/struct/drivers/java/BrowserCorpus.java "${@:3}" "$src/shapes/"
  flags=("-Dworker.build=$out/classes" "-Dworker.out=$out" -Dworker.main=BrowserCorpus -Dworker.file=corpus.mjs)
else
  src=wasm/java/target/worker-src
  mkdir -p "$src/echo" "$src/grpcdc"
  # Generate protobuf bindings without the optional JNI struct codec.
  "${PROTOC:-protoc}" -Iproto --plugin=protoc-gen-grpc-dc-java=bin/protoc-gen-grpc-dc-java \
    --grpc-dc-java_out="transport=connect,shared_pb=runtime:$src/echo" proto/echo.proto
  cp java/examples/{EchoClientStdio,StdioTransport,EchoServiceImpl}.java wasm/java/EchoWorker.java "$src/echo/"
fi
# StdioTransport references the native option. The TeaVM entry point
# supplies its own transport and never loads the native library.
cp java/grpcdc/{Codec,ConnectMux,RustControl,GrpcDcProtobuf,Server,Transport,Tracing,StatusException,Wire,Marshaler,Unmarshaler}.java "$src/grpcdc/"
# TeaVM lacks the JDK blocking queue and timeout type.
for name in Endpoint Channel; do
  sed -e '/import java.util.concurrent.LinkedBlockingQueue;/d' -e 's/LinkedBlockingQueue/WorkerQueue/g' \
      -e 's/java.util.concurrent.TimeoutException/WorkerTimeout/g' \
      "java/grpcdc/$name.java" >"$src/grpcdc/$name.java"
done
cp wasm/java/{WorkerQueue,BrowserControl,StructDc}.java "$src/grpcdc/"
mvn -ntp -B -f wasm/java/pom.xml "${flags[@]}" prepare-package
