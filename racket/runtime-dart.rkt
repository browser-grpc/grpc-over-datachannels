#lang racket

;;; runtime-dart.rkt — the Dart gRPC runtime, emitted by metagen.rkt.
;;;
;;; The runtime files under dart/grpcdc/ are GENERATED from the
;;; bodies below plus fragments recursively expanded from spec.rkt's
;;; frame/status tables (see the dispatch generator). Do not edit the
;;; generated runtime files; edit here and run `make generate`.
;;; (Bodies were authored in-language and are kept verbatim so the
;;; generated output stays byte-reviewable in git diffs.)
;;;
;;; Dart SDK only (dart:async/convert/io/typed_data) — no pub
;;; packages. Async is Dart-native: Future/Stream throughout, so the
;;; sync/async split other languages need does not arise.

(require "spec.rkt")
(provide emit-dart-runtime-files)

(define dart-status-body
#<<GRPC_RUNTIME_EOF
import 'dart:math';

import 'wire.dart';

/// Observer for homegrown tracing@@TRACING_BETA@@ (W3C traceparent propagation).
abstract class Tracer {
  void onStart(
      String kind, String method, String traceId, String spanId, String parentSpanId);
  void onEnd(String kind, String method, String traceId, String spanId, String status, double durationMs);
}

/// One in-flight span's context.
class TraceContext {
  final String traceId;
  final String spanId;
  final String parentSpanId;
  final bool sampled;
  final Stopwatch _clock;
  TraceContext(this.traceId, this.spanId, this.parentSpanId, this.sampled)
      : _clock = Stopwatch()..start();
}

Tracer? _tracer;

/// Register the global span observer (null disables tracing).
/// Dormant until set: sampling/export are the app's problem.
void setTracer(Tracer? tracer) {
  _tracer = tracer;
}

List<String> _traceFilter = [];

/// Restrict traced methods: ';'-separated paths, a trailing
/// '*' means prefix match ('/echo.Echo/*'). Empty = trace all.
void setTraceFilter(String patterns) {
  _traceFilter = patterns.split(';').where((p) => p.isNotEmpty).toList();
}

bool _traceAllowed(String method) {
  if (_traceFilter.isEmpty) return true;
  for (final p in _traceFilter) {
    if (p.endsWith('*')) {
      if (method.startsWith(p.substring(0, p.length - 1))) return true;
    } else if (method == p) {
      return true;
    }
  }
  return false;
}

bool get tracingEnabled => _tracer != null;

final _rng = Random.secure();

String _randomHex(int bytes) {
  const digits = '0123456789abcdef';
  final out = StringBuffer();
  for (var i = 0; i < bytes; i++) {
    final b = _rng.nextInt(256);
    out.write(digits[b >> 4]);
    out.write(digits[b & 0xf]);
  }
  return out.toString();
}

String formatTraceparent(String traceId, String spanId, bool sampled) =>
    '00-$traceId-$spanId-${sampled ? '01' : '00'}';

({String traceId, String spanId, bool sampled})? parseTraceparent(String? value) {
  if (value == null) return null;
  final parts = value.split('-');
  if (parts.length != 4 || parts[1].length != 32 || parts[2].length != 16) {
    return null;
  }
  final hex = RegExp(r'^[0-9a-f]+$');
  if (!hex.hasMatch(parts[1]) || !hex.hasMatch(parts[2])) return null;
  if (parts[3].length != 2 || !hex.hasMatch(parts[3])) return null;
  return (traceId: parts[1], spanId: parts[2],
      sampled: (int.parse(parts[3], radix: 16) & 1) == 1);
}

TraceContext? traceStart(
    String kind, String method,
    ({String traceId, String spanId, bool sampled})? parent) {
  final tracer = _tracer;
  if (tracer == null || !_traceAllowed(method)) return null;
  final ctx = TraceContext(
    parent?.traceId ?? _randomHex(16),
    _randomHex(8),
    parent?.spanId ?? '',
    parent?.sampled ?? true,
  );
  if (!ctx.sampled) return ctx;
  try {
    tracer.onStart(kind, method, ctx.traceId, ctx.spanId, ctx.parentSpanId);
  } catch (_) {
    // observers must never break the call
  }
  return ctx;
}

/// Start a root span context (client workflows). Pair with traceEnd.
TraceContext? newTraceContext(String kind, String method) =>
    traceStart(kind, method, null);

/// View a span context as a traceparent parent.
({String traceId, String spanId, bool sampled})? parentOf(TraceContext? ctx) =>
    ctx == null
        ? null
        : (traceId: ctx.traceId, spanId: ctx.spanId, sampled: ctx.sampled);

void traceEnd(String kind, String method, TraceContext? ctx, String status) {
  final tracer = _tracer;
  if (ctx == null || tracer == null || !ctx.sampled) return;
  try {
    tracer.onEnd(kind, method, ctx.traceId, ctx.spanId, status,
        ctx._clock.elapsedMicroseconds / 1000.0);
  } catch (_) {
    // observers must never break the call
  }
}

/// Thrown at end of a receiving stream (call completed OK).
class EndOfStreamError implements Exception {
  @override
  String toString() => 'EndOfStreamError';
}

/// A gRPC status (code + message) carried as an exception.
class StatusException implements Exception {
  final int code;
  final String message;

  /// Trailing metadata carried by a status frame (never null).
  Map<String, String> trailers = {};

  StatusException(this.code, this.message);

  @override
  String toString() => '${Wire.statusName(code)}: $message';

  /// Convert any error to a StatusException (OK for null).
  static StatusException toStatus(Object? error) {
    if (error == null) {
      return StatusException(Wire.codeOk, '');
    }
    if (error is StatusException) {
      return error;
    }
    return StatusException(Wire.codeInternal, error.toString());
  }
}
GRPC_RUNTIME_EOF
)

(define dart-codec-body
#<<GRPC_RUNTIME_EOF
import 'dart:convert';
import 'dart:typed_data';

import 'status.dart';
import 'transport.dart';
import 'wire.dart';

/// Parsed HEADERS payload: path == null means response headers.
typedef Headers = ({String? path, Map<String, String> metadata});

/// Frame codec for gRPC over WebRTC DataChannels (wire protocol in
/// ../SPEC.md). Frame, status, channel and server semantics mirror the
/// other grpcdc runtimes; the tables in wire.dart are stamped by the
/// grpc-dc codegen.
class Codec {
  static const int headerLen = 9;
  static const int maxDataPayload = 16 * 1024 * 1024;

  /// HEADERS metadata key a client sends to request the struct codec for a call.
  static const String structCodecHeader = 'dc-codec';
  static const String structCodecV1 = 'struct-v1';

  /// Marshal msg with the codec selected for a call (struct layout when negotiated).
  static Uint8List marshalForCodec(bool structCodec, Marshaler msg) {
    if (structCodec) {
      if (msg is StructMarshaler) {
        return (msg as StructMarshaler).marshalStruct();
      }
      throw StatusException(Wire.codeInternal, 'message has no struct codec');
    }
    return msg.marshalDc();
  }

  /// Decode data into msg with the codec selected for a call.
  static void unmarshalForCodec(bool structCodec, List<int> data, Unmarshaler msg) {
    if (structCodec) {
      if (msg is StructUnmarshaler) {
        (msg as StructUnmarshaler).unmarshalStruct(data);
        return;
      }
      throw StatusException(Wire.codeInternal, 'message has no struct codec');
    }
    msg.unmarshalDc(data);
  }

  /// One parsed frame.
  static ({
    int type,
    int streamId,
    Uint8List payload,
  }) decodeFrame(Uint8List data) {
    if (data.length < headerLen) {
      throw StatusException(Wire.codeInvalidArgument,
          'frame shorter than 9-byte header: ${data.length} bytes');
    }
    final length = getU32(data, 5);
    if (length != data.length - headerLen) {
      throw StatusException(Wire.codeInvalidArgument,
          'payload length $length does not match message size ${data.length}');
    }
    return (
      type: data[0],
      streamId: getU32(data, 1),
      payload: Uint8List.sublistView(data, headerLen),
    );
  }

  /// Build one DataChannel message: header + payload.
  static Uint8List encodeFrame(int frameType, int streamId, List<int> payload) {
    if (!Wire.isFrameType(frameType)) {
      throw StatusException(
          Wire.codeInvalidArgument, 'unknown frame type $frameType');
    }
    if (frameType == Wire.frameData && payload.length > maxDataPayload) {
      throw StatusException(
          Wire.codeResourceExhausted, 'DATA payload exceeds 16 MiB');
    }
    final out = Uint8List(headerLen + payload.length);
    out[0] = frameType;
    putU32(out, 1, streamId);
    putU32(out, 5, payload.length);
    out.setRange(headerLen, out.length, payload);
    return out;
  }

  static void putU32(Uint8List out, int offset, int value) {
    out[offset] = (value >> 24) & 0xff;
    out[offset + 1] = (value >> 16) & 0xff;
    out[offset + 2] = (value >> 8) & 0xff;
    out[offset + 3] = value & 0xff;
  }

  static int getU32(Uint8List input, int offset) {
    return (input[offset] << 24) |
        (input[offset + 1] << 16) |
        (input[offset + 2] << 8) |
        input[offset + 3];
  }

  static Headers parseHeaders(List<int> payload) {
    Object? root;
    try {
      root = jsonDecode(utf8.decode(payload));
    } catch (e) {
      throw StatusException(
          Wire.codeInvalidArgument, 'bad HEADERS payload: $e');
    }
    if (root is! Map) {
      throw StatusException(
          Wire.codeInvalidArgument, 'bad HEADERS payload: not an object');
    }
    final metadata = <String, String>{};
    final md = root['metadata'];
    if (md is Map) {
      for (final entry in md.entries) {
        metadata[entry.key.toString()] = entry.value.toString();
      }
    }
    final path = root['path'];
    return (path: path is String ? path : null, metadata: metadata);
  }

  static Uint8List headersFrame(
      int streamId, String? path, Map<String, String>? metadata) {
    final body = <String, Object?>{};
    if (path != null) {
      body['path'] = path;
    }
    if (metadata != null && metadata.isNotEmpty) {
      body['metadata'] = metadata;
    }
    return encodeFrame(
        Wire.frameHeaders, streamId, utf8.encode(jsonEncode(body)));
  }

  /// gRPC timeout grammar (grpc-timeout metadata): <digits><unit>,
  /// units H/M/S/m/u/n (at most 8 digits). Encoding uses
  /// milliseconds (seconds past the digit limit), rounded up.
  static String encodeTimeout(Duration timeout) {
    var ms = timeout.inMilliseconds;
    if (timeout - Duration(milliseconds: ms) > Duration.zero) ms++;
    if (ms <= 99999999) return '${ms}m';
    var secs = timeout.inSeconds;
    if (timeout - Duration(seconds: secs) > Duration.zero) secs++;
    return '${secs}S';
  }

  /// Decoded grpc-timeout, or null when malformed/absent.
  static Duration? parseTimeout(String? text) {
    if (text == null || text.length < 2 || text.length > 9) return null;
    final digits = text.substring(0, text.length - 1);
    final n = int.tryParse(digits);
    if (n == null) return null;
    switch (text[text.length - 1]) {
      case 'H':
        return Duration(hours: n);
      case 'M':
        return Duration(minutes: n);
      case 'S':
        return Duration(seconds: n);
      case 'm':
        return Duration(milliseconds: n);
      case 'u':
        return Duration(microseconds: n);
      case 'n':
        return Duration(microseconds: (n + 999) ~/ 1000);
      default:
        return null;
    }
  }

  static Uint8List statusFrame(
      int frameType, int streamId, StatusException status) {
    final body = jsonEncode({
      'code': status.code,
      'message': status.message,
      if (status.trailers.isNotEmpty) 'metadata': status.trailers,
    });
    return encodeFrame(frameType, streamId, utf8.encode(body));
  }

  static StatusException parseStatus(List<int> payload) {
    try {
      final root = jsonDecode(utf8.decode(payload));
      if (root is Map && root['code'] is num) {
        final status = StatusException(
            (root['code'] as num).toInt(), root['message']?.toString() ?? '');
        final metadata = root['metadata'];
        if (metadata is Map) {
          status.trailers = {
            for (final e in metadata.entries)
              e.key.toString(): e.value.toString(),
          };
        }
        return status;
      }
    } catch (_) {
      // fall through to malformed
    }
    return StatusException(Wire.codeUnknown, 'malformed trailers');
  }
}
GRPC_RUNTIME_EOF
)

(define dart-transport-body
#<<GRPC_RUNTIME_EOF
import 'dart:typed_data';

/// Carries whole DataChannel messages: one send is one message,
/// boundaries preserved, ordered and reliable — the contract an
/// RTCDataChannel (or the loopback pair) offers. Inbound messages
/// arrive on [onMessage]; the stream completing means the transport
/// closed.
abstract class Transport {
  Stream<Uint8List> get onMessage;
  void send(Uint8List data);
  Future<void> close();
}

/// Implemented by hand-written protobuf message types.
abstract class Marshaler {
  Uint8List marshalDc();
}

/// Implemented by hand-written protobuf message types.
abstract class Unmarshaler {
  void unmarshalDc(List<int> data);
}

/// Struct-layout encoding (see Codec.structCodecV1), implemented
/// by messages generated with struct_codec=true.
abstract class StructMarshaler {
  Uint8List marshalStruct();
}

/// Decoding side of StructMarshaler.
abstract class StructUnmarshaler {
  void unmarshalStruct(List<int> data);
}
GRPC_RUNTIME_EOF
)

(define dart-endpoint-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:typed_data';

import 'codec.dart';
import 'status.dart';
import 'transport.dart';
import 'wire.dart';

/// Stream event kinds delivered to StreamInput queues.
enum EventKind { headers, data, halfClose, trailers, rst }

class StreamEvent {
  final EventKind kind;
  final Headers? headers;
  final Uint8List? payload;
  final StatusException? status;

  StreamEvent(this.kind, {this.headers, this.payload, this.status});
}

/// Receiving queue of one stream; closed after a terminal event.
class StreamInput {
  final _items = <StreamEvent>[];
  final _waiters = <Completer<StreamEvent?>>[];
  bool _closed = false;

  void put(StreamEvent event) {
    if (_closed) return;
    if (_waiters.isNotEmpty) {
      _waiters.removeAt(0).complete(event);
    } else {
      _items.add(event);
    }
  }

  void close() {
    _closed = true;
    for (final waiter in _waiters) {
      waiter.complete(null);
    }
    _waiters.clear();
  }

  /// Next event, or null once the stream is closed and drained.
  Future<StreamEvent?> get() {
    if (_items.isNotEmpty) {
      return Future.value(_items.removeAt(0));
    }
    if (_closed) {
      return Future.value(null);
    }
    final completer = Completer<StreamEvent?>();
    _waiters.add(completer);
    return completer.future;
  }
}

/// Per-call context: metadata sent in HEADERS.
class CallContext {
  final Map<String, String> metadata;

  /// This call's server span context (null when dormant).
  TraceContext? traceContext;

  /// Whether this call negotiated the struct codec (HEADERS dc-codec: struct-v1).
  bool structCodec = false;

  /// Marshal a response message with this call's negotiated codec (generated server code calls this).
  Uint8List encodeMessage(Marshaler msg) =>
      Codec.marshalForCodec(structCodec, msg);

  /// Response initial metadata recorded via setHeaders.
  final Map<String, String> responseHeaders = {};

  /// Response trailing metadata recorded via setTrailers.
  final Map<String, String> responseTrailers = {};

  /// Record response initial metadata (sent lazily, before the first response message).
  void setHeaders(Map<String, String> md) {
    responseHeaders.addAll(md);
  }

  /// Record response trailing metadata (rides the terminal status frame).
  void setTrailers(Map<String, String> md) {
    responseTrailers.addAll(md);
  }

  /// Deadline propagated via grpc-timeout, when the client set one.
  final DateTime? deadline;

  CallContext(this.metadata)
      : deadline = Codec.parseTimeout(metadata['grpc-timeout']) == null
            ? null
            : DateTime.now().add(Codec.parseTimeout(metadata['grpc-timeout'])!);

  /// Time left before the deadline, or null when unbounded.
  Duration? timeRemaining() {
    if (deadline == null) return null;
    final left = deadline!.difference(DateTime.now());
    return left.isNegative ? Duration.zero : left;
  }

  bool get deadlineExceeded => timeRemaining() == Duration.zero;
}

/// Sends response payloads of one inbound call.
class ResponseSink {
  final Endpoint _endpoint;
  final int _streamId;

  ResponseSink(this._endpoint, this._streamId);

  // Wired to the CallContext maps by the endpoint.
  Map<String, String> respHeaders = {};
  Map<String, String> respTrailers = {};
  bool headersSent = false;

  // A stream the endpoint has forgotten was RST by the peer
  // (or the channel went away): fail the send so a producing
  // handler stops instead of streaming into the void. Throwing
  // out of a handler's send also cancels any async-generator
  // stream the handler was forwarding (await-for cancels its
  // subscription when the body throws).
  void _checkOpen() {
    if (_endpoint._stream(_streamId) == null) {
      throw StatusException(Wire.codeCancelled, 'call cancelled');
    }
  }

  void send(List<int> payload) {
    _checkOpen();
    flushHeaders();
    _endpoint.sendFrame(Codec.encodeFrame(Wire.frameData, _streamId, payload));
  }

  void flushHeaders() {
    if (!headersSent) {
      headersSent = true;
      sendHeaders(respHeaders);
    }
  }

  void sendHeaders([Map<String, String>? metadata]) {
    _checkOpen();
    headersSent = true;
    _endpoint.sendFrame(Codec.headersFrame(_streamId, null, metadata ?? respHeaders));
  }

  void sendTrailers(StatusException status) {
    if (respTrailers.isNotEmpty) {
      final merged = {...respTrailers, ...status.trailers};
      status = StatusException(status.code, status.message)
        ..trailers = merged;
    }
    _endpoint.sendFrame(Codec.statusFrame(Wire.frameTrailers, _streamId, status));
  }
}

/// Server-side call handler installed by Server.
/// Returns the status that becomes the call's TRAILERS (null = OK).
typedef Dispatcher = Future<StatusException?> Function(
    CallContext ctx, Headers headers, StreamInput input, ResponseSink sink);

/// Multiplexes grpc-dc streams over one Transport.
class Endpoint {
  final Transport _transport;
  Dispatcher? dispatcher;
  int _nextId;
  final _streams = <int, StreamInput>{};
  bool _closed = false;
  bool _started = false;
  StreamSubscription<Uint8List>? _subscription;

  /// The side that created the channel allocates odd stream ids, the
  /// answerer even. The read loop starts on [start] — after any
  /// dispatcher is installed, so an early HEADERS can never race
  /// dispatcher setup.
  Endpoint(this._transport, {required bool creator}) : _nextId = creator ? 1 : 2;

  /// Start the read loop (idempotent).
  void start() {
    if (_started) return;
    _started = true;
    _subscription = _transport.onMessage.listen(
      _onBytes,
      onError: (_) => _failAll(),
      onDone: () => _failAll(),
    );
  }

  void sendFrame(Uint8List frame) {
    _transport.send(frame);
  }

  ({int id, StreamInput input}) openStream() {
    final id = _nextId;
    _nextId += 2;
    final input = StreamInput();
    _streams[id] = input;
    return (id: id, input: input);
  }

  void closeStream(int id) {
    _streams.remove(id);
  }

  /// Abort one stream: RST out; a pending recv wakes with CANCELLED.
  void cancelStream(int id) {
    final input = _streams.remove(id);
    if (input != null) {
      input.put(StreamEvent(EventKind.rst,
          status: StatusException(Wire.codeCancelled, 'call cancelled')));
      input.close();
    }
    try {
      sendFrame(Codec.statusFrame(Wire.frameRst, id,
          StatusException(Wire.codeCancelled, 'call cancelled')));
    } catch (_) {
      // Transport already gone; the local abort still stands.
    }
  }

  StreamInput? _stream(int id) => _streams[id];

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _subscription?.cancel();
    await _transport.close();
    _failAll();
  }

  void _failAll() {
    final streams = _streams.values.toList();
    _streams.clear();
    for (final input in streams) {
      input.put(StreamEvent(EventKind.rst,
          status: StatusException(Wire.codeUnavailable, 'data channel closed')));
      input.close();
    }
  }

  void _onBytes(Uint8List data) {
    if (_closed) return;
    final frame = _tryDecode(data);
    if (frame == null) return; // malformed frame: drop, keep the channel up
    final frameType = frame.type;
    final streamId = frame.streamId;
    final payload = frame.payload;
@@FRAME_DISPATCH@@

  }

  ({int type, int streamId, Uint8List payload})? _tryDecode(Uint8List data) {
    try {
      return Codec.decodeFrame(data);
    } on StatusException {
      return null;
    }
  }

  void _onTerminal(int streamId, Uint8List payload, EventKind kind) {
    final input = _stream(streamId);
    if (input != null) {
      input.put(StreamEvent(kind, status: Codec.parseStatus(payload)));
      input.close();
      closeStream(streamId);
    }
  }

  void _pushEvent(int streamId, StreamEvent event) {
    _stream(streamId)?.put(event);
  }

  Future<void> _onHeaders(int streamId, Uint8List payload) async {
    final Headers headers;
    try {
      headers = Codec.parseHeaders(payload);
    } on StatusException catch (e) {
      try {
        sendFrame(Codec.statusFrame(Wire.frameRst, streamId, e));
      } catch (_) {
        // best effort
      }
      return;
    }
    if (headers.path == null) {
      // Server response headers for one of our outbound streams.
      _stream(streamId)?.put(StreamEvent(EventKind.headers, headers: headers));
      return;
    }
    if (_stream(streamId) != null) {
      try {
        sendFrame(Codec.statusFrame(
            Wire.frameRst,
            streamId,
            StatusException(
                Wire.codeInternal, 'HEADERS for stream already in use')));
      } catch (_) {
        // best effort
      }
      return;
    }
    final currentDispatcher = dispatcher;
    if (currentDispatcher == null) {
      try {
        sendFrame(Codec.statusFrame(Wire.frameTrailers, streamId,
            StatusException(Wire.codeUnimplemented, 'unknown method ${headers.path}')));
      } catch (_) {
        // best effort
      }
      return;
    }
    final input = StreamInput();
    _streams[streamId] = input;
    final sink = ResponseSink(this, streamId);
    try {
      // No eager HEADERS: initial metadata flushes lazily via
      // the sink (first DATA, or below on a DATA-less success)
      // so handlers can setHeaders first. Errors end
      // trailers-only, as gRPC allows.
      final ctx = CallContext(headers.metadata);
      sink.respHeaders = ctx.responseHeaders;
      sink.respTrailers = ctx.responseTrailers;
      StatusException status;
      try {
        status = await currentDispatcher(ctx, headers, input, sink) ??
            StatusException(Wire.codeOk, '');
      } catch (e) {
        status = StatusException.toStatus(e);
      }
      if (status.code == Wire.codeOk) {
        try {
          sink.flushHeaders();
        } catch (_) {
          // best effort
        }
      }
      try {
        sink.sendTrailers(status);
      } catch (_) {
        // best effort
      }
    } finally {
      closeStream(streamId);
    }
  }
}
GRPC_RUNTIME_EOF
)

(define dart-channel-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:typed_data';

import 'codec.dart';
import 'endpoint.dart';
import 'status.dart';
import 'transport.dart';
import 'wire.dart';

/// Receives response messages of one call.
class ClientStream {
  final int streamId;
  final Endpoint _endpoint;
  final StreamInput _input;
  Headers? headers;
  /// Trailing metadata of the terminal status (null until it arrives).
  Map<String, String>? trailers;
  DateTime? deadline;
  TraceContext? traceCtx;
  String? tracePath;
  bool _traceEnded = false;
  bool _terminated = false;
  bool structCodec = false;

  ClientStream(this.streamId, this._endpoint, this._input);

  void endTrace(String status) {
    if (!_traceEnded) {
      _traceEnded = true;
      traceEnd('client', tracePath ?? '', traceCtx, status);
    }
  }

  /// Send one request message on an open stream (no half-close).
  void send(Marshaler msg) {
    _endpoint.sendFrame(Codec.encodeFrame(
        Wire.frameData, streamId, Codec.marshalForCodec(structCodec, msg)));
  }

  /// Half-close an open stream (no more requests).
  void halfClose() {
    _endpoint.sendFrame(
        Codec.encodeFrame(Wire.frameHalfClose, streamId, Uint8List(0)));
  }

  /// Abort this stream (sends RST, wakes a pending recv).
  /// After normal completion this just closes locally.
  void cancel() {
    if (_terminated) {
      _endpoint.closeStream(streamId);
      return;
    }
    _terminated = true;
    _endpoint.cancelStream(streamId);
  }

  /// Abandon this stream: RST CANCELLED unless it already completed.
  void close() => cancel();

  /// Decode the next response into resp. EndOfStreamError means the
  /// call completed OK; StatusException reports the trailers status.
  Future<void> recv(Unmarshaler resp) async {
    while (true) {
      final StreamEvent? event;
      if (deadline != null) {
        try {
          event = await _input
              .get()
              .timeout(deadline!.difference(DateTime.now()));
        } on TimeoutException {
          _terminated = true;
          _endpoint.cancelStream(streamId);
          throw StatusException(
              Wire.codeDeadlineExceeded, 'deadline exceeded');
        }
      } else {
        event = await _input.get();
      }
      if (event == null) {
        _terminated = true;
        throw StatusException(Wire.codeUnavailable, 'data channel closed');
      }
      switch (event.kind) {
        case EventKind.headers:
          headers = event.headers;
          break;
        case EventKind.data:
          Codec.unmarshalForCodec(structCodec, event.payload!, resp);
          return;
        case EventKind.trailers:
          _terminated = true;
          final status = event.status;
          trailers = status?.trailers;
          endTrace(Wire.statusName(status?.code ?? Wire.codeOk));
          if (status != null && status.code != Wire.codeOk) {
            throw status;
          }
          throw EndOfStreamError();
        case EventKind.rst:
          _terminated = true;
          final status =
              event.status ?? StatusException(Wire.codeUnavailable, 'stream reset');
          trailers = status.trailers;
          endTrace(Wire.statusName(status.code));
          throw status;
        default:
          break;
      }
    }
  }
}

/// Channel: the client side of one Endpoint.
class Channel {
  final Endpoint endpoint;
  TraceContext? _traceContext;
  bool _structCodec = false;
  final List<FutureOr<Map<String, String>?> Function(String, Map<String, String>)>
      _interceptors = [];

  /// Make every call on this channel request the struct codec
  /// (HEADERS marker dc-codec: struct-v1) and encode requests /
  /// decode responses with it. The server must enable it too
  /// (see Server.setStructCodec); otherwise calls fail
  /// UNIMPLEMENTED. Mirrors the Go Channel.SetStructCodec.
  void setStructCodec(bool enabled) {
    _structCodec = enabled;
  }

  /// Whether this channel requests the struct codec on every call.
  bool get structCodec => _structCodec;

  /// A Channel view sharing this endpoint whose outbound spans
  /// are parented to ctx. Explicit call metadata still wins.
  Channel withTraceContext(TraceContext? ctx) {
    final ch = Channel.fromEndpoint(endpoint);
    ch._traceContext = ctx;
    ch._structCodec = _structCodec;
    ch._interceptors.addAll(_interceptors);
    return ch;
  }

  /// Install a client interceptor:
  /// fn(path, metadata) runs before every call (in
  /// install order). It may mutate the metadata map in
  /// place (or return a replacement map) or throw a
  /// StatusException to reject the call before any
  /// frame is sent. Mirrors the server interceptor
  /// shape.
  void addInterceptor(
      FutureOr<Map<String, String>?> Function(String, Map<String, String>)
          fn) {
    _interceptors.add(fn);
  }

  /// Wrap a transport, allocating odd stream ids.
  Channel(Transport transport) : endpoint = Endpoint(transport, creator: true) {
    endpoint.start();
  }

  /// Wrap an existing endpoint (bidirectional use; starts its read loop).
  Channel.fromEndpoint(this.endpoint) {
    endpoint.start();
  }

  Future<ClientStream> _open(String path, Map<String, String>? metadata,
      {Duration? timeout}) async {
    var md = <String, String>{if (metadata != null) ...metadata};
    for (final interceptor in _interceptors) {
      final replaced = await interceptor(path, md);
      if (replaced != null) md = replaced;
    }
    metadata = md;
    DateTime? deadline;
    TraceContext? traceCtx;
    if (timeout != null || tracingEnabled || _structCodec) {
      if (_structCodec) {
        metadata[Codec.structCodecHeader] = Codec.structCodecV1;
      }
      if (timeout != null) {
        deadline = DateTime.now().add(timeout);
        metadata['grpc-timeout'] = Codec.encodeTimeout(timeout);
      }
      if (tracingEnabled) {
        traceCtx = traceStart('client', path,
            parseTraceparent(metadata['traceparent']) ?? parentOf(_traceContext));
        if (traceCtx != null) {
          metadata['traceparent'] =
              formatTraceparent(traceCtx.traceId, traceCtx.spanId, traceCtx.sampled);
        }
      }
    }
    final opened = endpoint.openStream();
    try {
      endpoint.sendFrame(Codec.headersFrame(opened.id, path, metadata));
    } catch (_) {
      endpoint.closeStream(opened.id);
      traceEnd('client', path, traceCtx, 'UNAVAILABLE');
      rethrow;
    }
    final stream = ClientStream(opened.id, endpoint, opened.input);
    stream.structCodec = _structCodec;
    stream.deadline = deadline;
    stream.traceCtx = traceCtx;
    stream.tracePath = path;
    return stream;
  }

  void _sendMessage(ClientStream stream, Marshaler msg) {
    endpoint.sendFrame(Codec.encodeFrame(Wire.frameData, stream.streamId,
        Codec.marshalForCodec(stream.structCodec, msg)));
  }

  void _halfClose(ClientStream stream) {
    endpoint.sendFrame(
        Codec.encodeFrame(Wire.frameHalfClose, stream.streamId, Uint8List(0)));
  }

  void _sendAll(ClientStream stream, List<Marshaler> reqs) {
    for (final req in reqs) {
      _sendMessage(stream, req);
    }
    _halfClose(stream);
  }

  Future<void> _collectOne(ClientStream stream, Unmarshaler resp, String what) async {
    var got = false;
    while (true) {
      try {
        await stream.recv(resp);
      } on EndOfStreamError {
        if (!got) {
          throw StatusException(
              Wire.codeInternal, 'call closed with no response');
        }
        return;
      }
      if (got) {
        throw StatusException(
            Wire.codeInternal, '$what received more than one response');
      }
      got = true;
    }
  }

  /// Run a unary call, decoding the single response into resp.
  Future<void> unary(String path, Marshaler req, Unmarshaler resp,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final stream = await _open(path, metadata, timeout: timeout);
    try {
      _sendMessage(stream, req);
      _halfClose(stream);
      await _collectOne(stream, resp, 'unary call');
    } finally {
      endpoint.closeStream(stream.streamId);
    }
  }

  /// Start a server-streaming call.
  Future<ClientStream> serverStream(String path, Marshaler req,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final stream = await _open(path, metadata, timeout: timeout);
    _sendMessage(stream, req);
    _halfClose(stream);
    return stream;
  }

  /// Send all requests, then decode the one response into resp.
  Future<void> clientStreamCall(String path, List<Marshaler> reqs,
      Unmarshaler resp,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final stream = await _open(path, metadata, timeout: timeout);
    try {
      _sendAll(stream, reqs);
      await _collectOne(stream, resp, 'client-streaming call');
    } finally {
      endpoint.closeStream(stream.streamId);
    }
  }

  /// Open a stream without sending anything: drive it with
  /// ClientStream.send / halfClose / recv / cancel.
  Future<ClientStream> openStream(String path,
      {Map<String, String>? metadata, Duration? timeout}) {
    return _open(path, metadata, timeout: timeout);
  }

  /// Start a bidi call with all requests sent up front.
  Future<ClientStream> bidi(String path, List<Marshaler> reqs,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final stream = await _open(path, metadata, timeout: timeout);
    _sendAll(stream, reqs);
    return stream;
  }
}
GRPC_RUNTIME_EOF
)

(define dart-server-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:typed_data';

import 'codec.dart';
import 'endpoint.dart';
import 'status.dart';
import 'transport.dart';
import 'wire.dart';

/// Reads request messages of one inbound call.
class RequestStream {
  final StreamInput _input;
  final bool structCodec;

  RequestStream(this._input, [this.structCodec = false]);

  /// Next request payload; EndOfStreamError at half-close.
  Future<Uint8List> recvRaw() async {
    while (true) {
      final event = await _input.get();
      if (event == null) {
        throw StatusException(Wire.codeUnavailable, 'data channel closed');
      }
      switch (event.kind) {
        case EventKind.data:
          return event.payload!;
        case EventKind.halfClose:
          throw EndOfStreamError();
        case EventKind.trailers:
        case EventKind.rst:
          throw event.status ??
              StatusException(Wire.codeUnavailable, 'stream closed');
        default:
          break; // ignore HEADERS on the request side
      }
    }
  }

  /// Decode the next request message into req.
  Future<void> recvInto(Unmarshaler req) async {
    Codec.unmarshalForCodec(structCodec, await recvRaw(), req);
  }
}

/// Sends response payloads of one inbound call.
typedef ServerSink = void Function(List<int> payload);

/// Implements one method against raw payloads; stubs adapt it.
typedef MethodHandler = Future<void> Function(
    CallContext ctx, RequestStream reqs, ServerSink sink);

/// One entry of a ServiceDesc.
class Method {
  final String name;
  final String path;
  final String kind;
  final MethodHandler handler;

  Method(this.name, this.path, this.kind, this.handler);
}

/// Describes a service for Server.registerService.
class ServiceDesc {
  final String name;
  final List<Method> methods;

  ServiceDesc(this.name, this.methods);
}

/// Server: dispatches inbound calls to registered methods.
class Server {
  static const String kindUnary = 'unary';
  static const String kindServerStreaming = 'server-streaming';
  static const String kindClientStreaming = 'client-streaming';
  static const String kindBidi = 'bidi';

  final _methods = <String, Method>{};
  Endpoint? _endpoint;
  bool _structCodec = false;

  /// Enable the struct codec on this server: a call carrying
  /// HEADERS dc-codec: struct-v1 is decoded with the struct codec
  /// and answered in kind. A struct-v1 request to a server without
  /// it enabled fails Unimplemented, as does any other dc-codec
  /// value. Mirrors the Go Server.SetStructCodec.
  void setStructCodec(bool enabled) {
    _structCodec = enabled;
  }

  /// The endpoint this server is attached to (retained so it
  /// outlives serveEndpoint; read loops keep it alive regardless).
  Endpoint? get endpoint => _endpoint;

  /// Adds a service's methods (generated code calls it).
  void registerService(ServiceDesc desc) {
    for (final method in desc.methods) {
      _methods[method.path] = method;
    }
  }

  /// Attach to a transport (even stream ids); returns the Endpoint.
  Endpoint serveTransport(Transport transport) {
    final endpoint = Endpoint(transport, creator: false);
    serveEndpoint(endpoint);
    return endpoint;
  }

  /// Attach to an existing endpoint (starts its read loop).
  void serveEndpoint(Endpoint endpoint) {
    _endpoint = endpoint;
    endpoint.dispatcher = _dispatch;
    endpoint.start();
  }

  Future<StatusException?> _dispatch(CallContext ctx, Headers headers,
      StreamInput input, ResponseSink sink) {
    return dispatchCall(ctx, headers, input, sink.send);
  }

  /// Dispatch one call against the registered handler
  /// table with a caller-supplied response sink (raw
  /// payloads). This is the seam generated non-gRPC
  /// servers (Connect mux) dispatch through, reusing the
  /// exact handler table this Server serves as gRPC-DC.
  Future<StatusException?> dispatchCall(CallContext ctx, Headers headers,
      StreamInput input, ServerSink send) async {
    final method = _methods[headers.path];
    if (method == null) {
      return StatusException(
          Wire.codeUnimplemented, 'unknown method ${headers.path}');
    }
    // Struct codec negotiation: an explicit dc-codec marker
    // must be struct-v1 and enabled here, else Unimplemented.
    var useStruct = false;
    final marker = headers.metadata[Codec.structCodecHeader];
    if (marker != null) {
      if (marker != Codec.structCodecV1 || !_structCodec) {
        return StatusException(
            Wire.codeUnimplemented, 'struct codec not enabled');
      }
      useStruct = true;
    }
    ctx.structCodec = useStruct;
    final traceCtx = traceStart('server', headers.path ?? '',
        parseTraceparent(headers.metadata['traceparent']));
    ctx.traceContext = traceCtx;
    StatusException? result;
    try {
      await method.handler(ctx, RequestStream(input, useStruct), send);
    } catch (e) {
      result = StatusException.toStatus(e);
    }
    traceEnd('server', headers.path ?? '', traceCtx,
        result == null ? 'OK' : Wire.statusName(result.code));
    return result;
  }
}
GRPC_RUNTIME_EOF
)

(define dart-loopback-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:typed_data';

import 'status.dart';
import 'transport.dart';

class _MemoryTransport implements Transport {
  final StreamController<Uint8List> _inbox;
  final StreamController<Uint8List> _outbox;
  bool _closed = false;

  _MemoryTransport(this._inbox, this._outbox);

  @override
  Stream<Uint8List> get onMessage => _inbox.stream;

  @override
  void send(Uint8List data) {
    if (_closed) {
      throw EndOfStreamError();
    }
    _outbox.add(Uint8List.fromList(data));
  }

  @override
  Future<void> close() async {
    _closed = true;
    await _inbox.close();
  }
}

/// In-memory transport pair for tests (one queue per direction).
(Transport, Transport) memoryTransportPair() {
  final aToB = StreamController<Uint8List>();
  final bToA = StreamController<Uint8List>();
  return (
    _MemoryTransport(bToA, aToB),
    _MemoryTransport(aToB, bToA),
  );
}
GRPC_RUNTIME_EOF
)

(define dart-web-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:js_interop';
import 'dart:typed_data';

import 'transport.dart';

/// The JS-side transport object passed in by the page:
/// `{ send(Uint8Array), setOnMessage(callback) }` — typically a
/// thin bridge over an RTCDataChannel (send() forwards to
/// channel.send, the channel's onmessage feeds the callback).
extension type _JsTransportJs._(JSObject _) implements JSObject {
  external void send(JSUint8Array data);
  external void setOnMessage(JSFunction callback);
}

/// Web-only [Transport] over the page's RTCDataChannel bridge.
/// This is the Flutter-web / Dart-web client (and server)
/// transport: the real grpcdc runtime above it is platform
/// neutral, only this file touches dart:js_interop, so the VM
/// never sees it. Hand it the bridge object your page exposes,
/// e.g. from Flutter web via a small JS snippet that wraps an
/// RTCDataChannel into the send/setOnMessage shape.
class WebTransport implements Transport {
  final _JsTransportJs _js;
  final StreamController<Uint8List> _controller =
      StreamController<Uint8List>();

  WebTransport(JSObject bridge) : _js = _JsTransportJs._(bridge) {
    _js.setOnMessage((JSUint8Array data) {
      if (!_controller.isClosed) {
        _controller.add(Uint8List.fromList(data.toDart));
      }
    }.toJS);
  }

  @override
  Stream<Uint8List> get onMessage => _controller.stream;

  @override
  void send(Uint8List data) => _js.send(data.toJS);

  @override
  Future<void> close() => _controller.close();
}
GRPC_RUNTIME_EOF
)

(define dart-dynamic-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'channel.dart';
import 'endpoint.dart';
import 'server.dart';
import 'status.dart';
import 'transport.dart';
import 'wire.dart';

// FieldDescriptorProto.Type values (descriptor.proto).
const int typeDouble = 1;
const int typeFloat = 2;
const int typeInt64 = 3;
const int typeUint64 = 4;
const int typeInt32 = 5;
const int typeFixed64 = 6;
const int typeFixed32 = 7;
const int typeBool = 8;
const int typeString = 9;
const int typeGroup = 10;
const int typeMessage = 11;
const int typeBytes = 12;
const int typeUint32 = 13;
const int typeEnum = 14;
const int typeSfixed32 = 15;
const int typeSfixed64 = 16;
const int typeSint32 = 17;
const int typeSint64 = 18;

const int _labelRepeated = 3;

class FieldModel {
  int number = 0;
  String name = '';
  int type = 0;
  bool repeated = false;
  String typeName = ''; // for typeMessage, e.g. ".echo.EchoRequest"
}

class MessageModel {
  final String fullName;
  final fields = <int, FieldModel>{};
  final byName = <String, int>{};
  bool mapEntry = false;

  MessageModel(this.fullName);
}

class MethodModel {
  String name = '';
  String path = '';
  String kind = '';
  MessageModel? input;
  MessageModel? output;
}

class ServiceModel {
  final String fullName;
  final methods = <String, MethodModel>{};

  ServiceModel(this.fullName);
}

/// Parsed descriptor set: messages and services by full name.
/// Message keys carry the leading dot (".echo.EchoRequest"), matching
/// FieldDescriptorProto.type_name; service keys do not ("echo.Echo").
class FileModel {
  final messages = <String, MessageModel>{};
  final services = <String, ServiceModel>{};

  MessageModel message(String fullName) {
    final model = messages[fullName];
    if (model == null) {
      throw StatusException(
          Wire.codeInvalidArgument, 'unknown message $fullName');
    }
    return model;
  }

  ServiceModel service(String fullName) {
    final svc = services[fullName];
    if (svc == null) {
      throw StatusException(
          Wire.codeInvalidArgument, 'unknown service $fullName');
    }
    return svc;
  }
}

/// A message as field number -> list of values (descriptor order).
///
/// Generic values: varint family -> int/bool, string -> String,
/// bytes/message -> Uint8List / GenericMessage, fixed/float ->
/// int / double.
///
/// Fields not in the model are retained as raw encoded chunks in
/// [unknown] (protobuf unknown-field retention): a decode -> encode
/// round trip re-emits them after the known fields, so intermediate
/// hops do not strip newer fields.
class GenericMessage {
  final MessageModel? model;
  final values = <int, List<Object?>>{};
  final unknown = <Uint8List>[];

  GenericMessage([this.model]);

  GenericMessage set(int number, Object? value) {
    values[number] = [value];
    return this;
  }

  GenericMessage add(int number, Object? value) {
    values.putIfAbsent(number, () => []).add(value);
    return this;
  }

  Object? get(int number) {
    final list = values[number];
    return (list == null || list.isEmpty) ? null : list[0];
  }

  String getString(int number) {
    final v = get(number);
    return v is String ? v : '';
  }

  int getInt(int number) {
    final v = get(number);
    if (v is bool) return v ? 1 : 0;
    if (v is num) return v.toInt();
    return 0;
  }

  @override
  String toString() => 'GenericMessage$values';
}

// ---------------------------------------------------------------------------
// Generic protobuf codec
// ---------------------------------------------------------------------------

class _PbField {
  int number = 0;
  int wire = 0;
  int varint = 0;
  Uint8List bytes = Uint8List(0);
  Uint8List chunk = Uint8List(0);
}

class _PbReader {
  final Uint8List buf;
  int pos = 0;

  _PbReader(this.buf);

  int varint() {
    var result = 0;
    var shift = 0;
    while (true) {
      if (pos >= buf.length) {
        throw StatusException(Wire.codeInvalidArgument, 'truncated varint');
      }
      final b = buf[pos++];
      result |= (b & 0x7f) << shift;
      if (b & 0x80 == 0) return result;
      shift += 7;
      if (shift >= 70) {
        throw StatusException(Wire.codeInvalidArgument, 'varint too long');
      }
    }
  }

  Uint8List lenBytes() {
    final n = varint();
    if (pos + n > buf.length) {
      throw StatusException(Wire.codeInvalidArgument, 'truncated bytes field');
    }
    final out = Uint8List.sublistView(buf, pos, pos + n);
    pos += n;
    return Uint8List.fromList(out);
  }

  _PbField? next() {
    if (pos >= buf.length) return null;
    final start = pos;
    final tag = varint();
    final field = _PbField();
    field.number = tag >> 3;
    field.wire = tag & 7;
    switch (field.wire) {
      case 0:
        field.varint = varint();
        break;
      case 2:
        field.bytes = lenBytes();
        break;
      case 1:
        if (pos + 8 > buf.length) {
          throw StatusException(Wire.codeInvalidArgument, 'truncated fixed64');
        }
        field.bytes = Uint8List.fromList(buf.sublist(pos, pos + 8));
        pos += 8;
        break;
      case 5:
        if (pos + 4 > buf.length) {
          throw StatusException(Wire.codeInvalidArgument, 'truncated fixed32');
        }
        field.bytes = Uint8List.fromList(buf.sublist(pos, pos + 4));
        pos += 4;
        break;
      default:
        throw StatusException(
            Wire.codeInvalidArgument, 'unsupported wire type ${field.wire}');
    }
    field.chunk = Uint8List.fromList(buf.sublist(start, pos));
    return field;
  }
}

String _asString(_PbField field) => utf8.decode(field.bytes);

int _wireType(int type) {
  switch (type) {
    case typeInt64:
    case typeUint64:
    case typeInt32:
    case typeBool:
    case typeUint32:
    case typeEnum:
    case typeSint32:
    case typeSint64:
      return 0;
    case typeFixed64:
    case typeSfixed64:
    case typeDouble:
      return 1;
    case typeString:
    case typeBytes:
    case typeMessage:
    case typeGroup:
      return 2;
    case typeFixed32:
    case typeSfixed32:
    case typeFloat:
      return 5;
    default:
      return -1;
  }
}

void _encodeVarint(BytesBuilder out, int value) {
  var v = value;
  // Unsigned shift: a signed (negative) value must still
  // terminate, emitting the 10-byte two's-complement varint.
  while ((v & ~0x7f) != 0) {
    out.addByte((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.addByte(v & 0xff);
}

int _zigzagEncode(int v) => (v << 1) ^ (v >> 63);
int _zigzagDecode(int v) => (v >> 1) ^ -(v & 1);

int _valueAsInt(Object? value) {
  if (value is bool) return value ? 1 : 0;
  if (value is num) return value.toInt();
  return 0;
}

Uint8List encodeGeneric(
    MessageModel model, GenericMessage message, FileModel file) {
  final out = BytesBuilder();
  final numbers = message.values.keys.toList()..sort();
  for (final number in numbers) {
    final field = model.fields[number];
    if (field == null) {
      throw StatusException(Wire.codeInvalidArgument,
          'unknown field $number for ${model.fullName}');
    }
    final values = message.values[number]!;
    if (field.repeated) {
      for (final value in values) {
        _encodeValue(out, field, value, file);
      }
    } else if (values.isNotEmpty) {
      _encodeValue(out, field, values[0], file);
    }
  }
  for (final chunk in message.unknown) {
    out.add(chunk);
  }
  return out.toBytes();
}

void _encodeValue(
    BytesBuilder out, FieldModel field, Object? value, FileModel file) {
  final wire = _wireType(field.type);
  if (wire < 0) {
    throw StatusException(
        Wire.codeInvalidArgument, 'unsupported field type ${field.type}');
  }
  _encodeVarint(out, (field.number << 3) | wire);
  switch (wire) {
    case 0:
      int v;
      if (field.type == typeSint32 || field.type == typeSint64) {
        v = _zigzagEncode(_valueAsInt(value));
        if (field.type == typeSint32) v &= 0xffffffff;
      } else if (field.type == typeBool) {
        v = _valueAsInt(value) != 0 ? 1 : 0;
      } else {
        v = _valueAsInt(value);
      }
      _encodeVarint(out, v);
      break;
    case 1:
      int v;
      if (field.type == typeDouble) {
        final d = value is num ? value.toDouble() : 0.0;
        final bd = ByteData(8)..setFloat64(0, d, Endian.little);
        v = bd.getInt64(0, Endian.little);
      } else {
        v = _valueAsInt(value);
      }
      for (var i = 0; i < 8; i++) {
        out.addByte((v >> (8 * i)) & 0xff);
      }
      break;
    case 5:
      int v;
      if (field.type == typeFloat) {
        final f = value is num ? value.toDouble() : 0.0;
        final bd = ByteData(4)..setFloat32(0, f, Endian.little);
        v = bd.getInt32(0, Endian.little);
      } else {
        v = _valueAsInt(value) & 0xffffffff;
      }
      for (var i = 0; i < 4; i++) {
        out.addByte((v >> (8 * i)) & 0xff);
      }
      break;
    default:
      final Uint8List data;
      if (field.type == typeString && value is String) {
        data = Uint8List.fromList(utf8.encode(value));
      } else if (field.type == typeMessage && value is GenericMessage) {
        data = encodeGeneric(file.message(field.typeName), value, file);
      } else if (value is Uint8List) {
        data = value;
      } else if (value is String) {
        data = Uint8List.fromList(utf8.encode(value));
      } else {
        throw StatusException(Wire.codeInvalidArgument,
            'value does not match field ${field.name} type ${field.type}');
      }
      _encodeVarint(out, data.length);
      out.add(data);
      break;
  }
}

GenericMessage decodeGeneric(
    MessageModel model, List<int> data, FileModel file) {
  final message = GenericMessage(model);
  final reader = _PbReader(Uint8List.fromList(data));
  while (true) {
    final raw = reader.next();
    if (raw == null) break;
    final field = model.fields[raw.number];
    if (field == null) {
      // Unknown field: retain the raw encoded chunk verbatim.
      message.unknown.add(raw.chunk);
      continue;
    }
    message.values.putIfAbsent(raw.number, () => []).add(_decodeValue(field, raw, file));
  }
  return message;
}

Object? _decodeValue(FieldModel field, _PbField raw, FileModel file) {
  switch (raw.wire) {
    case 0:
      if (field.type == typeBool) return raw.varint != 0;
      if (field.type == typeSint32 || field.type == typeSint64) {
        return _zigzagDecode(raw.varint);
      }
      if (field.type == typeInt32 || field.type == typeEnum) {
        return raw.varint.toSigned(32);
      }
      return raw.varint;
    case 1:
      var v = 0;
      for (var i = 0; i < 8; i++) {
        v |= raw.bytes[i] << (8 * i);
      }
      if (field.type == typeDouble) {
        final bd = ByteData(8)..setInt64(0, v, Endian.little);
        return bd.getFloat64(0, Endian.little);
      }
      return v;
    case 5:
      var v = 0;
      for (var i = 0; i < 4; i++) {
        v |= raw.bytes[i] << (8 * i);
      }
      if (field.type == typeFloat) {
        final bd = ByteData(4)..setInt32(0, v.toSigned(32), Endian.little);
        return bd.getFloat32(0, Endian.little).toDouble();
      }
      return v;
    default:
      if (field.type == typeString) {
        return utf8.decode(raw.bytes);
      }
      if (field.type == typeMessage) {
        return decodeGeneric(file.message(field.typeName), raw.bytes, file);
      }
      return raw.bytes;
  }
}

// ---------------------------------------------------------------------------
// Descriptor set parsing
// ---------------------------------------------------------------------------

/// Parse FileDescriptorSet bytes into a FileModel.
FileModel parseDescriptorSet(List<int> data) {
  final file = FileModel();
  final pendingServices = <(String, Uint8List)>[];
  final reader = _PbReader(Uint8List.fromList(data));
  while (true) {
    final f = reader.next();
    if (f == null) break;
    if (f.number != 1) continue;
    var pkg = '';
    final messageTypes = <Uint8List>[];
    final serviceTypes = <Uint8List>[];
    final fr = _PbReader(f.bytes);
    while (true) {
      final ff = fr.next();
      if (ff == null) break;
      switch (ff.number) {
        case 2:
          pkg = _asString(ff);
          break;
        case 4:
          messageTypes.add(ff.bytes);
          break;
        case 6:
          serviceTypes.add(ff.bytes);
          break;
      }
    }
    for (final m in messageTypes) {
      _parseMessage(pkg, m, file);
    }
    for (final s in serviceTypes) {
      pendingServices.add((pkg, s));
    }
  }
  for (final (pkg, serviceBytes) in pendingServices) {
    _parseService(pkg, serviceBytes, file);
  }
  return file;
}

bool _parseMapEntry(Uint8List? options) {
  if (options == null) return false;
  final reader = _PbReader(options);
  while (true) {
    final f = reader.next();
    if (f == null) break;
    // MessageOptions.map_entry (field 7) marks map entries.
    if (f.number == 7 && f.varint != 0) return true;
  }
  return false;
}

void _parseMessage(String prefix, Uint8List data, FileModel file) {
  var name = '';
  final rawFields = <Uint8List>[];
  final nested = <Uint8List>[];
  Uint8List? options;
  final reader = _PbReader(data);
  while (true) {
    final f = reader.next();
    if (f == null) break;
    switch (f.number) {
      case 1:
        name = _asString(f);
        break;
      case 2:
        rawFields.add(f.bytes);
        break;
      case 3:
        nested.add(f.bytes);
        break;
      case 7:
        options = f.bytes;
        break;
    }
  }
  final fullName = prefix.isEmpty ? name : '$prefix.$name';
  final model = MessageModel(fullName);
  model.mapEntry = _parseMapEntry(options);
  for (final fieldBytes in rawFields) {
    final field = _parseField(fieldBytes);
    model.byName[field.name] = field.number;
    model.fields[field.number] = field;
  }
  file.messages['.$fullName'] = model;
  for (final nestedBytes in nested) {
    _parseMessage(fullName, nestedBytes, file);
  }
}

FieldModel _parseField(Uint8List data) {
  final field = FieldModel();
  final reader = _PbReader(data);
  while (true) {
    final f = reader.next();
    if (f == null) break;
    switch (f.number) {
      case 1:
        field.name = _asString(f);
        break;
      case 3:
        field.number = f.varint;
        break;
      case 4:
        field.repeated = f.varint == _labelRepeated;
        break;
      case 5:
        field.type = f.varint;
        break;
      case 6:
        field.typeName = _asString(f);
        break;
    }
  }
  return field;
}

String _kindOf(bool clientStreaming, bool serverStreaming) {
  if (clientStreaming && serverStreaming) return Server.kindBidi;
  if (serverStreaming) return Server.kindServerStreaming;
  if (clientStreaming) return Server.kindClientStreaming;
  return Server.kindUnary;
}

void _parseService(String pkg, Uint8List data, FileModel file) {
  var name = '';
  final rawMethods = <Uint8List>[];
  final reader = _PbReader(data);
  while (true) {
    final f = reader.next();
    if (f == null) break;
    switch (f.number) {
      case 1:
        name = _asString(f);
        break;
      case 2:
        rawMethods.add(f.bytes);
        break;
    }
  }
  final fullName = pkg.isEmpty ? name : '$pkg.$name';
  final service = ServiceModel(fullName);
  for (final methodBytes in rawMethods) {
    var mname = '';
    var inputType = '';
    var outputType = '';
    var clientStreaming = false;
    var serverStreaming = false;
    final mr = _PbReader(methodBytes);
    while (true) {
      final mf = mr.next();
      if (mf == null) break;
      switch (mf.number) {
        case 1:
          mname = _asString(mf);
          break;
        case 2:
          inputType = _asString(mf);
          break;
        case 3:
          outputType = _asString(mf);
          break;
        case 5:
          clientStreaming = mf.varint != 0;
          break;
        case 6:
          serverStreaming = mf.varint != 0;
          break;
      }
    }
    final method = MethodModel()
      ..name = mname
      ..path = '/$fullName/$mname'
      ..kind = _kindOf(clientStreaming, serverStreaming)
      ..input = file.message(inputType)
      ..output = file.message(outputType);
    service.methods[mname] = method;
  }
  file.services[fullName] = service;
}

// ---------------------------------------------------------------------------
// Client / server surfaces
// ---------------------------------------------------------------------------

/// Adapts a (MessageModel, GenericMessage) pair to the Channel
/// marshal/unmarshal contract.
class _BoundMessage implements Marshaler, Unmarshaler {
  final MessageModel _model;
  final FileModel _file;
  GenericMessage generic;

  _BoundMessage(this._model, this.generic, this._file);

  @override
  Uint8List marshalDc() => encodeGeneric(_model, generic, _file);

  @override
  void unmarshalDc(List<int> data) {
    generic = decodeGeneric(_model, data, _file);
  }
}

/// Receiving stream of generic responses.
class DynamicStream {
  final ClientStream _stream;
  final MessageModel _output;
  final FileModel _file;

  DynamicStream(this._stream, this._output, this._file);

  /// Next response; throws EndOfStreamError at end.
  Future<GenericMessage> recv() async {
    final resp = _BoundMessage(_output, GenericMessage(_output), _file);
    await _stream.recv(resp);
    return resp.generic;
  }

  /// Abandon this stream (RST CANCELLED unless completed).
  void cancel() => _stream.cancel();

  /// Abandon this stream (RST CANCELLED unless completed).
  void close() => _stream.close();

  /// Collect all responses (simplifies scenario drivers).
  Future<List<GenericMessage>> collect() async {
    final out = <GenericMessage>[];
    while (true) {
      try {
        out.add(await recv());
      } on EndOfStreamError {
        return out;
      }
    }
  }
}

/// Runtime-built client: methods resolve from the FileModel.
class DynamicClient {
  final Channel _channel;
  final FileModel _model;

  DynamicClient(this._channel, this._model);

  MethodModel _method(String service, String method) {
    final svc = _model.service(service);
    final m = svc.methods[method];
    if (m == null) {
      throw StatusException(
          Wire.codeInvalidArgument, 'unknown method $service/$method');
    }
    return m;
  }

  Future<GenericMessage> unary(String service, String method,
      GenericMessage req,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final m = _method(service, method);
    final resp = _BoundMessage(m.output!, GenericMessage(m.output), _model);
    await _channel.unary(m.path, _BoundMessage(m.input!, req, _model), resp,
        metadata: metadata, timeout: timeout);
    return resp.generic;
  }

  Future<DynamicStream> serverStream(String service, String method,
      GenericMessage req,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final m = _method(service, method);
    final stream = await _channel.serverStream(
        m.path, _BoundMessage(m.input!, req, _model),
        metadata: metadata, timeout: timeout);
    return DynamicStream(stream, m.output!, _model);
  }

  Future<GenericMessage> clientStream(String service, String method,
      List<GenericMessage> reqs,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final m = _method(service, method);
    final bound = reqs.map((r) => _BoundMessage(m.input!, r, _model)).toList();
    final resp = _BoundMessage(m.output!, GenericMessage(m.output), _model);
    await _channel.clientStreamCall(m.path, bound, resp, metadata: metadata, timeout: timeout);
    return resp.generic;
  }

  Future<DynamicStream> bidi(String service, String method,
      List<GenericMessage> reqs,
      {Map<String, String>? metadata, Duration? timeout}) async {
    final m = _method(service, method);
    final bound = reqs.map((r) => _BoundMessage(m.input!, r, _model)).toList();
    final stream = await _channel.bidi(m.path, bound, metadata: metadata, timeout: timeout);
    return DynamicStream(stream, m.output!, _model);
  }
}

/// Handler signatures for registerDynamicService.
typedef DynamicRecvFn = Future<GenericMessage> Function();
typedef DynamicSendFn = Future<void> Function(GenericMessage resp);

/// Implements a service with generic messages.
abstract class DynamicHandler {
  Future<GenericMessage> unary(
      CallContext ctx, MethodModel method, GenericMessage req);
  Future<void> serverStream(CallContext ctx, MethodModel method,
      GenericMessage req, DynamicSendFn send);
  Future<GenericMessage> clientStream(
      CallContext ctx, MethodModel method, DynamicRecvFn recv);
  Future<void> bidi(CallContext ctx, MethodModel method, DynamicRecvFn recv,
      DynamicSendFn send);
}

/// Register a runtime-built service on a Server.
void registerDynamicService(
    Server server, FileModel fileModel, String serviceName, DynamicHandler handler) {
  final service = fileModel.service(serviceName);
  final methods = <Method>[];
  for (final m in service.methods.values) {
    methods.add(Method(m.name, m.path, m.kind, (ctx, reqs, sink) async {
      Future<GenericMessage> recv() async =>
          decodeGeneric(m.input!, await reqs.recvRaw(), fileModel);
      Future<void> send(GenericMessage resp) async {
        sink(encodeGeneric(m.output!, resp, fileModel));
      }

      switch (m.kind) {
        case Server.kindUnary:
          sink(encodeGeneric(
              m.output!, await handler.unary(ctx, m, await recv()), fileModel));
          break;
        case Server.kindServerStreaming:
          await handler.serverStream(ctx, m, await recv(), send);
          break;
        case Server.kindClientStreaming:
          sink(encodeGeneric(
              m.output!, await handler.clientStream(ctx, m, recv), fileModel));
          break;
        default:
          await handler.bidi(ctx, m, recv, send);
          break;
      }
    }));
  }
  server.registerService(ServiceDesc(service.fullName, methods));
}
GRPC_RUNTIME_EOF
)

(define dart-dispatch-arms
  '((HEADERS    . "_onHeaders(streamId, payload);")
    (DATA       . "_pushEvent(streamId, StreamEvent(EventKind.data, payload: payload));")
    (HALF-CLOSE . "_pushEvent(streamId, StreamEvent(EventKind.halfClose));")
    (TRAILERS   . "_onTerminal(streamId, payload, EventKind.trailers);")
    (RST        . "_onTerminal(streamId, payload, EventKind.rst);")))

(define (pascal-dart sym) ; HALF-CLOSE -> HalfClose
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

(define (emit-dart-dispatch)
  (string-append
   "    switch (frameType) {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (define arm (assoc (first e) dart-dispatch-arms))
            (unless arm (error 'runtime-dart "no Dart dispatch arm for ~a" (first e)))
            (format "      case Wire.frame~a:\n        ~a\n        break;\n"
                    (pascal-dart (first e)) (cdr arm))))
   "      default:\n"
   "        break; // Unknown frame type: ignore for forward compatibility.\n"
   "    }"))

(define dart-sidecar-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'transport.dart';

/// Transport over the Rust WebRTC-Direct sidecar: the sidecar
/// owns DTLS/SCTP/TURN and bridges one datachannel to a local
/// TCP socket using u32 big-endian length-prefixed messages
/// (one prefix per DataChannel message). dart:io only.
class SidecarTransport implements Transport {
  final Socket _socket;
  final StreamController<Uint8List> _inbox = StreamController<Uint8List>();
  final BytesBuilder _buf = BytesBuilder();
  bool _closed = false;

  SidecarTransport(this._socket) {
    _socket.listen(
      (chunk) {
        _buf.add(chunk);
        _drain();
      },
      onDone: () {
        if (!_inbox.isClosed) _inbox.close();
      },
      onError: (Object e) {
        if (!_inbox.isClosed) _inbox.addError(e);
      },
    );
  }

  static Future<SidecarTransport> connect(String host, int port) async =>
      SidecarTransport(await Socket.connect(host, port));

  void _drain() {
    while (true) {
      final bytes = _buf.toBytes();
      if (bytes.length < 4) return;
      final length = ByteData.sublistView(bytes, 0, 4).getUint32(0, Endian.big);
      if (bytes.length < 4 + length) return;
      final payload = Uint8List.sublistView(bytes, 4, 4 + length);
      _buf.clear();
      _buf.add(Uint8List.sublistView(bytes, 4 + length));
      _inbox.add(Uint8List.fromList(payload));
    }
  }

  @override
  Stream<Uint8List> get onMessage => _inbox.stream;

  @override
  void send(Uint8List data) {
    if (_closed) throw StateError('transport closed');
    final header = ByteData(4)..setUint32(0, data.length, Endian.big);
    _socket.add(header.buffer.asUint8List());
    _socket.add(data);
  }

  @override
  Future<void> close() async {
    _closed = true;
    await _socket.close();
    if (!_inbox.isClosed) await _inbox.close();
  }
}
GRPC_RUNTIME_EOF
)

(define dart-kafka-native-body
#<<GRPC_RUNTIME_EOF
import 'dart:convert';
import 'dart:ffi';
import 'dart:io';
import 'dart:typed_data';

import 'kafka_messages.dart';
import 'transport.dart';

/// In-process Kafka client via libkafka_native (native only).
///
/// The collapsed form of the Kafka proxy: the Kafka protocol
/// implementation runs in this process through the
/// kafka-native shared library (C ABI via dart:ffi), instead
/// of in a kafka_proxy sidecar reached over gRPC. Method
/// surface mirrors the generated KafkaClient; requests and
/// responses are the same generated kafka_messages types.
///
/// Library location: the `libPath` argument, the
/// GRPC_DC_KAFKA_NATIVE_LIB environment variable, or the
/// platform loader path (Linux/macOS).
class KafkaNativeError implements Exception {
  final String message;
  KafkaNativeError(this.message);
  @override
  String toString() => 'KafkaNativeError: $message';
}

typedef _CallocC = Pointer<Void> Function(IntPtr, IntPtr);
typedef _CallocD = Pointer<Void> Function(int, int);
typedef _FreeC = Void Function(Pointer<Void>);
typedef _FreeD = void Function(Pointer<Void>);
typedef _NewC = Pointer<Void> Function(Pointer<Uint8>, Pointer<Uint8>);
typedef _NewD = Pointer<Void> Function(Pointer<Uint8>, Pointer<Uint8>);
typedef _HandleFreeC = Void Function(Pointer<Void>);
typedef _HandleFreeD = void Function(Pointer<Void>);
typedef _CallC = Int32 Function(Pointer<Void>, Pointer<Uint8>,
    Pointer<Uint8>, IntPtr, Pointer<Pointer<Uint8>>, Pointer<IntPtr>);
typedef _CallD = int Function(Pointer<Void>, Pointer<Uint8>,
    Pointer<Uint8>, int, Pointer<Pointer<Uint8>>, Pointer<IntPtr>);
typedef _StreamNewC = Pointer<Void> Function(
    Pointer<Void>, Pointer<Uint8>, Pointer<Uint8>, IntPtr);
typedef _StreamNewD = Pointer<Void> Function(
    Pointer<Void>, Pointer<Uint8>, Pointer<Uint8>, int);
typedef _StreamNextC = Int32 Function(
    Pointer<Void>, Pointer<Pointer<Uint8>>, Pointer<IntPtr>);
typedef _StreamNextD = int Function(
    Pointer<Void>, Pointer<Pointer<Uint8>>, Pointer<IntPtr>);
typedef _BytesFreeC = Void Function(Pointer<Uint8>, IntPtr);
typedef _BytesFreeD = void Function(Pointer<Uint8>, int);
typedef _LastErrorC = Pointer<Uint8> Function();
typedef _LastErrorD = Pointer<Uint8> Function();

final _calloc = DynamicLibrary.process()
    .lookupFunction<_CallocC, _CallocD>('calloc');
final _libcFree =
    DynamicLibrary.process().lookupFunction<_FreeC, _FreeD>('free');

Pointer<Uint8> _alloc(int n) => _calloc(1, n).cast<Uint8>();

Pointer<Uint8> _cstr(String s) {
  final bytes = utf8.encode(s);
  final p = _alloc(bytes.length + 1);
  p.asTypedList(bytes.length + 1).setAll(0, [...bytes, 0]);
  return p;
}

Uint8List _bytes(Pointer<Uint8> p, int len) =>
    Uint8List.fromList(p.asTypedList(len));

class KafkaNativeClient {
  final DynamicLibrary _lib;
  late final _NewD _new;
  late final _HandleFreeD _free;
  late final _CallD _call;
  late final _StreamNewD _streamNew;
  late final _StreamNextD _streamNext;
  late final _HandleFreeD _streamFree;
  late final _BytesFreeD _bytesFree;
  late final _LastErrorD _lastErrorFn;
  Pointer<Void> _handle = nullptr;

  KafkaNativeClient(String broker,
      {String clientId = 'grpc-dc-kafka-native', String? libPath}) : _lib = _open(libPath) {
    _new = _lib.lookupFunction<_NewC, _NewD>('kafka_native_new');
    _free = _lib.lookupFunction<_HandleFreeC, _HandleFreeD>('kafka_native_free');
    _call = _lib.lookupFunction<_CallC, _CallD>('kafka_native_call');
    _streamNew = _lib.lookupFunction<_StreamNewC, _StreamNewD>('kafka_native_stream_new');
    _streamNext = _lib.lookupFunction<_StreamNextC, _StreamNextD>('kafka_native_stream_next');
    _streamFree = _lib.lookupFunction<_HandleFreeC, _HandleFreeD>('kafka_native_stream_free');
    _bytesFree = _lib.lookupFunction<_BytesFreeC, _BytesFreeD>('kafka_native_bytes_free');
    _lastErrorFn = _lib.lookupFunction<_LastErrorC, _LastErrorD>('kafka_native_last_error');
    final b = _cstr(broker);
    final c = _cstr(clientId);
    try {
      _handle = _new(b, c);
    } finally {
      _libcFree(b.cast());
      _libcFree(c.cast());
    }
    if (_handle == nullptr) {
      throw KafkaNativeError(_lastError());
    }
  }

  static DynamicLibrary _open(String? libPath) {
    final path = libPath ?? Platform.environment['GRPC_DC_KAFKA_NATIVE_LIB'];
    try {
      if (path != null) return DynamicLibrary.open(path);
      if (Platform.isMacOS) return DynamicLibrary.open('libkafka_native.dylib');
      if (Platform.isWindows) return DynamicLibrary.open('kafka_native.dll');
      return DynamicLibrary.open('libkafka_native.so');
    } catch (e) {
      throw KafkaNativeError('libkafka_native not loadable: $e');
    }
  }

  String _lastError() {
    final p = _lastErrorFn();
    if (p == nullptr) return 'kafka-native error';
    var len = 0;
    while (p[len] != 0) {
      len++;
    }
    return utf8.decode(_bytes(p, len));
  }

  Uint8List _take(Pointer<Pointer<Uint8>> out, Pointer<IntPtr> outLen) {
    final ptr = out.value;
    final len = outLen.value;
    if (ptr == nullptr || len == 0) return Uint8List(0);
    final data = _bytes(ptr, len);
    _bytesFree(ptr, len);
    return data;
  }

  T _unary<T>(String method, Marshaler req, T Function() make) {
    final payload = req.marshalDc();
    final m = _cstr(method);
    final buf = _alloc(payload.length);
    buf.asTypedList(payload.length).setAll(0, payload);
    final out = _alloc(sizeOf<Pointer<Uint8>>()).cast<Pointer<Uint8>>();
    final outLen = _alloc(sizeOf<IntPtr>()).cast<IntPtr>();
    try {
      final rc = _call(_handle, m, buf, payload.length, out, outLen);
      if (rc != 0) throw KafkaNativeError(_lastError());
      final resp = make();
      (resp as Unmarshaler).unmarshalDc(_take(out, outLen));
      return resp;
    } finally {
      _libcFree(m.cast());
      _libcFree(buf.cast());
      _libcFree(out.cast());
      _libcFree(outLen.cast());
    }
  }

  Stream<T> _stream<T>(String method, Marshaler req, T Function() make) async* {
    final payload = req.marshalDc();
    final m = _cstr(method);
    final buf = _alloc(payload.length);
    buf.asTypedList(payload.length).setAll(0, payload);
    Pointer<Void> stream;
    try {
      stream = _streamNew(_handle, m, buf, payload.length);
    } finally {
      _libcFree(m.cast());
      _libcFree(buf.cast());
    }
    if (stream == nullptr) throw KafkaNativeError(_lastError());
    final out = _alloc(sizeOf<Pointer<Uint8>>()).cast<Pointer<Uint8>>();
    final outLen = _alloc(sizeOf<IntPtr>()).cast<IntPtr>();
    try {
      while (true) {
        final rc = _streamNext(stream, out, outLen);
        if (rc == 0) break;
        if (rc < 0) throw KafkaNativeError(_lastError());
        final resp = make();
        (resp as Unmarshaler).unmarshalDc(_take(out, outLen));
        yield resp;
      }
    } finally {
      _streamFree(stream);
      _libcFree(out.cast());
      _libcFree(outLen.cast());
    }
  }

  void close() {
    if (_handle != nullptr) {
      _free(_handle);
      _handle = nullptr;
    }
  }

  MetadataResponse metadata(MetadataRequest req) =>
      _unary('Metadata', req, () => MetadataResponse());
  OpenProducerResponse openProducer(OpenProducerRequest req) =>
      _unary('OpenProducer', req, () => OpenProducerResponse());
  CloseProducerResponse closeProducer(CloseProducerRequest req) =>
      _unary('CloseProducer', req, () => CloseProducerResponse());
  EndTransactionResponse endTransaction(EndTransactionRequest req) =>
      _unary('EndTransaction', req, () => EndTransactionResponse());
  ProduceResponse produce(ProduceRequest req) =>
      _unary('Produce', req, () => ProduceResponse());
  Stream<ConsumeResponse> consume(ConsumeRequest req) =>
      _stream('Consume', req, () => ConsumeResponse());
  Stream<GroupSubscribeResponse> subscribe(GroupSubscribeRequest req) =>
      _stream('Subscribe', req, () => GroupSubscribeResponse());
  ListOffsetsResponse listOffsets(ListOffsetsRequest req) =>
      _unary('ListOffsets', req, () => ListOffsetsResponse());
  CommitOffsetResponse commitOffset(CommitOffsetRequest req) =>
      _unary('CommitOffset', req, () => CommitOffsetResponse());
  FetchOffsetResponse fetchOffset(FetchOffsetRequest req) =>
      _unary('FetchOffset', req, () => FetchOffsetResponse());
  CreateTopicsResponse createTopics(CreateTopicsRequest req) =>
      _unary('CreateTopics', req, () => CreateTopicsResponse());
  DeleteTopicsResponse deleteTopics(DeleteTopicsRequest req) =>
      _unary('DeleteTopics', req, () => DeleteTopicsResponse());
  DescribeConfigsResponse describeConfigs(DescribeConfigsRequest req) =>
      _unary('DescribeConfigs', req, () => DescribeConfigsResponse());
  AlterConfigsResponse alterConfigs(AlterConfigsRequest req) =>
      _unary('AlterConfigs', req, () => AlterConfigsResponse());
  CreatePartitionsResponse createPartitions(CreatePartitionsRequest req) =>
      _unary('CreatePartitions', req, () => CreatePartitionsResponse());
  DeleteRecordsResponse deleteRecords(DeleteRecordsRequest req) =>
      _unary('DeleteRecords', req, () => DeleteRecordsResponse());
  ListGroupsResponse listGroups(ListGroupsRequest req) =>
      _unary('ListGroups', req, () => ListGroupsResponse());
  DescribeGroupsResponse describeGroups(DescribeGroupsRequest req) =>
      _unary('DescribeGroups', req, () => DescribeGroupsResponse());
  DeleteGroupsResponse deleteGroups(DeleteGroupsRequest req) =>
      _unary('DeleteGroups', req, () => DeleteGroupsResponse());
  DeleteGroupOffsetsResponse deleteGroupOffsets(DeleteGroupOffsetsRequest req) =>
      _unary('DeleteGroupOffsets', req, () => DeleteGroupOffsetsResponse());
  DescribeAclsResponse describeAcls(DescribeAclsRequest req) =>
      _unary('DescribeAcls', req, () => DescribeAclsResponse());
  CreateAclsResponse createAcls(CreateAclsRequest req) =>
      _unary('CreateAcls', req, () => CreateAclsResponse());
  DeleteAclsResponse deleteAcls(DeleteAclsRequest req) =>
      _unary('DeleteAcls', req, () => DeleteAclsResponse());
  ListTransactionsResponse listTransactions(ListTransactionsRequest req) =>
      _unary('ListTransactions', req, () => ListTransactionsResponse());
  DescribeTransactionsResponse describeTransactions(DescribeTransactionsRequest req) =>
      _unary('DescribeTransactions', req, () => DescribeTransactionsResponse());
  DescribeShareGroupsResponse describeShareGroups(DescribeShareGroupsRequest req) =>
      _unary('DescribeShareGroups', req, () => DescribeShareGroupsResponse());
  OpenShareGroupResponse openShareGroup(OpenShareGroupRequest req) =>
      _unary('OpenShareGroup', req, () => OpenShareGroupResponse());
  SharePollResponse sharePoll(SharePollRequest req) =>
      _unary('SharePoll', req, () => SharePollResponse());
  ShareAckResponse shareAck(ShareAckRequest req) =>
      _unary('ShareAck', req, () => ShareAckResponse());
  CloseShareGroupResponse closeShareGroup(CloseShareGroupRequest req) =>
      _unary('CloseShareGroup', req, () => CloseShareGroupResponse());
}
GRPC_RUNTIME_EOF
)

(define (emit-dart-runtime-files)
  (list
   (cons "grpcdc/status.dart" dart-status-body)
   (cons "grpcdc/codec.dart" dart-codec-body)
   (cons "grpcdc/transport.dart" dart-transport-body)
   (cons "grpcdc/endpoint.dart"
         (string-replace dart-endpoint-body "@@FRAME_DISPATCH@@" (emit-dart-dispatch)))
   (cons "grpcdc/channel.dart" dart-channel-body)
   (cons "grpcdc/server.dart" dart-server-body)
   (cons "grpcdc/memory_transport.dart" dart-loopback-body)
   (cons "grpcdc/web_transport.dart" dart-web-body)
   (cons "grpcdc/sidecar_transport.dart" dart-sidecar-body)
   (cons "grpcdc/kafka_native.dart" dart-kafka-native-body)
   (cons "grpcdc/connectmux.dart" dart-connectmux-body)
   (cons "grpcdc/dynamic.dart" dart-dynamic-body)
   (cons "grpcdc/structdc.dart" dart-structdc-body)))

(define dart-connectmux-body
#<<GRPC_RUNTIME_EOF
import 'dart:async';
import 'dart:convert';
import 'dart:ffi';
import 'dart:io';
import 'dart:typed_data';

import 'endpoint.dart';
import 'server.dart';
import 'status.dart';
import 'transport.dart';
import 'wire.dart';

/// Connect mux client for Dart (dart:ffi, native only).
///
/// Generated shim over the dc-connect Rust core (C ABI
/// via crates/dc-connect-ffi): the same envelope/stream-
/// mux/status implementation the Rust gateway, the JS
/// connectmux runtime, and the other language shims
/// speak. Frames are wire-identical across languages --
/// parity is asserted in tests, not assumed.
///
/// Library location: GRPC_DC_CONNECT_LIB, else the
/// platform loader path.

typedef _MuxNewC = Pointer<Void> Function(Uint8);
typedef _MuxNewD = Pointer<Void> Function(int);
typedef _MuxFreeC = Void Function(Pointer<Void>);
typedef _MuxFreeD = void Function(Pointer<Void>);
typedef _OpenC = Int64 Function(Pointer<Void>, Pointer<Uint8>,
    Pointer<Uint32>, Pointer<Uint8>, IntPtr);
typedef _OpenD = int Function(Pointer<Void>, Pointer<Uint8>,
    Pointer<Uint32>, Pointer<Uint8>, int);
typedef _DataC = Int64 Function(
    Pointer<Void>, Uint32, Pointer<Uint8>, IntPtr, Pointer<Uint8>, IntPtr);
typedef _DataD = int Function(
    Pointer<Void>, int, Pointer<Uint8>, int, Pointer<Uint8>, int);
typedef _HalfCloseC = Int64 Function(
    Pointer<Void>, Uint32, Pointer<Uint8>, IntPtr);
typedef _HalfCloseD = int Function(
    Pointer<Void>, int, Pointer<Uint8>, int);
typedef _EndC = Int64 Function(Pointer<Void>, Uint32, Pointer<Uint8>,
    Pointer<Uint8>, IntPtr);
typedef _EndD = int Function(
    Pointer<Void>, int, Pointer<Uint8>, Pointer<Uint8>, int);
typedef _ResetC = Int64 Function(Pointer<Void>, Uint32, Uint8,
    Pointer<Uint8>, Pointer<Uint8>, IntPtr);
typedef _ResetD = int Function(
    Pointer<Void>, int, int, Pointer<Uint8>, Pointer<Uint8>, int);
typedef _OnCloseC = Int64 Function(Pointer<Void>, Pointer<Uint32>, IntPtr);
typedef _OnCloseD = int Function(Pointer<Void>, Pointer<Uint32>, int);
typedef _OnMessageC = Int64 Function(Pointer<Void>, Pointer<Uint8>, IntPtr,
    Pointer<Uint32>, Pointer<Uint8>, Pointer<Uint8>, IntPtr);
typedef _OnMessageD = int Function(Pointer<Void>, Pointer<Uint8>, int,
    Pointer<Uint32>, Pointer<Uint8>, Pointer<Uint8>, int);
typedef _CodeStringC = Pointer<Uint8> Function(Uint8);
typedef _CodeStringD = Pointer<Uint8> Function(int);
typedef _CodeFromStringC = Int32 Function(Pointer<Uint8>);
typedef _CodeFromStringD = int Function(Pointer<Uint8>);
typedef _CodeHttpC = Uint16 Function(Uint8);
typedef _CodeHttpD = int Function(int);
typedef _CallocC = Pointer<Void> Function(IntPtr, IntPtr);
typedef _CallocD = Pointer<Void> Function(int, int);
typedef _LibcFreeC = Void Function(Pointer<Void>);
typedef _LibcFreeD = void Function(Pointer<Void>);

final _calloc = DynamicLibrary.process()
    .lookupFunction<_CallocC, _CallocD>('calloc');
final _libcFree =
    DynamicLibrary.process().lookupFunction<_LibcFreeC, _LibcFreeD>('free');

Pointer<Uint8> _allocBytes(int n) => _calloc(1, n).cast<Uint8>();

Pointer<Uint8> _utf8(String s) {
  final bytes = utf8.encode(s);
  final p = _allocBytes(bytes.length + 1);
  p.asTypedList(bytes.length).setAll(0, bytes);
  return p;
}

String _cString(Pointer<Uint8> p) {
  var len = 0;
  while (p[len] != 0) {
    len++;
  }
  return utf8.decode(p.asTypedList(len));
}

class ConnectMuxException implements Exception {
  final String message;
  ConnectMuxException(this.message);
  @override
  String toString() => 'ConnectMuxException: $message';
}

class ConnectMuxEvent {
  final String kind;
  final int stream;
  final Uint8List payload;
  ConnectMuxEvent(this.kind, this.stream, this.payload);
}

class _Lib {
  final DynamicLibrary d;
  _Lib(this.d);
  late final muxNew = d.lookupFunction<_MuxNewC, _MuxNewD>('dc_connect_mux_new');
  late final muxFree = d.lookupFunction<_MuxFreeC, _MuxFreeD>('dc_connect_mux_free');
  late final muxOpen = d.lookupFunction<_OpenC, _OpenD>('dc_connect_mux_open_stream');
  late final muxData = d.lookupFunction<_DataC, _DataD>('dc_connect_mux_data');
  late final muxHalfClose =
      d.lookupFunction<_HalfCloseC, _HalfCloseD>('dc_connect_mux_half_close');
  late final muxEnd = d.lookupFunction<_EndC, _EndD>('dc_connect_mux_end');
  late final muxReset = d.lookupFunction<_ResetC, _ResetD>('dc_connect_mux_reset');
  late final muxOnClose =
      d.lookupFunction<_OnCloseC, _OnCloseD>('dc_connect_mux_on_close');
  late final muxOnMessage =
      d.lookupFunction<_OnMessageC, _OnMessageD>('dc_connect_mux_on_message');
  late final codeStr = d.lookupFunction<_CodeStringC, _CodeStringD>('dc_connect_code_string');
  late final codeFromStr =
      d.lookupFunction<_CodeFromStringC, _CodeFromStringD>('dc_connect_code_from_string');
  late final codeHttp = d.lookupFunction<_CodeHttpC, _CodeHttpD>('dc_connect_code_http_status');
}

_Lib _loadLib() {
  final path = Platform.environment['GRPC_DC_CONNECT_LIB'];
  final names = path != null
      ? [path]
      : [
          'libdc_connect.so',
          'libdc_connect.dylib',
          'dc_connect.dll',
        ];
  Object? last;
  for (final name in names) {
    try {
      return _Lib(DynamicLibrary.open(name));
    } catch (e) {
      last = e;
    }
  }
  throw ConnectMuxException('libdc_connect not found (set GRPC_DC_CONNECT_LIB): $last');
}

Uint8List _writeCall(String what, int Function(Pointer<Uint8>, int) fn) {
  var size = 64 * 1024;
  for (var i = 0; i < 2; i++) {
    final buf = _allocBytes(size);
    try {
      final rc = fn(buf, size);
      if (rc == -2) {
        size = 16 * 1024 * 1024;
        continue;
      }
      if (rc < 0) {
        throw ConnectMuxException('dc_connect $what failed: $rc');
      }
      return Uint8List.fromList(buf.asTypedList(rc));
    } finally {
      _libcFree(buf.cast<Void>());
    }
  }
  throw ConnectMuxException('dc_connect $what: frame too large');
}

/// A dc-connect stream multiplexer handle.
class ConnectMux {
  final _Lib _lib;
  Pointer<Void> _handle;

  ConnectMux({bool clientSide = true}) : _lib = _loadLib(), _handle = nullptr {
    _handle = _lib.muxNew(clientSide ? 1 : 0);
    if (_handle == nullptr) {
      throw ConnectMuxException('dc_connect_mux_new failed');
    }
  }

  void close() {
    if (_handle != nullptr) {
      _lib.muxFree(_handle);
      _handle = nullptr;
    }
  }

  /// Returns [streamId, headersFrame].
  (int, Uint8List) openStream(String path,
      {String kind = 'streaming', Map<String, List<String>>? metadata}) {
    final doc = <String, Object?>{'path': path, 'kind': kind};
    if (metadata != null) doc['metadata'] = metadata;
    final raw = _utf8(jsonEncode(doc));
    final streamPtr = _allocBytes(4).cast<Uint32>();
    try {
      final frame = _writeCall(
          'open_stream',
          (buf, cap) =>
              _lib.muxOpen(_handle, raw, streamPtr, buf, cap));
      return (streamPtr.value, frame);
    } finally {
      _libcFree(raw.cast<Void>());
      _libcFree(streamPtr.cast<Void>());
    }
  }

  Uint8List data(int stream, List<int> payload) {
    final inPtr = _allocBytes(payload.isEmpty ? 1 : payload.length);
    try {
      inPtr.asTypedList(payload.length).setAll(0, payload);
      return _writeCall(
          'data',
          (buf, cap) =>
              _lib.muxData(_handle, stream, inPtr, payload.length, buf, cap));
    } finally {
      _libcFree(inPtr.cast<Void>());
    }
  }

  Uint8List halfClose(int stream) {
    return _writeCall(
        'half_close', (buf, cap) => _lib.muxHalfClose(_handle, stream, buf, cap));
  }

  Uint8List end(int stream, [String endJson = '{}']) {
    final raw = _utf8(endJson);
    try {
      return _writeCall(
          'end', (buf, cap) => _lib.muxEnd(_handle, stream, raw, buf, cap));
    } finally {
      _libcFree(raw.cast<Void>());
    }
  }

  Uint8List reset(int stream, int code, String message) {
    final raw = _utf8(message);
    try {
      return _writeCall(
          'reset',
          (buf, cap) =>
              _lib.muxReset(_handle, stream, code, raw, buf, cap));
    } finally {
      _libcFree(raw.cast<Void>());
    }
  }

  List<int> onClose() {
    final idsPtr = _allocBytes(4 * 1024).cast<Uint32>();
    try {
      final n = _lib.muxOnClose(_handle, idsPtr, 1024);
      if (n < 0) {
        throw ConnectMuxException('dc_connect on_close failed: $n');
      }
      return idsPtr.asTypedList(n).toList();
    } finally {
      _libcFree(idsPtr.cast<Void>());
    }
  }

  ConnectMuxEvent onMessage(List<int> frame) {
    final inPtr = _allocBytes(frame.isEmpty ? 1 : frame.length);
    final streamPtr = _allocBytes(4).cast<Uint32>();
    final kindPtr = _allocBytes(1);
    try {
      inPtr.asTypedList(frame.length).setAll(0, frame);
      final payload = _writeCall(
          'on_message',
          (buf, cap) => _lib.muxOnMessage(
              _handle, inPtr, frame.length, streamPtr, kindPtr, buf, cap));
      const kinds = {
        1: 'headers',
        2: 'data',
        3: 'end',
        4: 'reset',
        5: 'unknown',
      };
      return ConnectMuxEvent(
          kinds[kindPtr.value] ?? 'unknown', streamPtr.value, payload);
    } finally {
      _libcFree(inPtr.cast<Void>());
      _libcFree(streamPtr.cast<Void>());
      _libcFree(kindPtr.cast<Void>());
    }
  }

  static String codeString(int code) => _cString(_loadLib().codeStr(code));

  static int codeFromString(String s) {
    final raw = _utf8(s);
    try {
      return _loadLib().codeFromStr(raw);
    } finally {
      _libcFree(raw.cast<Void>());
    }
  }

  static int codeHttpStatus(int code) => _loadLib().codeHttp(code);
}

/// Serve a Server's registered methods over Connect mux
/// framing on a Transport (whole mux frames). This is the
/// generated Connect server: the same handler table also
/// serves gRPC-DC when the server is attached to an
/// endpoint (dual registration). Completes when the
/// transport closes.
Future<void> serveConnectMux(Server server, Transport transport) async {
  final mux = ConnectMux(clientSide: false);
  final inputs = <int, StreamInput>{};
  try {
    await for (final frame in transport.onMessage) {
      final ev = mux.onMessage(frame);
      switch (ev.kind) {
        case 'headers':
          Map<String, dynamic> doc = {};
          try {
            doc = jsonDecode(utf8.decode(ev.payload)) as Map<String, dynamic>;
          } catch (_) {
            doc = {};
          }
          final metadata = <String, String>{};
          doc.forEach((key, values) {
            if (key == ':path') return;
            if (values is List && values.isNotEmpty) {
              metadata[key] = '${values.first}';
            } else if (values is String) {
              metadata[key] = values;
            }
          });
          final headers = (path: doc[':path'] as String?, metadata: metadata);
          final input = StreamInput();
          inputs[ev.stream] = input;
          // Fire and forget: dispatch runs concurrently
          // with later streams (single isolate, async).
          unawaited(Future(() async {
            final status = await server.dispatchCall(
              CallContext(headers.metadata),
              headers,
              input,
              (payload) => transport.send(mux.data(ev.stream, payload)),
            );
            final String endJson;
            if (status == null || status.code == 0) {
              endJson = '{}';
            } else {
              endJson = jsonEncode({
                'error': {
                  'code': ConnectMux.codeString(status.code),
                  'message': status.message,
                },
              });
            }
            try {
              transport.send(mux.end(ev.stream, endJson));
            } catch (_) {
              // Transport closed mid-call.
            }
          }));
          break;
        case 'data':
          inputs[ev.stream]?.put(StreamEvent(EventKind.data, payload: ev.payload));
          break;
        case 'end':
          inputs[ev.stream]?.put(StreamEvent(EventKind.halfClose));
          break;
        case 'reset':
          var code = Wire.codeCancelled;
          var message = 'stream reset';
          try {
            final doc = jsonDecode(utf8.decode(ev.payload)) as Map<String, dynamic>;
            final parsed = ConnectMux.codeFromString('${doc['code'] ?? 'canceled'}');
            if (parsed >= 0) code = parsed;
            message = '${doc['message'] ?? message}';
          } catch (_) {}
          inputs[ev.stream]?.put(StreamEvent(EventKind.rst,
              status: StatusException(code, message)));
          break;
      }
    }
  } finally {
    mux.close();
  }
}
GRPC_RUNTIME_EOF
)

(define dart-structdc-body
#<<GRPC_RUNTIME_EOF
import 'dart:convert';
import 'dart:typed_data';

import 'dynamic.dart';
import 'status.dart';
import 'wire.dart';

// Descriptor-driven struct codec (layout v1, DCS1): the packed
// struct format from SPEC.md, implemented over the dynamic
// model (dynamic.dart) so Wasm builds transcode protobuf <->
// struct without the native FFI bridge. Byte-identical to the
// shared Rust implementation (conformance/struct).

StatusException _fail(String msg) =>
    StatusException(Wire.codeInvalidArgument, msg);

int _fingerprint(String fullName) {
  var h = 2166136261;
  for (final b in utf8.encode(fullName)) {
    h = ((h ^ b) * 16777619) & 0xffffffff;
  }
  return h;
}

bool _isFixed32(FieldModel f) =>
    f.type == typeFloat || f.type == typeFixed32 || f.type == typeSfixed32;

int _slotSize(FieldModel f) => _isFixed32(f) ? 4 : 8;

int _s32(int v) {
  v &= 0xffffffff;
  return v >= 0x80000000 ? v - 0x100000000 : v;
}

int _asI64(Object? v) {
  if (v is bool) return v ? 1 : 0;
  if (v is num) return v.toInt();
  return 0;
}

Uint8List _bytesOf(FieldModel f, Object? v) {
  if (v is String) return Uint8List.fromList(utf8.encode(v));
  if (v is Uint8List) return v;
  if (v is List<int>) return Uint8List.fromList(v);
  throw _fail('value does not match field ${f.name} type ${f.type}');
}

bool _nonzero(FieldModel f, Object? v) {
  switch (f.type) {
    case typeString:
    case typeBytes:
      return v is List && v.isNotEmpty || (v is String && v.isNotEmpty);
    case typeMessage:
      return v is GenericMessage;
    case typeBool:
      return v == true || _asI64(v) != 0;
    case typeFloat:
    case typeDouble:
      return (v is num ? v.toDouble() : 0.0) != 0.0;
    default:
      return _asI64(v) != 0;
  }
}

List<FieldModel> _sortedFields(MessageModel model) {
  final nums = model.fields.keys.toList()..sort();
  return [for (final n in nums) model.fields[n]!];
}

MessageModel? _mapModel(FieldModel f, FileModel fm) {
  if (f.type != typeMessage || !f.repeated) return null;
  final m = fm.messages[f.typeName];
  return (m != null && m.mapEntry) ? m : null;
}

bool _isMap(FieldModel f, FileModel fm) => _mapModel(f, fm) != null;

Object? _defaultValue(FieldModel f) {
  switch (f.type) {
    case typeString:
      return '';
    case typeBytes:
      return Uint8List(0);
    case typeBool:
      return false;
    case typeFloat:
    case typeDouble:
      return 0.0;
    case typeMessage:
      return GenericMessage();
    default:
      return 0;
  }
}

int _keyCmp(FieldModel kf, Object? a, Object? b) {
  if (kf.type == typeString) return (a as String).compareTo(b as String);
  if (kf.type == typeBool ||
      kf.type == typeUint32 ||
      kf.type == typeUint64 ||
      kf.type == typeFixed32 ||
      kf.type == typeFixed64) {
    // Unsigned compare on the 64-bit pattern (Dart ints are signed).
    final av = _asI64(a) ^ (-9223372036854775808);
    final bv = _asI64(b) ^ (-9223372036854775808);
    return av.compareTo(bv);
  }
  return _asI64(a).compareTo(_asI64(b));
}

List<List<Object?>> _mapEntries(
    FieldModel f, List<Object?> values, MessageModel entryModel) {
  final kf = entryModel.fields[1]!;
  final vf = entryModel.fields[2]!;
  final entries = <List<Object?>>[];
  for (final e in values) {
    final entry = e as GenericMessage;
    final key = entry.get(1);
    if (key == null) throw _fail('map field ${f.name} entry missing key');
    entries.add([key, entry.get(2) ?? _defaultValue(vf)]);
  }
  entries.sort((x, y) => _keyCmp(kf, x[0], y[0]));
  return entries;
}

int _valueSize(FieldModel f, Object? v, FileModel fm) {
  switch (f.type) {
    case typeString:
    case typeBytes:
      return _bytesOf(f, v).length;
    case typeMessage:
      return encodeStruct(fm.message(f.typeName), v as GenericMessage, fm)
          .length;
    default:
      return _isFixed32(f) ? 4 : 8;
  }
}

bool _fieldPresent(FieldModel f, GenericMessage msg, FileModel fm) {
  final values = msg.values[f.number] ?? const [];
  if (_isMap(f, fm) || f.repeated) return values.isNotEmpty;
  return values.isNotEmpty && _nonzero(f, values[0]);
}

int _structSize(MessageModel model, GenericMessage msg, FileModel fm) {
  final fields = _sortedFields(model);
  final words = fields.length == 0 ? 1 : (fields.length + 31) ~/ 32;
  var size = 12 + 4 * (words < 1 ? 1 : words);
  for (final f in fields) {
    size += _slotSize(f);
  }
  for (final f in fields) {
    final values = msg.values[f.number] ?? const [];
    if (_isMap(f, fm)) {
      final em = _mapModel(f, fm)!;
      final kf = em.fields[1]!;
      final vf = em.fields[2]!;
      for (final kv in _mapEntries(f, values.cast<Object?>(), em)) {
        size += 8 + _valueSize(kf, kv[0], fm) + _valueSize(vf, kv[1], fm);
      }
    } else if (f.repeated) {
      if (values.isEmpty) continue;
      if (f.type == typeString || f.type == typeBytes || f.type == typeMessage) {
        size += 8 * values.length;
      }
      for (final v in values) {
        size += _valueSize(f, v, fm);
      }
    } else if ((f.type == typeString ||
            f.type == typeBytes ||
            f.type == typeMessage) &&
        _fieldPresent(f, msg, fm)) {
      size += _valueSize(f, values[0], fm);
    }
  }
  for (final c in msg.unknown) {
    size += c.length;
  }
  return size;
}

void _putU32(Uint8List buf, int off, int v) {
  ByteData.sublistView(buf).setUint32(off, v & 0xffffffff, Endian.little);
}

void _putU64(Uint8List buf, int off, int v) {
  ByteData.sublistView(buf).setInt64(off, v, Endian.little);
}

int _getU32(Uint8List data, int off) {
  if (off + 4 > data.length) throw _fail('struct codec: out of bounds');
  return ByteData.sublistView(data).getUint32(off, Endian.little);
}

int _getU64(Uint8List data, int off) {
  if (off + 8 > data.length) throw _fail('struct codec: out of bounds');
  return ByteData.sublistView(data).getInt64(off, Endian.little);
}

void _writeScalar(Uint8List buf, int off, FieldModel f, Object? v) {
  final bd = ByteData.sublistView(buf);
  switch (f.type) {
    case typeFloat:
      bd.setFloat32(off, (v as num).toDouble(), Endian.little);
      break;
    case typeFixed32:
      _putU32(buf, off, _asI64(v));
      break;
    case typeSfixed32:
      _putU32(buf, off, _s32(_asI64(v)));
      break;
    case typeDouble:
      bd.setFloat64(off, (v as num).toDouble(), Endian.little);
      break;
    case typeFixed64:
    case typeSfixed64:
      _putU64(buf, off, _asI64(v));
      break;
    case typeBool:
      buf[off] = _asI64(v) != 0 ? 1 : 0;
      break;
    default:
      _putU64(buf, off, _asI64(v));
  }
}

void _writeValue(
    Uint8List buf, int off, FieldModel f, Object? v, FileModel fm) {
  switch (f.type) {
    case typeString:
    case typeBytes:
      final b = _bytesOf(f, v);
      buf.setRange(off, off + b.length, b);
      break;
    case typeMessage:
      final enc = encodeStruct(fm.message(f.typeName), v as GenericMessage, fm);
      buf.setRange(off, off + enc.length, enc);
      break;
    default:
      _writeScalar(buf, off, f, v);
  }
}

/// Encode [msg] (a dynamic-model message) in DCS1 struct layout.
Uint8List encodeStruct(MessageModel model, GenericMessage msg, FileModel fm) {
  final fields = _sortedFields(model);
  var words = (fields.length + 31) ~/ 32;
  if (words < 1) words = 1;
  final header = 12 + 4 * words;
  final offsets = <int>[];
  var cursor = header;
  for (final f in fields) {
    offsets.add(cursor);
    cursor += _slotSize(f);
  }
  final fixedEnd = cursor;
  final buf = Uint8List(_structSize(model, msg, fm));
  buf.setRange(0, 4, utf8.encode('DCS1'));
  _putU32(buf, 4, buf.length);
  _putU32(buf, 8, _fingerprint(model.fullName));
  for (var i = 0; i < fields.length; i++) {
    if (_fieldPresent(fields[i], msg, fm)) {
      final at = 12 + 4 * (i ~/ 32);
      _putU32(buf, at, _getU32(buf, at) | (1 << (i % 32)));
    }
  }
  var vp = fixedEnd;
  for (var i = 0; i < fields.length; i++) {
    final f = fields[i];
    final off = offsets[i];
    final values = msg.values[f.number] ?? const <Object?>[];
    if (_isMap(f, fm)) {
      if (values.isEmpty) continue;
      final em = _mapModel(f, fm)!;
      final kf = em.fields[1]!;
      final vf = em.fields[2]!;
      _putU32(buf, off, vp);
      _putU32(buf, off + 4, values.length);
      for (final kv in _mapEntries(f, values, em)) {
        final klen = _valueSize(kf, kv[0], fm);
        final vlen = _valueSize(vf, kv[1], fm);
        _putU32(buf, vp, klen);
        _putU32(buf, vp + 4, vlen);
        vp += 8;
        _writeValue(buf, vp, kf, kv[0], fm);
        vp += klen;
        _writeValue(buf, vp, vf, kv[1], fm);
        vp += vlen;
      }
    } else if (f.repeated) {
      if (values.isEmpty) continue;
      _putU32(buf, off, vp);
      _putU32(buf, off + 4, values.length);
      if (f.type == typeString || f.type == typeBytes || f.type == typeMessage) {
        var doff = vp + 8 * values.length;
        for (final v in values) {
          _putU32(buf, vp, doff);
          _putU32(buf, vp + 4, _valueSize(f, v, fm));
          doff += _valueSize(f, v, fm);
          vp += 8;
        }
        for (final v in values) {
          _writeValue(buf, vp, f, v, fm);
          vp += _valueSize(f, v, fm);
        }
      } else {
        for (final v in values) {
          _writeScalar(buf, vp, f, v);
          vp += _slotSize(f);
        }
      }
    } else if (f.type == typeString ||
        f.type == typeBytes ||
        f.type == typeMessage) {
      if (!_fieldPresent(f, msg, fm)) continue;
      _putU32(buf, off, vp);
      _putU32(buf, off + 4, _valueSize(f, values[0], fm));
      _writeValue(buf, vp, f, values[0], fm);
      vp += _valueSize(f, values[0], fm);
    } else if (_fieldPresent(f, msg, fm)) {
      _writeScalar(buf, off, f, values[0]);
    }
  }
  for (final chunk in msg.unknown) {
    buf.setRange(vp, vp + chunk.length, chunk);
    vp += chunk.length;
  }
  return buf;
}

Object? _readScalar(Uint8List data, int off, FieldModel f) {
  final bd = ByteData.sublistView(data);
  switch (f.type) {
    case typeFloat:
      return bd.getFloat32(off, Endian.little).toDouble();
    case typeFixed32:
      return _getU32(data, off);
    case typeSfixed32:
      return _s32(_getU32(data, off));
    case typeDouble:
      return bd.getFloat64(off, Endian.little);
    case typeFixed64:
    case typeSfixed64:
      return _getU64(data, off);
    case typeBool:
      return data[off] != 0;
    case typeEnum:
    case typeInt32:
    case typeSint32:
      return _s32(_getU64(data, off));
    case typeInt64:
    case typeSint64:
      return _getU64(data, off);
    case typeUint32:
      return _getU64(data, off) & 0xffffffff;
    default:
      return _getU64(data, off);
  }
}

Object? _readValue(
    Uint8List data, int off, int len, FieldModel f, FileModel fm) {
  if (off + len > data.length) throw _fail('struct codec: out of bounds');
  final raw = Uint8List.sublistView(data, off, off + len);
  switch (f.type) {
    case typeString:
      return utf8.decode(raw);
    case typeBytes:
      return Uint8List.fromList(raw);
    case typeMessage:
      if (len == 0) return GenericMessage();
      return decodeStruct(
          fm.message(f.typeName), Uint8List.fromList(raw), fm);
    default:
      return _readScalar(data, off, f);
  }
}

/// Decode DCS1 struct bytes into a dynamic-model message.
GenericMessage decodeStruct(MessageModel model, Uint8List data, FileModel fm) {
  final fields = _sortedFields(model);
  var words = (fields.length + 31) ~/ 32;
  if (words < 1) words = 1;
  final header = 12 + 4 * words;
  if (data.length < header || utf8.decode(data.sublist(0, 4)) != 'DCS1') {
    throw _fail('struct codec: bad header');
  }
  if (_getU32(data, 8) != _fingerprint(model.fullName)) {
    throw _fail('struct codec: schema fingerprint mismatch');
  }
  if (_getU32(data, 4) != data.length) {
    throw _fail('struct codec: length mismatch');
  }
  final offsets = <int>[];
  var cursor = header;
  for (final f in fields) {
    offsets.add(cursor);
    cursor += _slotSize(f);
  }
  final msg = GenericMessage(model);
  var vend = cursor;
  for (var i = 0; i < fields.length; i++) {
    if ((_getU32(data, 12 + 4 * (i ~/ 32)) & (1 << (i % 32))) == 0) continue;
    final f = fields[i];
    final off = offsets[i];
    if (_isMap(f, fm)) {
      final em = _mapModel(f, fm)!;
      final kf = em.fields[1]!;
      final vf = em.fields[2]!;
      final base = _getU32(data, off);
      final n = _getU32(data, off + 4);
      var p = base;
      for (var j = 0; j < n; j++) {
        final kl = _getU32(data, p);
        final vl = _getU32(data, p + 4);
        p += 8;
        final key = _readValue(data, p, kl, kf, fm);
        final val = _readValue(data, p + kl, vl, vf, fm);
        final entry = GenericMessage(em);
        entry.set(1, key);
        entry.set(2, val);
        msg.add(f.number, entry);
        p += kl + vl;
      }
      if (p > vend) vend = p;
    } else if (f.repeated) {
      final base = _getU32(data, off);
      final n = _getU32(data, off + 4);
      if (f.type == typeString || f.type == typeBytes || f.type == typeMessage) {
        for (var j = 0; j < n; j++) {
          final eo = _getU32(data, base + 8 * j);
          final el = _getU32(data, base + 8 * j + 4);
          if (el > 0 || f.type != typeMessage) {
            msg.add(f.number, _readValue(data, eo, el, f, fm));
          }
          if (eo + el > vend) vend = eo + el;
        }
      } else {
        for (var j = 0; j < n; j++) {
          msg.add(f.number, _readScalar(data, base + j * _slotSize(f), f));
        }
        if (base + n * _slotSize(f) > vend) vend = base + n * _slotSize(f);
      }
    } else if (f.type == typeString ||
        f.type == typeBytes ||
        f.type == typeMessage) {
      final base = _getU32(data, off);
      final len = _getU32(data, off + 4);
      msg.add(f.number, _readValue(data, base, len, f, fm));
      if (base + len > vend) vend = base + len;
    } else {
      msg.add(f.number, _readScalar(data, off, f));
    }
  }
  if (vend < data.length) {
    msg.unknown.add(Uint8List.fromList(data.sublist(vend)));
  }
  return msg;
}

int _zigzagDecode(int v) => (v >> 1) ^ -(v & 1);

Object? _decodeValueS(FieldModel f, int wire, Object? raw, FileModel fm) {
  if (wire == 0) {
    final v = raw as int;
    switch (f.type) {
      case typeBool:
        return v != 0;
      case typeSint32:
      case typeSint64:
        return _zigzagDecode(v);
      case typeInt32:
      case typeEnum:
        return _s32(v);
      case typeInt64:
        return v;
      case typeUint32:
        return v & 0xffffffff;
      default:
        return v;
    }
  }
  if (wire == 1) {
    final b = raw as Uint8List;
    final bd = ByteData.sublistView(b);
    if (f.type == typeDouble) return bd.getFloat64(0, Endian.little);
    return bd.getInt64(0, Endian.little);
  }
  if (wire == 5) {
    final b = raw as Uint8List;
    final bd = ByteData.sublistView(b);
    if (f.type == typeFloat) return bd.getFloat32(0, Endian.little).toDouble();
    if (f.type == typeSfixed32) return bd.getInt32(0, Endian.little);
    return bd.getUint32(0, Endian.little);
  }
  final b = raw as Uint8List;
  switch (f.type) {
    case typeString:
      return utf8.decode(b);
    case typeMessage:
      return decodeGenericS(fm.message(f.typeName), b, fm);
    default:
      return b;
  }
}

class _SReader {
  final Uint8List buf;
  var pos = 0;
  _SReader(this.buf);
  int varint() {
    var result = 0;
    var shift = 0;
    while (true) {
      if (pos >= buf.length) throw _fail('truncated varint');
      final b = buf[pos++];
      result |= (b & 0x7f) << shift;
      if (b & 0x80 == 0) return result;
      shift += 7;
      if (shift >= 70) throw _fail('varint too long');
    }
  }

  Uint8List take(int n) {
    if (pos + n > buf.length) throw _fail('truncated field');
    final out = Uint8List.fromList(buf.sublist(pos, pos + n));
    pos += n;
    return out;
  }
}

List<Object?> _decodePacked(FieldModel f, Uint8List data, FileModel fm) {
  final out = <Object?>[];
  if (f.type == typeDouble || f.type == typeFixed64 || f.type == typeSfixed64) {
    for (var i = 0; i + 8 <= data.length; i += 8) {
      out.add(_decodeValueS(
          f, 1, Uint8List.fromList(data.sublist(i, i + 8)), fm));
    }
  } else if (f.type == typeFloat ||
      f.type == typeFixed32 ||
      f.type == typeSfixed32) {
    for (var i = 0; i + 4 <= data.length; i += 4) {
      out.add(_decodeValueS(
          f, 5, Uint8List.fromList(data.sublist(i, i + 4)), fm));
    }
  } else {
    final r = _SReader(data);
    while (r.pos < data.length) {
      out.add(_decodeValueS(f, 0, r.varint(), fm));
    }
  }
  return out;
}

/// Protobuf decode into the dynamic model, with packed-repeated
/// handling (the struct engine's side of the transcode).
GenericMessage decodeGenericS(MessageModel model, Uint8List data, FileModel fm) {
  final msg = GenericMessage(model);
  final r = _SReader(data);
  while (r.pos < data.length) {
    final start = r.pos;
    final tag = r.varint();
    final number = tag >> 3;
    final wire = tag & 7;
    Object? raw;
    if (wire == 0) {
      raw = r.varint();
    } else if (wire == 2) {
      raw = r.take(r.varint());
    } else if (wire == 1) {
      raw = r.take(8);
    } else if (wire == 5) {
      raw = r.take(4);
    } else {
      throw _fail('unsupported wire type $wire');
    }
    final chunk = Uint8List.fromList(data.sublist(start, r.pos));
    final f = model.fields[number];
    if (f == null) {
      msg.unknown.add(chunk);
      continue;
    }
    if (f.repeated &&
        wire == 2 &&
        f.type != typeString &&
        f.type != typeBytes &&
        f.type != typeMessage &&
        f.type != typeGroup) {
      for (final v in _decodePacked(f, raw as Uint8List, fm)) {
        msg.add(number, v);
      }
      continue;
    }
    msg.add(number, _decodeValueS(f, wire, raw, fm));
  }
  return msg;
}

final _descriptorCache = <String, FileModel>{};

/// Transcode protobuf <-> struct bytes for [typeName] under the
/// FileDescriptorSet bytes [descriptor].
Uint8List transcodeStruct(
    List<int> descriptor, String typeName, Uint8List data, bool encode) {
  final key = descriptor.join(',');
  var fm = _descriptorCache[key];
  if (fm == null) {
    fm = parseDescriptorSet(descriptor);
    _descriptorCache[key] = fm;
  }
  final model = fm.messages[typeName] ?? fm.messages['.$typeName'];
  if (model == null) throw _fail('unknown message type $typeName');
  if (encode) {
    return encodeStruct(model, decodeGenericS(model, data, fm), fm);
  }
  return encodeGeneric(model, decodeStruct(model, data, fm), fm);
}
GRPC_RUNTIME_EOF
)
