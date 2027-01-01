//! Interop harness: the Rust echo server over stdio.
//!
//! JS tests spawn this binary and drive it with the JavaScript client,
//! proving the two runtimes interoperate on the same frames. The 4-byte
//! length prefix exists only to frame messages on a byte stream (stdio);
//! each framed unit is exactly one DataChannel message (one grpc-dc
//! frame). Run via: `cargo run --example echo_server_stdio`

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

#[path = "echo_demo/service.rs"]
pub mod service;

use grpc_dc::{DcTransport, Server};
use service::EchoService;
use std::sync::Arc;
use stub::echo_service;

#[tokio::main]
async fn main() {
    let transport: Arc<dyn DcTransport> = Arc::new(grpc_dc::stdio_dc());
    Server::serve(transport, vec![echo_service(Arc::new(EchoService::Demo))]).await;
}
