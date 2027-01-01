//! HTTP/2 + HPACK robustness corpus for the homegrown stack
//! (grpc_dc::http2): hostile inputs must error or be ignored,
//! never panic, hang, or overrun flow-control windows; well-
//! formed edge cases (CONTINUATION chains, padding, priority
//! fields) must decode exactly. Connection-level cases run
//! accept_h2 over an in-memory duplex against a raw frame
//! writer, so no sockets are involved.

use futures_util::StreamExt;
use grpc_dc::http2::{
    accept_h2, frame_type_h2, H2Event, H2ServerConn, H2Stream, HpackDecoder, HpackEncoder,
    H2_PREFACE,
};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

// ---------------------------------------------------------------------------
// HPACK decoder corpus
// ---------------------------------------------------------------------------

fn decode(block: &[u8]) -> Result<Vec<(String, String)>, grpc_dc::Status> {
    HpackDecoder::default().decode(block)
}

#[test]
fn hpack_index_zero_and_out_of_range_are_errors() {
    assert!(decode(&[0x80]).is_err(), "index 0 is reserved");
    assert!(decode(&[0xff, 0x01]).is_err(), "index 128 names nothing");
}

#[test]
fn hpack_truncated_inputs_are_errors() {
    assert!(decode(&[0xff]).is_err(), "truncated prefixed int");
    // Literal, incremental indexing; name string promises 5
    // bytes and delivers 2.
    assert!(decode(&[0x40, 0x05, b'a', b'b']).is_err(), "truncated string");
    // Huffman-coded name string longer than the block.
    assert!(decode(&[0x40, 0x84, 0xff]).is_err(), "truncated huffman string");
}

#[test]
fn hpack_malformed_huffman_is_error() {
    // A name string consisting of the EOS symbol (30 one-bits)
    // must be rejected, not decoded as data.
    assert!(decode(&[0x40, 0x84, 0xff, 0xff, 0xff, 0xff]).is_err(), "EOS in string");
    // Non-EOS padding: 0x00 decodes a symbol but leaves zero
    // padding bits instead of a prefix of EOS.
    let bad_pad = decode(&[0x40, 0x81, 0x00]);
    assert!(bad_pad.is_err(), "bad huffman padding must error: {bad_pad:?}");
}

#[test]
fn hpack_oversized_int_is_error() {
    // Literal without indexing, then an integer with a dozen
    // continuation bytes: the decoder must stop, not overflow.
    let mut block = vec![0x0f];
    block.extend_from_slice(&[0xff; 12]);
    block.push(0x01);
    assert!(decode(&block).is_err(), "oversized prefixed int");
}

#[test]
fn hpack_dynamic_table_roundtrip_and_eviction() {
    let mut dec = HpackDecoder::default();
    // Incremental indexing: name = static 5 (":path"), value "/x".
    let headers = dec.decode(&[0x45, 0x02, b'/', b'x']).unwrap();
    assert_eq!(headers, vec![(":path".to_string(), "/x".to_string())]);
    // First dynamic entry is index 62.
    let headers = dec.decode(&[0xbe]).unwrap();
    assert_eq!(headers, vec![(":path".to_string(), "/x".to_string())]);
    // Dynamic table size update to 0 evicts; index 62 then fails.
    assert!(dec.decode(&[0x20]).unwrap().is_empty());
    assert!(dec.decode(&[0xbe]).is_err(), "evicted dynamic index");
}

#[test]
fn hpack_encoder_decoder_roundtrip() {
    let headers = vec![
        (":method".to_string(), "POST".to_string()),
        (":path".to_string(), "/echo.Echo/Unary".to_string()),
        ("content-type".to_string(), "application/grpc".to_string()),
        ("x-custom".to_string(), "some value".to_string()),
    ];
    let block = HpackEncoder::encode(&headers);
    let decoded = decode(&block).unwrap();
    assert_eq!(decoded, headers);
}

// ---------------------------------------------------------------------------
// Raw connection corpus (accept_h2 over a duplex)
// ---------------------------------------------------------------------------

const SETTINGS: u8 = frame_type_h2::SETTINGS as u8;
const HEADERS: u8 = frame_type_h2::HEADERS as u8;
const CONTINUATION: u8 = frame_type_h2::CONTINUATION as u8;
const DATA: u8 = frame_type_h2::DATA as u8;
const WINDOW_UPDATE: u8 = frame_type_h2::WINDOW_UPDATE as u8;

fn frame(ty: u8, flags: u8, stream_id: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + payload.len());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes()[1..]);
    out.push(ty);
    out.push(flags);
    out.extend_from_slice(&stream_id.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn request_block(path: &str) -> Vec<u8> {
    HpackEncoder::encode(&vec![
        (":method".into(), "POST".into()),
        (":path".into(), path.into()),
        (":scheme".into(), "http".into()),
        ("content-type".into(), "application/grpc".into()),
    ])
}

struct Client {
    side: DuplexStream,
}

impl Client {
    // Preface + empty SETTINGS, then consume the server's
    // SETTINGS and connection WINDOW_UPDATE so subsequent
    // reads are aligned to frames the test cares about.
    async fn handshake(&mut self) {
        self.side.write_all(H2_PREFACE).await.unwrap();
        self.side.write_all(&frame(SETTINGS, 0, 0, &[])).await.unwrap();
        self.side.flush().await.unwrap();
        let _ = self.read_frame().await;
        let _ = self.read_frame().await;
    }

    async fn write(&mut self, bytes: &[u8]) {
        self.side.write_all(bytes).await.unwrap();
        self.side.flush().await.unwrap();
    }

    async fn read_frame(&mut self) -> (u8, u8, u32, Vec<u8>) {
        let mut head = [0u8; 9];
        self.side.read_exact(&mut head).await.unwrap();
        let len = ((head[0] as usize) << 16) | ((head[1] as usize) << 8) | head[2] as usize;
        let mut payload = vec![0u8; len];
        self.side.read_exact(&mut payload).await.unwrap();
        (
            head[3],
            head[4],
            u32::from_be_bytes([head[5], head[6], head[7], head[8]]) & 0x7fff_ffff,
            payload,
        )
    }

    // Sum DATA payload bytes until `want` arrive, the deadline
    // passes, or a non-DATA frame shows up.
    async fn collect_data(&mut self, want: usize, deadline: Duration) -> usize {
        let mut got = 0usize;
        let end = tokio::time::Instant::now() + deadline;
        while got < want {
            let Some(remaining) = end.checked_duration_since(tokio::time::Instant::now()) else {
                break;
            };
            match tokio::time::timeout(remaining, self.read_frame()).await {
                Ok((DATA, _, _, payload)) => got += payload.len(),
                Ok(_) => {}
                Err(_) => break,
            }
        }
        got
    }
}

async fn pair() -> (Client, H2ServerConn) {
    let (client_side, server_side) = tokio::io::duplex(1024 * 1024);
    let mut client = Client { side: client_side };
    let server_join = tokio::spawn(accept_h2(server_side));
    client.handshake().await;
    let server = server_join.await.unwrap().unwrap();
    (client, server)
}

async fn next_stream(server: &mut H2ServerConn) -> H2Stream {
    tokio::time::timeout(Duration::from_secs(5), server.incoming.next())
        .await
        .expect("stream within timeout")
        .expect("incoming stream")
}

async fn expect_headers(stream: &H2Stream) -> Vec<(String, String)> {
    match tokio::time::timeout(Duration::from_secs(5), stream.next_event())
        .await
        .expect("headers within timeout")
    {
        Some(H2Event::Headers { headers, .. }) => headers,
        other => panic!("expected Headers, got {other:?}"),
    }
}

fn path_of(headers: &[(String, String)]) -> String {
    headers
        .iter()
        .find(|(k, _)| k == ":path")
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

#[tokio::test]
async fn continuation_chain_reassembles_one_header_block() {
    let (mut client, mut server) = pair().await;
    let block = request_block("/echo.Echo/Unary");
    let third = block.len() / 3;
    // HEADERS without END_HEADERS, then two CONTINUATION frames;
    // the split points land mid-string on purpose.
    client.write(&frame(HEADERS, 0x1, 1, &block[..third])).await;
    client.write(&frame(CONTINUATION, 0x0, 1, &block[third..2 * third])).await;
    client.write(&frame(CONTINUATION, 0x4, 1, &block[2 * third..])).await;
    let stream = next_stream(&mut server).await;
    let headers = expect_headers(&stream).await;
    assert_eq!(path_of(&headers), "/echo.Echo/Unary");
}

#[tokio::test]
async fn padded_and_priority_headers_and_padded_data_decode() {
    let (mut client, mut server) = pair().await;
    let block = request_block("/echo.Echo/Unary");
    // HEADERS with PADDED | PRIORITY | END_HEADERS: pad-length
    // byte, 5 priority bytes, block, 4 padding bytes.
    let mut payload = vec![4u8];
    payload.extend_from_slice(&[0, 0, 0, 1, 16]);
    payload.extend_from_slice(&block);
    payload.extend_from_slice(&[0, 0, 0, 0]);
    client.write(&frame(HEADERS, 0x8 | 0x20 | 0x4, 1, &payload)).await;
    let stream = next_stream(&mut server).await;
    assert_eq!(path_of(&expect_headers(&stream).await), "/echo.Echo/Unary");

    // PADDED DATA: pad-length byte, real payload, 3 pad bytes.
    let mut data = vec![3u8];
    data.extend_from_slice(b"hello");
    data.extend_from_slice(&[0, 0, 0]);
    client.write(&frame(DATA, 0x8 | 0x1, 1, &data)).await;
    match tokio::time::timeout(Duration::from_secs(5), stream.next_event())
        .await
        .expect("data within timeout")
    {
        Some(H2Event::Data { data, end_stream }) => {
            assert_eq!(data.as_ref(), b"hello");
            assert!(end_stream);
        }
        other => panic!("expected Data, got {other:?}"),
    }
}

#[tokio::test]
async fn malformed_hpack_block_drops_stream_but_connection_survives() {
    let (mut client, mut server) = pair().await;
    // 0xff starts an indexed field whose integer never ends.
    client.write(&frame(HEADERS, 0x4 | 0x1, 1, &[0xff])).await;
    let nothing = tokio::time::timeout(Duration::from_millis(300), server.incoming.next()).await;
    assert!(!matches!(nothing, Ok(Some(_))), "malformed block must not deliver a stream");
    // The connection must still serve the next stream.
    client
        .write(&frame(HEADERS, 0x4 | 0x1, 3, &request_block("/echo.Echo/Unary")))
        .await;
    let stream = next_stream(&mut server).await;
    assert_eq!(path_of(&expect_headers(&stream).await), "/echo.Echo/Unary");
}

#[tokio::test]
async fn unknown_frames_and_partial_frames_do_not_wedge() {
    let (mut client, mut server) = pair().await;
    // Unknown frame type with a small payload: ignored.
    client.write(&frame(0xff, 0, 0, &[1, 2, 3])).await;
    // A HEADERS frame header promising 100 payload bytes, of
    // which only 5 arrive: nothing may be delivered from it.
    let mut partial = frame(HEADERS, 0x4, 1, &request_block("/x"));
    partial.truncate(9 + 5);
    // Fix the declared length back up to 100 for the promise.
    partial[0] = 0;
    partial[1] = 0;
    partial[2] = 100;
    client.write(&partial).await;
    let nothing = tokio::time::timeout(Duration::from_millis(300), server.incoming.next()).await;
    assert!(!matches!(nothing, Ok(Some(_))), "partial frame must not deliver a stream");
}

async fn expect_goaway(client: &mut Client, expected: u32) {
    // Skip any SETTINGS ack / WINDOW_UPDATE frames still in
    // flight from the handshake; the GOAWAY must follow.
    let payload = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (ty, _, id, payload) = client.read_frame().await;
            if ty == frame_type_h2::GOAWAY as u8 {
                assert_eq!(id, 0);
                break payload;
            }
        }
    })
    .await
    .expect("GOAWAY within timeout");
    assert_eq!(payload.len(), 8);
    assert_eq!(
        u32::from_be_bytes(payload[4..8].try_into().unwrap()),
        expected,
    );
}

#[tokio::test]
async fn interleaved_frame_during_header_block_is_connection_error() {
    let (mut client, mut server) = pair().await;
    let block = request_block("/echo.Echo/Unary");
    // HEADERS without END_HEADERS opens a block; a PING in the
    // middle of it is a connection error (RFC 7540 4.3).
    client.write(&frame(HEADERS, 0x0, 1, &block[..4])).await;
    client.write(&frame(frame_type_h2::PING as u8, 0, 0, &[1, 2, 3, 4, 5, 6, 7, 8])).await;
    expect_goaway(&mut client, grpc_dc::http2::error_h2::PROTOCOL_ERROR).await;
    // Either the incoming channel closes with the connection
    // or it stays open but silent; it must never yield a stream.
    let nothing = tokio::time::timeout(Duration::from_millis(300), server.incoming.next()).await;
    assert!(!matches!(nothing, Ok(Some(_))), "no stream from a broken block");
}

#[tokio::test]
async fn stray_continuation_is_connection_error() {
    let (mut client, mut server) = pair().await;
    // CONTINUATION with no open header block (RFC 7540 6.10).
    client.write(&frame(CONTINUATION, 0x4, 1, &request_block("/x"))).await;
    expect_goaway(&mut client, grpc_dc::http2::error_h2::PROTOCOL_ERROR).await;
    let nothing = tokio::time::timeout(Duration::from_millis(300), server.incoming.next()).await;
    assert!(!matches!(nothing, Ok(Some(_))), "stray CONTINUATION must not deliver a stream");
}

#[tokio::test]
async fn send_data_respects_peer_flow_control_window() {
    let (mut client, mut server) = pair().await;
    // Shrink the server's send window: INITIAL_WINDOW_SIZE
    // 16384 in a client SETTINGS frame before the stream opens.
    let mut settings = Vec::new();
    settings.extend_from_slice(&4u16.to_be_bytes());
    settings.extend_from_slice(&16384u32.to_be_bytes());
    client.write(&frame(SETTINGS, 0, 0, &settings)).await;
    client
        .write(&frame(HEADERS, 0x4 | 0x1, 1, &request_block("/echo.Echo/Unary")))
        .await;
    let stream = next_stream(&mut server).await;
    let _ = expect_headers(&stream).await;

    let payload = vec![b'x'; 40_000];
    let sender = {
        let stream = stream.clone();
        tokio::spawn(async move { stream.send_data(payload.into(), false).await })
    };
    // Exactly one window (16384) may arrive before any
    // WINDOW_UPDATE; flow-control abuse must not overrun it.
    let first = client.collect_data(40_000, Duration::from_millis(700)).await;
    assert_eq!(first, 16_384, "sender must stop at the peer window");
    // Open stream + connection windows by another window.
    for id in [1u32, 0] {
        client
            .write(&frame(WINDOW_UPDATE, 0, id, &16384u32.to_be_bytes()))
            .await;
    }
    let second = client.collect_data(40_000 - 16_384, Duration::from_secs(5)).await;
    assert_eq!(second, 16_384, "one more window flows after WINDOW_UPDATE");
    // Final top-up releases the tail.
    for id in [1u32, 0] {
        client
            .write(&frame(WINDOW_UPDATE, 0, id, &16384u32.to_be_bytes()))
            .await;
    }
    let third = client.collect_data(40_000 - 32_768, Duration::from_secs(5)).await;
    assert_eq!(third, 7_232, "tail flows after the final WINDOW_UPDATE");
    sender.await.unwrap().unwrap();
}

async fn raw_server() -> (Client, grpc_dc::http2::H2ClientConn) {
    let (wire, socket) = tokio::io::duplex(128 * 1024);
    let conn = grpc_dc::http2::H2ClientConn::from_stream(socket).await.unwrap();
    let mut peer = Client { side: wire };
    let mut preface = [0; 24];
    peer.side.read_exact(&mut preface).await.unwrap();
    assert_eq!(&preface, H2_PREFACE);
    (peer, conn)
}

#[tokio::test]
async fn client_setup_has_one_settings_and_counts_every_emitted_frame() {
    let (mut peer, conn) = raw_server().await;
    let (ty, flags, id, settings) = peer.read_frame().await;
    assert_eq!((ty, flags, id), (SETTINGS, 0, 0));
    assert!(!settings.is_empty());
    let (ty, flags, id, update) = peer.read_frame().await;
    assert_eq!((ty, flags, id), (WINDOW_UPDATE, 0, 0));
    assert_eq!(update.len(), 4);
    peer.write(&frame(SETTINGS, 0, 0, &[])).await;
    assert_eq!(peer.read_frame().await, (SETTINGS, 1, 0, vec![]));
    assert_eq!(conn.stats().frames_sent, 3);
    assert_eq!(conn.stats().frames_received, 1);
    let stream = conn.open_stream();
    stream.send_message(b"hello").await.unwrap();
    let (ty, flags, id, payload) = peer.read_frame().await;
    assert_eq!((ty, flags, id), (DATA, 0, 1));
    assert_eq!(payload.len(), 10);
    assert_eq!(conn.stats().frames_sent, 4);
    assert_eq!(conn.stats().streams_opened, 1);
    let wire = conn.wire_stats();
    assert_eq!(wire.bytes_sent, (4 * 9 + settings.len() + update.len() + payload.len()) as u64);
    assert_eq!(wire.bytes_received, 9);
    assert_eq!(wire.active_streams, 1);
    assert_eq!(conn.link_stats().http2.unwrap(), wire.totals);
    assert!(conn.link_stats().tcp.is_none());
    peer.write(&frame(frame_type_h2::RST_STREAM as u8, 0, 1, &8u32.to_be_bytes())).await;
    assert!(matches!(stream.next_event().await, Some(H2Event::Rst(8))));
    let wire = conn.wire_stats();
    assert_eq!(wire.bytes_received, 9 + 9 + 4);
    assert_eq!(wire.active_streams, 0);
    assert_eq!(wire.resets_received, 1);
    assert!(stream.send_message(b"cancelled").await.is_err());
}

#[tokio::test]
async fn stream_registration_clears_on_last_handle_or_reset() {
    let (_peer, conn) = raw_server().await;
    for _ in 0..10_000 {
        let stream = conn.open_stream();
        let other = stream.clone();
        drop(stream);
        assert_eq!(conn.wire_stats().active_streams, 1);
        drop(other);
        assert_eq!(conn.wire_stats().active_streams, 0);
    }
    let stream = conn.open_stream();
    stream.reset(8);
    assert_eq!(conn.wire_stats().active_streams, 0);
    assert_eq!(conn.stats().streams_opened, 10_001);
    assert!(stream.send_data(bytes::Bytes::new(), true).await.is_err());
}

#[tokio::test]
async fn closing_the_connection_releases_the_wire_after_the_last_active_stream() {
    let (mut peer, conn) = raw_server().await;
    let stream = conn.open_stream();
    drop(conn);
    stream.send_message(b"last").await.unwrap();
    drop(stream);
    let mut wire = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), peer.side.read_to_end(&mut wire))
        .await.expect("reader and writer tasks retained their socket").unwrap();
    assert!(wire.ends_with(b"last"), "queued writes must drain");
}

#[tokio::test]
async fn flow_control_waits_end_on_reset_or_connection_close() {
    for reset in [true, false] {
        let (mut peer, mut server) = pair().await;
        // Give the server a window of exactly one byte.
        peer.write(&frame(SETTINGS, 0, 0, &[0, 4, 0, 0, 0, 1])).await;
        peer.write(&frame(HEADERS, 4, 1, &request_block("/svc/slow"))).await;
        let stream = next_stream(&mut server).await;
        let _ = expect_headers(&stream).await;
        let task = tokio::spawn(async move { stream.send_data(bytes::Bytes::from_static(b"hi"), true).await });
        assert_eq!(peer.collect_data(1, Duration::from_secs(1)).await, 1);
        if reset {
            peer.write(&frame(frame_type_h2::RST_STREAM as u8, 0, 1, &8u32.to_be_bytes())).await;
        } else {
            drop(peer);
        }
        let result = tokio::time::timeout(Duration::from_secs(1), task)
            .await.expect("window waiter stayed asleep after close").unwrap();
        assert!(result.is_err());
    }
}

#[tokio::test]
async fn failed_write_does_not_count_or_strand_the_reader() {
    let (mut tx, input) = tokio::io::duplex(4096);
    let (output, side) = tokio::io::duplex(4096);
    let conn = grpc_dc::http2::H2ClientConn::from_stream(tokio::io::join(input, output)).await.unwrap();
    let mut peer = Client { side };
    peer.side.read_exact(&mut [0; 24]).await.unwrap();
    tx.write_all(&frame(SETTINGS, 0, 0, &[])).await.unwrap();
    loop {
        let (ty, flags, _, _) = peer.read_frame().await;
        if ty == SETTINGS && flags == 1 { break; }
    }
    let before = conn.stats();
    drop(peer); // tx stays open, so only the writer can signal failure.
    let stream = conn.open_stream();
    stream.send_message(b"write fails").await.unwrap();
    let event = tokio::time::timeout(Duration::from_secs(1), stream.next_event()).await
        .expect("reader remained open after failed write");
    assert!(matches!(event, Some(H2Event::Closed)));
    assert_eq!(before.frames_sent, conn.stats().frames_sent);
    assert!(stream.send_message(b"already closed").await.is_err());
    assert!(matches!(conn.open_stream().next_event().await, Some(H2Event::Closed)));
}

#[tokio::test]
async fn a_stalled_stream_is_reset_without_blocking_a_neighbor() {
    let (mut peer, mut server) = pair().await;
    peer.write(&frame(HEADERS, 4, 1, &request_block("/svc/slow"))).await;
    let slow = next_stream(&mut server).await;
    expect_headers(&slow).await;
    // Zero-length DATA consumes event capacity, but no stream credit.
    let empty = frame(DATA, 0, 1, &[]);
    peer.write(&empty.repeat(grpc_dc::endpoint::MAX_QUEUED_FRAMES + 1)).await;
    let reset = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let (ty, _, id, code) = peer.read_frame().await;
            if ty == frame_type_h2::RST_STREAM as u8 {
                assert_eq!(id, 1);
                return code;
            }
        }
    }).await.expect("stalled stream retained the entire queue");
    assert_eq!(reset, grpc_dc::http2::error_h2::ENHANCE_YOUR_CALM.to_be_bytes());
    peer.write(&frame(HEADERS, 5, 3, &request_block("/svc/healthy"))).await;
    let healthy = next_stream(&mut server).await;
    assert_eq!(path_of(&expect_headers(&healthy).await), "/svc/healthy");
    assert!(matches!(slow.next_event().await, Some(H2Event::Rst(_))));
    assert_eq!(server.wire_stats().active_streams, 1);
}

#[tokio::test]
async fn new_stream_limit_recovers_after_handles_are_released() {
    let (_peer, conn) = raw_server().await;
    let slots: Vec<_> = (0..grpc_dc::endpoint::MAX_ACTIVE_STREAMS)
        .map(|_| conn.open_stream()).collect();
    let extra = conn.open_stream();
    assert!(extra.send_message(b"over limit").await.is_err());
    assert!(matches!(extra.next_event().await,
        Some(H2Event::Rst(grpc_dc::http2::error_h2::REFUSED_STREAM))));
    drop(slots);
    assert_eq!(conn.wire_stats().active_streams, 0);
    conn.open_stream().send_message(b"recovered").await.unwrap();
}

#[tokio::test]
async fn a_stalled_writer_has_bounded_admission() {
    let (_peer, conn) = raw_server().await;
    let stream = conn.open_stream();
    let mut refused = false;
    // No await while filling the queue, so the writer cannot drain it.
    for _ in 0..=grpc_dc::endpoint::MAX_QUEUED_FRAMES {
        if let Err(s) = stream.send_headers(vec![("x".into(), "a".into())], false) {
            assert_eq!(s.code, grpc_dc::Code::ResourceExhausted);
            refused = true;
            break;
        }
    }
    assert!(refused, "writer accepted an unbounded number of frames");
}

#[tokio::test]
async fn receiving_tracks_pending_payload_and_returns_stream_credit_only_on_consumption() {
    let (mut peer, mut server) = pair().await;
    peer.write(&frame(HEADERS, 4, 1, &request_block("/svc/credit"))).await;
    let stream = next_stream(&mut server).await;
    expect_headers(&stream).await;
    // Four flow-controlled bytes. The application sees only the one
    // unpadded byte. A PING reply marks completion of prior frame handling.
    peer.write(&frame(DATA, 8, 1, &[2, b'x', 0, 0])).await;
    let ping = frame_type_h2::PING as u8;
    peer.write(&frame(ping, 0, 0, b"12345678")).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut seen_connection_update = false;
        loop {
            let (ty, flags, id, body) = peer.read_frame().await;
            if ty == ping && flags == 1 { break; }
            if ty == WINDOW_UPDATE {
                assert_eq!(id, 0, "peer saw stream credit before application read");
                assert_eq!(body, 4u32.to_be_bytes());
                seen_connection_update = true;
            }
        }
        assert!(seen_connection_update);
        let stats = server.wire_stats();
        assert_eq!((stats.pending_events, stats.pending_read_bytes), (1, 1));
        match stream.next_event().await {
            Some(H2Event::Data {data, ..}) => assert_eq!(data.as_ref(), b"x"),
            other => panic!("expected DATA, got {other:?}"),
        }
        let stats = server.wire_stats();
        assert_eq!((stats.pending_events, stats.pending_read_bytes), (0, 0));
        assert_eq!(peer.read_frame().await, (WINDOW_UPDATE, 0, 1, 4u32.to_be_bytes().to_vec()));
    }).await.expect("window update sequence");
}

#[tokio::test]
async fn stream_reset_codes_are_not_grpc_status_numbers() {
    use grpc_dc::http2::reset_code;
    use grpc_dc::Code::{Cancelled, Internal, PermissionDenied, ResourceExhausted, Unavailable, Unknown};
    // Expected results from grpc-go's transport, independent of codegen.
    for (error, status) in [
        Internal, Internal, Internal, ResourceExhausted, Internal, Internal, Internal,
        Unavailable, Cancelled, Internal, Internal, ResourceExhausted, PermissionDenied, Internal,
    ].into_iter().enumerate() {
        assert_eq!(reset_code(error as u32), status);
    }
    for extension in [14, 0x108, u32::MAX] {
        assert_eq!(reset_code(extension), Unknown);
    }

    if let Ok(cases) = std::env::var("GRPC_DC_HTTP2_RESETS") {
        use grpc_dc::{http2::proxy::serve_dc_to_http2, loopback_pair, Channel};
        use std::sync::Arc;
        let (a, b) = loopback_pair();
        let channel = Channel::new(Arc::new(a));
        let mut cases = cases.split(',');
        let addr = cases.next().unwrap().to_owned();
        let proxy = tokio::spawn(async move { serve_dc_to_http2(Arc::new(b), &addr).await });
        for (index, expected) in cases.enumerate() {
            let call = channel.unary::<Vec<u8>, Vec<u8>>("/echo.Echo/Unary", Vec::new());
            let err = tokio::time::timeout(Duration::from_secs(5), call).await.unwrap().unwrap_err();
            assert_eq!(err.code as u32, expected.parse::<u32>().unwrap(), "reset {index}");
        }
        proxy.abort();
    }
}

#[test]
fn dynamic_table_and_decoded_fields_stay_within_their_budgets() {
    use grpc_dc::{codec::MAX_DATA_PAYLOAD, Code};
    let mut decoder = HpackDecoder::default();
    // A 4096-byte entry, accounting for the :path name and the RFC's
    // 32 bytes per field. Each subsequent indexed field costs one byte.
    let mut literal = vec![0x45, 0x7f, 0xdc, 0x1e];
    literal.resize(4 + 4059, b'x');
    decoder.decode(&literal).unwrap();
    let count = MAX_DATA_PAYLOAD / 4096;
    assert_eq!(decoder.decode(&vec![0xbe; count]).unwrap().len(), count);
    let over = decoder.decode(&vec![0xbe; count + 1]);
    assert_eq!(over.err().map(|s| s.code), Some(Code::ResourceExhausted));
    assert!(decoder.decode(&[0x3f, 0xe1, 0x1f]).is_ok()); // 4096
    assert!(decoder.decode(&[0x3f, 0xe2, 0x1f]).is_err()); // 4097
}

#[tokio::test]
async fn a_continuation_belongs_to_one_stream() {
    let (mut client, mut server) = pair().await;
    client.write(&frame(HEADERS, 0, 1, &request_block("/echo.Echo/Unary"))).await;
    client.write(&frame(CONTINUATION, 4, 3, &[])).await;
    expect_goaway(&mut client, grpc_dc::http2::error_h2::PROTOCOL_ERROR).await;
    assert!(server.incoming.next().await.is_none());
}

#[tokio::test]
async fn accumulated_header_block_has_a_byte_limit() {
    let (mut client, mut server) = pair().await;
    let fragment = vec![b'v'; 16 * 1024];
    client.write(&frame(HEADERS, 0, 1, &fragment)).await;
    for _ in 1..grpc_dc::codec::MAX_DATA_PAYLOAD / fragment.len() {
        client.write(&frame(CONTINUATION, 0, 1, &fragment)).await;
    }
    client.write(&frame(CONTINUATION, 4, 1, b"v")).await;
    expect_goaway(&mut client, grpc_dc::http2::error_h2::ENHANCE_YOUR_CALM).await;
    assert!(server.incoming.next().await.is_none());
}

#[test]
fn a_grpc_message_may_span_more_than_one_http2_frame() {
    use grpc_dc::{codec::MAX_DATA_PAYLOAD, http2::LpmParser, Code};
    let mut parser = LpmParser::default();
    let mut prefix = vec![0];
    prefix.extend_from_slice(&(MAX_DATA_PAYLOAD as u32).to_be_bytes());
    assert!(parser.push(&prefix).unwrap().is_empty());
    let chunk = vec![7; 16384];
    for _ in 1..MAX_DATA_PAYLOAD / chunk.len() {
        assert!(parser.push(&chunk).unwrap().is_empty());
    }
    let result = parser.push(&chunk).unwrap();
    assert_eq!(result[0].len(), MAX_DATA_PAYLOAD);
    parser.finish().unwrap();
    prefix[4] += 1;
    assert_eq!(parser.push(&prefix).unwrap_err().code, Code::ResourceExhausted);
}
