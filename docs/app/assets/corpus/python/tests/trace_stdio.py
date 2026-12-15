"""Echo the Python server's trace context to the JS interop probe."""
import json
import os
import sys
import threading

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

import grpcdc
import echo_grpc_dc
from echo_pb import EchoResponse
from echo_service import EchoService
from stdio import StdioTransport


class TraceEcho(EchoService):
    def __init__(self):
        self.observed = []

    def on_start(self, kind, method, trace_id, span_id, parent_id):
        self.observed.append(span_id)

    def on_end(self, *args):
        pass

    def Unary(self, ctx, req):
        trace = ctx.trace_context
        return EchoResponse(message=json.dumps({
            "trace": trace["trace_id"],
            "parent": trace["parent_span_id"],
            "recorded": trace["span_id"] in self.observed,
            "sampled": trace["sampled"],
            "state": ctx.metadata["tracestate"],
        }))


if __name__ == "__main__":
    transport = StdioTransport(sys.stdout.buffer, sys.stdin.buffer)
    transport.on_eof = lambda: os._exit(0)
    service = TraceEcho()
    grpcdc.set_tracer(service)
    server = grpcdc.Server()
    echo_grpc_dc.register_echo_server(server, service)
    server.serve_transport(transport)
    threading.Event().wait()
