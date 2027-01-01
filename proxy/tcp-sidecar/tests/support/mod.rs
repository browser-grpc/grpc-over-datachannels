//! Independent grpc-go oracle with the same generated wrapper for a
//! regular kernel socket, a virtual cable or a lossy virtual cable.
#[path = "../../../../rust/tests/oracle_support/server.rs"]
mod server;

use crate::test_stub::TestServiceClient;
use grpc_dc::http2::{proxy::serve_dc_to_http2_conn, H2ClientConn};
use grpc_dc::{loopback_pair, Channel, DcTransport};
use std::sync::Arc;
use tcp_sidecar::Sidecar;
use tokio::task::JoinHandle;

pub struct Backend {
    pub h2: Arc<H2ClientConn>,
    pub sidecar: Option<Arc<Sidecar>>,
    wrapper: JoinHandle<()>,
    bridge: Option<JoinHandle<()>>,
    _server: server::KillOnDrop,
}

impl Backend {
    pub async fn start(
        transport: Arc<dyn DcTransport>,
        every: Option<u64>,
        observe_trace: bool,
    ) -> Option<Self> {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
        let (server, port) = if observe_trace {
            server::reference_with_args(root, "go", &["-echo_traceparent"])?
        } else {
            server::reference(root, "go")?
        };
        let authority = format!("127.0.0.1:{port}");
        let sidecar = every.map(|n| Arc::new(Sidecar::with_data_drop(n)));
        let bridge = sidecar.clone().map(|cable| {
            tokio::spawn(async move {
                let mut smol = cable.accept().await.unwrap();
                let mut os = tokio::net::TcpStream::connect(("127.0.0.1", port))
                    .await
                    .unwrap();
                let _ = tokio::io::copy_bidirectional(&mut smol, &mut os).await;
            })
        });
        let h2 = Arc::new(
            match &sidecar {
                Some(cable) => {
                    H2ClientConn::connect_on(cable.dialer(), &cable.server_addr().to_string()).await
                }
                None => H2ClientConn::connect(&authority).await,
            }
            .unwrap(),
        );
        let backend = h2.clone();
        let wrapper = tokio::spawn(async move {
            let _ = serve_dc_to_http2_conn(transport, backend, &authority).await;
        });
        Some(Self {
            h2,
            sidecar,
            wrapper,
            bridge,
            _server: server,
        })
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.wrapper.abort();
        if let Some(bridge) = &self.bridge {
            bridge.abort();
        }
    }
}

pub async fn loopback(every: u64) -> Option<(Backend, TestServiceClient)> {
    let (client, wrapper) = loopback_pair();
    let backend = Backend::start(Arc::new(wrapper), Some(every), false).await?;
    Some((
        backend,
        TestServiceClient::new(Channel::new(Arc::new(client))),
    ))
}
