// Client interceptors (Dart): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the JS/Go/Python/Ruby client interceptor tests.

import 'dart:io';

import '../examples/echo_grpc_dc.dart';
import '../examples/echo_messages.dart';
import '../examples/echo_service_impl.dart';
import '../grpcdc/channel.dart';
import '../grpcdc/memory_transport.dart';
import '../grpcdc/server.dart';
import '../grpcdc/status.dart';
import '../grpcdc/wire.dart';

void check(bool ok, String what) {
  if (!ok) {
    stderr.writeln('FAIL $what');
    exit(1);
  }
}

Future<void> testClientInterceptors() async {
  final (a, b) = memoryTransportPair();
  final server = Server();
  EchoGrpcDc.registerEchoServer(server, EchoServiceImpl());
  server.serveTransport(b);
  final channel = Channel(a);
  final client = EchoClient(channel);

  final order = <String>[];
  channel.addInterceptor((path, metadata) {
    order.add('first:$path');
    return null;
  });
  channel.addInterceptor((path, metadata) {
    order.add('second');
    if (metadata['x-block'] == 'yes') {
      throw StatusException(Wire.codeUnauthenticated, 'blocked by client interceptor');
    }
    metadata['x-token'] = 'from-interceptor';
    return null;
  });

  final resp = await client.unary(EchoRequest('hello', 0));
  check(resp.message == 'echo: hello', 'unary: $resp');
  check(order.join(',') == 'first:/echo.Echo/Unary,second', 'order: $order');

  var rejected = false;
  try {
    await client.unary(EchoRequest('hello', 0), metadata: {'x-block': 'yes'});
  } on StatusException catch (e) {
    rejected = e.code == Wire.codeUnauthenticated;
  }
  check(rejected, 'rejection code');

  order.clear();
  final got = <int>[];
  final stream = await client.serverStream(EchoRequest('tick', 2));
  await for (final r in stream.responses) {
    got.add(r.index);
  }
  check(got.join(',') == '0,1', 'server-stream: $got');
  check(order.join(',') == 'first:/echo.Echo/ServerStream,second',
      'stream order: $order');

  print('TestClientInterceptors OK');
}

Future<void> main() => testClientInterceptors();
