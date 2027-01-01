import 'dart:io';
import '../grpcdc/connectmux.dart' show useRustControl;
import 'corpus.dart';

void main(List<String> args) {
  if (Platform.environment['GRPC_DC_CORPUS_LINKED'] == '1') useRustControl();
  checkCorpus([args[0], args[1], File(args[2]).readAsStringSync(), File(args[3]).readAsStringSync()]);
}
