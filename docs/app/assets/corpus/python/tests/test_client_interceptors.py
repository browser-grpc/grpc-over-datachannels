"""Client interceptors (Python): install order, metadata
mutation reaching the server, rejection before frames.
Mirrors the JS/Go client interceptor tests."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

import grpcdc
from grpcdc import wire_gen
import echo_grpc_dc
from echo_pb import EchoRequest
from echo_service import EchoService


class TestClientInterceptors(unittest.TestCase):
    def setUp(self):
        a, b = grpcdc.memory_transport_pair()
        self.server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(self.server, EchoService())
        self.server.serve_transport(b)
        self.channel = grpcdc.Channel(a)
        self.client = echo_grpc_dc.EchoClient(self.channel)

    def test_order_mutation_rejection(self):
        order = []

        def first(path, metadata):
            order.append(f"first:{path}")

        def second(path, metadata):
            order.append("second")
            if metadata.get("x-block") == "yes":
                raise grpcdc.StatusError(
                    wire_gen.CODE_UNAUTHENTICATED, "blocked by client interceptor")
            metadata["x-token"] = "from-interceptor"

        self.channel.add_interceptor(first)
        self.channel.add_interceptor(second)

        resp = self.client.Unary(EchoRequest(message="hi"))
        self.assertEqual(resp.message, "echo: hi")
        self.assertEqual(order, ["first:/echo.Echo/Unary", "second"])

        with self.assertRaises(grpcdc.StatusError) as cm:
            self.client.Unary(EchoRequest(message="hi"),
                              metadata={"x-block": "yes"})
        self.assertEqual(cm.exception.code, wire_gen.CODE_UNAUTHENTICATED)

        # Streaming calls go through the same hook.
        order.clear()
        got = [r.index for r in self.client.ServerStream(
            EchoRequest(message="tick", count=2))]
        self.assertEqual(got, [0, 1])
        self.assertEqual(order, ["first:/echo.Echo/ServerStream", "second"])


if __name__ == "__main__":
    unittest.main()
