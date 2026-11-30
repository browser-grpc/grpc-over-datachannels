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
  await testConnectServer();
}

/// Reversed differential (Dart): a mux client talks to a
/// GENERATED grpc-dc Echo server served by serveConnectMux.
/// The same Server also serves gRPC-DC on a second
/// transport (dual registration). Client frames come from
/// the Rust-core ConnectMux shim.
Future<void> testConnectServer() async {
  final lib = Platform.environment['GRPC_DC_CONNECT_LIB'];
  if (lib == null || lib.isEmpty) {
    print('TestConnectServer SKIP (GRPC_DC_CONNECT_LIB not set)');
    return;
  }

  final server = Server();
  EchoGrpcDc.registerEchoServer(server, EchoServiceImpl());

  // Dual registration: gRPC-DC endpoint on its own pair.
  final (ga, gb) = memoryTransportPair();
  server.serveTransport(gb);
  final grpcClient = EchoClient(Channel(ga));
  final grpcResp = await grpcClient.unary(EchoRequest('hello', 0));
  check(grpcResp.message == 'echo: hello', 'grpc side unary: $grpcResp');

  final (a, b) = memoryTransportPair();
  unawaited(serveConnectMux(server, b));

  final client = ConnectMux(clientSide: true);
  final received = <ConnectMuxEvent>[];
  a.onMessage.listen((frame) {
    received.add(client.onMessage(frame));
  });

  Future<ConnectMuxEvent> nextEvent(int stream, int from) async {
    final deadline = DateTime.now().add(const Duration(seconds: 10));
    while (true) {
      for (var i = from; i < received.length; i++) {
        if (received[i].stream == stream) return received[i];
      }
      if (DateTime.now().isAfter(deadline)) {
        throw StateError('timed out waiting for stream $stream event');
      }
      await Future<void>.delayed(const Duration(milliseconds: 1));
    }
  }

  Future<(List<EchoResponse>, String)> openCollect(
      String path, List<EchoRequest> requests) async {
    final (stream, frame) = client.openStream(path, kind: 'streaming');
    final cursor = received.length;
    a.send(frame);
    for (final r in requests) {
      a.send(client.data(stream, r.marshalDc()));
    }
    a.send(client.halfClose(stream));
    final out = <EchoResponse>[];
    var seen = 0;
    while (true) {
      final ev = await nextEvent(stream, cursor + seen);
      seen = received.indexOf(ev) - cursor + 1;
      if (ev.kind == 'data') {
        final resp = EchoResponse('', 0);
        resp.unmarshalDc(ev.payload);
        out.add(resp);
      } else if (ev.kind == 'end') {
        return (out, utf8.decode(ev.payload));
      } else if (ev.kind == 'reset') {
        throw StateError('stream reset: ${utf8.decode(ev.payload)}');
      }
    }
  }

  var (out, endJson) =
      await openCollect('/echo.Echo/Unary', [EchoRequest('hello', 0)]);
  check(out.map((r) => r.message).join() == 'echo: hello', 'connect unary: $out');
  check(endJson == '{}', 'connect unary end: $endJson');

  (out, endJson) =
      await openCollect('/echo.Echo/Unary', [EchoRequest('fail', 0)]);
  check(out.isEmpty, 'connect error no data');
  var doc = jsonDecode(endJson) as Map<String, dynamic>;
  check(doc['error']['code'] == 'invalid_argument', 'connect error code: $endJson');
  check(doc['error']['message'] == 'asked to fail', 'connect error message: $endJson');

  (out, endJson) =
      await openCollect('/echo.Echo/ServerStream', [EchoRequest('tick', 3)]);
  check(out.map((r) => r.index).join(',') == '0,1,2', 'connect server-stream: $out');

  (out, endJson) = await openCollect('/echo.Echo/ClientStream',
      [EchoRequest('a', 0), EchoRequest('b', 0), EchoRequest('c', 0)]);
  check(out.single.message == 'a+b+c' && out.single.index == 3,
      'connect client-stream: $out');

  (out, endJson) = await openCollect(
      '/echo.Echo/Bidi', [EchoRequest('x', 0), EchoRequest('y', 0)]);
  check(out.map((r) => r.message).join(',') == 'x,y', 'connect bidi: $out');

  (out, endJson) = await openCollect('/echo.Echo/Nope', []);
  check(jsonDecode(endJson)['error']['code'] == 'unimplemented',
      'unknown method: $endJson');

  client.close();
  print('TestConnectServer OK');
}
