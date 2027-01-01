//! Runtime service registration: register and unregister
//! services on a live endpoint handle; later calls observe
//! the change immediately.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use grpc_dc::{loopback_pair, Channel};
use std::sync::Arc;
use stub::{echo_service, EchoClient};

#[path = "support/echo_service.rs"]
pub mod fixture;
use fixture::UnaryOnly;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn register_unregister_after_serve() {
    let (a, b) = loopback_pair();
    // Start with NO services: the first call must fail.
    let handle = grpc_dc::Server::serve_handle(Arc::new(b), vec![]);
    let client = EchoClient::new(Channel::new(Arc::new(a)));
    let req = || pb::EchoRequest { message: "hi".into(), ..Default::default() };

    let err = client.unary(req()).await.unwrap_err();
    assert_eq!(err.code, grpc_dc::Code::Unimplemented, "{err}");

    // Register at runtime: the same client now succeeds.
    handle.register_service(echo_service(Arc::new(UnaryOnly::default())));
    assert_eq!(handle.registered_services(), vec!["echo.Echo".to_string()]);
    let resp = client.unary(req()).await.unwrap();
    assert_eq!(resp.message, "echo: hi");

    // Unregister: calls fail again.
    handle.unregister_service("echo.Echo");
    assert!(handle.registered_services().is_empty());
    let err = client.unary(req()).await.unwrap_err();
    assert_eq!(err.code, grpc_dc::Code::Unimplemented, "{err}");
}
