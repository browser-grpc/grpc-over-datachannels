"""dc-connect mux parity for the Python ctypes shim.

Same conversation as the Rust/Go/JS/Wasm mux tests:
client and server muxes over the Rust dc-connect core
exchanging frames in-process. Env-gated on
GRPC_DC_CONNECT_LIB so plain test runs stay green
without the shared library.
"""

import os
import unittest

LIB = os.environ.get("GRPC_DC_CONNECT_LIB")


@unittest.skipUnless(LIB, "GRPC_DC_CONNECT_LIB unset")
class TestConnectMux(unittest.TestCase):
    def test_conversation_parity(self):
        from grpcdc.connectmux import ConnectMux, code_string

        client = ConnectMux(client_side=True)
        server = ConnectMux(client_side=False)
        try:
            stream, frame = client.open_stream(
                "/eliza.v1.ElizaService/Chat", "streaming")
            self.assertEqual(stream, 1)
            ev = server.on_message(frame)
            self.assertEqual(ev.kind, "headers")
            self.assertEqual(ev.stream, 1)
            self.assertIn(b"ElizaService/Chat", ev.payload)

            ev = server.on_message(client.data(stream, b"hello"))
            self.assertEqual(ev.kind, "data")
            self.assertEqual(ev.payload, b"hello")

            ev = server.on_message(client.half_close(stream))
            self.assertEqual(ev.kind, "end")

            ev = client.on_message(server.data(stream, b"reply"))
            self.assertEqual(ev.kind, "data")
            self.assertEqual(ev.payload, b"reply")

            ev = client.on_message(server.end(stream, "{}"))
            self.assertEqual(ev.kind, "end")
        finally:
            client.close()
            server.close()

    def test_code_helpers(self):
        from grpcdc.connectmux import (
            code_from_string,
            code_http_status,
            code_string,
        )

        self.assertEqual(code_string(3), "invalid_argument")
        self.assertEqual(code_from_string("unavailable"), 14)
        self.assertEqual(code_http_status(5), 404)


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(LIB, "GRPC_DC_CONNECT_LIB unset")
class TestConnectServer(unittest.TestCase):
    """Reversed differential (Python): a mux client talks to
    a GENERATED grpc-dc Echo server served by
    serve_connect_mux. The same Server also serves gRPC-DC
    on a second transport (dual registration). Client frames
    come from the Rust-core ConnectMux shim, so observables
    are the wire observables of the shared core."""

    def setUp(self):
        import queue as queue_mod
        import threading

        import sys
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

        import grpcdc
        import echo_grpc_dc
        from grpcdc.connectmux import ConnectMux, serve_connect_mux
        from echo_service import EchoService

        self._grpcdc = grpcdc
        self._queue_mod = queue_mod
        a, b = grpcdc.memory_transport_pair()
        self.server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(self.server, EchoService())
        # Dual registration: gRPC-DC endpoint on its own pair.
        ga, gb = grpcdc.memory_transport_pair()
        self.server.serve_transport(gb)
        self.grpc_client = echo_grpc_dc.EchoClient(grpcdc.Channel(ga))
        self._thread = threading.Thread(
            target=serve_connect_mux, args=(self.server, b), daemon=True)
        self._thread.start()
        self.transport = a
        self.mux = ConnectMux(client_side=True)
        self.events = queue_mod.Queue()
        self._reader = threading.Thread(target=self._pump, daemon=True)
        self._reader.start()

    def _pump(self):
        while True:
            try:
                frame = self.transport.recv()
            except EOFError:
                return
            self.events.put(self.mux.on_message(frame))

    def _open(self, path, payloads, kind="streaming"):
        import sys
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))
        from echo_pb import EchoResponse

        stream, frame = self.mux.open_stream(path, kind)
        self.transport.send(frame)
        for payload in payloads:
            self.transport.send(self.mux.data(stream, payload))
        self.transport.send(self.mux.half_close(stream))
        out = []
        while True:
            ev = self.events.get(timeout=10)
            if ev.stream != stream:
                continue
            if ev.kind == "data":
                resp = EchoResponse()
                resp.unmarshal_dc(ev.payload)
                out.append(resp)
            elif ev.kind == "end":
                return out, ev.payload
            elif ev.kind == "reset":
                self.fail(f"stream reset: {ev.payload!r}")

    def test_grpc_side_still_serves(self):
        from echo_pb import EchoRequest
        resp = self.grpc_client.Unary(EchoRequest(message="hello"))
        self.assertEqual(resp.message, "echo: hello")

    def test_unary_and_error(self):
        from echo_pb import EchoRequest
        out, end = self._open("/echo.Echo/Unary",
                              [EchoRequest(message="hello").marshal_dc()])
        self.assertEqual([r.message for r in out], ["echo: hello"])
        self.assertEqual(end, b"{}")
        out, end = self._open("/echo.Echo/Unary",
                              [EchoRequest(message="fail").marshal_dc()])
        self.assertEqual(out, [])
        import json
        doc = json.loads(end)
        self.assertEqual(doc["error"]["code"], "invalid_argument")
        self.assertEqual(doc["error"]["message"], "asked to fail")

    def test_server_stream(self):
        from echo_pb import EchoRequest
        out, end = self._open(
            "/echo.Echo/ServerStream",
            [EchoRequest(message="tick", count=3).marshal_dc()])
        self.assertEqual([r.index for r in out], [0, 1, 2])
        self.assertTrue(all(r.message == "tick" for r in out))
        self.assertEqual(end, b"{}")

    def test_client_stream(self):
        from echo_pb import EchoRequest
        payloads = [EchoRequest(message=p).marshal_dc() for p in ("a", "b", "c")]
        out, end = self._open("/echo.Echo/ClientStream", payloads)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].message, "a+b+c")
        self.assertEqual(out[0].index, 3)

    def test_bidi(self):
        from echo_pb import EchoRequest
        payloads = [EchoRequest(message=p).marshal_dc() for p in ("x", "y")]
        out, end = self._open("/echo.Echo/Bidi", payloads)
        self.assertEqual([r.message for r in out], ["x", "y"])
        self.assertEqual([r.index for r in out], [0, 1])
        self.assertEqual(end, b"{}")

    def test_unknown_method(self):
        out, end = self._open("/echo.Echo/Nope", [])
        import json
        self.assertEqual(json.loads(end)["error"]["code"], "unimplemented")
