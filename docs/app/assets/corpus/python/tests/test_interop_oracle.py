"""Canonical TestService cases against grpc-java and grpc-go over HTTP/2
and stock grpc-dart through the DataChannel bridge. A separate fixture
uses grpc-dart's gzip registry and a local per-query ORCA handler.
The compression checks inspect the actual message bytes on all three
direct HTTP/2 legs. Set GRPC_DC_REQUIRE_ORACLE=1 to require every peer.
"""

import gzip
import os
import socket
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))
sys.path.insert(0, os.path.dirname(__file__))

import grpcdc
import interop_service
import orca_grpc_dc
import test_grpc_dc
from stdio import StdioTransport
from grpcdc.http2 import H2_DATA, Http2Transport
from orca_pb import OrcaLoadReportRequest
from messages_pb import (
    BoolValue,
    EchoStatus,
    Payload,
    ResponseParameters,
    SimpleRequest,
    SimpleResponse,
    StreamingInputCallRequest,
    StreamingInputCallResponse,
    StreamingOutputCallRequest,
    StreamingOutputCallResponse,
    TestOrcaReport,
)
from orca_load_report_pb import OrcaLoadReport
from test_pb import Empty


ROOT = os.path.join(os.path.dirname(__file__), "..", "..")

INITIAL_METADATA_VALUE = "test_initial_metadata_value"


def kill_and_wait(proc):
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.wait(timeout=10)
    except Exception:
        pass
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if stream is not None:
                stream.close()
        except Exception:
            pass


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def zeros(n):
    return b"\x00" * n


def wait_for_port(port, proc, timeout=30.0):
    import time

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return False
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return True
        except OSError:
            time.sleep(0.1)
    return False


def missing_oracle(reason):
    if os.environ.get("GRPC_DC_REQUIRE_ORACLE"):
        raise AssertionError(f"oracle required but unavailable: {reason}")
    raise unittest.SkipTest(reason)


class WireProbe(Http2Transport):
    """Capture one direction of one test RPC below gRPC message decoding.

    A gzip header alone does not prove that any message used compression.
    Observe HTTP/2 DATA, reassemble across frames and verify every envelope.
    """

    capture = None

    def record(self, direction):
        self.capture = (direction, {})

    def _observe(self, direction, ftype, flags, stream_id, payload):
        recording = self.capture
        if not recording or recording[0] != direction or ftype != H2_DATA or not payload:
            return
        if flags & 0x8:  # HTTP/2 PADDED
            payload = payload[1:len(payload) - payload[0]]
        recording[1].setdefault(stream_id, bytearray()).extend(payload)

    def _send_frame(self, ftype, stream_id, flags, payload):
        self._observe("request", ftype, flags, stream_id, payload)
        super()._send_frame(ftype, stream_id, flags, payload)

    def _on_frame(self, ftype, flags, stream_id, payload):
        self._observe("response", ftype, flags, stream_id, payload)
        super()._on_frame(ftype, flags, stream_id, payload)

    def check_messages(self, test, count, compressed=True):
        direction, streams = self.capture
        self.capture = None
        test.assertEqual(len(streams), 1, direction)
        data = next(iter(streams.values()))
        cursor = 0
        for i in range(count):
            test.assertGreaterEqual(len(data) - cursor, 5)
            test.assertEqual(data[cursor], int(compressed), f"{direction} message {i} flag")
            size = int.from_bytes(data[cursor + 1:cursor + 5], "big")
            cursor += 5
            test.assertLessEqual(cursor + size, len(data))
            message = data[cursor:cursor + size]
            test.assertTrue(gzip.decompress(message) if compressed else message)
            cursor += size
        test.assertEqual(cursor, len(data), f"extra {direction} bytes")


class OracleFixture:
    SERVER_KIND = "java"
    # grpc-go mirrors the request encoding, independent of the proto flag.
    RESPONSE_METADATA = None

    @classmethod
    def setUpClass(cls):
        cls.port = free_port()
        if cls.SERVER_KIND in ("java", "java-supplemental"):
            target = os.path.join(ROOT, "oracle", "java", "target")
            cp_file = os.path.join(target, "cp.txt")
            if not os.path.exists(cp_file):
                missing_oracle("java oracle not built (cd oracle/java && mvn package)")
            with open(cp_file) as f:
                cp = os.path.join(target, "classes") + ":" + f.read().strip()
            cmd = [
                "java", "-cp", cp,
                "io.grpc.testing.integration.TestServiceServer",
                f"--port={cls.port}", "--use_tls=false",
            ]
            if cls.SERVER_KIND == "java-supplemental":
                cmd = ["java", "-cp", cp, "dc.oracle.GzipInteropServer", str(cls.port)]
        elif cls.SERVER_KIND in ("dart", "dart-supplemental"):
            binary = os.path.join(ROOT, "oracle", "dart-interop", "interop-server")
            if not os.path.exists(binary):
                missing_oracle("Dart interop server not built (make dart-interop-oracle)")
            cmd = [binary, "--port", str(cls.port)]
            if cls.SERVER_KIND == "dart-supplemental":
                cmd.append("--supplemental")
        else:
            binary = os.path.join(ROOT, "oracle", "go-interop", "interop-server")
            if not os.path.exists(binary):
                missing_oracle("go interop server not built (make go-interop-oracle)")
            cmd = [binary, "-port", str(cls.port)]

        cls.server = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
        )
        cls.addClassCleanup(kill_and_wait, cls.server)
        if not wait_for_port(cls.port, cls.server):
            raise AssertionError(f"{cls.SERVER_KIND} TestServiceServer did not start")

        authority = f"127.0.0.1:{cls.port}"
        if cls.SERVER_KIND == "dart":
            # Preserve the canonical grpc-dart bridge coverage separately.
            bridge = subprocess.Popen(
                ["node", os.path.join(ROOT, "oracle/bridge.mjs"),
                 "dc-to-http2", "--grpc", authority],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            )
            cls.addClassCleanup(kill_and_wait, bridge)
            cls.transport = StdioTransport(bridge.stdin, bridge.stdout)
        else:
            cls.transport = WireProbe(authority)
            cls.addClassCleanup(cls.transport.close)
        cls.channel = grpcdc.Channel(cls.transport)
        cls.client = test_grpc_dc.TestServiceClient(cls.channel)

    def _check_response_stream(self, compressed):
        self.transport.record("response")
        sizes = [31415, 9, 2653, 58979]
        req = StreamingOutputCallRequest(
            response_parameters=[
                ResponseParameters(size=size, compressed=BoolValue(value=compressed))
                for size in sizes
            ]
        )
        responses = list(self.client.StreamingOutputCall(req, metadata=self.RESPONSE_METADATA))
        self.assertEqual(
            [len(r.payload.body) for r in responses], sizes
        )
        self.transport.check_messages(self, len(sizes), compressed)


class CompressedStream(OracleFixture):
    def test_server_compressed_streaming(self):
        self._check_response_stream(compressed=True)


class InteropOracleBase(OracleFixture):
    def test_empty_unary(self):
        resp = self.client.EmptyCall(Empty())
        self.assertIsInstance(resp, Empty)

    def test_large_unary(self):
        resp = self.client.UnaryCall(SimpleRequest(
            response_size=314159,
            payload=Payload(body=zeros(271828)),
        ))
        self.assertEqual(len(resp.payload.body), 314159)
        self.assertEqual(resp.payload.body, zeros(314159))

    def test_client_streaming(self):
        sizes = [27182, 8, 1828, 45904]
        resp = self.client.StreamingInputCall(
            [StreamingInputCallRequest(payload=Payload(body=zeros(s))) for s in sizes]
        )
        self.assertEqual(resp.aggregated_payload_size, sum(sizes))

    def test_server_streaming(self):
        sizes = [31415, 9, 2653, 58979]
        req = StreamingOutputCallRequest(
            response_parameters=[ResponseParameters(size=s) for s in sizes]
        )
        responses = list(self.client.StreamingOutputCall(req))
        self.assertEqual([len(r.payload.body) for r in responses], sizes)

    def test_ping_pong(self):
        resp_sizes = [31415, 9, 2653, 58979]
        req_sizes = [27182, 8, 1828, 45904]
        reqs = [
            StreamingOutputCallRequest(
                response_parameters=[ResponseParameters(size=resp_sizes[i])],
                payload=Payload(body=zeros(req_sizes[i])),
            )
            for i in range(len(resp_sizes))
        ]
        responses = list(self.client.FullDuplexCall(reqs))
        self.assertEqual([len(r.payload.body) for r in responses], resp_sizes)

    def test_empty_stream(self):
        responses = list(self.client.FullDuplexCall([]))
        self.assertEqual(responses, [])

    def test_custom_metadata(self):
        # Upstream custom_metadata: echo-initial returns as
        # response initial metadata, echo-trailing-bin (binary
        # 0x0a 0x0b ...; base64 on our wire) as trailers.
        # Asserted on UnaryCall and FullDuplexCall, mirroring
        # AbstractInteropTest (both reference servers echo on
        # FullDuplexCall; grpc-go does not echo on
        # StreamingOutputCall).
        import base64

        trailing_bin = base64.b64encode(b"\x0a\x0b\x0a\x0b\x0a\x0b").decode()
        md = {
            "x-grpc-test-echo-initial": INITIAL_METADATA_VALUE,
            "x-grpc-test-echo-trailing-bin": trailing_bin,
        }

        stream = self.channel.unary_stream(
            "/grpc.testing.TestService/UnaryCall",
            SimpleRequest(
                response_size=1, payload=Payload(body=zeros(1))
            ),
            md,
        )
        resp = stream.recv(SimpleResponse())
        self.assertEqual(len(resp.payload.body), 1)
        with self.assertRaises(EOFError):
            stream.recv(SimpleResponse())
        self.assertEqual(
            stream.headers.metadata.get("x-grpc-test-echo-initial"),
            INITIAL_METADATA_VALUE,
        )
        self.assertEqual(
            stream.trailers.get("x-grpc-test-echo-trailing-bin"),
            trailing_bin,
        )

        req = StreamingOutputCallRequest(
            response_parameters=[ResponseParameters(size=1)],
            payload=Payload(body=zeros(1)),
        )
        stream = self.client.FullDuplexCall([req], md)
        responses = list(stream)
        self.assertEqual(len(responses), 1)
        headers = stream._stream.headers
        self.assertIsNotNone(headers)
        self.assertEqual(
            headers.metadata.get("x-grpc-test-echo-initial"),
            INITIAL_METADATA_VALUE,
        )
        self.assertEqual(
            stream._stream.trailers.get("x-grpc-test-echo-trailing-bin"),
            trailing_bin,
        )

    def test_status_code_and_message(self):
        req = SimpleRequest(
            response_status=EchoStatus(code=2, message="test status message")
        )
        with self.assertRaises(grpcdc.StatusError) as ctx:
            self.client.UnaryCall(req)
        self.assertEqual(ctx.exception.code, 2)
        self.assertEqual(ctx.exception.message, "test status message")

    def test_special_status_message(self):
        msg = "\t\ntest with whitespace\r\nand Unicode BMP ☺ and non-BMP 😈\t\n"
        req = SimpleRequest(response_status=EchoStatus(code=2, message=msg))
        with self.assertRaises(grpcdc.StatusError) as ctx:
            self.client.UnaryCall(req)
        self.assertEqual(ctx.exception.code, 2)
        self.assertEqual(ctx.exception.message, msg)

    def test_unimplemented_method(self):
        unimpl = test_grpc_dc.UnimplementedServiceClient(self.channel)
        with self.assertRaises(grpcdc.StatusError) as ctx:
            unimpl.UnimplementedCall(Empty())
        self.assertEqual(ctx.exception.code, 12)

    def test_unimplemented_service(self):
        with self.assertRaises(grpcdc.StatusError) as ctx:
            self.channel.unary(
                "/grpc.testing.UnimplementedService2/UnimplementedCall",
                Empty(), Empty(), None,
            )
        self.assertEqual(ctx.exception.code, 12)

    def test_cancel_after_begin(self):
        stream = self.channel._open(
            "/grpc.testing.TestService/StreamingInputCall", None
        )
        self.channel.cancel(stream)
        with self.assertRaises(grpcdc.StatusError) as ctx:
            while True:
                stream.recv(StreamingInputCallResponse())
        self.assertEqual(ctx.exception.code, 1)

    def test_cancel_after_first_response(self):
        stream = self.channel._open(
            "/grpc.testing.TestService/FullDuplexCall", None
        )
        req = StreamingOutputCallRequest(
            response_parameters=[ResponseParameters(size=31415)],
            payload=Payload(body=zeros(27182)),
        )
        self.channel._send_message(stream, req)
        resp = StreamingOutputCallResponse()
        stream.recv(resp)
        self.assertEqual(len(resp.payload.body), 31415)
        self.channel.cancel(stream)
        with self.assertRaises(grpcdc.StatusError) as ctx:
            while True:
                stream.recv(StreamingOutputCallResponse())
        self.assertEqual(ctx.exception.code, 1)

    def test_timeout_on_sleeping_server(self):
        stream = self.channel._open(
            "/grpc.testing.TestService/FullDuplexCall", None, timeout=1.0
        )
        req = StreamingOutputCallRequest(
            response_parameters=[ResponseParameters(size=31415)],
            payload=Payload(body=zeros(27182)),
        )
        self.channel._send_message(stream, req)
        resp = StreamingOutputCallResponse()
        stream.recv(resp)
        self.assertEqual(len(resp.payload.body), 31415)
        with self.assertRaises(grpcdc.StatusError) as ctx:
            stream.recv(StreamingOutputCallResponse())
        self.assertEqual(ctx.exception.code, 4)


def feed_and_read_oob(test, client, orca):
    """Feed the shared OOB state via FullDuplexCall, then read
    it back on StreamCoreMetrics until it shows up."""
    duplex = client.FullDuplexCall([
        StreamingOutputCallRequest(
            orca_oob_report=TestOrcaReport(
                cpu_utilization=0.9,
                memory_utilization=0.85,
                utilization={"util": 0.5},
            )
        )
    ])
    while True:
        try:
            duplex.recv()
        except EOFError:
            break
    stream = orca.StreamCoreMetrics(OrcaLoadReportRequest())
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        report = stream.recv()
        if (report.cpu_utilization == 0.9
                and report.mem_utilization == 0.85
                and report.utilization.get("util") == 0.5):
            return
    test.fail("no matching OOB report within 30s")


class CompressionAndOrca(OracleFixture):
    def test_client_compressed_unary(self):
        self.transport.record("request")
        # Gzip-compressed request (grpc-encoding call metadata);
        # the reference server only accepts when the request
        # really arrives compressed (expect_compressed).
        resp = self.client.UnaryCall(
            SimpleRequest(
                expect_compressed=BoolValue(value=True),
                response_size=31415,
                payload=Payload(body=zeros(271828)),
            ),
            metadata={"grpc-encoding": "gzip"},
        )
        self.assertEqual(len(resp.payload.body), 31415)
        self.assertEqual(resp.payload.body, zeros(31415))
        self.transport.check_messages(self, 1)

    def test_server_compressed_unary(self):
        self.transport.record("response")
        # The server gzip-compresses the response
        # (response_compressed); the transport decompresses, so
        # the payload arrives intact and decodable.
        resp = self.client.UnaryCall(
            SimpleRequest(
                response_compressed=BoolValue(value=True),
                response_size=31415,
                payload=Payload(body=zeros(271828)),
            ),
            metadata=self.RESPONSE_METADATA,
        )
        self.assertEqual(len(resp.payload.body), 31415)
        self.assertEqual(resp.payload.body, zeros(31415))
        self.transport.check_messages(self, 1)

    def test_client_compressed_streaming(self):
        self.transport.record("request")
        sizes = [27182, 8, 1828, 45904]
        reqs = [
            StreamingInputCallRequest(payload=Payload(body=zeros(size)),
                                      expect_compressed=BoolValue(value=True))
            for size in sizes
        ]
        resp = self.client.StreamingInputCall(
            reqs, metadata={"grpc-encoding": "gzip"}
        )
        self.assertEqual(resp.aggregated_payload_size, sum(sizes))
        self.transport.check_messages(self, len(sizes))

    def test_orca_per_rpc(self):
        # Upstream orca_per_rpc: the per-request TestOrcaReport
        # comes back as the serialized OrcaLoadReport in the
        # endpoint-load-metrics-bin trailer (base64 -bin value;
        # servers may send it unpadded, as grpc-go does).
        import base64

        stream = self.channel.unary_stream(
            "/grpc.testing.TestService/UnaryCall",
            SimpleRequest(
                orca_per_query_report=TestOrcaReport(
                    cpu_utilization=0.8210,
                    memory_utilization=0.5847,
                    request_cost={"cost": 3456.32},
                    utilization={"util": 0.30499},
                )
            ),
            None,
        )
        stream.recv(SimpleResponse())
        with self.assertRaises(EOFError):
            stream.recv(SimpleResponse())
        encoded = stream.trailers.get("endpoint-load-metrics-bin")
        self.assertIsNotNone(encoded, stream.trailers)
        padded = encoded + "=" * (-len(encoded) % 4)
        report = OrcaLoadReport()
        report.unmarshal_dc(base64.b64decode(padded))
        self.assertEqual(report.cpu_utilization, 0.8210)
        self.assertEqual(report.mem_utilization, 0.5847)
        self.assertEqual(report.request_cost.get("cost"), 3456.32)
        self.assertEqual(report.utilization.get("util"), 0.30499)


class TestInteropOracleJava(InteropOracleBase, CompressionAndOrca, unittest.TestCase):
    SERVER_KIND = "java"

    def test_default_streaming_encoding(self):
        # The stock Java streaming handler does not select a compressor.
        self._check_response_stream(compressed=False)


class TestInteropJavaSupplement(CompressedStream, unittest.TestCase):
    SERVER_KIND = "java-supplemental"


class TestInteropOracleGo(InteropOracleBase, CompressionAndOrca, CompressedStream, unittest.TestCase):
    SERVER_KIND = "go"
    RESPONSE_METADATA = {"grpc-encoding": "gzip"}

    def test_orca_oob_stream(self):
        # OpenRcaService against the reference Go server (its
        # ORCA service streams the recorder fed above).
        feed_and_read_oob(
            self, self.client,
            orca_grpc_dc.OpenRcaServiceClient(self.channel))


class TestInteropOracleDart(InteropOracleBase, unittest.TestCase):
    SERVER_KIND = "dart"


class TestInteropDartSupplement(CompressionAndOrca, CompressedStream, unittest.TestCase):
    SERVER_KIND = "dart-supplemental"


class TestOrcaOobStreamLoopback(unittest.TestCase):
    def test_our_python_server(self):
        a, b = grpcdc.memory_transport_pair()
        server = grpcdc.Server()
        test_grpc_dc.register_test_service_server(
            server, interop_service.TestServiceImpl())
        orca_grpc_dc.register_open_rca_service_server(
            server, interop_service.OpenRcaServiceImpl())
        thread = threading.Thread(
            target=server.serve_transport, args=(b,), daemon=True)
        thread.start()
        channel = grpcdc.Channel(a)
        feed_and_read_oob(
            self, test_grpc_dc.TestServiceClient(channel),
            orca_grpc_dc.OpenRcaServiceClient(channel))


if __name__ == "__main__":
    unittest.main()
