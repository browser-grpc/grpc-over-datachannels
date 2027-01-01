#[path = "support/udp.rs"]
mod udp;

use tcp_sidecar::{Sidecar, Stack};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn echo_and_stats() {
    let sidecar = std::sync::Arc::new(Sidecar::new());
    let sc = sidecar.clone();
    let server = tokio::spawn(async move {
        let mut s = sc.accept().await.unwrap();
        let mut buf = vec![0u8; 32768];
        let mut got = 0;
        while got < buf.len() {
            let n = s.read(&mut buf[got..]).await.unwrap();
            assert!(n > 0);
            got += n;
        }
        s.write_all(&buf).await.unwrap();
    });
    let mut client = sidecar.connect().await.unwrap();
    let payload: Vec<u8> = (0..32768u32).map(|i| (i % 251) as u8).collect();
    client.write_all(&payload).await.unwrap();
    let mut back = vec![0u8; 32768];
    client.read_exact(&mut back).await.unwrap();
    assert_eq!(back, payload);
    server.await.unwrap();
    let stats = sidecar.stats();
    assert!(
        stats.frames_sent > 0 && stats.bytes_sent >= 32768,
        "{stats:?}"
    );
    assert_eq!(stats.frames_sent, stats.frames_received);
    assert_eq!(stats.bytes_sent, stats.bytes_received);
    assert_eq!(stats.rtt_samples, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loss_injection_counts_retransmits() {
    let sidecar = Sidecar::with_drop(5);
    let stream = sidecar.connect().await.unwrap();
    let stats = transfer_under_loss(sidecar, stream).await;
    assert_eq!(
        stats.frames_sent - stats.frames_received,
        stats.frames_sent / 5,
        "{stats:?}"
    );
}

#[cfg(feature = "ipv6")]
#[tokio::test]
async fn ipv6_data_loss_counts_only_retransmitted_tcp_bytes() {
    let sidecar = Sidecar::with_data_drop(5);
    let stream = sidecar.connect_v6().await.unwrap();
    let stats = transfer_under_loss(sidecar, stream).await;
    assert_eq!(stats.rtt_samples, 1);
    assert!(stats.tcp_retransmit_bytes > 0);
}

async fn transfer_under_loss(
    sidecar: Sidecar,
    mut client: tcp_sidecar::SidecarStream,
) -> tcp_sidecar::TcpStats {
    let sidecar = std::sync::Arc::new(sidecar);
    let sc = sidecar.clone();
    let server = tokio::spawn(async move {
        let mut s = sc.accept().await.unwrap();
        let mut buf = vec![0u8; 16384];
        s.read_exact(&mut buf).await.unwrap();
        s.write_all(b"done").await.unwrap();
        buf
    });
    let payload: Vec<u8> = (0..16384u32).map(|i| (i % 251) as u8).collect();
    client.write_all(&payload).await.unwrap();
    let mut back = [0u8; 4];
    tokio::time::timeout(
        std::time::Duration::from_secs(30),
        client.read_exact(&mut back),
    )
    .await
    .expect("echo did not complete under loss")
    .unwrap();
    assert_eq!(&back, b"done");
    assert_eq!(server.await.unwrap(), payload);
    let stats = sidecar.stats();
    assert!(stats.bytes_sent > stats.bytes_received, "{stats:?}");
    assert!(
        stats.tcp_retransmits > 0,
        "expected retransmits under drop: {stats:?}"
    );
    assert_eq!(
        stats.fast_retransmits + stats.timeout_retransmits,
        stats.tcp_retransmits
    );
    stats
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn udp_frontend_echo_between_two_stacks() {
    let (client, server) = udp::pair();
    exchange(
        &client,
        &server,
        (udp::SERVER, tcp_sidecar::LISTEN_PORT).into(),
    )
    .await;
    for stats in [server.stats(), client.stats()] {
        assert!(
            stats.frames_received > 0 && stats.frames_sent > 0,
            "{stats:?}"
        );
        assert_eq!(stats.rtt_samples, 1);
        assert_eq!(stats.fin_count, 2);
    }
}

async fn exchange(client: &Stack, server: &Stack, peer: std::net::SocketAddr) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut c = client.connect_established_to(peer).await.unwrap();
        let mut s = server.accept().await.unwrap();
        c.write_all(b"hello").await.unwrap();
        c.shutdown().await.unwrap();
        let mut req = Vec::new();
        s.read_to_end(&mut req).await.unwrap();
        assert_eq!(&req, b"hello");
        s.write_all(b"world").await.unwrap();
        s.shutdown().await.unwrap();
        let mut back = Vec::new();
        c.read_to_end(&mut back).await.unwrap();
        assert_eq!(&back, b"world");
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "TCP handshake or FIN stalled for {peer}: {:?}",
            client.stats()
        )
    });
}

#[cfg(feature = "ipv6")]
#[tokio::test]
async fn ipv6_and_ipv4_share_an_ethernet_listener_and_observer() {
    let sc = Sidecar::new();
    for peer in [sc.server_addr_v6().into(), sc.server_addr().into()] {
        exchange(sc.dialer(), sc.listener(), peer).await;
    }
    assert_eq!(sc.stats().rtt_samples, 2);
    assert_eq!(sc.stats().fin_count, 4);
}

#[cfg(feature = "ipv6")]
#[tokio::test]
async fn dual_stack_tcp_over_udp_is_independent_of_outer_family() {
    use std::net::UdpSocket;
    for bind in ["127.0.0.1:0", "[::1]:0"] {
        let a = UdpSocket::bind(bind).unwrap();
        let b = UdpSocket::bind(bind).unwrap();
        let (aa, bb) = (a.local_addr().unwrap(), b.local_addr().unwrap());
        let addrs = |last| {
            [
                std::net::IpAddr::from([10, 0, 0, last]),
                std::net::Ipv6Addr::new(0xfd00, 0xdc, 0, 0, 0, 0, 0, last.into()).into(),
            ]
        };
        let client = Stack::udp_with_addresses(a, bb, &addrs(1), [2, 0, 0, 0, 0, 1], None).unwrap();
        let server =
            Stack::udp_with_addresses(b, aa, &addrs(2), [2, 0, 0, 0, 0, 2], Some(8443)).unwrap();
        for ip in addrs(2) {
            exchange(&client, &server, (ip, 8443).into()).await;
        }
        for stats in [client.stats(), server.stats()] {
            assert_eq!(stats.rtt_samples, 2);
            assert_eq!(stats.fin_count, 4);
        }
    }
}

#[tokio::test]
async fn mismatched_virtual_addresses_fail_before_the_handshake() {
    use grpc_dc::http2::TcpDialer;
    use std::net::UdpSocket;
    let (client, _) = udp::pair(); // IPv4 only, including with the ipv6 feature.
    for addr in [
        "[fd00:dc::2]:4444",
        "[ff02::1]:4444",
        "[::]:4444",
        "[::1%1]:4444",
        "10.0.0.2:0",
    ] {
        let error = tokio::time::timeout(std::time::Duration::from_secs(1), client.dial_tcp(addr))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    }
    let make = |ips: &[std::net::IpAddr]| {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        Stack::udp_with_addresses(
            socket,
            "127.0.0.1:1".parse().unwrap(),
            ips,
            [2, 0, 0, 0, 0, 1],
            None,
        )
    };
    let v4 = std::net::IpAddr::from([10, 0, 0, 1]);
    let v6 = "fd00:dc::1".parse().unwrap();
    for ips in [
        &[][..],
        &[v4, v4],
        &[v6, v6],
        &[v4, v6, v4],
        &["ff02::1".parse().unwrap()],
    ] {
        assert_eq!(
            make(ips).err().unwrap().kind(),
            std::io::ErrorKind::InvalidInput
        );
    }
    #[cfg(not(feature = "ipv6"))]
    assert!(make(&[v6]).is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_connections_preserve_stream_boundaries() {
    let sc = std::sync::Arc::new(Sidecar::new());
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tasks = tokio::task::JoinSet::new();
        for id in 1..=16u8 {
            let client = sc.clone();
            tasks.spawn(async move {
                let peer = client.server_addr().into();
                #[cfg(feature = "ipv6")]
                let peer = if id % 2 == 0 {
                    client.server_addr_v6().into()
                } else {
                    peer
                };
                let mut tx = client.dialer().connect_to(peer).await.unwrap();
                let payload = vec![id; 65536 + usize::from(id)];
                tx.write_all(&payload).await.unwrap();
                tx.shutdown().await.unwrap();
                let mut reply = Vec::new();
                tx.read_to_end(&mut reply).await.unwrap();
                assert_eq!(reply, payload);
            });
            let server = sc.clone();
            tasks.spawn(async move {
                let mut rx = server.accept().await.unwrap();
                let mut req = Vec::new();
                rx.read_to_end(&mut req).await.unwrap();
                rx.write_all(&req).await.unwrap();
                rx.shutdown().await.unwrap();
            });
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap();
        }
    })
    .await
    .unwrap_or_else(|_| panic!("concurrent connections stalled {:?}", sc.stats()));
    assert_eq!(sc.stats().rtt_samples, 16);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_delivers_fin_without_losing_the_reply_or_retaining_old_sockets() {
    let sidecar = Sidecar::new();
    let mut completed = 0;
    tokio::time::timeout(std::time::Duration::from_secs(12), async {
        for value in 0..140u8 {
            let mut tx = sidecar.connect().await.unwrap();
            let mut rx = sidecar.accept().await.unwrap();
            tx.write_all(&[value]).await.unwrap();
            tx.shutdown().await.unwrap();
            let mut request = Vec::new();
            rx.read_to_end(&mut request).await.unwrap();
            assert_eq!(request, [value]);
            rx.write_all(&request).await.unwrap();
            rx.shutdown().await.unwrap();
            let mut reply = Vec::new();
            tx.read_to_end(&mut reply).await.unwrap();
            assert_eq!(reply, request);
            completed += 1;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "only {completed} round trips ended with FIN, {:?}",
            sidecar.stats()
        )
    });
    let stats = sidecar.stats();
    assert_eq!(stats.rtt_samples, 140, "{stats:?}");
    assert!(stats.fin_count >= 280, "{stats:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopped_reader_applies_backpressure_and_resumes_in_order() {
    let sidecar = Sidecar::new();
    let mut sender = sidecar.connect().await.unwrap();
    let mut receiver = sidecar.accept().await.unwrap();
    let original: Vec<_> = (0..2_000_000u32).map(|i| (i % 251) as u8).collect();
    let mut write = Box::pin(sender.write_all(&original));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut write)
            .await
            .is_err(),
        "a stalled reader must not buffer two MiB"
    );
    let mut received = vec![0; original.len()];
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        tokio::try_join!(write, receiver.read_exact(&mut received)).unwrap();
    })
    .await
    .expect("stalled transfer did not resume");
    assert_eq!(received, original);
}

#[tokio::test]
async fn selected_dialer_waits_for_handshake_and_supports_a_custom_port() {
    use grpc_dc::http2::{TcpAcceptor, TcpDialer};
    use std::net::UdpSocket;
    use tcp_sidecar::Stack;
    let a = UdpSocket::bind("127.0.0.1:0").unwrap();
    let b = UdpSocket::bind("127.0.0.1:0").unwrap();
    let a_addr = a.local_addr().unwrap();
    let b_addr = b.local_addr().unwrap();
    let server =
        Stack::udp_with_listener(b, a_addr, [10, 0, 0, 2], [2, 0, 0, 0, 0, 2], Some(8443)).unwrap();
    let client =
        Stack::udp_with_listener(a, b_addr, [10, 0, 0, 1], [2, 0, 0, 0, 0, 1], None).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        assert!(client.accept_tcp().await.is_err());
        assert!(client.dial_tcp("localhost:8443").await.is_err());
        let pending = client.dial_tcp("10.0.0.3:8443");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), pending)
                .await
                .is_err()
        );
        assert!(client.dial_tcp("10.0.0.2:50051").await.is_err());
        let mut c = client.dial_tcp("10.0.0.2:8443").await.unwrap();
        let mut s = server.accept_tcp().await.unwrap();
        s.write_all(b"OK").await.unwrap();
        let mut data = [0; 2];
        c.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"OK");
    })
    .await
    .unwrap();
}
