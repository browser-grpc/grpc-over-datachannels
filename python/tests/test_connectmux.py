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
