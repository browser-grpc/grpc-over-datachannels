// grpc-dart (package:grpc) interop TestService server.
// Usage: interop_server [--port N] [--supplemental]  (default 50051)

import 'package:grpc/grpc.dart' as $grpc;

import '../lib/test_service.dart';
import '../lib/supplemental.dart';

Future<void> main(List<String> args) async {
  var port = 50051;
  for (var i = 0; i < args.length; i++) {
    if (args[i] == '--port' && i + 1 < args.length) {
      port = int.parse(args[i + 1]);
    }
  }
  final supplemental = args.contains('--supplemental');
  final server = $grpc.Server.create(
    services: [supplemental ? SupplementalTestService() : TestService()],
    codecRegistry: supplemental
        ? $grpc.CodecRegistry(codecs: const [
            $grpc.GzipCodec(),
            $grpc.IdentityCodec(),
          ])
        : null,
  );
  await server.serve(address: supplemental ? '127.0.0.1' : null, port: port);
  print('listening on $port');
}
