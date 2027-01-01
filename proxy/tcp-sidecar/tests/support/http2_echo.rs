//! Shared generated Echo service, client and two HTTP/2 adapters for the
//! virtual-link tests and timing example. Change only the TCP underlay.
#[path = "../../../../rust/gen/echo_pb.rs"]
pub mod pb;
#[path = "../../../../rust/examples/echo_demo/service.rs"]
mod service;
#[path = "../../../../rust/gen/echo_grpc_dc.rs"]
pub mod stub;
#[path = "../../../../rust/tests/oracle_support/tls.rs"]
pub mod tls;

use grpc_dc::{
    http2::{proxy, H2ClientConn, H2Scheme, TcpAcceptor, TcpDialer},
    http2_tls, loopback_pair, Channel, Endpoint, Server, StreamIdParity,
};
use std::{future::Future, sync::Arc};

pub fn request(message: &str, count: i32) -> pb::EchoRequest {
    pb::EchoRequest {
        message: message.to_owned(),
        count,
        ..Default::default()
    }
}

pub struct Pair {
    pub echo: stub::EchoClient,
    pub h2: Arc<H2ClientConn>,
    pub server: Arc<Endpoint>,
}

pub async fn run<F: Future<Output = ()>>(
    dialer: &impl TcpDialer,
    listener: &impl TcpAcceptor,
    address: &str,
    identity: Option<&tls::Identity>,
    call: impl FnOnce(Pair) -> F,
) {
    let (ingress, back) = loopback_pair();
    let server = Server::serve_handle(
        Arc::new(back),
        vec![stub::echo_service(Arc::new(service::EchoService::Demo))],
    );
    let ep = Endpoint::new(Arc::new(ingress), StreamIdParity::Odd);
    let reader = tokio::spawn(ep.clone().run());
    let listen = async {
        if let Some(id) = identity {
            http2_tls::Server::new(&id.cert, &id.key)
                .unwrap()
                .serve_http2_on(listener, ep)
                .await
        } else {
            proxy::serve_http2_on(listener, ep).await
        }
    };
    let calls = async {
        let h2 = Arc::new(if let Some(id) = identity {
            http2_tls::Client::new("localhost", Some(&id.cert))
                .unwrap()
                .http2_on(dialer, address)
                .await
                .unwrap()
        } else {
            H2ClientConn::connect_on(dialer, address).await.unwrap()
        });
        assert_eq!(
            h2.scheme(),
            if identity.is_some() {
                H2Scheme::Https
            } else {
                H2Scheme::Http
            }
        );
        let (front, egress) = loopback_pair();
        let fwd = tokio::spawn(proxy::serve_dc_to_http2_conn(
            Arc::new(egress),
            h2.clone(),
            "localhost",
        ));
        let echo = stub::EchoClient::new(Channel::new(Arc::new(front)));
        call(Pair { echo, h2, server }).await;
        fwd.abort();
    };
    tokio::select! {
        result = listen => panic!("HTTP/2 listener exited: {result:?}"),
        () = calls => {}
    }
    reader.abort();
}
