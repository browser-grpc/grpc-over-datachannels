"""Run the generated Python Echo endpoint inside a Pyodide worker."""
import grpcdc
import echo_grpc_dc
from echo_service import EchoService
from echo_client_stdio import exercise
from browser_transport import receive, send, ready


class WorkerTransport(grpcdc.Transport):
    def send(self, data):
        send(memoryview(data))

    def recv_inline(self, timeout):
        data = receive(-1 if timeout is None else timeout * 1000)
        if data is None:
            raise TimeoutError()
        if not data:
            raise EOFError()
        return bytes(data.to_py())


def run(role):
    transport = WorkerTransport()
    if role == "server":
        server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(server, EchoService())
        endpoint = server.serve_transport(transport)
        ready()
        endpoint.run_inline()
    else:
        exercise(transport)
