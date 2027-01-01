//! SCTP state machine tests over a simulated link (deterministic clock,
//! optional packet drops) — no sockets involved.

use dc_webrtc::sctp::{Association, Event, SendOptions};

struct Link {
    client: Association,
    server: Association,
    now: u64,
}

impl Link {
    fn new() -> Self {
        Self {
            client: Association::new_client(5000, 5000),
            server: Association::new_server(5000, 5000),
            now: 0,
        }
    }

    fn deliver_to_server(&mut self, packets: Vec<Vec<u8>>) -> Vec<Event> {
        let mut events = Vec::new();
        for p in packets {
            let (replies, ev) = self.server.handle_packet(&p, self.now);
            events.extend(ev);
            // SACK-clocked sends (cwnd) deliver via this nested
            // call; its events are part of the same exchange.
            events.extend(self.deliver_to_client(replies));
        }
        events
    }

    fn deliver_to_client(&mut self, packets: Vec<Vec<u8>>) -> Vec<Event> {
        let mut events = Vec::new();
        for p in packets {
            let (replies, ev) = self.client.handle_packet(&p, self.now);
            events.extend(ev);
            if !replies.is_empty() {
                events.extend(self.deliver_to_server(replies));
            }
        }
        events
    }

    fn handshake(&mut self) {
        let init = self.client.connect(self.now);
        let server_events = self.deliver_to_server(vec![init]);
        // Nested delivery (SACK-clocked sends) can surface the
        // client's Connected event here; no Data may flow yet.
        assert!(
            !server_events.iter().any(|e| matches!(e, Event::Data { .. })),
            "no data events during handshake: {server_events:?}"
        );
        assert!(self.client.is_established(), "client should be established");
        assert!(self.server.is_established(), "server should be established");
    }

    fn client_send(
        &mut self,
        stream: u16,
        ppid: u32,
        payload: &[u8],
        opts: SendOptions,
    ) -> Vec<Event> {
        let packets = self.client.send_data(stream, ppid, payload, opts, self.now);
        self.deliver_to_server(packets)
    }
}

#[test]
fn handshake_and_ordered_data() {
    let mut link = Link::new();
    link.handshake();
    let events = link.client_send(0, 63, b"hello sctp", SendOptions::default());
    assert_eq!(
        events,
        vec![Event::Data { stream: 0, ppid: 63, payload: b"hello sctp".to_vec() }]
    );
}

#[test]
fn small_messages_bundle_on_sack_drain() {
    let mut link = Link::new();
    link.handshake();
    // Fill the initial cwnd (4 * 1152 payload bytes) with
    // held packets; further sends queue in out_queue.
    let msg = vec![7u8; 200];
    let mut held = Vec::new();
    for _ in 0..40 {
        held.extend(link.client.send_data(1, 63, &msg, SendOptions::default(), link.now));
    }
    assert!(!held.is_empty(), "first window should emit packets");
    // Delivery SACK-clocks the backlog out; the drain must
    // bundle: fewer packets than chunks, all payloads intact.
    let events = link.deliver_to_server(held);
    let delivered = events
        .iter()
        .filter(|e| matches!(e, Event::Data { payload, .. } if payload == &msg))
        .count();
    assert_eq!(delivered, 40, "all bundled payloads delivered intact");
    let stats = link.client.stats();
    assert!(
        stats.chunks_sent >= 40,
        "chunks_sent should cover all messages: {stats:?}"
    );
    assert!(
        stats.packets_sent < stats.chunks_sent,
        "bundling: {} packets for {} chunks",
        stats.packets_sent,
        stats.chunks_sent
    );
}

#[test]
fn fragmented_message_reassembles() {
    let mut link = Link::new();
    link.handshake();
    let payload: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
    let events = link.client_send(3, 54, &payload, SendOptions::default());
    assert_eq!(events.len(), 1);
    match &events[0] {
        Event::Data { stream, ppid, payload: got } => {
            assert_eq!(*stream, 3);
            assert_eq!(*ppid, 54);
            assert_eq!(got, &payload);
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn ordered_streams_are_independent() {
    let mut link = Link::new();
    link.handshake();
    let mut events = Vec::new();
    events.extend(link.client_send(0, 63, b"s0-a", SendOptions::default()));
    events.extend(link.client_send(1, 63, b"s1-a", SendOptions::default()));
    events.extend(link.client_send(0, 63, b"s0-b", SendOptions::default()));
    let payloads: Vec<&[u8]> = events
        .iter()
        .map(|e| match e {
            Event::Data { payload, .. } => payload.as_slice(),
            _ => panic!("unexpected {e:?}"),
        })
        .collect();
    assert_eq!(payloads, vec![b"s0-a".as_slice(), b"s1-a".as_slice(), b"s0-b".as_slice()]);
}

#[test]
fn unordered_delivery() {
    let mut link = Link::new();
    link.handshake();
    let events = link.client_send(
        0,
        63,
        b"unordered",
        SendOptions { unordered: true, ..Default::default() },
    );
    assert_eq!(events.len(), 1);
}

#[test]
fn loss_and_rto_retransmit() {
    let mut link = Link::new();
    link.handshake();
    let packets = link.client.send_data(0, 63, b"lost once", SendOptions::default(), link.now);
    assert!(!packets.is_empty());
    // Drop everything: nothing arrives.
    let events = link.deliver_to_server(vec![]);
    assert!(events.is_empty());
    // Advance past the RTO; the client retransmits.
    link.now += 1500;
    let (retransmitted, _) = link.client.tick(link.now);
    assert!(!retransmitted.is_empty(), "expected retransmission after RTO");
    let events = link.deliver_to_server(retransmitted);
    assert_eq!(events.len(), 1);
}

#[test]
fn partial_reliability_abandons_and_unblocks_stream() {
    let mut link = Link::new();
    link.handshake();
    // Message 1 on stream 0 will be "lost" (never delivered) and is
    // allowed zero retransmits; message 2 must not be stuck behind it.
    let doomed = link.client.send_data(
        0,
        63,
        b"doomed",
        SendOptions { max_retransmits: Some(0), ..Default::default() },
        link.now,
    );
    let _ = doomed; // dropped on purpose
    let second = link.client.send_data(0, 63, b"survivor", SendOptions::default(), link.now);
    let events_before = link.deliver_to_server(second);
    // Ordered delivery: survivor waits behind the missing first message.
    assert!(events_before.is_empty(), "survivor must wait: {events_before:?}");
    // Tick: doomed is past its first (and only) transmission, gets
    // abandoned, FORWARD-TSN releases the stream.
    link.now += 1500;
    let (mut tick_packets, _) = link.client.tick(link.now);
    // tick also retransmits survivor (unacked); deliver everything.
    let events = link.deliver_to_server(tick_packets.split_off(0));
    let payloads: Vec<Vec<u8>> = events
        .iter()
        .filter_map(|e| match e {
            Event::Data { payload, .. } => Some(payload.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(payloads, vec![b"survivor".to_vec()]);
}

// Regression: fragments of two consecutive ordered messages must
// never merge across the message boundary. If message B's BEGIN
// fragment lands before message A's END fragment, the old merge
// concatenated B into A and stranded B's SSN, wedging the stream.
#[test]
fn interleaved_fragments_do_not_merge_across_messages() {
    let mut link = Link::new();
    link.handshake();
    let msg_a = vec![b'a'; 1500];
    let msg_b = vec![b'b'; 1500];
    let pkts_a = link.client.send_data(0, 63, &msg_a, SendOptions::default(), link.now);
    let pkts_b = link.client.send_data(0, 63, &msg_b, SendOptions::default(), link.now);
    assert_eq!(pkts_a.len(), 2);
    assert_eq!(pkts_b.len(), 2);
    // B's BEGIN fragment arrives before A's END fragment.
    let interleaved = vec![pkts_a[0].clone(), pkts_b[0].clone(), pkts_a[1].clone(), pkts_b[1].clone()];
    let mut events = Vec::new();
    for p in interleaved {
        let (_, ev) = link.server.handle_packet(&p, link.now);
        events.extend(ev);
    }
    let third = link.client.send_data(0, 63, b"third", SendOptions::default(), link.now);
    events.extend(link.deliver_to_server(third));
    let payloads: Vec<Vec<u8>> = events
        .iter()
        .filter_map(|e| match e {
            Event::Data { payload, .. } => Some(payload.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(payloads, vec![msg_a, msg_b, b"third".to_vec()]);
}

#[test]
fn rto_follows_measured_rtt_not_fixed_timer() {
    let mut link = Link::new();
    link.handshake();
    // Round 1: DATA at now=0, SACK returns at now=600 -> first
    // RTT sample 600ms -> SRTT=600, RTTVAR=300, RTO=1800.
    let pkts = link.client.send_data(0, 63, b"one", SendOptions::default(), link.now);
    let (sacks, _) = link.server.handle_packet(&pkts[0], link.now);
    link.now += 600;
    let (_, _) = link.client.handle_packet(&sacks[0], link.now);
    // Round 2 at now=600: a delayed-but-not-lost flight must
    // not be retransmitted at the old fixed 1000ms RTO.
    let pkts = link.client.send_data(0, 63, b"two", SendOptions::default(), link.now);
    assert_eq!(pkts.len(), 1);
    let (packets, _) = link.client.tick(link.now + 1100);
    assert!(packets.is_empty(), "spurious retransmit at fixed RTO: {packets:?}");
    // Past the measured RTO (600 + 1800) retransmission fires.
    let (packets, _) = link.client.tick(link.now + 1801);
    assert!(!packets.is_empty(), "retransmit must fire past measured RTO");
}

fn sack_arwnd(packet: &[u8]) -> u32 {
    assert_eq!(packet[12], 3, "expected a SACK chunk");
    u32::from_be_bytes(packet[20..24].try_into().unwrap())
}

#[test]
fn sack_rwnd_shrinks_for_gap_buffered_bytes_and_recovers() {
    let mut link = Link::new();
    link.handshake();
    let payload = vec![b'x'; 5000];
    let pkts = link.client.send_data(0, 63, &payload, SendOptions::default(), link.now);
    assert!(pkts.len() >= 2);
    // Deliver only the second fragment: it is gap-buffered, so
    // the advertised window must drop by its payload size.
    let (sacks, _) = link.server.handle_packet(&pkts[1], link.now);
    assert_eq!(sack_arwnd(&sacks[0]), 262_144 - 1152);
    // A duplicate of the same TSN must not double-count.
    let (sacks, _) = link.server.handle_packet(&pkts[1], link.now);
    assert_eq!(sack_arwnd(&sacks[0]), 262_144 - 1152);
    // Filling the gap advances cum over both fragments and
    // restores the full window.
    let (sacks, _) = link.server.handle_packet(&pkts[0], link.now);
    assert_eq!(sack_arwnd(&sacks[0]), 262_144);
}

#[test]
fn shutdown_handshake() {
    let mut link = Link::new();
    link.handshake();
    let packets = link.client.close(link.now);
    let server_events = link.deliver_to_server(packets);
    assert!(server_events.contains(&Event::Closed));
    assert!(!link.client.is_established());
    assert_eq!(link.client.stats().packets_sent, link.server.stats().packets_received);
    assert_eq!(link.server.stats().packets_sent, link.client.stats().packets_received);
    assert_eq!(link.client.stats().chunks_sent, 0);
}

#[test]
fn stats_count_retransmits_and_duplicates() {
    let mut link = Link::new();
    link.handshake();
    for end in [&link.client, &link.server] {
        assert_eq!(end.stats().packets_sent, 2);
        assert_eq!(end.stats().packets_received, 2);
        assert_eq!(end.stats().chunks_sent, 0);
    }
    let packets = link.client.send_data(0, 63, b"lost once", SendOptions::default(), link.now);
    assert!(!packets.is_empty());
    let sent = link.client.stats();
    assert_eq!((sent.chunks_sent, sent.packets_sent), (1, 3));

    // Drop the first transmission; RTO retransmit must count.
    link.now += 1500;
    let (retransmitted, _) = link.client.tick(link.now);
    assert!(!retransmitted.is_empty());
    let after_tick = link.client.stats();
    assert_eq!(after_tick.retransmits, 1);
    assert_eq!((after_tick.chunks_sent, after_tick.packets_sent), (2, 4));
    assert_eq!(after_tick.fast_retransmits, 0, "timeout path is not fast retransmit: {after_tick:?}");

    // Deliver the retransmission, then the same packet again:
    // the second delivery is a duplicate chunk at the receiver.
    let events = link.deliver_to_server(retransmitted.clone());
    assert_eq!(events.len(), 1);
    let _ = link.deliver_to_server(retransmitted);
    let server = link.server.stats();
    assert!(server.chunks_received >= 2, "{server:?}");
    assert!(server.dup_chunks >= 1, "duplicate delivery must count: {server:?}");
    assert_eq!(server.packets_received, 4);
    assert_eq!(server.packets_sent, 4); // INIT-ACK, COOKIE-ACK and two SACKs
    assert_eq!(server.chunks_sent, 0);
    assert_eq!(server.packets_sent, link.client.stats().packets_received);
}

#[test]
fn persistent_gap_allows_one_fast_retransmit_per_chunk_and_timeout_recovery() {
    let mut link = Link::new();
    link.handshake();
    let mut received = Vec::new();
    let send = |link: &mut Link, n| {
        let mut packets = link.client.send_data(0, 53, &[n], SendOptions::default(), link.now);
        assert_eq!(packets.len(), 1);
        packets.pop().unwrap()
    };
    for first in [0u8, 8] {
        let missing = send(&mut link, first);
        let mut retries = Vec::new();
        // Keep the gap open while each SACK acknowledges a new chunk.
        for report in 1..=7 {
            let packet = send(&mut link, first + report);
            link.now += 1;
            let (acks, events) = link.server.handle_packet(&packet, link.now);
            assert!(events.is_empty());
            assert_eq!(acks.len(), 1);
            link.now += 1;
            retries.extend(link.client.handle_packet(&acks[0], link.now).0);
            assert_eq!(retries.len(), usize::from(report >= 3), "gap report {report}");
        }
        assert_eq!(retries[0], missing);
        if first == 8 {
            // Lose the fast retry on the second gap. T3 must still fire.
            link.now += 5000;
            retries = link.client.tick(link.now).0;
            assert_eq!(retries, [missing]);
        }
        for event in link.deliver_to_server(retries) {
            if let Event::Data { payload, .. } = event {
                received.extend(payload);
            }
        }
        assert_eq!(received, (0..first + 8).collect::<Vec<_>>());
        link.now += 5000;
        assert!(link.client.tick(link.now).0.is_empty());
    }
    assert_eq!(link.client.stats().fast_retransmits, 2);
    assert_eq!(link.client.stats().retransmits, 3);
}

#[test]
fn packet_lengths_exclude_alignment_and_retransmit_exact_bytes() {
    for n in [0usize, 1, 2, 3, 4, 1149, 1150, 1151, 1152, 1153, 2304] {
        let mut link = Link::new();
        link.handshake();
        let payload: Vec<_> = (0..n).map(|i| (i % 251) as u8).collect();
        let sent = link.client.send_data(42, 53, &payload, SendOptions::default(), link.now);
        assert_eq!(sent.len(), n.div_ceil(1152).max(1));
        let mut offset = 0;
        for (i, packet) in sent.iter().enumerate() {
            let count = (n - offset).min(1152);
            let last = i == sent.len() - 1;
            assert_eq!(packet.len(), 28 + count.next_multiple_of(4));
            assert_eq!(packet[12], 0);
            assert_eq!(packet[13], (if i == 0 { 2 } else { 0 }) | u8::from(last));
            assert_eq!(&packet[14..16], &((16 + count) as u16).to_be_bytes());
            assert_eq!(&packet[20..28], &[0, 42, 0, 0, 0, 0, 0, 53]);
            assert_eq!(&packet[28..28 + count], &payload[offset..offset + count]);
            assert!(packet[28 + count..].iter().all(|&b| b == 0));
            offset += count;
        }
        assert_eq!(offset, n);
        link.now += 3000;
        let (resent, _) = link.client.tick(link.now);
        assert_eq!(resent, sent);
        assert_eq!(link.deliver_to_server(resent), vec![Event::Data {stream: 42, ppid: 53, payload}]);
    }
}

#[test]
fn repeated_unordered_fragments_are_acked_and_delivered_only_once() {
    for n in [1, 1152, 1153, 3459] {
        let mut link = Link::new();
        link.handshake();
        let payload = vec![42; n];
        let opts = SendOptions { unordered: true, ..Default::default() };
        // Leave an earlier TSN outstanding to exercise both the gap table
        // and the cumulative acknowledgement after the gap closes.
        let gap = link.client.send_data(3, 53, b"gap", opts, link.now);
        let sent = link.client.send_data(4, 53, &payload, opts, link.now);
        // Hold the SACKs so a fast retransmit cannot fill the gap early.
        let mut delivered = Vec::new();
        for packet in &sent {
            delivered.extend(link.server.handle_packet(packet, link.now).1);
        }
        assert_eq!(delivered, vec![Event::Data { stream: 4, ppid: 53, payload }]);
        for i in 0..2 {
            for packet in &sent {
                let (acks, events) = link.server.handle_packet(packet, link.now);
                assert!(!acks.is_empty());
                assert!(events.is_empty(), "duplicated {n} bytes on pass {i}");
            }
            if i == 0 { assert_eq!(link.deliver_to_server(gap.clone()).len(), 1); }
        }
        assert_eq!(link.server.stats().dup_chunks, 2 * sent.len() as u64);
    }
}
