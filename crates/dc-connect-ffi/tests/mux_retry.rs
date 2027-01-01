//! The caller may retry any operation after -2 using the same mux.
// SAFETY: Peer owns a unique live handle until Drop. Calls are synchronous
// and the slices, output counters and terminated literals outlive each call.
use dc_connect::*;
use std::ptr;

struct Peer(*mut dc_connect_mux);

impl Drop for Peer {
    fn drop(&mut self) {
        unsafe { dc_connect_mux_free(self.0) };
    }
}

fn open(client: &Peer) -> (u32, Vec<u8>) {
    let mut stream = 0;
    let mut frame = vec![0; 1024];
    let n = unsafe {
        dc_connect_mux_open_stream(
            client.0,
            c"{\"path\":\"/echo.Echo/Bidi\"}".as_ptr(),
            &mut stream,
            frame.as_mut_ptr(),
            frame.len(),
        )
    };
    assert!(n > 0);
    frame.truncate(n as usize);
    (stream, frame)
}

fn receive(peer: &Peer, frame: &[u8], stream: u32, kind: u8) {
    let mut id = 77;
    let mut event = 99;
    let mut payload = [0x81; 1024];
    let message = |id: &mut u32, event: &mut u8, payload: &mut [u8]| unsafe {
        dc_connect_mux_on_message(
            peer.0,
            frame.as_ptr(),
            frame.len(),
            id,
            event,
            payload.as_mut_ptr(),
            payload.len(),
        )
    };
    assert_eq!(message(&mut id, &mut event, &mut payload[..1]), -2);
    assert_eq!((id, event, payload[0]), (77, 99, 0x81));
    assert!(message(&mut id, &mut event, &mut payload) > 0);
    assert_eq!((id, event), (stream, kind));
}

#[test]
fn open_and_close_probes_do_not_advance_streams() {
    let client = Peer(dc_connect_mux_new(1));
    let mut id = 77;
    let mut buf = [0x42; 1];
    for _ in 0..3 {
        assert_eq!(
            unsafe {
                dc_connect_mux_open_stream(client.0, c"{}".as_ptr(), &mut id, buf.as_mut_ptr(), 1)
            },
            -2
        );
        assert_eq!((id, buf[0]), (77, 0x42));
    }
    assert_eq!(open(&client).0, 1);
    assert_eq!(open(&client).0, 3);
    let mut ids = [0, 0];
    assert_eq!(
        unsafe { dc_connect_mux_on_close(client.0, ids.as_mut_ptr(), 1) },
        -2
    );
    assert_eq!(ids, [0, 0]);
    assert_eq!(
        unsafe { dc_connect_mux_on_close(client.0, ids.as_mut_ptr(), 2) },
        2
    );
    assert_eq!(ids, [1, 3]);
    assert_eq!(
        unsafe { dc_connect_mux_on_close(client.0, ids.as_mut_ptr(), 2) },
        0
    );
}

#[test]
fn on_close_preserves_every_pending_id() {
    let client = Peer(dc_connect_mux_new(1));
    for _ in 0..1100 {
        open(&client);
    }
    let mut ids = vec![0; 1100];
    assert_eq!(
        unsafe { dc_connect_mux_on_close(client.0, ids.as_mut_ptr(), 1024) },
        -2
    );
    assert_eq!(
        unsafe { dc_connect_mux_on_close(client.0, ids.as_mut_ptr(), ids.len()) },
        1100
    );
    assert_eq!(ids, (1..2200).step_by(2).collect::<Vec<u32>>());
}

#[test]
fn retry_each_inbound_event_and_outbound_half_close() {
    let client = Peer(dc_connect_mux_new(1));
    let server = Peer(dc_connect_mux_new(0));
    let (stream, frame) = open(&client);
    receive(&server, &frame, stream, 1);
    let mut out = [0; 1024];
    let data = b"test";
    let n = unsafe {
        dc_connect_mux_data(
            client.0,
            stream,
            data.as_ptr(),
            data.len(),
            out.as_mut_ptr(),
            out.len(),
        )
    };
    assert!(n > 0);
    receive(&server, &out[..n as usize], stream, 2);
    assert_eq!(
        unsafe { dc_connect_mux_half_close(client.0, stream, ptr::null_mut(), 0) },
        -1
    );
    assert_eq!(
        unsafe { dc_connect_mux_half_close(client.0, stream, out.as_mut_ptr(), 1) },
        -2
    );
    let n = unsafe { dc_connect_mux_half_close(client.0, stream, out.as_mut_ptr(), out.len()) };
    assert!(n > 0);
    receive(&server, &out[..n as usize], stream, 3);
    let n = unsafe {
        dc_connect_mux_end(
            server.0,
            stream,
            c"{}".as_ptr(),
            out.as_mut_ptr(),
            out.len(),
        )
    };
    assert!(n > 0);
    receive(&client, &out[..n as usize], stream, 3);
    let (id, frame) = open(&client);
    receive(&server, &frame, id, 1);
    let n = unsafe {
        dc_connect_mux_reset(
            server.0,
            id,
            8,
            c"reader stalled".as_ptr(),
            out.as_mut_ptr(),
            out.len(),
        )
    };
    assert!(n > 0);
    receive(&client, &out[..n as usize], id, 4);
}

#[test]
fn failed_terminal_output_keeps_stream_active() {
    let peer = Peer(dc_connect_mux_new(0));
    let (a, _) = open(&peer);
    let (b, _) = open(&peer);
    let mut out = [0; 1];
    assert_eq!(
        unsafe { dc_connect_mux_end(peer.0, a, c"{}".as_ptr(), out.as_mut_ptr(), 1) },
        -2
    );
    assert_eq!(
        unsafe { dc_connect_mux_reset(peer.0, b, 1, c"cancel".as_ptr(), out.as_mut_ptr(), 1) },
        -2
    );
    let mut ids = [0; 2];
    assert_eq!(
        unsafe { dc_connect_mux_on_close(peer.0, ids.as_mut_ptr(), ids.len()) },
        2
    );
    assert_eq!(ids, [a, b]);
}

#[test]
fn half_close_can_retry_after_an_early_response() {
    let client = Peer(dc_connect_mux_new(1));
    let server = Peer(dc_connect_mux_new(0));
    let (id, frame) = open(&client);
    receive(&server, &frame, id, 1);
    let mut out = [0; 1024];
    let n = unsafe {
        dc_connect_mux_end(
            server.0,
            id,
            c"{\"error\":{\"code\":\"unimplemented\",\"message\":\"missing\"}}".as_ptr(),
            out.as_mut_ptr(),
            out.len(),
        )
    };
    assert!(n > 0);
    receive(&client, &out[..n as usize], id, 3);
    let mut half = [0x81; 64];
    let close = |buf: &mut [u8]| unsafe {
        dc_connect_mux_half_close(client.0, id, buf.as_mut_ptr(), buf.len())
    };
    assert_eq!(close(&mut half[..1]), -2);
    assert_eq!(half[0], 0x81);
    let n = close(&mut half);
    assert!(n > 0);
    assert_eq!(close(&mut half), -100);
    let (mut stream, mut kind) = (0, 0);
    assert_eq!(
        unsafe {
            dc_connect_mux_on_message(
                server.0,
                half.as_ptr(),
                n as usize,
                &mut stream,
                &mut kind,
                out.as_mut_ptr(),
                out.len(),
            )
        },
        0
    );
    assert_eq!((stream, kind), (id, 5)); // Already answered, no second dispatch.
}

#[test]
fn half_close_can_retry_after_small_buffer() {
    let peer = Peer(dc_connect_mux_new(1));
    let (id, _) = open(&peer);
    let mut frame = [0; 64];
    assert_eq!(
        unsafe { dc_connect_mux_half_close(peer.0, id, frame.as_mut_ptr(), 0) },
        -2
    );
    assert!(unsafe { dc_connect_mux_half_close(peer.0, id, frame.as_mut_ptr(), frame.len()) } > 0);
    assert!(unsafe { dc_connect_mux_half_close(peer.0, id, frame.as_mut_ptr(), frame.len()) } < 0);
}

#[test]
fn write_into_caller_buffers_without_partial_updates() {
    let client = Peer(dc_connect_mux_new(1));
    for len in [0, 1, 65536] {
        let bytes = vec![87; len];
        let p = if len == 0 {
            ptr::null()
        } else {
            bytes.as_ptr()
        };
        for mux in [true, false] {
            let mut expected = if mux { vec![1u8, 2, 3, 4, 0] } else { vec![1] };
            expected.extend_from_slice(&(len as u32).to_be_bytes());
            expected.extend_from_slice(&bytes);
            let mut buf = vec![0xa5u8; expected.len() + 1];
            let send = |out: *mut u8, cap| unsafe {
                if mux {
                    dc_connect_mux_data(client.0, 0x01020304, p, len, out, cap)
                } else {
                    dc_connect_envelope_encode(1, p, len, out, cap)
                }
            };
            assert_eq!(send(buf.as_mut_ptr(), expected.len() - 1), -2);
            assert!(buf.iter().all(|&v| v == 0xa5));
            assert_eq!(
                send(buf.as_mut_ptr(), expected.len()),
                expected.len() as i64
            );
            assert_eq!(&buf[..expected.len()], expected);
            assert_eq!(buf[expected.len()], 0xa5);
        }
    }
}
