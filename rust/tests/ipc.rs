//! IPC transports: UDS DcTransport carries whole frames
//! between two endpoints (host/plugin seam). Stdio uses the
//! same StreamDc framing and is covered by construction.

use bytes::Bytes;
use grpc_dc::{uds_dc, uds_dc_accept, DcTransport};
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn uds_dc_echo_frames() {
    // The checkout can itself be TMPDIR. Keep sun_path short enough on
    // both Darwin and Linux, even when the build directory is deeply nested.
    let name = format!(
        "grpc-dc-ipc-{}-{}.sock",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let mut path = std::env::temp_dir().join(&name);
    if path.as_os_str().as_encoded_bytes().len() >= 104 {
        path = std::path::Path::new("/tmp").join(name);
    }
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let dc = uds_dc_accept(stream);
        let msg = dc.next().await.unwrap().unwrap();
        dc.send(Bytes::from(format!("re:{}", String::from_utf8_lossy(&msg))))
            .await
            .unwrap();
    });
    let client = uds_dc(&path).await.unwrap();
    client.send(Bytes::from_static(b"hello-ipc")).await.unwrap();
    let reply = client.next().await.unwrap().unwrap();
    assert_eq!(&reply[..], b"re:hello-ipc");
    server.await.unwrap();
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn stream_resumes_partial_prefix_and_payload_after_timeout() {
    use tokio::io::AsyncWriteExt;
    use tokio::time::{timeout, Duration};

    let (mut peer, reader) = tokio::io::duplex(32);
    let dc = grpc_dc::StreamDc::new(reader, tokio::io::sink());
    for part in [&[0, 0][..], &[0, 3, 1]] {
        peer.write_all(part).await.unwrap();
        assert!(timeout(Duration::from_millis(10), dc.next()).await.is_err());
    }
    peer.write_all(&[2, 3, 0, 0, 0, 0]).await.unwrap();
    drop(peer);
    assert_eq!(dc.next().await.unwrap().unwrap().as_ref(), &[1, 2, 3]);
    assert!(dc.next().await.unwrap().unwrap().is_empty());
    assert!(dc.next().await.is_none());
}

#[tokio::test]
async fn stream_framing_errors_are_terminal() {
    use grpc_dc::{codec, Code, StreamDc};
    let too_large = (codec::HEADER_LEN + codec::MAX_DATA_PAYLOAD + 1) as u32;
    let wire = [too_large.to_be_bytes(), [0; 4]].concat();
    let dc = StreamDc::new(wire.as_slice(), tokio::io::sink());
    let err = dc.next().await.unwrap().unwrap_err();
    assert_eq!(err.code, Code::ResourceExhausted);
    assert!(dc.next().await.is_none(), "lost framing must stop reads");

    for wire in [&[0, 0, 0][..], &[0, 0, 0, 2, 1]] {
        let dc = StreamDc::new(wire, tokio::io::sink());
        let err = dc.next().await.unwrap().unwrap_err();
        assert_eq!(err.code, Code::Unavailable);
        assert!(err.message.contains("truncated"));
        assert!(dc.next().await.is_none());
    }
}

// A successful gather must carry the original application bytes, not a copy
// sliced back out of a contiguous frame. Empty DATA has no payload segment.
struct GatherWriter {
    prefix: [u8; 5],
    payload: Bytes,
    calls: Arc<std::sync::atomic::AtomicUsize>,
}

impl tokio::io::AsyncWrite for GatherWriter {
    fn is_write_vectored(&self) -> bool {
        true
    }
    fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, _: &[u8]) -> Poll<io::Result<usize>> {
        panic!("expected a vectored write");
    }
    fn poll_write_vectored(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        slices: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let size = self.payload.len();
        let n = size as u32;
        assert_eq!(slices.len(), if size == 0 { 2 } else { 3 });
        assert_eq!(&*slices[0], &(n + 9).to_be_bytes());
        assert_eq!(&slices[1][..5], &self.prefix);
        assert_eq!(&slices[1][5..], &n.to_be_bytes());
        if size != 0 {
            assert_eq!(slices[2].as_ptr(), self.payload.as_ptr());
            assert_eq!(slices[2].len(), size);
        }
        self.calls
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Poll::Ready(Ok(13 + size))
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn frame_gathers_prefix_header_and_original_payload() {
    check_gather([2, 0, 0, 0, 42], |dc| dc).await;
}

async fn check_gather(
    prefix: [u8; 5],
    wrap: impl Fn(Arc<dyn DcTransport>) -> Arc<dyn DcTransport>,
) {
    use grpc_dc::{Code, Frame, StreamDc};
    for size in [0, 65536] {
        let payload = Bytes::from(vec![0x5a; size]);
        let writer = GatherWriter {
            prefix,
            payload: payload.clone(),
            calls: Default::default(),
        };
        let calls = writer.calls.clone();
        let dc = wrap(Arc::new(StreamDc::new(tokio::io::empty(), writer)));
        let unrecognized = Frame::new(99, 42, payload.clone());
        assert_eq!(
            dc.send_frame(unrecognized).await.unwrap_err().code,
            Code::InvalidArgument
        );
        dc.send_frame(Frame::data(42, payload)).await.unwrap();
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    }
}

#[cfg(feature = "connect")]
#[tokio::test]
async fn connect_data_keeps_the_original_payload_in_both_directions() {
    use grpc_dc::connect_server::{connect_client_transport, connect_server_transport};
    let binding = include_bytes!("../../apps/connect-edge/testdata/echo.connect.json");
    check_gather([0, 0, 0, 42, 0], |dc| {
        connect_client_transport(dc, binding).unwrap()
    })
    .await;
    check_gather([0, 0, 0, 42, 0], connect_server_transport).await;
    let (tx, rx) = grpc_dc::loopback_pair();
    let incoming = connect_server_transport(Arc::new(rx));
    let raw = Bytes::from(vec![0, 0, 0, 42, 0, 0, 0, 0, 2, 4, 5]);
    let before = raw.as_ptr() as usize;
    tx.send(raw).await.unwrap();
    let frame = incoming.next().await.unwrap().unwrap();
    assert_eq!(frame.as_ptr() as usize, before);
    assert_eq!(&frame[..], &[2, 0, 0, 0, 42, 0, 0, 0, 2, 4, 5]);
    let shared = Bytes::from_static(&[0, 0, 0, 42, 0, 0, 0, 0, 2, 4, 5]);
    tx.send(shared.clone()).await.unwrap();
    assert_eq!(incoming.next().await.unwrap().unwrap(), frame);
    assert_eq!(shared[4], 0);
}

// Force cancellation at every possible write boundary without timers.
// A reset can arrive while the server is flushing an earlier response.
struct PausedWriter {
    bytes: Arc<Mutex<Vec<u8>>>,
    stop: usize,
    failed: bool,
}

impl tokio::io::AsyncWrite for PausedWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let left = self.stop - self.bytes.lock().unwrap().len();
        if left == 0 {
            self.stop = usize::MAX;
            if self.failed {
                return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
            }
            cx.waker().wake_by_ref();
            return Poll::Pending;
        }
        let count = left.min(buf.len());
        self.bytes.lock().unwrap().extend_from_slice(&buf[..count]);
        Poll::Ready(Ok(count))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.bytes.lock().unwrap().len() == self.stop {
            self.stop = usize::MAX;
            cx.waker().wake_by_ref();
            return Poll::Pending;
        }
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_flush(cx)
    }
}

#[tokio::test]
async fn cancelled_send_preserves_the_next_frame_from_prefix_through_flush() {
    let payload = Bytes::from_static(b"abc");
    for framed in [false, true] {
        let frame = grpc_dc::Frame::data(42, payload.clone());
        let first = if framed {
            frame.encode().unwrap()
        } else {
            payload.clone()
        };
        for stop in 0..=4 + first.len() {
            let writer = PausedWriter {
                bytes: Default::default(),
                stop,
                failed: false,
            };
            let wire = writer.bytes.clone();
            let dc = grpc_dc::StreamDc::new(tokio::io::empty(), writer);
            let mut sending = if framed {
                dc.send_frame(frame.clone())
            } else {
                dc.send(first.clone())
            };
            assert!(futures_util::poll!(&mut sending).is_pending());
            drop(sending);
            assert_eq!(wire.lock().unwrap().len(), stop);
            dc.send(Bytes::from_static(b"d")).await.unwrap();
            let mut expected = Vec::new();
            if stop != 0 {
                expected.extend_from_slice(&(first.len() as u32).to_be_bytes());
                expected.extend_from_slice(&first);
            }
            expected.extend_from_slice(b"\0\0\0\x01d");
            assert_eq!(
                *wire.lock().unwrap(),
                expected,
                "framed={framed}, stopped after {stop} bytes"
            );
        }
    }
}

#[tokio::test]
async fn close_send_signals_eof_with_live_handles_and_finishes_only_started_frames() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (local, mut peer) = tokio::io::duplex(1024);
    let (rx, tx) = tokio::io::split(local);
    let dc = Arc::new(grpc_dc::StreamDc::new(rx, tx));
    let other = dc.clone();
    dc.close_send().await.unwrap();
    dc.close_send().await.unwrap();
    assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    assert!(other.send(Bytes::from_static(b"x")).await.is_err());
    peer.write_all(b"\0\0\0\x01y").await.unwrap();
    assert_eq!(other.next().await.unwrap().unwrap(), b"y"[..]);

    for stop in [0, 1, 3, 5] {
        let writer = PausedWriter {
            bytes: Default::default(),
            stop,
            failed: false,
        };
        let wire = writer.bytes.clone();
        let dc = grpc_dc::StreamDc::new(tokio::io::empty(), writer);
        let mut sending = dc.send(Bytes::from_static(b"abc"));
        assert!(futures_util::poll!(&mut sending).is_pending());
        drop(sending);
        dc.close_send().await.unwrap();
        let expected: &[u8] = if stop == 0 { b"" } else { b"\0\0\0\x03abc" };
        assert_eq!(*wire.lock().unwrap(), expected);
    }
}

#[tokio::test]
async fn partial_write_error_closes_the_writer() {
    let writer = PausedWriter {
        bytes: Default::default(),
        stop: 2,
        failed: true,
    };
    let wire = writer.bytes.clone();
    let dc = grpc_dc::StreamDc::new(tokio::io::empty(), writer);
    for _ in 0..2 {
        let err = dc.send(Bytes::from_static(b"abc")).await.unwrap_err();
        assert_eq!(err.code, grpc_dc::Code::Unavailable);
    }
    assert_eq!(*wire.lock().unwrap(), [0, 0]);
}

fn oversized_prefix() -> Vec<u8> {
    use grpc_dc::{codec, wire_gen::frame_type};
    let len = (codec::MAX_DATA_PAYLOAD + 1) as u32;
    let mut wire = (len + codec::HEADER_LEN as u32).to_be_bytes().to_vec();
    wire.push(frame_type::DATA);
    wire.extend_from_slice(&73u32.to_be_bytes());
    wire.extend_from_slice(&len.to_be_bytes());
    wire
}

#[tokio::test]
async fn oversized_data_recovery_is_bounded_and_stops_at_the_next_prefix() {
    use grpc_dc::{codec, Code, StreamDc};
    use tokio::io::AsyncReadExt;
    let prefix = oversized_prefix();
    let data = tokio::io::repeat(0).take(codec::MAX_DATA_PAYLOAD as u64 + 1);
    let reader = prefix.as_slice().chain(data).chain(&b"\0\0\0\x02ok"[..]);
    let dc = StreamDc::new(reader, tokio::io::sink());
    assert_eq!(dc.discard_oversized_data().await, None);
    assert_eq!(
        dc.next().await.unwrap().unwrap_err().code,
        Code::ResourceExhausted
    );
    assert_eq!(dc.discard_oversized_data().await, Some(73));
    assert_eq!(dc.discard_oversized_data().await, None);
    assert_eq!(&dc.next().await.unwrap().unwrap()[..], b"ok");
    assert!(dc.next().await.is_none());
}

#[tokio::test]
async fn discard_requires_a_complete_consistent_data_frame() {
    use grpc_dc::{wire_gen::frame_type, Code, StreamDc};
    use tokio::io::AsyncWriteExt;
    use tokio::time::{timeout, Duration};
    let mut mismatch = oversized_prefix();
    *mismatch.last_mut().unwrap() ^= 1;
    let mut headers = oversized_prefix();
    headers[4] = frame_type::HEADERS;
    for wire in [
        u32::MAX.to_be_bytes().to_vec(),
        mismatch,
        headers,
        oversized_prefix(),
    ] {
        // Leave the writer open. An invalid length or kind must fail without
        // waiting for the body. Cancelling a valid drain must close the reader.
        let (mut peer, reader) = tokio::io::duplex(128);
        peer.write_all(&wire).await.unwrap();
        let dc = StreamDc::new(reader, tokio::io::sink());
        assert_eq!(
            dc.next().await.unwrap().unwrap_err().code,
            Code::ResourceExhausted
        );
        let discarded = timeout(Duration::from_millis(200), dc.discard_oversized_data()).await;
        if wire == oversized_prefix() {
            assert!(discarded.is_err());
        } else {
            assert_eq!(discarded.unwrap(), None);
        }
        assert!(dc.next().await.is_none());
    }
    let wire = oversized_prefix();
    let dc = StreamDc::new(wire.as_slice(), tokio::io::sink());
    assert_eq!(
        dc.next().await.unwrap().unwrap_err().code,
        Code::ResourceExhausted
    );
    assert_eq!(dc.discard_oversized_data().await, None);
    assert!(dc.next().await.is_none());
}

// A reset can cancel the last handler, with no later send to complete
// the record. Reproduce EOF before returning to the Tokio runtime.
async fn eof_after_cancel(wrap: impl Fn(Arc<dyn DcTransport>) -> Arc<dyn DcTransport>) {
    let frame = grpc_dc::Frame::data(1, Bytes::from_static(b"abc"));
    let encoded = frame.encode().unwrap();
    let mut record = (encoded.len() as u32).to_be_bytes().to_vec();
    record.extend_from_slice(&encoded);
    for stop in (1..=record.len()).chain([0]) {
        let writer = PausedWriter {
            bytes: Default::default(),
            stop,
            failed: false,
        };
        let wire = writer.bytes.clone();
        let dc = Arc::new(grpc_dc::StreamDc::new(tokio::io::empty(), writer));
        let mut sending = dc.send_frame(frame.clone());
        assert!(futures_util::poll!(&mut sending).is_pending());
        drop(sending);
        grpc_dc::Server::serve(wrap(dc.clone()), vec![]).await;
        let expected: &[u8] = if stop == 0 { &[] } else { &record };
        assert_eq!(*wire.lock().unwrap(), expected, "cancel at {stop}");
        assert!(dc.send(Bytes::from_static(b"late")).await.is_err());
    }
}

#[tokio::test]
async fn endpoint_eof_finishes_the_last_cancelled_write() {
    eof_after_cancel(|dc| dc).await;
}

#[tokio::test]
async fn dcs1_endpoint_eof_reaches_the_writer() {
    use grpc_dc::dcs1::{Dcs1Schema, Dcs1Transport};
    eof_after_cancel(|dc| {
        let schema =
            Dcs1Schema::new(include_bytes!("../../fixtures/echo_descriptor_set.bin")).unwrap();
        Arc::new(Dcs1Transport::new(dc, schema))
    })
    .await;
}

#[cfg(feature = "connect")]
#[tokio::test]
async fn connect_endpoint_eof_reaches_the_writer() {
    eof_after_cancel(grpc_dc::connect_server::connect_server_transport).await;
}

#[tokio::test]
async fn endpoint_shutdown_is_bounded_when_the_peer_stops_reading() {
    use grpc_dc::{Code, Endpoint, StreamDc, StreamIdParity};
    use tokio::time::{timeout, Duration};
    let (writer, _reader) = tokio::io::duplex(4);
    let dc = Arc::new(StreamDc::new(tokio::io::empty(), writer));
    let mut sending = dc.send(Bytes::from_static(b"abc"));
    assert!(futures_util::poll!(&mut sending).is_pending());
    drop(sending);
    let ep = Endpoint::new(dc, StreamIdParity::Even);
    let status = timeout(Duration::from_secs(3), ep.run_with_status())
        .await
        .expect("stalled shutdown");
    assert_eq!(status.code, Code::Unavailable);
    assert!(
        status.message.contains("IPC shutdown timed out"),
        "{status:?}"
    );
}

#[tokio::test]
async fn endpoint_reports_send_failure_without_hiding_an_earlier_read_error() {
    use grpc_dc::{Endpoint, StreamDc, StreamIdParity};
    for (input, cause) in [
        (&b""[..], "stream flush"),
        (&b"\0"[..], "truncated IPC frame"),
    ] {
        let (writer, reader) = tokio::io::duplex(2);
        let dc = Arc::new(StreamDc::new(input, writer));
        let mut sending = dc.send(Bytes::from_static(b"abc"));
        assert!(futures_util::poll!(&mut sending).is_pending());
        drop(sending);
        drop(reader);
        let ep = Endpoint::new(dc, StreamIdParity::Even);
        let status = ep.run_with_status().await;
        assert!(status.message.contains(cause), "{status:?}");
    }
}

#[test]
fn immediately_ready_ipc_shutdown_needs_no_timer() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        let dc = Arc::new(grpc_dc::StreamDc::new(
            tokio::io::empty(),
            tokio::io::sink(),
        ));
        grpc_dc::Server::serve(dc.clone(), vec![]).await;
        assert!(dc.send(Bytes::from_static(b"late")).await.is_err());
    });
}
