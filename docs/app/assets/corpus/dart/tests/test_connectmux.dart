// dc-connect mux parity for the Dart FFI shim: the
// same conversation as the Rust/Go/Python/Ruby/JS mux
// tests. Standalone (env-gated on GRPC_DC_CONNECT_LIB):
//   GRPC_DC_CONNECT_LIB=.../libdc_connect.so \
//     dart dart/tests/test_connectmux.dart
// Prints TestConnectMux OK; without the env var, SKIPs.

import 'dart:convert';
import 'dart:io';

import 'dart:async';

import '../examples/echo_grpc_dc.dart';
import '../examples/echo_messages.dart';
import '../examples/echo_service_impl.dart';
import '../grpcdc/channel.dart';
import '../grpcdc/connectmux.dart';
import '../grpcdc/memory_transport.dart';
import '../grpcdc/server.dart';

void check(bool ok, String what) {
  if (!ok) {
    stderr.writeln('FAIL $what');
    exit(1);
  }
}

Future<void> testConnectMux() async {
  final lib = Platform.environment['GRPC_DC_CONNECT_LIB'];
  if (lib == null || lib.isEmpty) {
    print('TestConnectMux SKIP (GRPC_DC_CONNECT_LIB not set)');
    return;
  }
  final client = ConnectMux(clientSide: true);
  final server = ConnectMux(clientSide: false);
  try {
    final (stream, frame) =
        client.openStream('/eliza.v1.ElizaService/Chat', kind: 'streaming');
    check(stream == 1, 'stream id');
    var ev = server.onMessage(frame);
    check(ev.kind == 'headers' && ev.stream == 1, 'headers event');
    check(utf8.decode(ev.payload).contains('ElizaService/Chat'), 'headers path');

    ev = server.onMessage(client.data(stream, utf8.encode('hello')));
    check(ev.kind == 'data' && utf8.decode(ev.payload) == 'hello', 'data event');

    ev = server.onMessage(client.halfClose(stream));
    check(ev.kind == 'end', 'half-close kind');

    ev = client.onMessage(server.data(stream, utf8.encode('reply')));
    check(utf8.decode(ev.payload) == 'reply', 'reply payload');

    ev = client.onMessage(server.end(stream, '{}'));
    check(ev.kind == 'end', 'end kind');

    check(ConnectMux.codeString(3) == 'invalid_argument', 'codeString');
    check(ConnectMux.codeFromString('unavailable') == 14, 'codeFromString');
    check(ConnectMux.codeHttpStatus(5) == 404, 'codeHttpStatus');
    print('TestConnectMux OK');
  } finally {
    client.close();
    server.close();
  }
}

Future<void> main() async {
  await testConnectMux();
}
