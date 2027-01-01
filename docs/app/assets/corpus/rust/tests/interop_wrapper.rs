//! Interop through the generated native wrapper (no Node
//! bridge): generated Rust TestService client over a loopback
//! DataChannel pair, forwarded by grpc_dc::http2's
//! serve_dc_to_http2_conn to the reference grpc-go
//! TestService server over a real H2ClientConn. This is the
//! `dc <-> http2 <-> stock server` wrapper contract from
//! proxy-spec, exercised end to end.
//!
//! Skips when the oracle binary is not built (Dockerfile.ci
//! builds oracle/go-interop).

#[path = "../examples/interop_server_stdio/pb_glue.rs"]
mod pb;

#[path = "oracle_support/interop.rs"]
mod interop;

use grpc_dc::http2::proxy::serve_dc_to_http2_conn;
use grpc_dc::http2::H2ClientConn;
use grpc_dc::{loopback_pair, Channel, DcTransport};
use std::sync::Arc;

pub mod oracle_support;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_client_through_wrapper_calls_go_reference_server() {
    let Some((_server, port)) = oracle_support::reference("go") else { return };
    let authority = format!("127.0.0.1:{port}");
    let h2 = Arc::new(H2ClientConn::connect(&authority).await.unwrap());

    // Wrapper: client side of the loopback pair is the gRPC
    // channel; the other side is served by serve_dc_to_http2_conn.
    let (client_dc, wrapper_dc) = loopback_pair();
    let client_transport: Arc<dyn DcTransport> = Arc::new(client_dc);
    let wrapper_transport: Arc<dyn DcTransport> = Arc::new(wrapper_dc);
    let wrapper = tokio::spawn(async move {
        let _ = serve_dc_to_http2_conn(wrapper_transport, h2, &authority).await;
    });

    let channel = Channel::new(client_transport);
    interop::check_unary(&channel).await;
    interop::check_orca(&channel).await;

    wrapper.abort();
}
