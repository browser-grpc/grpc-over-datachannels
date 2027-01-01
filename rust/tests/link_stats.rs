//! LinkStats: one snapshot shape over the wrapper legs.

use grpc_dc::link_stats::{H2Stats, LinkStats, SctpStats, TcpStats};

#[test]
fn link_stats_aggregates_legs() {
    let stats = LinkStats::new()
        .with_sctp(SctpStats { retransmits: 3, ..Default::default() })
        .with_tcp(TcpStats { tcp_retransmits: 4, ..Default::default() })
        .with_http2(H2Stats { frames_sent: 10, frames_received: 9, streams_opened: 2 });
    assert_eq!(stats.retransmits(), 7);
    assert_eq!(stats.http2.unwrap().streams_opened, 2);
    assert_eq!(LinkStats::new().retransmits(), 0);
    assert_eq!(stats.monitor_line(), "link 1 0,0,0,0,3,0,0 0,0,0,0,4,0,0,0,0,0,0,0,0 10,9,2");
    assert_eq!(LinkStats::new().monitor_line(), "link 1 - - -");
}

#[test]
fn monitor_includes_wire_counters_in_schema_order() {
    use grpc_dc::http2::{H2WireStats, ProxyLinkStats};
    let sample = ProxyLinkStats {
        link: LinkStats::new(),
        wire: H2WireStats {
            totals: H2Stats { frames_sent: 1, frames_received: 2, streams_opened: 3 },
            bytes_sent: 4, bytes_received: 5, resets_sent: 6, resets_received: 7,
            active_streams: 8, pending_events: 9, pending_read_bytes: 10,
            pending_writes: 11, pending_write_bytes: 12,
        },
    };
    assert_eq!(sample.monitor_line(), "link 1 - - 1,2,3,4,5,6,7,8,9,10,11,12");
}

#[test]
fn interval_counts_require_two_observations_and_a_fresh_rtt() {
    let before = LinkStats::new()
        .with_sctp(SctpStats { packets_sent: 1, retransmits: 5, ..Default::default() })
        .with_tcp(TcpStats { rtt_samples: 3, handshake_rtt_ms: 11, ..Default::default() });
    let now = LinkStats::new()
        .with_sctp(SctpStats { packets_sent: 4, ..Default::default() })
        .merge(LinkStats::new().with_tcp(TcpStats { rtt_samples: 4, handshake_rtt_ms: 5, ..Default::default() }))
        .merge(LinkStats::new().with_http2(H2Stats::default()));
    let delta = now.since(&before);
    assert_eq!(delta.http2, None);
    assert_eq!(delta.sctp.unwrap(), SctpStats { packets_sent: 3, ..Default::default() });
    assert_eq!(delta.tcp.unwrap(), TcpStats { rtt_samples: 1, handshake_rtt_ms: 5, ..Default::default() });
    assert_eq!(now.since(&now).tcp.unwrap().handshake_rtt_ms, 0);
    assert_eq!(LinkStats::new().since(&now), LinkStats::new());
}

#[cfg(feature = "webrtc")]
#[test]
fn published_sctp_word_order_is_stable() {
    let stats = SctpStats {
        packets_sent: 1, packets_received: 2, chunks_sent: 3, chunks_received: 4,
        retransmits: 5, fast_retransmits: 6, dup_chunks: 7,
    };
    assert_eq!(stats.counters(), [1, 2, 3, 4, 5, 6, 7]);
}
