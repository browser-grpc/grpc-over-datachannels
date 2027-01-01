import '../grpcdc/rust_web.dart';
import 'corpus.dart';

void main(List<String> args) {
  if (!useRustWebControl()) throw StateError('Rust host missing');
  checkCorpus(args);
}
