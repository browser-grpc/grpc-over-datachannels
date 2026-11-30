//! Reversed differential (Rust): a dc-connect mux client
//! talks to a GENERATED grpc-dc Echo service served by
//! grpc_dc::connect_server::serve_connect_mux. The same
//! ServiceDef also serves gRPC-DC via Server::serve (dual
//! registration). Client frames come from the shared
//! dc-connect Mux (the same core every shim wraps).
//! Feature-gated: cargo test --features connect --test connect_server
#![cfg(feature = "connect")]

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../examples/echo_demo/pb_message_impl.rs"]
mod pb_message_impl;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use bytes::Bytes;
use dc_connect::{HeadersPayload, Mux, MuxEvent};
use futures_util::{StreamExt, TryStreamExt};
use grpc_dc::connect_server::serve_connect_mux;
use grpc_dc::{
    loopback_pair, CallCtx, Channel, DcTransport, Message, RequestStream, ResponseStream,
    Server, Status,
};
use std::sync::Arc;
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

struct Collect {
    out: Vec<pb::EchoResponse>,
    end_json: String,
}

async fn collect(
    mux: &Arc<std::sync::Mutex<Mux>>,
    transport: &Arc<dyn DcTransport>,
    events: &Arc<std::sync::Mutex<Vec<MuxEvent>>>,
    path: &str,
    requests: Vec<pb::EchoRequest>,
) -> Collect {
    let (stream, frame) = {
        let mut mux = mux.lock().unwrap();
        mux.open_stream(&HeadersPayload {
            path: Some(path.to_string()),
            metadata: vec![("connect-kind".to_string(), "streaming".to_string())],
        })
        .expect("open_stream")
    };
    transport.send(Bytes::from(frame)).await.expect("send headers");
    for req in &requests {
        let frame = {
            let mux = mux.lock().unwrap();
            mux.data_frame(stream, req.encode(), false)
        };
        transport.send(Bytes::from(frame)).await.expect("send data");
    }
    let frame = {
        let mut mux = mux.lock().unwrap();
        mux.half_close_frame(stream).expect("half_close")
    };
    transport.send(Bytes::from(frame)).await.expect("send half_close");

    let mut out = Vec::new();
    let mut cursor = 0usize;
    for _ in 0..15000 {
        let ev = {
            let events = events.lock().unwrap();
            if cursor < events.len() {
                let ev = events[cursor].clone();
                cursor += 1;
                Some(ev)
            } else {
                None
            }
        };
        if let Some(ev) = ev {
            match ev {
                MuxEvent::Data { stream: s, payload, .. } if s == stream => {
                    out.push(pb::EchoResponse::decode(&payload).expect("decode response"));
                }
                MuxEvent::End { stream: s, end } if s == stream => {
                    let text = if let Some(err) = &end.error {
                        format!(
                            "{{\"error\":{{\"code\":\"{}\",\"message\":{}}}}}",
                            dc_connect::status::code_to_string(err.code),
                            serde_json::to_string(&err.message).unwrap()
                        )
                    } else {
                        "{}".to_string()
                    };
                    return Collect { out, end_json: text };
                }
                MuxEvent::Reset { stream: s, message, .. } if s == stream => {
                    panic!("stream reset: {message}")
                }
                _ => {}
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    }
    panic!("timed out collecting {path}")
}

#[tokio::test]
async fn connect_client_vs_generated_server() {
    let service = echo_service(Arc::new(EchoService));

    // Dual registration: the same ServiceDef serves gRPC-DC.
    let (ga, gb) = loopback_pair();
    tokio::spawn(Server::serve(
        Arc::new(gb) as Arc<dyn DcTransport>,
        vec![service.clone()],
    ));
    let grpc_client = EchoClient::new(Channel::new(Arc::new(ga) as Arc<dyn DcTransport>));
    let grpc_resp = grpc_client.unary(req("hello", 0)).await.expect("grpc unary");
    assert_eq!(grpc_resp.message, "echo: hello");

    let (a, b) = loopback_pair();
    let client_transport: Arc<dyn DcTransport> = Arc::new(a);
    tokio::spawn(serve_connect_mux(Arc::new(b) as Arc<dyn DcTransport>, vec![service]));

    let mux = Arc::new(std::sync::Mutex::new(Mux::new(true)));
    let events: Arc<std::sync::Mutex<Vec<MuxEvent>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    {
        let transport = client_transport.clone();
        let mux = mux.clone();
        let events = events.clone();
        tokio::spawn(async move {
            while let Some(frame) = transport.next().await {
                let frame = match frame {
                    Ok(f) => f,
                    Err(_) => break,
                };
                let ev = {
                    let mut mux = mux.lock().unwrap();
                    mux.on_message(&frame)
                };
                if let Ok(ev) = ev {
                    events.lock().unwrap().push(ev);
                }
            }
        });
    }

    let c = collect(&mux, &client_transport, &events, "/echo.Echo/Unary", vec![req("hello", 0)]).await;
    assert_eq!(c.out.len(), 1);
    assert_eq!(c.out[0].message, "echo: hello");
    assert_eq!(c.end_json, "{}");

    let c = collect(&mux, &client_transport, &events, "/echo.Echo/Unary", vec![req("fail", 0)]).await;
    assert!(c.out.is_empty(), "connect error no data");
    assert!(c.end_json.contains("\"code\":\"invalid_argument\""), "error code: {}", c.end_json);
    assert!(c.end_json.contains("asked to fail"), "error message: {}", c.end_json);

    let c = collect(&mux, &client_transport, &events, "/echo.Echo/ServerStream", vec![req("tick", 3)]).await;
    assert_eq!(c.out.iter().map(|r| r.index).collect::<Vec<_>>(), vec![0, 1, 2]);

    let c = collect(
        &mux,
        &client_transport,
        &events,
        "/echo.Echo/ClientStream",
        vec![req("a", 0), req("b", 0), req("c", 0)],
    )
    .await;
    assert_eq!(c.out.len(), 1);
    assert_eq!(c.out[0].message, "a+b+c");
    assert_eq!(c.out[0].index, 3);

    let c = collect(
        &mux,
        &client_transport,
        &events,
        "/echo.Echo/Bidi",
        vec![req("x", 0), req("y", 0)],
    )
    .await;
    assert_eq!(c.out.iter().map(|r| r.message.as_str()).collect::<Vec<_>>(), vec!["x", "y"]);

    let c = collect(&mux, &client_transport, &events, "/echo.Echo/Nope", vec![]).await;
    assert!(c.end_json.contains("\"code\":\"unimplemented\""), "unknown method: {}", c.end_json);
}
