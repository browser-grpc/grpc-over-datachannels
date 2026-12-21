#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
src=wasm/java/target/worker-src
mkdir -p "$src/echo" "$src/grpcdc"
# Generate protobuf bindings without the optional JNI struct codec.
"${PROTOC:-protoc}" -Iproto --plugin=protoc-gen-grpc-dc-java=bin/protoc-gen-grpc-dc-java \
  --grpc-dc-java_out="transport=connect:$src/echo" proto/echo.proto
cp java/examples/{EchoClientStdio,StdioTransport,EchoServiceImpl}.java wasm/java/EchoWorker.java "$src/echo/"
cp java/grpcdc/{Codec,Server,Transport,Tracing,StatusException,Wire,Marshaler,Unmarshaler}.java "$src/grpcdc/"
# TeaVM lacks the JDK blocking queue and timeout type.
for name in Endpoint Channel; do
  sed -e '/import java.util.concurrent.LinkedBlockingQueue;/d' -e 's/LinkedBlockingQueue/WorkerQueue/g' \
      -e 's/java.util.concurrent.TimeoutException/WorkerTimeout/g' \
      "java/grpcdc/$name.java" >"$src/grpcdc/$name.java"
done
cp wasm/java/WorkerQueue.java "$src/grpcdc/"
mvn -ntp -B -f wasm/java/pom.xml prepare-package
