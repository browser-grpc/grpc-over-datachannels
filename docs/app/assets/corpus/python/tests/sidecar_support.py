"""Resources shared by the Python WebRTC-Direct integration tests."""

import socket
import subprocess
import threading

import grpcdc


def start_process(add_cleanup, *args, **kwargs):
    proc = subprocess.Popen(*args, **kwargs)

    def stop():
        with proc:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    add_cleanup(stop)
    return proc


def serve_sidecar(server, add_cleanup):
    """Bind once, then accept connections until test or class cleanup."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    listener.settimeout(0.1)
    stopping = threading.Event()
    endpoints = []

    def accept():
        while not stopping.is_set():
            try:
                conn, _ = listener.accept()
            except socket.timeout:
                continue
            endpoints.append(server.serve_transport(grpcdc.SidecarTransport.from_socket(conn)))

    worker = threading.Thread(target=accept, daemon=True)

    def stop():
        stopping.set()
        worker.join()
        listener.close()
        for endpoint in endpoints:
            endpoint.close()

    worker.start()
    add_cleanup(stop)
    return listener.getsockname()[1]
