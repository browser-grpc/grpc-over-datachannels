//! Optional userspace TCP for the grpc-dc native wrapper (IPv4 and opt-in IPv6).
//!
//! [Sidecar] runs two smoltcp interfaces across an in-process Ethernet
//! cable with deterministic packet loss. [Stack] drives the same sockets
//! and instrumentation over UDP or a Linux TUN device. Both expose
//! bounded Tokio streams and count TCP traffic independently of HTTP/2
//! and SCTP. No smoltcp dependency is required by dc-webrtc itself.

mod device;
pub mod stack;
mod stats;

pub use grpc_dc::link_stats::TcpStats;
pub use stack::Stack;
use std::io;

/// Tokio stream to an individual smoltcp socket. A write completes when
/// the bytes enter the bounded local pipe. Shutdown closes the write
/// half after outstanding data drains and leaves the read half usable.
pub type SidecarStream = tokio::io::DuplexStream;
pub const LISTEN_PORT: u16 = 50051;
const CLIENT_IP: [u8; 4] = [10, 0, 0, 1];
const SERVER_IP: [u8; 4] = [10, 0, 0, 2];

#[cfg(feature = "ipv6")]
fn cable_ipv6(last: u8) -> std::net::Ipv6Addr {
    std::net::Ipv6Addr::new(0xfd00, 0xdc, 0, 0, 0, 0, 0, last.into())
}

#[derive(Clone, Copy)]
pub(crate) enum Loss {
    EveryFrame(u64),
    EveryDataSegment(u64),
}

/// Two interfaces serviced by one poll thread and one wire observer.
pub struct Sidecar {
    client: Stack,
    server: Stack,
}

impl Default for Sidecar {
    fn default() -> Self {
        Self::new()
    }
}

impl Sidecar {
    pub fn new() -> Self {
        Self::with_drop(0)
    }

    /// Drop every Nth frame across the virtual cable, or zero for no loss.
    pub fn with_drop(drop_every: u64) -> Self {
        Self::with_loss(Loss::EveryFrame(drop_every))
    }

    /// Drop every Nth TCP segment carrying data across either direction.
    /// Pure ACKs and control traffic never advance the counter. Zero disables loss.
    pub fn with_data_drop(drop_every: u64) -> Self {
        Self::with_loss(Loss::EveryDataSegment(drop_every))
    }

    fn with_loss(loss: Loss) -> Self {
        let (client, server) = Stack::pair(loss);
        Self { client, server }
    }

    /// Buffer writes locally while the virtual TCP handshake completes.
    pub async fn connect(&self) -> io::Result<SidecarStream> {
        self.client.connect(SERVER_IP, LISTEN_PORT).await
    }

    /// Use IPv6 on the same cable, listener and observer as IPv4.
    #[cfg(feature = "ipv6")]
    pub async fn connect_v6(&self) -> io::Result<SidecarStream> {
        self.client.connect_to(self.server_addr_v6().into()).await
    }

    pub async fn accept(&self) -> io::Result<SidecarStream> {
        self.server.accept().await
    }

    pub fn stats(&self) -> TcpStats {
        self.client.stats()
    }

    pub fn link_stats(&self) -> grpc_dc::link_stats::LinkStats {
        self.client.link_stats()
    }
}

/// HTTP/2 callers pass a virtual IP address, independently of the UDP
/// peer address or the DNS name used for TLS verification.
#[grpc_dc::async_trait]
impl grpc_dc::http2::TcpDialer for Stack {
    type Stream = SidecarStream;
    fn dial_observer(&self) -> Option<grpc_dc::http2::TcpObserver> {
        Some(self.observer())
    }
    async fn dial_tcp(&self, address: &str) -> io::Result<Self::Stream> {
        let peer = address.parse().map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "expected virtual IP and port")
        })?;
        self.connect_established_to(peer).await
    }
}

#[grpc_dc::async_trait]
impl grpc_dc::http2::TcpAcceptor for Stack {
    type Stream = SidecarStream;
    fn accept_observer(&self) -> Option<grpc_dc::http2::TcpObserver> {
        Some(self.observer())
    }
    async fn accept_tcp(&self) -> io::Result<Self::Stream> {
        self.accept().await
    }
}

impl Sidecar {
    /// Client interface of the in-process pair.
    pub fn dialer(&self) -> &Stack {
        &self.client
    }

    /// Server interface of the in-process pair.
    pub fn listener(&self) -> &Stack {
        &self.server
    }

    /// Virtual TCP endpoint of the built-in IPv6 server.
    #[cfg(feature = "ipv6")]
    pub fn server_addr_v6(&self) -> std::net::SocketAddrV6 {
        std::net::SocketAddrV6::new(cable_ipv6(SERVER_IP[3]), LISTEN_PORT, 0, 0)
    }

    pub fn server_addr(&self) -> std::net::SocketAddrV4 {
        std::net::SocketAddrV4::new(SERVER_IP.into(), LISTEN_PORT)
    }
}
