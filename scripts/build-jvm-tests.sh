#!/bin/sh
# One source list for local tests, broker suites and exported CI images.
# Run from the checkout root. Standalone clients and servers have distinct
# entry points and must be compiled into separate JARs.
set -eu
lang=$1
mode=$2
case "$lang" in
  kotlin) compiler=${KOTLINC:-kotlinc}; ext=kt ;;
  scala)  compiler=${SCALAC:-scalac}; ext=scala ;;
  *) echo "Expected kotlin or scala" >&2; exit 2 ;;
esac
case "$mode" in
  tests|examples|all|public|if-stale) ;;
  *) echo "Expected tests, examples, all, public or if-stale" >&2; exit 2 ;;
esac
src="$lang/examples"
compile() {
  dest="$lang/build/$1.jar"
  shift
  set -- "$lang"/grpcdc/*."$ext" "$@"
  if [ "$mode" = if-stale ] && [ -s "$dest" ]; then
    stale=false
    # Include directory mtimes for deleted or renamed sources.
    for input in "$0" scripts/atomic-output.sh "$lang"/grpcdc "$lang"/tests "$src" "$src"/interop "$@"; do
      if [ ! -e "$input" ] || [ ! "$dest" -nt "$input" ]; then stale=true; break; fi
    done
    if [ "$stale" = false ]; then return; fi
  fi
  if [ "$lang" = kotlin ]; then set -- -include-runtime "$@"; fi
  sh scripts/atomic-output.sh "$dest" "$compiler" "$@" -d
}

echo_jar() {
  name=$1
  shift
  set -- "$src/EchoMessages.$ext" "$src/EchoRequestStruct.$ext" "$src/EchoResponseStruct.$ext" \
    "$src/EchoGrpcDc.$ext" "$src/EchoServiceImpl.$ext" "$src/StdioTransport.$ext" "$@"
  compile "$name" "$@"
}

if [ "$mode" != examples ]; then
  echo_jar tests "$src/DynamicEchoService.$ext" "$src"/interop/*."$ext" "$lang"/tests/*."$ext"
fi
case "$mode" in tests|if-stale) exit 0 ;; esac
echo_jar echo_server_stdio "$src/EchoServerStdio/Main.$ext"
echo_jar echo_client_stdio "$src/EchoClientStdio/Main.$ext"
compile dynamic_echo_server_stdio "$src/StdioTransport.$ext" "$src/DynamicEchoService.$ext" \
  "$src/DynamicEchoServerStdio/Main.$ext"
if [ "$mode" != public ]; then
  echo_jar interop_server_stdio "$src"/interop/*."$ext" "$src/InteropServerStdio/Main.$ext"
fi
