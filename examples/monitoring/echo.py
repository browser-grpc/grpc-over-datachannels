"""Exercise the generated Echo handlers. Reserve stdout for the monitoring pipe."""
import itertools
from pathlib import Path
import sys
import threading
import time

root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / "python"), str(root / "python/examples")]
import grpcdc
import echo_grpc_dc
from echo_pb import EchoRequest
from echo_service import EchoService


def main():
    lock = threading.Lock()

    def emit(line):
        with lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    a, b = grpcdc.memory_transport_pair()
    server = grpcdc.Server()
    server.monitor_to(emit)
    echo_grpc_dc.register_echo_server(server, EchoService())
    server.serve_transport(b)
    client = echo_grpc_dc.EchoClient(grpcdc.Channel(a))
    emit("peer +\n")
    try:
        for n in itertools.count(1):
            try:
                client.Unary(EchoRequest(message="fail" if n % 17 == 0 else "hello", delay_ms=n % 5 * 15))
            except grpcdc.StatusError:
                if n % 17:
                    raise
            list(client.ServerStream(EchoRequest(message="tick", count=3)))
            time.sleep(0.25)
    finally:
        emit("peer -\n")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
