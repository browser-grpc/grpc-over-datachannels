//! Interop server direction through the generated Rust
//! wrapper (no Node bridge): the official grpc-go
//! TestServiceClient speaks HTTP/2 to a tokio listener whose
//! streams are forwarded by grpc_dc::http2's
//! serve_h2_connection onto a grpc-dc Endpoint connected
//! (stdio) to the Rust interop TestService server.
//!
//! Skips when the oracle binaries are not built.

use grpc_dc::endpoint::{Endpoint, StreamIdParity};
use grpc_dc::http2::proxy::serve_h2_connection;
use std::process::Command;

pub mod oracle_support;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn official_go_client_through_wrapper_calls_rust_server() {
    let root = oracle_support::root();
    let server_bin = oracle_support::example("interop_server_stdio");
    let go_client = format!("{root}/oracle/go-interop/interop-client");
    if !std::path::Path::new(&server_bin).exists() || !std::path::Path::new(&go_client).exists() {
        oracle_support::oracle_skip("interop server/client not built");
        return;
    }
    let (_server, transport) = oracle_support::piped(Command::new(&server_bin));
    let endpoint = Endpoint::new(transport, StreamIdParity::Odd);
    let endpoint_task = tokio::spawn(endpoint.clone().run());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let ep = endpoint.clone();
    let accept_loop = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((socket, _)) => {
                    let ep = ep.clone();
                    tokio::spawn(async move {
                        let _ = serve_h2_connection(socket, ep).await;
                    });
                }
                Err(_) => break,
            }
        }
    });

    for case in ["empty_unary", "large_unary", "ping_pong"] {
        let client_bin = go_client.clone();
        let output = tokio::task::spawn_blocking(move || {
            Command::new(&client_bin)
                .args([
                    "-server_host=127.0.0.1",
                    &format!("-server_port={port}"),
                    "-test_case",
                    case,
                ])
                .output()
                .unwrap_or_else(|e| panic!("spawn client for {case}: {e}"))
        })
        .await
        .unwrap();
        assert!(
            output.status.success(),
            "case {case} failed: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
    }
    accept_loop.abort();
    endpoint_task.abort();
}
