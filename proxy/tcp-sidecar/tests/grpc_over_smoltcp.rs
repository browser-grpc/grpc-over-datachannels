//! gRPC over the smoltcp leg: generated TestService client
//! over a loopback DataChannel pair, forwarded by the
//! generated wrapper (serve_dc_to_http2_conn) whose HTTP/2
//! backend connection runs over a SidecarStream (smoltcp
//! userspace TCP). The sidecar's server stack bridges bytes
//! to an OS TcpStream to the reference grpc-go server — the
//! selectable-TCP-leg wrapper contract, end to end.
//!
//! Skips when the oracle binary is not built.

#[path = "../../../rust/examples/interop_server_stdio/pb_glue.rs"]
pub mod pb;

#[path = "../../../rust/gen/test_grpc_dc.rs"]
mod test_stub;

pub mod support;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn grpc_over_smoltcp_leg_calls_go_reference_server() {
    let Some((backend, client)) = support::loopback(0).await else {
        return;
    };
    let sidecar = backend.sidecar.as_ref().unwrap();
    let empty = client.empty_call(pb::Empty::default()).await.unwrap();
    assert_eq!(empty, pb::Empty::default());
    let large = client
        .unary_call(pb::SimpleRequest {
            response_size: 314_159,
            payload: Some(Box::new(pb::Payload {
                body: vec![0u8; 271_828],
                ..Default::default()
            })),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(large.payload.unwrap().body.len(), 314_159);

    let stats = sidecar.stats();
    assert!(stats.frames_sent > 0 && stats.syn_count >= 1, "{stats:?}");
    // An ACK may arrive between the snapshots.
    let frames = sidecar.link_stats().tcp.unwrap().frames_sent;
    assert!((stats.frames_sent..=sidecar.stats().frames_sent).contains(&frames));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn grpc_over_dropping_link_exactly_once() {
    // A lost pure ACK can be covered by the next cumulative ACK. Target
    // payload segments so scheduling cannot remove every retransmission.
    // 64 KiB across the two directions requires more than 25 segments
    // on this Ethernet link, even if every write fills the MTU.
    let Some((backend, client)) = support::loopback(25).await else {
        return;
    };
    let sidecar = backend.sidecar.as_ref().unwrap();
    let large = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        client.unary_call(pb::SimpleRequest {
            response_size: 32_768,
            payload: Some(Box::new(pb::Payload {
                body: vec![0u8; 32_768],
                ..Default::default()
            })),
            ..Default::default()
        }),
    )
    .await
    .expect("dropping-link call timed out after 60s")
    .unwrap();
    assert_eq!(large.payload.unwrap().body.len(), 32_768);
    let stats = sidecar.stats();
    assert!(stats.frames_sent > stats.frames_received, "{stats:?}");
    assert!(
        stats.tcp_retransmits > 0 && stats.tcp_retransmit_bytes > 0,
        "expected retransmits under drop: {stats:?}"
    );
}
