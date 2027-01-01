//! The reference RPCs shared by the Node bridge and native HTTP/2 wrapper.
use crate::pb;
use grpc_dc::Channel;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[path = "../../gen/test_grpc_dc.rs"]
mod test_stub;

#[path = "../../gen/orca_grpc_dc.rs"]
mod orca_stub;

use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use futures_util::StreamExt;
use test_stub::TestServiceClient;

pub async fn check_unary(channel: &Channel) {
    let client = TestServiceClient::new(channel.clone());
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
}

pub async fn check_orca(channel: &Channel) {
    let client = TestServiceClient::new(channel.clone());
    let orca_client = orca_stub::OpenRcaServiceClient::new(channel.clone());

    // orca_per_rpc: the per-query report comes back as the
    // endpoint-load-metrics-bin trailer.
    let trailers = Arc::new(Mutex::new(HashMap::new()));
    let options = grpc_dc::CallOptions::new().capture_trailers(trailers.clone());
    let mut request_cost = HashMap::new();
    request_cost.insert("cost".to_string(), 3456.32);
    let mut utilization = HashMap::new();
    utilization.insert("util".to_string(), 0.30499);
    client
        .unary_call_with_options(
            pb::SimpleRequest {
                response_size: 1,
                orca_per_query_report: Some(Box::new(pb::TestOrcaReport {
                    cpu_utilization: 0.8210,
                    memory_utilization: 0.5847,
                    request_cost,
                    utilization,
                    ..Default::default()
                })),
                ..Default::default()
            },
            options,
        )
        .await
        .unwrap();
    let encoded = trailers
        .lock()
        .unwrap()
        .get("endpoint-load-metrics-bin")
        .expect("endpoint-load-metrics-bin trailer")
        .clone();
    // A gRPC binary trailer accepts either padded or unpadded Base64.
    let bytes = STANDARD_NO_PAD
        .decode(encoded.trim_end_matches('='))
        .unwrap();
    let report = pb::OrcaLoadReport::decode(&bytes).unwrap();
    assert!((report.cpu_utilization - 0.8210).abs() < 1e-9);
    assert!((report.mem_utilization - 0.5847).abs() < 1e-9);
    assert!((report.request_cost["cost"] - 3456.32).abs() < 1e-9);
    assert!((report.utilization["util"] - 0.30499).abs() < 1e-9);

    // orca_oob: feed the shared state via FullDuplexCall, then
    // read it back on StreamCoreMetrics.
    let mut oob_util = HashMap::new();
    oob_util.insert("util".to_string(), 0.5);
    let feed = futures_util::stream::once(async move {
        pb::StreamingOutputCallRequest {
            orca_oob_report: Some(Box::new(pb::TestOrcaReport {
                cpu_utilization: 0.9,
                memory_utilization: 0.85,
                utilization: oob_util,
                ..Default::default()
            })),
            ..Default::default()
        }
    });
    let responses = client.full_duplex_call(feed).await.unwrap();
    let drained: Vec<_> = responses.collect().await;
    assert!(
        drained.iter().all(|r| r.is_ok()),
        "feed failed: {drained:?}"
    );

    let mut stream = orca_client
        .stream_core_metrics(pb::OrcaLoadReportRequest::default())
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let report = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("oob report within 15s")
            .expect("oob stream open")
            .unwrap();
        if (report.cpu_utilization - 0.9).abs() < 1e-9
            && (report.mem_utilization - 0.85).abs() < 1e-9
            && (report.utilization["util"] - 0.5).abs() < 1e-9
        {
            break;
        }
    }
    // Dropping the stream here cancels it server-side (the
    // reference server stops its 2s OOB ticker for this call).
    drop(stream);
}
