//! Count fast retries under repeatable loss. Run from webrtc/rust with
//! cargo run --release --example sctp_loss. The clock and link are simulated.
//! Each flight contains ten ordered DATA chunks. Every tenth flight loses
//! its first chunk. All nine SACKs arrive before the first retry can arrive.
use dc_webrtc::sctp::{Association, Event, SendOptions, SCTP_PORT};

const ONE_WAY_MS: u64 = 20;
const FLIGHTS: u32 = 1_000;
const BURST: u32 = 10;

fn payload(seq: u32) -> [u8; 128] {
    let mut bytes = [0; 128];
    bytes[..4].copy_from_slice(&seq.to_be_bytes());
    bytes
}

fn exchange(
    sender: &mut Association,
    receiver: &mut Association,
    packets: Vec<Vec<u8>>,
    now: &mut u64,
    delivered: &mut u32,
) -> Vec<Vec<u8>> {
    let mut sacks = Vec::new();
    *now += ONE_WAY_MS;
    for packet in packets {
        let (acks, events) = receiver.handle_packet(&packet, *now);
        sacks.extend(acks);
        for event in events {
            if let Event::Data { payload: data, .. } = event {
                assert_eq!(data, payload(*delivered));
                *delivered += 1;
            }
        }
    }
    *now += ONE_WAY_MS;
    let mut retries = Vec::new();
    for ack in sacks {
        retries.extend(sender.handle_packet(&ack, *now).0);
    }
    retries
}

fn main() {
    let mut a = Association::new_client(SCTP_PORT, SCTP_PORT);
    let mut b = Association::new_server(SCTP_PORT, SCTP_PORT);
    let init = a.connect(0);
    let ack = b.handle_packet(&init, ONE_WAY_MS).0;
    let cookie = a.handle_packet(&ack[0], 2 * ONE_WAY_MS).0;
    let echo = b.handle_packet(&cookie[0], 3 * ONE_WAY_MS).0;
    let mut now = 4 * ONE_WAY_MS;
    a.handle_packet(&echo[0], now);
    assert!(a.is_established() && b.is_established());

    let mut delivered = 0;
    let mut dropped = 0;
    let mut retry_bytes = 0;
    for flight in 0..FLIGHTS {
        let mut packets = Vec::new();
        for offset in 0..BURST {
            let seq = flight * BURST + offset;
            let data = a.send_data(0, 53, &payload(seq), SendOptions::default(), now);
            assert_eq!(data.len(), 1);
            if flight % 10 == 0 && offset == 0 {
                dropped += 1;
            } else {
                packets.extend(data);
            }
        }
        let retries = exchange(&mut a, &mut b, packets, &mut now, &mut delivered);
        if !retries.is_empty() {
            retry_bytes += retries.iter().map(Vec::len).sum::<usize>();
            assert!(exchange(&mut a, &mut b, retries, &mut now, &mut delivered).is_empty());
        }
        assert_eq!(delivered, (flight + 1) * BURST);
        assert!(a.tick(now).0.is_empty());
    }
    assert_eq!(a.stats().packets_sent, b.stats().packets_received + dropped as u64);
    assert_eq!(a.stats().chunks_sent, b.stats().chunks_received + dropped as u64);
    assert_eq!(a.stats().retransmits, dropped as u64);
    assert_eq!(a.stats().fast_retransmits, a.stats().retransmits);
    assert_eq!(b.stats().packets_sent, a.stats().packets_received);
    println!("delivered={delivered} dropped={dropped} fast_retries={} retry_sctp_bytes={retry_bytes} duplicate_chunks={}",
        a.stats().fast_retransmits, b.stats().dup_chunks);
}
