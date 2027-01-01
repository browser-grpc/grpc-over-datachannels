//! Echo demo: all four gRPC method shapes over one in-memory data
//! channel. `cargo run --example echo_demo`
//!
//! The Rust plugin generates both the stubs and the protobuf
//! implementations of `grpc_dc::Message` with `impl_message=true`.

#[path = "../../gen/echo_pb.rs"]
mod pb;

#[path = "../../gen/echo_grpc_dc.rs"]
mod stub;

mod calls;
pub mod service;

use grpc_dc::{loopback_pair, Channel, DcTransport, Server};
use service::EchoService;
use std::sync::Arc;
use stub::{echo_service, EchoClient};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (a, b) = loopback_pair();
    let server_transport: Arc<dyn DcTransport> = Arc::new(b);
    tokio::spawn(Server::serve(server_transport, vec![echo_service(Arc::new(EchoService::Demo))]));

    let client_transport: Arc<dyn DcTransport> = Arc::new(a);
    let client = EchoClient::new(Channel::new(client_transport));

    calls::run(client).await?;
    Ok(())
}
