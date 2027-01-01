#![cfg(all(unix, feature = "http2-tls"))]

#[path = "oracle_support/tls.rs"]
mod tls;

use grpc_dc::http2::H2Scheme;
use grpc_dc::http2_tls::{Client, Server};
use std::{fs::File, io::BufReader, sync::Arc};
use tls::Identity;
use tokio::io::duplex;

fn raw_config(id: &Identity) -> (rustls::ClientConfig, rustls::ServerConfig) {
    let provider = grpc_dc::http2_tls::crypto_provider();
    let mut cert = BufReader::new(File::open(&id.cert).unwrap());
    let cert = rustls_pemfile::certs(&mut cert).next().unwrap().unwrap();
    let mut key = BufReader::new(File::open(&id.key).unwrap());
    let key = rustls_pemfile::private_key(&mut key).unwrap().unwrap();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert.clone()).unwrap();
    let client = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let server = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
    (client, server)
}

#[test]
fn honors_the_applications_rustls_provider() {
    use grpc_dc::http2_tls::crypto_provider;
    use rustls::crypto::CryptoProvider;

    // This integration test binary has no other provider installer.
    let provider = crypto_provider();
    assert!(CryptoProvider::get_default().is_none());
    (*provider).clone().install_default().unwrap();
    assert!(Arc::ptr_eq(&crypto_provider(), CryptoProvider::get_default().unwrap()));
}

#[tokio::test]
async fn verified_h2_checks_peer_name_and_trust() {
    let id = Identity::new();
    let other = Identity::new();
    let server = Server::new(&id.cert, &id.key).unwrap();
    let client = Client::new("localhost", Some(&id.cert)).unwrap();
    let (a, b) = duplex(65536);
    let (conn, stream) = tokio::try_join!(client.http2(a), server.accept(b)).unwrap();
    assert_eq!(conn.scheme(), H2Scheme::Https);
    assert_eq!(stream.get_ref().1.server_name(), Some("localhost"));
    assert_eq!(stream.get_ref().1.alpn_protocol(), Some(b"h2".as_slice()));
    for (name, root) in [("localhost", &other.cert), ("other.invalid", &id.cert)] {
        let client = Client::new(name, Some(root)).unwrap();
        let (a, b) = duplex(65536);
        let (outbound, _) = tokio::join!(client.http2(a), server.accept(b));
        assert!(outbound.is_err());
    }
    assert!(Client::new("localhost", Some(&id.key)).is_err());
}

#[tokio::test]
async fn neither_end_accepts_tls_without_alpn() {
    let id = Identity::new();
    let (raw_client, mut raw_server) = raw_config(&id);
    // The client closes immediately when h2 is absent. Avoid a post-handshake
    // ticket write on the raw peer after this intentional disconnect.
    raw_server.send_tls13_tickets = 0;
    let server = Server::new(&id.cert, &id.key).unwrap();
    let client = Client::new("localhost", Some(&id.cert)).unwrap();

    let (a, b) = duplex(65536);
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(raw_server));
    let (outbound, accepted) = tokio::join!(client.http2(a), acceptor.accept(b));
    accepted.expect("TLS server handshake");
    assert!(outbound
        .err()
        .unwrap()
        .message
        .contains("did not negotiate h2"));

    let (a, b) = duplex(65536);
    let connector = tokio_rustls::TlsConnector::from(Arc::new(raw_client));
    let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
    let (connected, inbound) = tokio::join!(connector.connect(name, a), server.accept(b));
    connected.expect("TLS client handshake");
    assert!(inbound
        .err()
        .unwrap()
        .message
        .contains("did not negotiate h2"));
}
