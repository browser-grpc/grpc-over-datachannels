//! Conformance: fixtures/sctp_vectors.json (the shared
//! delivery scenarios) executed entirely through the C ABI.
//! SAFETY: Assoc owns and frees one handle. The tests use one call at a time
//! with disjoint, live buffers and lengths bounded by their capacities.

use dc_sctp_ffi::*;

const CAP: usize = 1 << 20;

fn read_packets(buf: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < buf.len() {
        let len = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        out.push(buf[pos..pos + len].to_vec());
        pos += len;
    }
    out
}

struct Ev {
    kind: u8,
    stream: u16,
    payload: Vec<u8>,
}

fn read_events(buf: &[u8]) -> Vec<Ev> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < buf.len() {
        let kind = buf[pos];
        let stream = u16::from_be_bytes(buf[pos + 1..pos + 3].try_into().unwrap());
        let len = u32::from_be_bytes(buf[pos + 7..pos + 11].try_into().unwrap()) as usize;
        pos += 11;
        out.push(Ev {
            kind,
            stream,
            payload: buf[pos..pos + len].to_vec(),
        });
        pos += len;
    }
    out
}

struct Assoc(*mut GrpcdcSctp);

impl Assoc {
    fn client() -> Self {
        Assoc(grpcdc_sctp_new_client(5000, 5000))
    }
    fn server() -> Self {
        Assoc(grpcdc_sctp_new_server(5000, 5000))
    }
    fn handle(&self, packet: &[u8], now: u64) -> (Vec<Vec<u8>>, Vec<Ev>) {
        let mut pbuf = vec![0u8; CAP];
        let mut ebuf = vec![0u8; CAP];
        let mut elen: usize = 0;
        let n = unsafe {
            grpcdc_sctp_handle_packet(
                self.0,
                packet.as_ptr(),
                packet.len(),
                now,
                pbuf.as_mut_ptr(),
                CAP,
                ebuf.as_mut_ptr(),
                CAP,
                &mut elen,
            )
        };
        assert!(n >= 0, "handle_packet rc={n}");
        pbuf.truncate(n as usize);
        ebuf.truncate(elen);
        (read_packets(&pbuf), read_events(&ebuf))
    }
    fn send(&self, stream: u16, payload: &[u8], unordered: bool, now: u64) -> Vec<Vec<u8>> {
        let mut buf = vec![0u8; CAP];
        let n = unsafe {
            grpcdc_sctp_send_data(
                self.0,
                stream,
                63,
                payload.as_ptr(),
                payload.len(),
                u8::from(unordered),
                -1,
                -1,
                now,
                buf.as_mut_ptr(),
                CAP,
            )
        };
        assert!(n >= 0, "send_data rc={n}");
        buf.truncate(n as usize);
        read_packets(&buf)
    }
}

impl Drop for Assoc {
    fn drop(&mut self) {
        unsafe { grpcdc_sctp_free(self.0) };
    }
}

fn handshake(client: &Assoc, server: &Assoc, now: u64) {
    let mut ibuf = vec![0u8; CAP];
    let n = unsafe { grpcdc_sctp_connect(client.0, now, ibuf.as_mut_ptr(), CAP) };
    assert!(n > 0, "connect rc={n}");
    ibuf.truncate(n as usize);
    let (replies, _) = server.handle(&ibuf, now);
    let (replies, _) = client.handle(&replies[0], now);
    for p in &replies {
        let (replies, _) = server.handle(p, now);
        for q in &replies {
            client.handle(q, now);
        }
    }
    assert_eq!(unsafe { grpcdc_sctp_is_established(client.0) }, 1);
    assert_eq!(unsafe { grpcdc_sctp_is_established(server.0) }, 1);
}

#[test]
fn ffi_sctp_vectors() {
    let raw = std::fs::read_to_string("../../fixtures/sctp_vectors.json")
        .expect("fixtures/sctp_vectors.json");
    let doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let now = 0u64;
    for sc in doc["scenarios"].as_array().unwrap() {
        let name = sc["name"].as_str().unwrap();
        let stream = sc["stream"].as_u64().unwrap() as u16;
        let client = Assoc::client();
        let server = Assoc::server();
        handshake(&client, &server, now);
        let mut packets = Vec::new();
        let mut want: Vec<Vec<u8>> = Vec::new();
        for m in sc["messages"].as_array().unwrap() {
            let size = m["size"].as_u64().unwrap() as usize;
            let fill = m["fill"].as_str().unwrap().as_bytes()[0];
            let payload = vec![fill; size];
            want.push(payload.clone());
            packets.extend(client.send(stream, &payload, sc["unordered"].as_bool().unwrap(), now));
        }
        let mut got: Vec<Vec<u8>> = Vec::new();
        for idx in sc["deliver"].as_array().unwrap() {
            let (_, events) = server.handle(&packets[idx.as_u64().unwrap() as usize], now);
            for ev in events {
                if ev.kind == 2 {
                    assert_eq!(ev.stream, stream, "{name}: stream");
                    got.push(ev.payload);
                }
            }
        }
        let expect: Vec<Vec<u8>> = sc["expect"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| want[i.as_u64().unwrap() as usize].clone())
            .collect();
        assert_eq!(got, expect, "scenario {name}");
        let mut stats = [0u64; 7];
        assert_eq!(
            unsafe { grpcdc_sctp_stats(server.0, stats.as_mut_ptr()) },
            0
        );
        assert!(
            stats[3] >= got.len() as u64,
            "{name}: chunks_received {stats:?}"
        );
    }
}

#[test]
fn send_retry_does_not_repeat_the_command_or_lose_the_first_tsn() {
    let client = Assoc::client();
    let server = Assoc::server();
    handshake(&client, &server, 0);
    let send = |out: &mut [u8]| unsafe {
        grpcdc_sctp_send_data(
            client.0,
            1,
            53,
            b"x".as_ptr(),
            1,
            0,
            -1,
            -1,
            1,
            out.as_mut_ptr(),
            out.len(),
        )
    };
    let mut short = [0xa5; 16];
    for _ in 0..2 {
        assert_eq!(send(&mut short), -2);
        assert_eq!(short, [0xa5; 16]);
    }
    let (mut p, mut e) = (0, 1);
    assert_eq!(
        unsafe { grpcdc_sctp_output_sizes(client.0, &mut p, &mut e) },
        0
    );
    assert!(p > short.len());
    assert_eq!(e, 0);
    let mut out = vec![0; p];
    assert_eq!(
        unsafe { grpcdc_sctp_close(client.0, 1, out.as_mut_ptr(), p) },
        -3
    );
    assert_eq!(unsafe { grpcdc_sctp_set_chunk_messages(client.0, 1) }, -3);
    let n = send(&mut out);
    assert_eq!(n, p as i64);
    let packets = read_packets(&out[..n as usize]);
    assert_eq!(packets.len(), 1);
    let (_, received) = server.handle(&packets[0], 1);
    assert_eq!(received.len(), 1, "a retry must retain SSN zero");
    assert_eq!(received[0].payload, b"x");
    let mut stats = [0u64; 7];
    assert_eq!(
        unsafe { grpcdc_sctp_stats(client.0, stats.as_mut_ptr()) },
        0
    );
    assert_eq!(stats[2], 1);
}

#[test]
fn receive_checks_both_capacities_before_writing_and_can_drain_repeatedly() {
    let client = Assoc::client();
    let server = Assoc::server();
    handshake(&client, &server, 0);
    let pkt = &client.send(2, b"abc", false, 1)[0];
    let mut pbuf = [0xa5; 128];
    let mut elen = 99;
    let receive = |p: &mut [u8], cap: usize, n: &mut usize| unsafe {
        grpcdc_sctp_handle_packet(
            server.0,
            pkt.as_ptr(),
            pkt.len(),
            1,
            p.as_mut_ptr(),
            p.len(),
            std::ptr::null_mut(),
            cap,
            n,
        )
    };
    // Reject an invalid buffer before processing the TSN. A null pointer
    // with zero capacity is a valid size probe and must process it once.
    assert_eq!(receive(&mut pbuf, 1, &mut elen), -1);
    assert_eq!(receive(&mut pbuf, 0, &mut elen), -2);
    assert_eq!((pbuf, elen), ([0xa5; 128], 99));
    let (mut p, mut e) = (0, 0);
    assert_eq!(
        unsafe { grpcdc_sctp_output_sizes(server.0, &mut p, &mut e) },
        0
    );
    assert!(p <= pbuf.len());
    assert_eq!(e, 11 + 3);
    let mut ebuf = vec![0xa5; e];
    let drain = |packets: &mut [u8], events: &mut [u8], n: &mut usize| unsafe {
        grpcdc_sctp_drain(
            server.0,
            packets.as_mut_ptr(),
            packets.len(),
            events.as_mut_ptr(),
            events.len(),
            n,
        )
    };
    if p > 0 {
        assert_eq!(drain(&mut pbuf[..p - 1], &mut ebuf, &mut elen), -2);
        assert_eq!(ebuf, vec![0xa5; e]);
        assert_eq!((pbuf, elen), ([0xa5; 128], 99));
    }
    for _ in 0..2 {
        ebuf.fill(0);
        assert_eq!(drain(&mut pbuf[..p], &mut ebuf, &mut elen), p as i64);
        assert_eq!(elen, e);
        assert_eq!(read_events(&ebuf)[0].payload, b"abc");
    }
    let (_, again) = server.handle(pkt, 2);
    assert!(again.is_empty());
    let (_, next) = server.handle(&client.send(2, b"def", false, 3)[0], 3);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].payload, b"def");
}
