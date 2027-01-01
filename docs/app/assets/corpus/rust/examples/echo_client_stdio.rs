//! Interop harness: the Rust echo client over stdio.
//!
//! JS tests spawn this binary against the JavaScript server, proving the
//! two runtimes interoperate on the same frames. Prints one line per call
//! shape and exits non-zero on any failure. The 4-byte length prefix only
//! frames messages on stdio; each unit is one grpc-dc frame.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use futures_util::StreamExt;
use grpc_dc::{Channel, DcTransport};
use std::sync::Arc;
use stub::EchoClient;

fn req(message: &str, count: i32) -> pb::EchoRequest {
    pb::EchoRequest { message: message.into(), count, delay_ms: 0, ..Default::default() }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let transport: Arc<dyn DcTransport> = Arc::new(grpc_dc::stdio_dc());
    let client = EchoClient::new(Channel::new(transport));

    let unary = client.unary(req("hello", 0)).await?;
    eprintln!("unary={}", unary.message);

    let mut ticks = Vec::new();
    let mut stream = client.server_stream(req("tick", 3)).await?;
    while let Some(resp) = stream.next().await {
        let resp = resp?;
        ticks.push(format!("{}#{}", resp.message, resp.index));
    }
    eprintln!("server_stream={}", ticks.join(","));

    let reqs = futures_util::stream::iter([req("a", 0), req("b", 0), req("c", 0)]);
    let joined = client.client_stream(reqs).await?;
    eprintln!("client_stream={}", joined.message);

    let reqs = futures_util::stream::iter([req("x", 0), req("y", 0)]);
    let mut echoed = Vec::new();
    let mut bidi = client.bidi(reqs).await?;
    while let Some(resp) = bidi.next().await {
        echoed.push(resp?.message);
    }
    eprintln!("bidi={}", echoed.join(","));

    match client.unary(req("fail", 0)).await {
        Ok(_) => eprintln!("error_case=no error"),
        Err(st) => eprintln!("error_case={st}"),
    }

    let mut md = std::collections::HashMap::new();
    md.insert("x-echo".to_string(), "meta".to_string());
    let md_resp = client
        .unary_with_options(req("hello", 0), grpc_dc::CallOptions::default().metadata(md))
        .await?;
    eprintln!("metadata={}", md_resp.message);

    let mut slow = req("slow", 0);
    slow.delay_ms = 400;
    match client
        .unary_with_options(slow, grpc_dc::CallOptions::with_timeout(std::time::Duration::from_millis(50)))
        .await
    {
        Ok(_) => eprintln!("deadline=no error"),
        Err(st) => eprintln!("deadline={}", st.code as i32),
    }
    // The endpoint reader task parks on stdin forever; exit explicitly
    // rather than waiting for the runtime to drain blocking I/O.
    std::process::exit(0);
}
