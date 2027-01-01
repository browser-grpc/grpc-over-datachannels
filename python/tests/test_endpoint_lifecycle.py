"""Endpoint shutdown and bounded buffering over ordinary local transports."""
import gc
import socket
import threading
import unittest
from unittest.mock import patch

from grpcdc import Endpoint, SidecarTransport, StatusError, memory_transport_pair
from grpcdc import endpoint as runtime
from grpcdc.codec import decode_frame, encode_frame, headers_frame, status_frame
from grpcdc.wire_gen import (
    CODE_CANCELLED,
    CODE_INTERNAL,
    CODE_RESOURCE_EXHAUSTED,
    CODE_UNAVAILABLE,
    FRAME_DATA,
    FRAME_RST,
    FRAME_TRAILERS,
)


class EndpointLifecycle(unittest.TestCase):
    def setUp(self):
        transport, self.peer = memory_transport_pair()
        self.endpoint = Endpoint(transport, creator=True)
        self.addCleanup(self.endpoint.close)

    def check_unavailable(self):
        with self.assertRaises(StatusError) as raised:
            self.endpoint.open_stream()
        self.assertEqual(raised.exception.code, CODE_UNAVAILABLE)

    def test_peer_eof_fails_waiters_and_future_opens(self):
        _, inbox = self.endpoint.open_stream()
        self.endpoint.start()
        self.peer.close()
        self.assertEqual(inbox.get(timeout=1).status.code, CODE_UNAVAILABLE)
        self.check_unavailable()

    def test_local_close_rejects_future_opens(self):
        self.endpoint.close()
        self.endpoint.close()
        self.check_unavailable()

    def test_close_wakes_idle_socket_reader(self):
        reader, peer = socket.socketpair()
        self.addCleanup(peer.close)
        transport = SidecarTransport.from_socket(reader)
        self.addCleanup(transport.close)
        entered = threading.Event()

        def read():
            entered.set()
            try:
                transport.recv()
            except (EOFError, OSError):
                return

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        self.assertTrue(entered.wait(1))
        thread.join(0.02)
        self.assertTrue(thread.is_alive())
        transport.close()
        thread.join(1)
        self.assertFalse(thread.is_alive(), "reader still waiting on a closed socket")

    def put(self, stream_id, data):
        self.endpoint._on_bytes(encode_frame(FRAME_DATA, stream_id, data))

    def check_reset(self, stream_id, inbox):
        terminal = inbox.get(timeout=1)
        self.assertEqual(terminal.kind, runtime.EVENT_RST)
        self.assertEqual(terminal.status.code, CODE_RESOURCE_EXHAUSTED)
        self.assertIsNone(inbox.get(timeout=1))
        self.assertEqual(decode_frame(self.peer.recv())[:2], (FRAME_RST, stream_id))

    def test_cancel_discards_unread_data(self):
        stream_id, inbox = self.endpoint.open_stream()
        self.put(stream_id, b"old")
        self.endpoint.cancel_stream(stream_id)
        self.assertEqual(inbox.get(timeout=1).kind, runtime.EVENT_RST)
        self.assertIsNone(inbox.get(timeout=1))
        self.assertIsNone(inbox.get(timeout=0))

    def test_capacity_applies_across_calls_and_recovers(self):
        with patch.object(runtime, "_MAX_QUEUE_BYTES", 6):
            a, first = self.endpoint.open_stream()
            b, second = self.endpoint.open_stream()
            self.put(a, b"1234")
            self.put(b, b"56")
            self.put(b, b"7")
            self.check_reset(b, second)
            self.put(a, b"89")
            self.assertEqual(first.get().payload, b"1234")
            self.assertEqual(first.get().payload, b"89")
            self.put(a, b"abcdef")
            self.assertEqual(first.get().payload, b"abcdef")

    def test_zero_length_frames_consume_slots(self):
        with patch.object(runtime, "_MAX_QUEUE_FRAMES", 2):
            stream_id, inbox = self.endpoint.open_stream()
            for _ in range(3):
                self.put(stream_id, b"")
            self.check_reset(stream_id, inbox)

    def test_completed_stream_owns_its_backlog_until_read_or_dropped(self):
        with patch.object(runtime, "_MAX_QUEUE_FRAMES", 2):
            a, first = self.endpoint.open_stream()
            self.put(a, b"value")
            self.endpoint._on_bytes(status_frame(FRAME_TRAILERS, a, StatusError(0, "")))
            b, second = self.endpoint.open_stream()
            self.put(b, b"too early")
            self.check_reset(b, second)
            self.assertEqual(first.get().payload, b"value")
            del first
            gc.collect()
            c, last = self.endpoint.open_stream()
            self.put(c, b"next")
            self.put(c, b"last")
            self.assertEqual(last.get().payload, b"next")
            self.assertEqual(last.get().payload, b"last")

    def test_active_call_cap_releases_on_cancel(self):
        with patch.object(runtime, "_MAX_ACTIVE_STREAMS", 1):
            a, first = self.endpoint.open_stream()
            with self.assertRaises(StatusError) as raised:
                self.endpoint.open_stream()
            self.assertEqual(raised.exception.code, CODE_RESOURCE_EXHAUSTED)
            self.endpoint.cancel_stream(a)
            self.assertEqual(first.get().status.code, CODE_CANCELLED)
            b, _ = self.endpoint.open_stream()
            self.assertNotEqual(a, b)

    def test_server_metadata_is_charged_until_reset(self):
        ready = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)

        def dispatch(*_):
            ready.set()
            release.wait(5)

        self.endpoint.set_dispatcher(dispatch)
        frame = headers_frame(2, "/test/Call", {"label": "hello"})
        used = len(decode_frame(frame)[2])
        with patch.object(runtime, "_MAX_QUEUE_BYTES", used + 1):
            self.endpoint._on_bytes(frame)
            self.assertTrue(ready.wait(1))
            self.assertEqual(self.endpoint._budget.bytes, used)
            first = self.endpoint._stream(2)
            self.put(2, b"x")
            self.put(2, b"y")
            self.check_reset(2, first)
            self.assertEqual(self.endpoint._budget.bytes, 0)
            self.assertEqual(self.endpoint._budget.frames, 0)

    def test_duplicate_request_headers_reset_only_the_conflicting_stream(self):
        stream_id, inbox = self.endpoint.open_stream()
        other, second = self.endpoint.open_stream()
        self.endpoint._on_bytes(headers_frame(stream_id, "/test/Call", {}))
        self.assertEqual(inbox.get(timeout=1).status.code, CODE_INTERNAL)
        self.assertEqual(decode_frame(self.peer.recv())[:2], (FRAME_RST, stream_id))
        self.put(other, b"still here")
        self.assertEqual(second.get(timeout=1).payload, b"still here")

    def test_cancelled_sink_cannot_write_or_close_a_reused_id(self):
        stream_id, original = self.endpoint.open_stream()
        sink = runtime.ResponseSink(self.endpoint, stream_id)
        self.endpoint._on_bytes(status_frame(
            FRAME_RST, stream_id, StatusError(CODE_CANCELLED, "cancelled")))
        with self.endpoint._streams_lock:
            replacement = self.endpoint._register(stream_id)
        for send in (lambda: sink.send(b"late"),
                     lambda: sink.send_headers({}),
                     lambda: sink.send_trailers(StatusError(0, ""))):
            with self.assertRaises(StatusError) as raised:
                send()
            self.assertEqual(raised.exception.code, CODE_CANCELLED)
        self.endpoint.close_stream(stream_id, expected=original)
        self.assertIs(self.endpoint._stream(stream_id), replacement)

    def test_inline_reset_removes_deferred_handlers_and_their_headers(self):
        self.endpoint._recv_inline = lambda _: self.fail("unexpected receive")
        self.endpoint.set_dispatcher(lambda *_: self.fail("cancelled call dispatched"))
        request = headers_frame(2, "/test/Call", {"key": "value"})
        for _ in range(257):
            self.endpoint._on_bytes(request)
            self.assertIsNotNone(self.endpoint._stream(2))
            self.endpoint._on_bytes(status_frame(
                FRAME_RST, 2, StatusError(CODE_CANCELLED, "cancelled")))
            self.assertFalse(self.endpoint._pending_calls)
            self.assertEqual(self.endpoint._budget.bytes, 0)
