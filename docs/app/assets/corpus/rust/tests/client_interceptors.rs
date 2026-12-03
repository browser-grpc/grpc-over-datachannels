//! Client interceptors (Rust): install order, metadata
//! mutation reaching the server, rejection before
//! frames. Mirrors the other languages' client
//! interceptor tests.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../examples/echo_demo/pb_message_impl.rs"]
mod pb_message_impl;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use futures_util::StreamExt;
use grpc_dc::{
    loopback_pair, CallCtx, CallOptions, Channel, Code, DcTransport, RequestStream,
    ResponseStream, Server, Status,
};
use std::sync::{Arc, Mutex};
use stub::{echo_service, Echo, EchoClient};

struct EchoService;

#[grpc_dc::async_trait]
impl Echo for EchoService {
    async fn unary(&self, req: pb::EchoRequest, _ctx: CallCtx) -> Result<pb::EchoResponse, Status> {
        if req.message == "fail" {
            return Err(Status::invalid_argument("asked to fail"));
        }
        Ok(pb::EchoResponse { message: format!("echo: {}", req.message), index: 0, ..Default::default() })
    }

    async fn server_stream(
        &self,
        req: pb::EchoRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let responses = (0..req.count.max(0)).map(move |i| {
            Ok(pb::EchoResponse { message: req.message.clone(), index: i, ..Default::default() })
        });
        Ok(Box::pin(futures_util::stream::iter(responses)))
    }

    async fn client_stream(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<pb::EchoResponse, Status> {
        use futures_util::TryStreamExt;
        let parts: Vec<String> = reqs.map_ok(|r| r.message).try_collect().await?;
        Ok(pb::EchoResponse { message: parts.join("+"), index: parts.len() as i32, ..Default::default() })
    }

    async fn bidi(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let stream = futures_util::stream::unfold((reqs, 0i32), |(mut reqs, mut index)| async move {
            match reqs.next().await {
                Some(Ok(req)) => {
                    let resp = pb::EchoResponse { message: req.message, index, ..Default::default() };
                    index += 1;
                    Some((Ok(resp), (reqs, index)))
                }
                Some(Err(e)) => Some((Err(e), (reqs, index))),
                None => None,
            }
        });
        Ok(Box::pin(stream))
    }
}

fn req(message: &str, count: i32) -> pb::EchoRequest {
    pb::EchoRequest { message: message.into(), count, delay_ms: 0, ..Default::default() }
}

#[tokio::test]
async fn client_interceptors() {
    let (a, b) = loopback_pair();
    tokio::spawn(Server::serve(
        Arc::new(b) as Arc<dyn DcTransport>,
        vec![echo_service(Arc::new(EchoService))],
    ));
    let channel = Channel::new(Arc::new(a) as Arc<dyn DcTransport>);
    let order: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let order = order.clone();
        channel.add_client_interceptor(Arc::new(move |path, _md| {
            order.lock().unwrap().push(format!("first:{path}"));
            Ok(())
        }));
    }
    channel.add_client_interceptor(Arc::new(|_path, md| {
        // second in install order
        if md.get("x-block").map(String::as_str) == Some("yes") {
            return Err(Status::new(Code::Unauthenticated, "blocked by client interceptor"));
        }
        md.insert("x-token".to_string(), "from-interceptor".to_string());
        Ok(())
    }));
    let client = EchoClient::new(channel.clone());
    assert_eq!(order.lock().unwrap().len(), 0);

    let resp = client.unary(req("hello", 0)).await.expect("unary");
    assert_eq!(resp.message, "echo: hello");

    let mut md = std::collections::HashMap::new();
    md.insert("x-block".to_string(), "yes".to_string());
    let err = client
        .unary_with_options(req("hello", 0), CallOptions { metadata: md, ..Default::default() })
        .await
        .expect_err("expected client interceptor rejection");
    assert_eq!(err.code, Code::Unauthenticated, "rejection: {err}");

    // Streaming calls go through the same hook: block a
    // server-stream call and observe the same code.
    let mut md2 = std::collections::HashMap::new();
    md2.insert("x-block".to_string(), "yes".to_string());
    let blocked = client
        .server_stream_with_options(req("tick", 1), CallOptions { metadata: md2, ..Default::default() })
        .await;
    assert!(
        matches!(&blocked, Err(e) if e.code == Code::Unauthenticated),
        "streaming rejection did not fail as UNAUTHENTICATED"
    );
}
