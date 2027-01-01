//! Rendezvous Echo server harness for browser tests: serves
//! the generated Echo service on a fixed rendezvous endpoint
//! (grpc_dc::rendezvous::serve_rendezvous) and prints the
//! publishable descriptor as one JSON line on stdout.
//! Browsers dial it with rendezvousChannel — no signaling.
//! Used by browser-test/rendezvous_stacks.test.mjs.
//!
//!   cargo run --features webrtc --example rendezvous_echo

#[cfg(not(feature = "webrtc"))]
fn main() {
    eprintln!("rendezvous_echo needs --features webrtc");
}

#[cfg(feature = "webrtc")]
#[path = "../gen/echo_pb.rs"]
mod pb;

#[cfg(feature = "webrtc")]
#[cfg(feature = "webrtc")]
#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

#[cfg(feature = "webrtc")]
#[path = "echo_demo/service.rs"]
pub mod service;
#[cfg(feature = "webrtc")]
use std::sync::Arc;
#[cfg(feature = "webrtc")]
use stub::echo_service;

/// This host's default-route IPv4, as a real deployment would
/// publish its public address.
#[cfg(feature = "webrtc")]
fn outward_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|socket| {
            socket.connect("8.8.8.8:53")?;
            socket.local_addr()
        })
        .map(|addr| addr.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".to_string())
}

#[cfg(feature = "webrtc")]
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // RENDEZVOUS_SECRET turns on rendezvous bearer auth
    // (Unary requires the "read" scope) for browser auth tests.
    let services = vec![echo_service(Arc::new(service::EchoService::Plain))];
    let listener = match std::env::var("RENDEZVOUS_SECRET") {
        Ok(secret) if !secret.is_empty() => {
            let mut auth = grpc_dc::RendezvousAuth::new(secret.into_bytes());
            auth.scopes.insert(
                "/echo.Echo/Unary".to_string(),
                vec!["read".to_string()],
            );
            grpc_dc::rendezvous::serve_rendezvous_with_auth(
                "0.0.0.0:0",
                services,
                auth,
                dc_webrtc::rendezvous::RendezvousOptions::default,
            )?
        }
        _ => grpc_dc::rendezvous::serve_rendezvous("0.0.0.0:0", services)?,
    };
    if let Ok(server) = std::env::var("RENDEZVOUS_STUN") {
        let changes = listener.start_discovery(dc_webrtc::rendezvous::DiscoveryOptions {
            servers: vec![server],
            ..Default::default()
        })?;
        changes.recv_timeout(std::time::Duration::from_secs(5))?;
        println!("{}", listener.descriptor_json(&[], false).ok_or("no mapped candidate")?);
    } else {
        println!("{}", listener.descriptor(&outward_ip()).to_json());
    }
    std::future::pending::<()>().await;
    Ok(())
}
