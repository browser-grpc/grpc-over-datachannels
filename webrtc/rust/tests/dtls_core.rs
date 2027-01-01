//! DtlsCore (sans-io established phase): after a driven
//! handshake, both sides convert to cores and exchange app
//! data by pumping datagrams by hand — no DtlsIo anywhere.

use dc_webrtc::dtls::{Dtls, DtlsConfig, DtlsIo, UdpDtlsIo};
use dc_webrtc::x509::Certificate;
use std::time::Duration;

#[path = "support/dtls_io.rs"]
mod dtls_io;
use dtls_io::io_pair;

fn config(cert: Certificate) -> DtlsConfig {
    DtlsConfig {
        certificate: cert,
        expected_peer_fingerprint: None,
        require_peer_certificate: false,
        session_resumption: false,
        session_ticket_key: None,
        connection_id: None,
        pair_hint: None,
    }
}

#[test]
fn cores_exchange_app_data_sans_io() {
    let (client_io, server_io) = io_pair();
    let server = std::thread::spawn(move || {
        Dtls::accept(server_io, &config(Certificate::generate_self_signed("server")))
            .expect("server handshake")
            .into_core()
    });
    let client = Dtls::connect(
        client_io,
        &config(Certificate::generate_self_signed("client")),
    )
    .expect("client handshake");
    assert!(client.peer_fingerprint().is_some(), "driven accessor");
    let mut client = client.into_core();
    let mut server = server.join().unwrap();

    // Fingerprint + SRTP accessors live on the core now.
    assert!(client.peer_fingerprint().is_some());
    assert!(server.peer_fingerprint().is_some());

    // Client -> server, pumped by hand.
    let packet = client.encrypt_app(b"ping").expect("encrypt");
    let got = server
        .handle_datagram(&packet)
        .expect("handle")
        .expect("app data");
    assert_eq!(got, b"ping");

    // Replay of the same datagram must not deliver twice.
    let replayed = server.handle_datagram(&packet).expect("replay handle");
    assert!(replayed.is_none(), "replay window rejects duplicate");

    // Server -> client reply.
    let reply = server.encrypt_app(b"pong").expect("encrypt reply");
    let got = client
        .handle_datagram(&reply)
        .expect("handle reply")
        .expect("app data");
    assert_eq!(got, b"pong");

    // Keying material export works sans-io.
    let a = client.export_keying_material("test", b"", 16);
    let b = server.export_keying_material("test", b"", 16);
    assert_eq!(a, b, "exporter agrees on both cores");
    assert_eq!(a.len(), 16);
}


fn exchange_batches<I: DtlsIo + Send + 'static>(left: I, right: I) {
    let mut server_config = config(Certificate::generate_self_signed("server"));
    server_config.connection_id = Some(vec![9; 6]);
    let server = std::thread::spawn(move || Dtls::accept(right, &server_config).unwrap());
    let mut client_config = config(Certificate::generate_self_signed("client"));
    client_config.connection_id = Some(vec![7; 4]);
    let mut client = Dtls::connect(left, &client_config).unwrap();
    let mut server = server.join().unwrap();
    for count in [0, 1, 15, 16, 17, 33] {
        let data: Vec<_> = (0..count).map(|i| vec![i as u8; i * 23]).collect();
        client.send_app_batch(&data).unwrap();
        for expected in data {
            let actual = server.recv_app_timeout(Duration::from_secs(2)).unwrap();
            assert_eq!(actual, Some(expected));
        }
        server.send_app(b"ack").unwrap();
        let ack = client.recv_app_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(ack.as_deref(), Some(&b"ack"[..]));
    }
}

#[test]
fn application_batches_match_on_udp_and_contiguous_transports() {
    let (left, right) = io_pair();
    exchange_batches(left, right);
    let socket = || std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let (left, right) = (socket(), socket());
    let (a, b) = (left.local_addr().unwrap(), right.local_addr().unwrap());
    exchange_batches(
        UdpDtlsIo { socket: left, peer: b },
        UdpDtlsIo { socket: right, peer: a },
    );
}
