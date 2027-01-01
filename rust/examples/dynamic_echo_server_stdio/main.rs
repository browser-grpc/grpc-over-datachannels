//! Interop harness: the dynamic (descriptor-driven) Rust echo server
//! over stdio. Loads fixtures/echo_descriptor_set.bin at runtime —
//! no generated stubs involved. Used by the oracle tests.
//!
//! The 4-byte length prefix exists only to frame messages on a byte
//! stream (stdio); each framed unit is exactly one DataChannel
//! message (one grpc-dc frame).

mod service;

use grpc_dc::{dynamic_service, parse_descriptor_set, DcTransport, Server};
use std::sync::Arc;

fn locate_fixtures() -> std::path::PathBuf {
    let mut dir = Some(std::env::current_dir().expect("cwd"));
    while let Some(d) = dir {
        let direct = d.join("fixtures").join("echo_descriptor_set.bin");
        if direct.exists() {
            return direct;
        }
        let nested = d
            .join("grpc-over-datachannels")
            .join("fixtures")
            .join("echo_descriptor_set.bin");
        if nested.exists() {
            return nested;
        }
        dir = d.parent().map(|p| p.to_path_buf());
    }
    panic!("fixtures/echo_descriptor_set.bin not found");
}

#[tokio::main]
async fn main() {
    let bytes = std::fs::read(locate_fixtures()).expect("read descriptor fixture");
    let model = Arc::new(parse_descriptor_set(&bytes).expect("parse descriptor set"));
    let service = dynamic_service(&model, "echo.Echo", Arc::new(service::DynamicEchoService))
        .expect("build dynamic service");
    let transport: Arc<dyn DcTransport> = Arc::new(grpc_dc::stdio_dc());
    Server::serve(transport, vec![service]).await;
}
