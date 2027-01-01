//! Server interceptors: a rejecting interceptor ends the
//! call before the handler runs; a passing chain (in install
//! order) lets it through.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use grpc_dc::{loopback_pair, Channel, Status};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use stub::{echo_service, EchoClient};

#[path = "support/echo_service.rs"]
pub mod fixture;
use fixture::UnaryOnly;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interceptor_rejects_before_handler() {
    let handled = Arc::new(AtomicUsize::new(0));
    let (a, b) = loopback_pair();
    let handle = grpc_dc::Server::serve_handle(Arc::new(b), vec![echo_service(Arc::new(UnaryOnly(Some(handled.clone()))))]);
    let order = Arc::new(std::sync::Mutex::new(Vec::new()));
    let o1 = order.clone();
    handle.add_interceptor(Arc::new(move |path, _md| {
        o1.lock().unwrap().push(format!("first:{path}"));
        Ok(())
    }));
    let o2 = order.clone();
    handle.add_interceptor(Arc::new(move |_path, md| {
        o2.lock().unwrap().push("second".to_string());
        if md.get("x-block") == Some(&"yes".to_string()) {
            return Err(Status::new(grpc_dc::Code::Unauthenticated, "blocked by interceptor"));
        }
        Ok(())
    }));

    let client = EchoClient::new(Channel::new(Arc::new(a)));
    let resp = client
        .unary(fixture::req("hi", 0))
        .await
        .unwrap();
    assert_eq!(resp.message, "echo: hi");
    assert_eq!(handled.load(Ordering::SeqCst), 1);
    assert_eq!(
        order.lock().unwrap().join(","),
        "first:/echo.Echo/Unary,second",
        "interceptors must run in install order"
    );

    // Exercise the conditional interceptor on the very same service.
    let mut options = grpc_dc::CallOptions::default();
    options.metadata.insert("x-block".into(), "yes".into());
    let err = client
        .unary_with_options(fixture::req("hi", 0), options)
        .await
        .unwrap_err();
    assert_eq!(err.code, grpc_dc::Code::Unauthenticated);
    assert_eq!(handled.load(Ordering::SeqCst), 1, "a rejected call reached the handler");
    assert_eq!(
        &order.lock().unwrap()[2..],
        ["first:/echo.Echo/Unary", "second"],
        "a blocked call must still run the preceding interceptor"
    );
}
