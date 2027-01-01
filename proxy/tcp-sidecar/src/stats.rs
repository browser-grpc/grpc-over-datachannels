//! Passive, bounded TCP observation shared by all smoltcp devices.
//! Never retain packet contents or export network addresses.
use crate::{Loss, TcpStats};
use smoltcp::phy::Medium;
use smoltcp::wire::{
    EthernetFrame, EthernetProtocol, IpAddress, IpProtocol, Ipv4Packet, TcpPacket,
};
use std::collections::VecDeque;
use std::time::Instant;

const MAX_FLOWS: usize = 128;
const HISTORY: usize = 256;
const FAST_MS: u64 = 20;

type Endpoint = (IpAddress, u16);
type Direction = (Endpoint, Endpoint);

struct Segment {
    seq: u32,
    len: u32,
    time: u64,
}

#[derive(Default)]
struct Flow {
    syn: Option<(u32, u64)>,
    history: VecDeque<Segment>,
}

impl Flow {
    // Project recent ranges onto the current segment. Offsets are signed
    // modulo 2^32, so the intersection also works across sequence wrap.
    fn record(&mut self, seq: u32, len: u32, now: u64, totals: &mut TcpStats) {
        let mut covered = Vec::new();
        let mut first = None;
        let mut later_seen = false;
        for old in &self.history {
            let start = old.seq.wrapping_sub(seq) as i32 as i64;
            let end = start + i64::from(old.len);
            if start > 0 && first.is_some() {
                later_seen = true;
            }
            if end > 0 && start < i64::from(len) {
                first.get_or_insert(old.time);
                covered.push((start.max(0) as u32, end.min(i64::from(len)) as u32));
            }
        }
        if let Some(time) = first {
            // Overlapping partial resends must not count a byte twice.
            covered.sort_unstable();
            let (mut high, mut overlap) = (0, 0);
            for (start, end) in covered {
                overlap += end.saturating_sub(high.max(start));
                high = high.max(end);
            }
            totals.tcp_retransmits += 1;
            totals.tcp_retransmit_bytes += u64::from(overlap);
            if later_seen && now.saturating_sub(time) <= FAST_MS {
                totals.fast_retransmits += 1;
            } else {
                totals.timeout_retransmits += 1;
            }
            if overlap == len {
                return;
            }
        }
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(Segment {
            seq,
            len,
            time: now,
        });
    }
}

pub(crate) struct WireStats {
    totals: TcpStats,
    data_segments: u64,
    medium: Medium,
    flows: VecDeque<(Direction, Flow)>,
    start: Instant,
}

// Parse only complete, direct TCP segments. Fragments, IPv6 extension
// chains and control packets contribute to frame totals but cannot trigger
// data loss injection or affect a TCP flow. Never guess the link medium.
fn tcp_payload(medium: Medium, frame: &[u8]) -> Option<(IpAddress, IpAddress, &[u8])> {
    let (protocol, bytes) = match medium {
        Medium::Ethernet => {
            let eth = EthernetFrame::new_checked(frame).ok()?;
            (eth.ethertype(), eth.payload())
        }
        Medium::Ip => {
            let kind = match frame.first()? >> 4 {
                4 => EthernetProtocol::Ipv4,
                #[cfg(feature = "ipv6")]
                6 => EthernetProtocol::Ipv6,
                _ => return None,
            };
            (kind, frame)
        }
    };
    match protocol {
        EthernetProtocol::Ipv4 => {
            let ip = Ipv4Packet::new_checked(bytes).ok()?;
            if ip.version() != 4
                || ip.header_len() < 20
                || ip.more_frags()
                || ip.frag_offset() != 0
                || ip.next_header() != IpProtocol::Tcp
            {
                return None;
            }
            Some((ip.src_addr().into(), ip.dst_addr().into(), ip.payload()))
        }
        #[cfg(feature = "ipv6")]
        EthernetProtocol::Ipv6 => {
            let ip = smoltcp::wire::Ipv6Packet::new_checked(bytes).ok()?;
            if ip.version() != 6 || ip.next_header() != IpProtocol::Tcp {
                return None;
            }
            Some((ip.src_addr().into(), ip.dst_addr().into(), ip.payload()))
        }
        _ => None,
    }
}

impl WireStats {
    pub(crate) fn new(medium: Medium) -> Self {
        Self {
            totals: TcpStats::default(),
            data_segments: 0,
            medium,
            flows: VecDeque::new(),
            start: Instant::now(),
        }
    }

    pub(crate) fn snapshot(&self) -> TcpStats {
        self.totals
    }

    /// Every transmission, including an injected loss, is visible at
    /// the sending device. The virtual pair has just one observation
    /// point for both directions, so never parse delivered frames twice.
    pub(crate) fn forward(&mut self, frame: &[u8], loss: Loss) -> bool {
        let previous = self.data_segments;
        self.observe_tx(frame);
        let drop = match loss {
            Loss::EveryFrame(n) => self.totals.frames_sent.checked_rem(n) == Some(0),
            Loss::EveryDataSegment(n) => {
                self.data_segments != previous && self.data_segments.checked_rem(n) == Some(0)
            }
        };
        if drop {
            return false;
        }
        self.delivered(frame);
        true
    }

    pub(crate) fn observe_tx(&mut self, frame: &[u8]) {
        self.totals.frames_sent += 1;
        self.totals.bytes_sent += frame.len() as u64;
        self.observe_tcp(frame, self.start.elapsed().as_millis() as u64);
    }

    fn delivered(&mut self, frame: &[u8]) {
        self.totals.frames_received += 1;
        self.totals.bytes_received += frame.len() as u64;
    }

    pub(crate) fn observe_rx(&mut self, frame: &[u8]) {
        self.delivered(frame);
        self.observe_tcp(frame, self.start.elapsed().as_millis() as u64);
    }

    fn observe_tcp(&mut self, frame: &[u8], now: u64) {
        let Some((src, dst, payload)) = tcp_payload(self.medium, frame) else {
            return;
        };
        let Ok(tcp) = TcpPacket::new_checked(payload) else {
            return;
        };
        let src = (src, tcp.src_port());
        let dst = (dst, tcp.dst_port());
        let seq = tcp.seq_number().0 as u32;
        let len = tcp.payload().len() as u32;
        let totals = &mut self.totals;
        totals.fin_count += u64::from(tcp.fin());
        if tcp.rst() {
            totals.rst_count += 1;
            self.flows
                .retain(|(key, _)| *key != (src, dst) && *key != (dst, src));
            return;
        }
        if tcp.syn() {
            if tcp.ack() {
                if let Some((_, flow)) = self.flows.iter_mut().find(|f| f.0 == (dst, src)) {
                    if let Some((isn, sent)) = flow.syn {
                        if tcp.ack_number().0 as u32 == isn.wrapping_add(1) {
                            totals.handshake_rtt_ms = now.saturating_sub(sent);
                            totals.rtt_samples += 1;
                            flow.syn = None;
                        }
                    }
                }
            } else {
                // New connection, possibly reusing a previous four-tuple.
                totals.syn_count += 1;
                self.flows
                    .retain(|(key, _)| *key != (src, dst) && *key != (dst, src));
            }
        }
        if len == 0 && (!tcp.syn() || tcp.ack()) {
            return;
        }
        let key = (src, dst);
        // Most recently active directions first. Bound both SYN-only
        // traffic and long-lived streams without a per-packet time map.
        let mut flow = self
            .flows
            .iter()
            .position(|f| f.0 == key)
            .and_then(|i| self.flows.remove(i))
            .map(|(_, flow)| flow)
            .unwrap_or_default();
        if tcp.syn() && !tcp.ack() {
            flow.syn = Some((seq, now));
        }
        if len != 0 {
            self.data_segments += 1;
            flow.record(seq.wrapping_add(u32::from(tcp.syn())), len, now, totals);
        }
        if self.flows.len() == MAX_FLOWS {
            self.flows.pop_back();
        }
        self.flows.push_front((key, flow));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use smoltcp::wire::{Ipv4Address, TcpSeqNumber};

    fn packet(reverse: bool, syn: bool, ack: bool, payload: usize) -> Vec<u8> {
        let mut ip = Ipv4Packet::new_unchecked(vec![0; 40 + payload]);
        ip.set_version(4);
        ip.set_header_len(20);
        ip.set_total_len((40 + payload) as u16);
        ip.set_next_header(IpProtocol::Tcp);
        let (a, b) = if reverse { (2, 1) } else { (1, 2) };
        ip.set_src_addr(Ipv4Address::new(8, 0, 0, a)); // coincides with Ethernet's IPv4 type
        ip.set_dst_addr(Ipv4Address::new(8, 0, 0, b));
        let mut tcp = TcpPacket::new_unchecked(ip.payload_mut());
        tcp.set_header_len(20);
        tcp.set_src_port(a as u16);
        tcp.set_dst_port(b as u16);
        tcp.set_syn(syn);
        tcp.set_ack(ack);
        tcp.set_seq_number(TcpSeqNumber(if syn { 7 } else { 8 }));
        tcp.set_ack_number(TcpSeqNumber(8));
        ip.into_inner()
    }

    #[cfg(feature = "ipv6")]
    fn as_ipv6(v4: Vec<u8>) -> Vec<u8> {
        let original = Ipv4Packet::new_checked(&v4[..]).unwrap();
        let tcp = original.payload();
        let mut ip = smoltcp::wire::Ipv6Packet::new_unchecked(vec![0; 40 + tcp.len()]);
        ip.set_version(6);
        ip.set_payload_len(tcp.len() as u16);
        ip.set_next_header(IpProtocol::Tcp);
        ip.set_src_addr(crate::cable_ipv6(original.src_addr().octets()[3]));
        ip.set_dst_addr(crate::cable_ipv6(original.dst_addr().octets()[3]));
        ip.payload_mut().copy_from_slice(tcp);
        ip.into_inner()
    }

    fn ethernet(ip: &[u8]) -> Vec<u8> {
        let mut eth = EthernetFrame::new_unchecked(vec![0; (ip.len() + 14).max(60)]);
        eth.set_ethertype(if ip[0] >> 4 == 4 {
            EthernetProtocol::Ipv4
        } else {
            EthernetProtocol::Ipv6
        });
        eth.payload_mut()[..ip.len()].copy_from_slice(ip);
        eth.into_inner()
    }

    #[test]
    fn tun_and_padded_ethernet_agree_on_handshake_and_payload() {
        for wrap in [
            std::convert::identity::<Vec<u8>> as fn(Vec<u8>) -> Vec<u8>,
            #[cfg(feature = "ipv6")]
            as_ipv6,
        ] {
            for medium in [Medium::Ip, Medium::Ethernet] {
                let mut stats = WireStats::new(medium);
                let mut observe = |frame: Vec<u8>, t| {
                    let frame = wrap(frame);
                    let bytes = if medium == Medium::Ip {
                        frame
                    } else {
                        ethernet(&frame)
                    };
                    stats.observe_tcp(&bytes, t)
                };
                observe(packet(false, true, false, 0), 5);
                observe(packet(true, true, true, 0), 14);
                observe(packet(true, true, true, 0), 22);
                observe(packet(true, false, true, 3), 40);
                observe(packet(true, false, true, 3), 52);
                observe(packet(false, true, false, 0), 71);
                observe(packet(true, false, true, 3), 80);
                let s = stats.snapshot();
                assert_eq!(s.syn_count, 2);
                assert_eq!(s.rtt_samples, 1);
                assert_eq!(s.handshake_rtt_ms, 9);
                assert_eq!(s.tcp_retransmits, 1);
                assert_eq!(s.tcp_retransmit_bytes, 3);
                assert_eq!(s.fast_retransmits, 0);
            }
        }
    }

    #[cfg(feature = "ipv6")]
    #[test]
    fn ipv6_traffic_requires_matching_link_and_transport_headers() {
        let syn = as_ipv6(packet(false, true, false, 0));
        let mut stats = WireStats::new(Medium::Ip);
        for n in 0..syn.len() {
            stats.observe_rx(&syn[..n]);
        }
        for kind in [IpProtocol::Udp, IpProtocol::Ipv6Frag, IpProtocol::Icmpv6] {
            let mut frame = syn.clone();
            smoltcp::wire::Ipv6Packet::new_unchecked(&mut frame).set_next_header(kind);
            stats.observe_rx(&frame);
        }
        assert_eq!(stats.snapshot().syn_count, 0);
        let mut eth = ethernet(&syn);
        EthernetFrame::new_unchecked(&mut eth).set_ethertype(EthernetProtocol::Ipv4);
        assert!(tcp_payload(Medium::Ethernet, &eth).is_none());

        // An identical sequence range and ports on two families are two flows.
        let v4 = packet(false, false, true, 22);
        let v6 = as_ipv6(v4.clone());
        stats.observe_tx(&v4);
        stats.observe_tx(&v6);
        assert_eq!(stats.snapshot().tcp_retransmits, 0);
        stats.observe_tx(&v6);
        assert_eq!(stats.snapshot().tcp_retransmit_bytes, 22);
    }

    #[test]
    fn account_only_intersections_even_when_segments_reorder_overlap_and_wrap() {
        let mut s = TcpStats::default();
        let mut flow = Flow::default();
        for (seq, t) in [(u32::MAX - 7, 1), (8, 3), (0, 4)] {
            flow.record(seq, 8, t, &mut s);
        }
        assert_eq!(s.tcp_retransmits, 0);
        flow.record(u32::MAX - 3, 24, 12, &mut s);
        assert_eq!((s.fast_retransmits, s.tcp_retransmit_bytes), (1, 20));
        flow.record(u32::MAX - 3, 24, 55, &mut s);
        assert_eq!((s.timeout_retransmits, s.tcp_retransmit_bytes), (1, 44));
        for i in 0..100_000 {
            flow.record(20 + i * 8, 8, 100, &mut s);
        }
        assert_eq!(s.tcp_retransmits, 2);
        assert_eq!(flow.history.len(), HISTORY);
    }

    #[test]
    fn non_tcp_short_and_fragmented_packets_are_only_wire_traffic() {
        let mut s = WireStats::new(Medium::Ip);
        let mut syn = packet(false, true, false, 0);
        for n in 0..syn.len() {
            s.observe_rx(&syn[..n]);
        }
        syn[32] = 0xf0; // TCP header length exceeds IPv4 payload
        s.observe_rx(&syn);
        syn[32] = 0x50;
        Ipv4Packet::new_unchecked(&mut syn).set_more_frags(true);
        s.observe_rx(&syn);
        Ipv4Packet::new_unchecked(&mut syn).set_next_header(IpProtocol::Udp);
        Ipv4Packet::new_unchecked(&mut syn).set_more_frags(false);
        s.observe_rx(&syn);
        assert_eq!(s.snapshot().frames_received, 43);
        assert_eq!(s.snapshot().syn_count, 0);
        assert!(s.flows.is_empty());
    }

    #[test]
    fn tracking_is_bounded_and_injected_losses_remain_visible_on_resend() {
        let mut s = WireStats::new(Medium::Ip);
        let mut frame = packet(false, true, false, 0);
        for port in 1..=MAX_FLOWS * 4 {
            TcpPacket::new_unchecked(&mut frame[20..]).set_src_port(port as u16);
            s.observe_tx(&frame);
        }
        assert_eq!(s.flows.len(), MAX_FLOWS);
        let frame = packet(false, false, true, 101);
        assert!(!s.forward(&frame, Loss::EveryFrame(1)));
        assert!(s.forward(&frame, Loss::EveryFrame(0)));
        let totals = s.snapshot();
        assert_eq!(totals.tcp_retransmit_bytes, 101);
        assert_eq!(totals.frames_received, 1);
    }

    #[test]
    fn data_loss_ignores_pure_acks_and_counts_both_directions() {
        let mut wire = WireStats::new(Medium::Ethernet);
        let loss = Loss::EveryDataSegment(2);
        let ack = ethernet(&packet(false, false, true, 0));
        let data = ethernet(&packet(true, false, true, 100));
        assert!(wire.forward(&ethernet(&packet(false, true, false, 0)), loss));
        assert!(wire.forward(&ethernet(&packet(false, false, true, 20)), loss));
        assert!(wire.forward(&ack, loss));
        assert!(!wire.forward(&data, loss));
        assert!(wire.forward(&ack, loss));
        assert!(wire.forward(&data, loss));
        let stats = wire.snapshot();
        assert_eq!(stats.frames_sent - stats.frames_received, 1);
        assert_eq!(stats.bytes_sent - stats.bytes_received, data.len() as u64);
        assert_eq!(stats.tcp_retransmit_bytes, 100);
    }
}
