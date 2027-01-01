//! Native client, server or WebRTC proxy on OS or userspace TCP.
//! Only this optional entry point depends on smoltcp.
#[path = "../../../../rust/examples/grpc_dc_proxy/driver.rs"]
mod driver;

use std::net::{IpAddr, SocketAddr, UdpSocket};
use tcp_sidecar::Stack;

// Keep the existing IPv4 MAC. Fold the entire IPv6 address into a locally
// administered unicast MAC so different host prefixes can share a suffix.
fn virtual_mac(ip: IpAddr) -> [u8; 6] {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, d] = ip.octets();
            [2, 0, a, b, c, d]
        }
        IpAddr::V6(ip) => {
            use std::hash::{DefaultHasher, Hash, Hasher};
            let mut hash = DefaultHasher::new();
            ip.hash(&mut hash);
            let [_, _, _, a, b, c, d, e] = hash.finish().to_be_bytes();
            [2, a, b, c, d, e]
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> driver::Result<()> {
    let options = driver::Options::parse(None)?;
    let Some(link) = &options.virtual_link else {
        return options.run_os().await;
    };
    let socket = UdpSocket::bind(link.bind)?;
    let bound = socket.local_addr()?;
    let stack = Stack::udp_with_addresses(
        socket,
        link.peer,
        &[link.ip],
        virtual_mac(link.ip),
        link.port,
    )?;
    eprintln!("grpc-dc-h2: tcp-stack=smoltcp udp-bind={bound}");
    match link.port {
        Some(port) => {
            options
                .serve(&stack, &SocketAddr::new(link.ip, port).to_string())
                .await
        }
        None => options.dial(&stack).await,
    }
}
