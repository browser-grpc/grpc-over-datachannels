//! grpc-dc-proxy (Rust): TCP <-> DataChannel proxy, both
//! directions, homegrown HTTP/2 (grpc_dc::http2, generated).
//! No external gRPC or HTTP/2 dependencies. The TCP side is
//! h2c, or TLS with --tls-cert/--tls-key (direction 1) /
//! --http2-tls (direction 2; --insecure-skip-verify for
//! self-signed backends, --tls-ca for a private root).
//! The DataChannel side is WebRTC-Direct.
//!
//! Direction 1 — stock HTTP/2 gRPC clients call a grpc-dc
//! server (the proxy dials the server over WebRTC-Direct):
//!
//!   grpc_dc_proxy --dc-dial <multiaddr> --http2 50051
//!   grpc_dc_proxy --dc-dial <multiaddr> --http2 50051 --tls-cert c.pem --tls-key k.pem
//!
//! Direction 2 — grpc-dc clients call a stock HTTP/2 gRPC
//! server (the proxy listens over WebRTC-Direct):
//!
//!   grpc_dc_proxy --dc-listen 4001 --http2-dial 127.0.0.1:50051
//!   grpc_dc_proxy --dc-listen 4001 --http2-dial localhost:50051 --http2-tls
//!
//! Compression terminates in the proxy in both directions;
//! the DataChannel wire is always uncompressed.

#[path = "grpc_dc_proxy/driver.rs"]
mod driver;

use grpc_dc::http2_tls;
use rustls::pki_types::{CertificateDer, ServerName};
use std::sync::Arc;

// Only the legacy example exposes this explicit self-signed test option.
fn insecure_client(name: &str) -> driver::Result<http2_tls::Client> {
    let config = rustls::ClientConfig::builder_with_provider(http2_tls::crypto_provider())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(NoVerify))
        .with_no_client_auth();
    Ok(http2_tls::Client::with_config(name, config)?)
}

#[derive(Debug)]
struct NoVerify;

impl rustls::client::danger::ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _end: &CertificateDer<'_>,
        _inter: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _m: &[u8],
        _c: &CertificateDer<'_>,
        _d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _m: &[u8],
        _c: &CertificateDer<'_>,
        _d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        vec![
            rustls::SignatureScheme::RSA_PKCS1_SHA256,
            rustls::SignatureScheme::RSA_PKCS1_SHA384,
            rustls::SignatureScheme::RSA_PKCS1_SHA512,
            rustls::SignatureScheme::RSA_PSS_SHA256,
            rustls::SignatureScheme::RSA_PSS_SHA384,
            rustls::SignatureScheme::RSA_PSS_SHA512,
            rustls::SignatureScheme::ECDSA_NISTP256_SHA256,
            rustls::SignatureScheme::ECDSA_NISTP384_SHA384,
            rustls::SignatureScheme::ED25519,
        ]
    }
}

#[tokio::main]
async fn main() -> driver::Result<()> {
    driver::Options::parse(Some(insecure_client))?
        .run_os()
        .await
}
