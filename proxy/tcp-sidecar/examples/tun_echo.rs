//! Run with "make test-tcp-tun" in an isolated Linux network namespace.
//! The IP address belongs to the container only. The test never configures
//! a host interface and does not require a Docker network uplink.
#[cfg(target_os = "linux")]
#[tokio::main(flavor = "current_thread")]
async fn main() {
    use std::net::IpAddr;
    use std::process::Command;
    use std::time::Duration;
    use tcp_sidecar::{Stack, LISTEN_PORT};
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn transfer(
        mut sender: impl AsyncRead + AsyncWrite + Unpin,
        mut receiver: impl AsyncRead + AsyncWrite + Unpin,
    ) {
        let payload = (0..262144).map(|n| (n % 251) as u8).collect::<Vec<_>>();
        let (sent, received) = tokio::join!(
            async {
                sender.write_all(&payload).await.unwrap();
                sender.shutdown().await.unwrap();
                let mut reply = Vec::new();
                sender.read_to_end(&mut reply).await.unwrap();
                reply
            },
            async {
                let mut request = Vec::new();
                receiver.read_to_end(&mut request).await.unwrap();
                receiver.write_all(&request).await.unwrap();
                receiver.shutdown().await.unwrap();
                request
            }
        );
        assert_eq!(payload, received);
        assert_eq!(sent, received);
    }

    let mut interfaces: Vec<_> = std::fs::read_dir("/sys/class/net")
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    interfaces.sort();
    assert_eq!(
        interfaces,
        ["lo"],
        "requires a fresh network namespace with only loopback"
    );
    let networks: &[(IpAddr, IpAddr, u8)] = &[
        ([10, 72, 0, 1].into(), [10, 72, 0, 2].into(), 24),
        #[cfg(feature = "ipv6")]
        (
            "fd00:dc::1".parse().unwrap(),
            "fd00:dc::2".parse().unwrap(),
            64,
        ),
    ];
    let local: Vec<_> = networks.iter().map(|&(_, ip, _)| ip).collect();
    let stack = Stack::tun_with_addresses("dctun0", &local).expect("TUN and NET_ADMIN required");
    for &(kernel, _, prefix) in networks {
        let mut cmd = Command::new("ip");
        cmd.args([
            "address",
            "add",
            &format!("{kernel}/{prefix}"),
            "dev",
            "dctun0",
        ]);
        if kernel.is_ipv6() {
            // The isolated point-to-point link has exactly two known peers.
            cmd.arg("nodad");
        }
        assert!(cmd.status().unwrap().success());
    }
    assert!(Command::new("ip")
        .args(["link", "set", "dctun0", "up"])
        .status()
        .unwrap()
        .success());
    for &(kernel, virtual_ip, _) in networks {
        let before = stack.stats();
        tokio::time::timeout(Duration::from_secs(20), async {
            let client = TcpStream::connect((virtual_ip, LISTEN_PORT)).await.unwrap();
            transfer(client, stack.accept().await.unwrap()).await;
            let listener = TcpListener::bind((kernel, 0)).await.unwrap();
            let stream = stack
                .connect_to(listener.local_addr().unwrap())
                .await
                .unwrap();
            transfer(stream, listener.accept().await.unwrap().0).await;
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "TUN round trips timed out for {virtual_ip}: {:?}",
                stack.stats()
            )
        });
        let stats = stack.stats();
        assert_eq!(stats.rtt_samples - before.rtt_samples, 2, "{stats:?}");
        assert!(stats.bytes_sent - before.bytes_sent >= 524288, "{stats:?}");
        assert!(
            stats.bytes_received - before.bytes_received >= 524288,
            "{stats:?}"
        );
        assert!(stats.fin_count - before.fin_count >= 4, "{stats:?}");
        println!("Linux TCP and smoltcp over TUN to {virtual_ip}, both directions OK {stats:?}");
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    panic!("the TUN example requires Linux");
}
