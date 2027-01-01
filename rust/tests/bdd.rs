//! BDD: interprets the generated behavior scenarios
//! (`bdd_scenarios/mod.rs`, generated from `the BDD specification`;
//! prose in BDD.md) against a loopback client+server — the
//! executable examples.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

mod bdd_scenarios;

use futures_util::StreamExt;
use grpc_dc::{
    loopback_pair, CallCtx, Channel, DcTransport, Metadata, RequestStream, ResponseStream,
    Server, Status,
};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use stub::{echo_service, Echo, EchoClient};

#[path = "support/echo_service.rs"]
pub mod fixture;
use fixture::{req, TestEcho};

/// Slow counting service for the stream-break scenario:
/// counts each produced response with ~10ms pacing so the
/// client break can be observed stopping production.
struct CountingService {
    produced: Arc<AtomicU32>,
}

#[grpc_dc::async_trait]
impl Echo for CountingService {
    async fn unary(&self, req: pb::EchoRequest, _ctx: CallCtx) -> Result<pb::EchoResponse, Status> {
        Ok(pb::EchoResponse { message: req.message, index: 0, ..Default::default() })
    }

    async fn server_stream(
        &self,
        req: pb::EchoRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let produced = self.produced.clone();
        let count = req.count.max(0);
        let message = req.message.clone();
        let stream = futures_util::stream::unfold(0i32, move |i| {
            let produced = produced.clone();
            let message = message.clone();
            async move {
                if i >= count {
                    return None;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                produced.fetch_add(1, Ordering::SeqCst);
                Some((Ok(pb::EchoResponse { message, index: i, ..Default::default() }), i + 1))
            }
        });
        Ok(Box::pin(stream))
    }

    async fn client_stream(
        &self,
        _reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<pb::EchoResponse, Status> {
        Err(Status::unimplemented("unused"))
    }

    async fn bidi(
        &self,
        _reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        Err(Status::unimplemented("unused"))
    }
}

#[tokio::test]
async fn bdd_scenarios() {
    let (channel, client) = TestEcho::TimedWithTrailers.start();
    for c in bdd_scenarios::BDD_SCENARIOS {
        let line = format!("bdd {} ({})", c.name, c.kind);
        match c.kind {
            "unary-trailer" => {
                let trailers = Arc::new(std::sync::Mutex::new(Metadata::new()));
                let mut md = Metadata::new();
                md.insert("x-echo-trailer".to_string(), c.metadata.to_string());
                let options = grpc_dc::CallOptions::new()
                    .metadata(md)
                    .capture_trailers(trailers.clone());
                let resp = client
                    .unary_with_options(req(c.messages[0], 0), options)
                    .await
                    .unwrap();
                assert_eq!(resp.message, c.expect_message, "{line}");
                assert_eq!(resp.index, c.expect_num, "{line}");
                assert_eq!(
                    trailers.lock().unwrap().get("x-echo-trailer").map(|v| v.as_str()),
                    Some(c.metadata),
                    "{line}"
                );
            }
            "unary" => {
                let result = if c.metadata.is_empty() {
                    client.unary(req(c.messages[0], 0)).await
                } else {
                    let mut md: std::collections::HashMap<String, String> = Default::default();
                    md.insert("x-echo".to_string(), c.metadata.to_string());
                    channel
                        .unary_with("/echo.Echo/Unary", req(c.messages[0], 0), md)
                        .await
                };
                match result {
                    Ok(resp) => {
                        assert!(c.expect_status.is_none(), "{line}: expected failure, got {resp:?}");
                        assert_eq!(resp.message, c.expect_message, "{line}");
                        assert_eq!(resp.index, c.expect_num, "{line}");
                    }
                    Err(status) => {
                        assert_eq!(c.expect_status, Some(status.code as u32), "{line}: {status}");
                    }
                }
            }
            "server-stream" => {
                let mut stream = client.server_stream(req(c.messages[0], c.count)).await.unwrap();
                let mut got: Vec<pb::EchoResponse> = Vec::new();
                while let Some(item) = stream.next().await {
                    got.push(item.unwrap());
                }
                assert_eq!(got.len() as i32, c.expect_num, "{line}");
                for (i, resp) in got.iter().enumerate() {
                    assert_eq!(resp.message, c.expect_message, "{line}");
                    assert_eq!(resp.index, i as i32, "{line}");
                }
            }
            "client-stream" => {
                let reqs = futures_util::stream::iter(c.messages.iter().map(|m| req(m, 0)));
                let resp = client.client_stream(reqs).await.unwrap();
                assert_eq!(resp.message, c.expect_message, "{line}");
                assert_eq!(resp.index, c.expect_num, "{line}");
            }
            "bidi" => {
                let reqs = futures_util::stream::iter(c.messages.iter().map(|m| req(m, 0)));
                let mut stream = client.bidi(reqs).await.unwrap();
                let mut got: Vec<pb::EchoResponse> = Vec::new();
                while let Some(item) = stream.next().await {
                    got.push(item.unwrap());
                }
                assert_eq!(got.len() as i32, c.expect_num, "{line}");
                for (i, resp) in got.iter().enumerate() {
                    assert_eq!(resp.message, c.messages[i], "{line}");
                    assert_eq!(resp.index, i as i32, "{line}");
                }
            }
            "server-stream-fail" => {
                let mut stream = client.server_stream(req(c.messages[0], c.count)).await.unwrap();
                let mut result = Ok(());
                while let Some(item) = stream.next().await {
                    if let Err(e) = item {
                        result = Err(e);
                        break;
                    }
                }
                let status = result.expect_err(&line);
                assert_eq!(c.expect_status, Some(status.code as u32), "{line}: {status}");
            }
            "bidi-fail" => {
                let reqs = futures_util::stream::iter(c.messages.iter().map(|m| req(m, 0)));
                let mut stream = client.bidi(reqs).await.unwrap();
                let mut result = Ok(());
                while let Some(item) = stream.next().await {
                    if let Err(e) = item {
                        result = Err(e);
                        break;
                    }
                }
                let status = result.expect_err(&line);
                assert_eq!(c.expect_status, Some(status.code as u32), "{line}: {status}");
            }
            "deadline" => {
                let delayed = pb::EchoRequest {
                    message: c.messages[0].into(),
                    count: 0,
                    delay_ms: c.count,
                    ..Default::default()
                };
                let result = client
                    .unary_with_options(
                        delayed,
                        grpc_dc::CallOptions::with_timeout(std::time::Duration::from_millis(100)),
                    )
                    .await;
                let status = result.expect_err(&line);
                assert_eq!(c.expect_status, Some(status.code as u32), "{line}: {status}");
            }
            "cancel" => {
                let mut stream = client.server_stream(req(c.messages[0], c.count)).await.unwrap();
                let first = stream.next().await.expect("first response").unwrap();
                assert_eq!(first.message, c.messages[0], "{line}");
                drop(stream);
                // Dropping the stream aborts the call; reaching
                // here with the runtime still live is the
                // assertion (a hang would fail by timeout).
            }
            "stream-break" => {
                // Dedicated counting server: dropping the
                // stream (no explicit cancel) must RST the call
                // so production stops.
                let produced = Arc::new(AtomicU32::new(0));
                let (a2, b2) = loopback_pair();
                let break_transport: Arc<dyn DcTransport> = Arc::new(b2);
                tokio::spawn(Server::serve(
                    break_transport,
                    vec![echo_service(Arc::new(CountingService {
                        produced: produced.clone(),
                    }))],
                ));
                let break_client_transport: Arc<dyn DcTransport> = Arc::new(a2);
                let break_client = EchoClient::new(Channel::new(break_client_transport));
                let mut stream = break_client
                    .server_stream(req(c.messages[0], c.count))
                    .await
                    .unwrap();
                let first = stream.next().await.expect("first response").unwrap();
                assert_eq!(first.message, c.messages[0], "{line}");
                // Natural abandonment: drop the stream.
                drop(stream);
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                let settled = produced.load(Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                assert_eq!(
                    produced.load(Ordering::SeqCst),
                    settled,
                    "{line}: production did not settle"
                );
                assert!(settled < 50, "{line}: server kept producing ({settled})");
            }
            "raw-unary" => {
                let result: Result<pb::EchoResponse, Status> =
                    channel.unary(c.path, req(c.messages[0], 0)).await;
                match result {
                    Ok(resp) => panic!("{line}: expected failure, got {resp:?}"),
                    Err(status) => {
                        assert_eq!(c.expect_status, Some(status.code as u32), "{line}: {status}");
                    }
                }
            }
            _ => panic!("unknown bdd kind: {}", c.kind),
        }
    }
}
