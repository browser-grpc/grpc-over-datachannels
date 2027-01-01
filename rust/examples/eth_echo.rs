//! All four RPC modes over raw Ethernet with a generated Echo server and
//! client talking through the `EthDc` transport (EtherType
//! 0x88B5) on dc-webrtc's virtual Ethernet cable — no IP, UDP, or
//! ICE anywhere, the bare-metal path for targets whose only
//! network surface is a NIC driver (`EthFramePort`).
//!
//! Run: `cargo run --features webrtc --example eth_echo`
//! Prints `ETH_ECHO_OK echo: hello` on success.

use dc_webrtc::net::EthernetCable;
use grpc_dc::{Channel, EthDc, Server};
use std::sync::Arc;

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

#[path = "echo_demo/calls.rs"]
mod calls;
#[path = "echo_demo/service.rs"]
pub mod service;

use stub::{echo_service, EchoClient};

#[tokio::main]
async fn main() {
    const MAC_A: [u8; 6] = [0x02, 0, 0, 0, 0, 1];
    const MAC_B: [u8; 6] = [0x02, 0, 0, 0, 0, 2];
    let cable = Arc::new(EthernetCable::new());
    let server_transport = EthDc::new(MAC_B, MAC_A, cable.raw_endpoint(MAC_B));
    let client_transport = EthDc::new(MAC_A, MAC_B, cable.raw_endpoint(MAC_A));
    tokio::spawn(Server::serve(
        server_transport,
        vec![echo_service(Arc::new(service::EchoService::Plain))],
    ));
    let client = EchoClient::new(Channel::new(client_transport));
    let message = calls::run(client).await.expect("Echo over raw Ethernet");
    println!("ETH_ECHO_OK {message}");
}
