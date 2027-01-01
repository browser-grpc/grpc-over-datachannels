import 'dart:typed_data';

import 'msgs_messages.dart';
import 'msgs2_messages.dart';
import 'formats.dart';

String hexOf(Uint8List b) =>
    b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();

Uint8List unhex(String hex) => Uint8List.fromList(List.generate(hex.length ~/ 2,
    (i) => int.parse(hex.substring(2 * i, 2 * i + 2), radix: 16)));

void checkProtobuf(String vectors, Uint8List Function(Uint8List) decode) {
  for (final line in vectors.split('\n').where((line) => line.isNotEmpty)) {
    final pair = line.split(' ');
    final input = unhex(pair[0]);
    final Uint8List result;
    try {
      result = decode(input);
    } on StateError {
      if (pair[1] == '-') continue;
      rethrow;
    }
    if (hexOf(result) != pair[1]) {
      throw StateError('protobuf mismatch for ${input.length} bytes');
    }
  }
}

void checkCorpus(List<String> args) {
  checkProtobuf(args[2], (b) => (Inner()..unmarshalDc(b)).marshalDc());
  checkProtobuf(args[3], (b) => (WireSample()..unmarshalDc(b)).marshalDc());
  final goldenHex = args[0];
  final golden = unhex(goldenHex);
  final m = Outer();
  m.inner = Inner('x', -3);
  m.hue = Hue.RED;
  m.nums = [1, -2, 300];
  m.byName = {'b': Inner('second'), 'a': Inner('first', 9)};
  m.s = 'picked';
  m.blob = Uint8List.fromList([1, 2, 3]);
  m.names = ['n1', 'n2'];
  m.inners = [Inner('i1'), Inner('i2'), Inner('i3')];
  m.byId = {7: 'seven', 2: 'two'};
  m.score = 3.5;
  m.ratio = 0.25;
  m.flag = true;
  m.stamp = 123456789;
  m.delta = -77;
  final got = OuterStruct.marshal(m);
  if (hexOf(got) != goldenHex) {
    throw StateError('MARSHAL_MISMATCH\n got ${hexOf(got)}\nwant $goldenHex');
  }
  final back = OuterStruct.unmarshal(golden);
  if (hexOf(OuterStruct.marshal(back)) != goldenHex) {
    throw StateError('ROUNDTRIP_MISMATCH');
  }
  // Proto2 shape (msgs2.proto): explicit defaults, extension.
  final golden2Hex = args[1];
  final golden2 = unhex(golden2Hex);
  final p = P2();
  p.name = 'req';
  p.count = 42;
  p.greeting = 'hi';
  p.enabled = false;
  p.ratio = 2.5;
  p.nums = [5, -6];
  p.extNote = 'note!';
  final got2 = P2Struct.marshal(p);
  if (hexOf(got2) != golden2Hex) {
    throw StateError('P2_MARSHAL_MISMATCH\n got ${hexOf(got2)}\nwant $golden2Hex');
  }
  final back2 = P2Struct.unmarshal(golden2);
  if (hexOf(P2Struct.marshal(back2)) != golden2Hex) {
    throw StateError('P2_ROUNDTRIP_MISMATCH');
  }
  print('DECODE_OK');
}
