"""Homegrown tracing: traceparent propagation + span observer.

Client and server hooks must observe one shared trace id with
server parented to the client span; with no tracer registered
nothing is emitted (dormant by default).
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

import grpcdc
import echo_grpc_dc
from echo_pb import EchoRequest
from echo_service import EchoService


class Recorder:
    def __init__(self):
        self.starts = []
        self.ends = []

    def on_start(self, kind, method, trace_id, span_id, parent_span_id):
        self.starts.append((kind, method, trace_id, span_id, parent_span_id))

    def on_end(self, kind, method, trace_id, span_id, status, duration_ms=None):
        self.ends.append((kind, method, trace_id, span_id, status, duration_ms))


class TestTracing(unittest.TestCase):
    def setUp(self):
        self.recorder = Recorder()
        grpcdc.set_tracer(self.recorder)
        a, b = grpcdc.memory_transport_pair()
        server = self.server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(server, EchoService())
        server.serve_transport(b)
        self.client = echo_grpc_dc.EchoClient(grpcdc.Channel(a))

    def test_observer_rotation(self):
        from grpcdc.codec import trace_start, trace_end
        ctx = trace_start("client", "/echo.Echo/Unary", None)
        replacement = Recorder()
        grpcdc.set_tracer(replacement)
        trace_end("client", "/echo.Echo/Unary", ctx, "OK")
        self.assertEqual(len(self.recorder.ends), 1)
        self.assertEqual(replacement.ends, [])

    def tearDown(self):
        grpcdc.set_tracer(None)
        grpcdc.set_trace_filter("")

    def test_cancel_before_read_ends_span_once(self):
        a, _ = grpcdc.memory_transport_pair()
        channel = grpcdc.Channel(a)
        stream = channel.server_stream("/test/idle", EchoRequest())
        channel.cancel(stream)
        stream.cancel()
        self.assertEqual([e[4] for e in self.recorder.ends], ["CANCELLED"])

    def test_traceparent_validation(self):
        from grpcdc.codec import parse_traceparent
        self.assertIsNone(parse_traceparent("ff-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01"))
        self.assertIsNone(parse_traceparent("00-00000000000000000000000000000000-bbbbbbbbbbbbbbbb-01"))
        self.assertIsNone(parse_traceparent("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-0000000000000000-01"))
        self.assertIsNone(parse_traceparent("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01-extra"))
        self.assertIsNone(parse_traceparent("00-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-bbbbbbbbbbbbbbbb-01"))
        self.assertIsNone(parse_traceparent("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-1"))
        self.assertEqual(parse_traceparent("01-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-02-extra")[2], False)
        self.assertEqual(parse_traceparent("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-03")[2], True)

    def test_monitor_without_tracing(self):
        grpcdc.set_tracer(None)
        lines = []
        self.server.monitor_to(lines.append)
        self.client.Unary(EchoRequest(message="private argument"))
        self.assertEqual(lines, ["begin 1 /echo.Echo/Unary\n", "end 1 OK\n"])
        self.assertFalse(self.recorder.starts)
        self.server.monitor = lambda path: 1 / 0
        self.assertEqual(self.client.Unary(EchoRequest(message="hi")).message, "echo: hi")

    def test_unary_propagates_one_trace(self):
        resp = self.client.Unary(EchoRequest(message="hello"))
        self.assertEqual(resp.message, "echo: hello")
        starts = self.recorder.starts
        ends = self.recorder.ends
        self.assertEqual([s[0] for s in starts], ["client", "server"])
        client, server = starts
        self.assertEqual(client[1], "/echo.Echo/Unary")
        self.assertEqual(server[1], "/echo.Echo/Unary")
        # One trace; server span parented to the client span.
        self.assertEqual(client[2], server[2])
        self.assertEqual(len(client[2]), 32)
        self.assertEqual(server[4], client[3])
        self.assertEqual(client[4], "")
        # Server dispatch ends before the client observes trailers.
        self.assertEqual([e[0] for e in ends], ["server", "client"])
        self.assertTrue(all(e[4] == "OK" for e in ends))
        # End hooks carry the same span ids as start hooks.
        self.assertEqual(ends[0][3], server[3])
        self.assertEqual(ends[1][3], client[3])
        self.assertTrue(all(e[5] is not None and e[5] >= 0 for e in ends))

    def test_nested_callee_call_joins_trace(self):
        # Front callee: its handler makes an outbound call with no
        # manual metadata; the ambient server context must parent
        # the outbound client span.
        downstream_client_holder = {}

        class Front(EchoService):
            def Unary(self, ctx, req):
                downstream_client_holder["ctx_trace"] = ctx.trace_context
                downstream_client_holder["ambient"] = grpcdc.current_trace_context()
                resp = downstream_client_holder["client"].Unary(
                    EchoRequest(message="nested"))
                return resp

        a2, b2 = grpcdc.memory_transport_pair()
        back = grpcdc.Server()
        echo_grpc_dc.register_echo_server(back, EchoService())
        back.serve_transport(b2)
        downstream_client_holder["client"] = echo_grpc_dc.EchoClient(
            grpcdc.Channel(a2))

        a, b = grpcdc.memory_transport_pair()
        front_server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(front_server, Front())
        front_server.serve_transport(b)
        front_client = echo_grpc_dc.EchoClient(grpcdc.Channel(a))

        resp = front_client.Unary(EchoRequest(message="hello"))
        self.assertEqual(resp.message, "echo: nested")
        starts = self.recorder.starts
        self.assertEqual([s[0] for s in starts],
                         ["client", "server", "client", "server"])
        self.assertTrue(all(s[2] == starts[0][2] for s in starts))
        outer_client, outer_server, inner_client, inner_server = starts
        self.assertEqual(outer_server[4], outer_client[3])
        self.assertEqual(inner_client[4], outer_server[3])
        self.assertEqual(inner_server[4], inner_client[3])
        self.assertEqual(downstream_client_holder["ctx_trace"]["span_id"],
                         outer_server[3])
        self.assertEqual(downstream_client_holder["ambient"]["span_id"],
                         outer_server[3])
        self.assertEqual(len(self.recorder.ends), 4)
        self.assertTrue(all(e[5] is not None and e[5] >= 0
                            for e in self.recorder.ends))

    def test_root_context_groups_client_calls(self):
        root = grpcdc.new_trace_context("internal", "workflow")
        self.assertIsNotNone(root)
        with grpcdc.with_trace_context(root):
            self.client.Unary(EchoRequest(message="one"))
            self.client.Unary(EchoRequest(message="two"))
        grpcdc.trace_end("internal", "workflow", root, "OK")
        starts = self.recorder.starts
        clients = [s for s in starts if s[0] == "client"]
        self.assertEqual(len(clients), 2)
        self.assertTrue(all(s[4] == root["span_id"] for s in clients))
        self.assertTrue(all(s[2] == root["trace_id"] for s in starts))

    def test_server_stream_spans_once_each(self):
        responses = list(self.client.ServerStream(EchoRequest(message="tick", count=3)))
        self.assertEqual(len(responses), 3)
        self.assertEqual(len(self.recorder.starts), 2)
        self.assertEqual(len(self.recorder.ends), 2)
        self.assertTrue(all(e[4] == "OK" for e in self.recorder.ends))

    def test_error_status_on_both_ends(self):
        with self.assertRaises(grpcdc.StatusError):
            self.client.Unary(EchoRequest(message="fail"))
        ends = {e[0]: e[4] for e in self.recorder.ends}
        self.assertEqual(ends.get("client"), "INVALID-ARGUMENT")
        self.assertEqual(ends.get("server"), "INVALID-ARGUMENT")

    def test_incoming_traceparent_is_continued(self):
        trace_id = "a" * 32
        span_id = "b" * 16
        self.client.Unary(
            EchoRequest(message="hello"),
            metadata={"traceparent": f"00-{trace_id}-{span_id}-01"},
        )
        client = self.recorder.starts[0]
        self.assertEqual(client[2], trace_id)
        self.assertEqual(client[4], span_id)

    def test_filter_restricts_methods(self):
        grpcdc.set_trace_filter("/echo.Echo/ServerStream")
        self.client.Unary(EchoRequest(message="hello"))
        self.assertEqual(self.recorder.starts, [])
        list(self.client.ServerStream(EchoRequest(message="tick", count=1)))
        self.assertEqual([s[1] for s in self.recorder.starts],
                         ["/echo.Echo/ServerStream"] * 2)
        self.recorder.starts.clear()
        grpcdc.set_trace_filter("/echo.Echo/*")
        self.client.Unary(EchoRequest(message="hello"))
        self.assertEqual(len(self.recorder.starts), 2)
        self.recorder.starts.clear()
        grpcdc.set_trace_filter("/other.Service/Method")
        self.client.Unary(EchoRequest(message="hello"))
        self.assertEqual(self.recorder.starts, [])

    def test_dormant_without_tracer(self):
        grpcdc.set_tracer(None)
        resp = self.client.Unary(EchoRequest(message="hello"))
        self.assertEqual(resp.message, "echo: hello")
        self.assertEqual(self.recorder.starts, [])
        self.assertEqual(self.recorder.ends, [])


    def test_tracestate_and_baggage_reach_server(self):
        seen = {}

        class Capturing(EchoService):
            def Unary(self, ctx, req):
                seen.update(ctx.metadata)
                return super().Unary(ctx, req)

        a, b = grpcdc.memory_transport_pair()
        server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(server, Capturing())
        server.serve_transport(b)
        client = echo_grpc_dc.EchoClient(grpcdc.Channel(a))
        client.Unary(
            EchoRequest(message="hello"),
            metadata={"tracestate": "vendor=abc", "baggage": "userId=42"},
        )
        self.assertEqual(seen.get("tracestate"), "vendor=abc")
        self.assertEqual(seen.get("baggage"), "userId=42")
        self.assertTrue(seen.get("traceparent", "").endswith("-01"))

    def test_not_sampled_parent_is_honored(self):
        seen = {}

        class Capturing(EchoService):
            def Unary(self, ctx, req):
                seen.update(ctx.metadata)
                return super().Unary(ctx, req)

        a, b = grpcdc.memory_transport_pair()
        server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(server, Capturing())
        server.serve_transport(b)
        client = echo_grpc_dc.EchoClient(grpcdc.Channel(a))
        trace_id = "c" * 32
        client.Unary(
            EchoRequest(message="hello"),
            metadata={"traceparent": f"00-{trace_id}-{'d' * 16}-00"},
        )
        self.assertEqual(self.recorder.starts, [])
        self.assertEqual(self.recorder.ends, [])
        self.assertTrue(seen.get("traceparent", "").startswith(f"00-{trace_id}-"))
        self.assertTrue(seen.get("traceparent", "").endswith("-00"))


class TestTracingDemo(unittest.TestCase):
    def test_demo_prints_one_parented_trace(self):
        import tracing_demo

        lines = []
        tracer = tracing_demo.run_demo(out=lines.append)
        self.assertEqual(len(lines), 4)
        starts = [e for e in tracer.events if e[0] == "start"]
        self.assertEqual([s[1] for s in starts], ["client", "server"])
        self.assertEqual(starts[0][2], starts[1][2])
        self.assertEqual(starts[1][4], starts[0][3])
        joined = "\n".join(lines)
        self.assertIn("/echo.Echo/Unary", joined)
        self.assertIn("status=OK", joined)


if __name__ == "__main__":
    unittest.main()
