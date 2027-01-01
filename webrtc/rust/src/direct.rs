//! libp2p-style WebRTC-Direct: signaling-free client->server
//! connections over DTLS + SCTP datachannels.
//!
//! The listener owns a UDP socket and a self-signed certificate.
//! Its identity is the certificate hash ("certhash": multibase
//! base64url of the sha2-256 multihash of the cert DER), as in
//! libp2p multiaddrs:
//! `/ip4/203.0.113.7/udp/4001/webrtc-direct/certhash/f...`
//!
//! The dialer needs only the address and certhash: it starts a
//! DTLS handshake directly over UDP (no ICE, no SDP exchange —
//! the roles are fixed: dialer is DTLS client, listener is
//! DTLS server), pinned to the certhash. This suits servers
//! with a public address; clients behind NAT (including
//! symmetric NAT, via TURN) are Stage 2 (`direct_dial_turn`).

use crate::dtls::{Dtls, DtlsConfig, DtlsIo, Role};
use crate::endpoint::DcEndpoint;
use crate::io;
use crate::x509::Certificate;
use std::collections::{HashMap, VecDeque};
use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::Duration;

// ---------------------------------------------------------------------------
// certhash (multibase base64url of multihash sha2-256 of cert DER)
// ---------------------------------------------------------------------------

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn b64url_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64URL[(n >> 18) as usize & 63] as char);
        out.push(B64URL[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(B64URL[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(B64URL[n as usize & 63] as char);
        }
    }
    out
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a') as u32 + 26),
            b'0'..=b'9' => Some((c - b'0') as u32 + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    for chunk in bytes.chunks(4) {
        if chunk.len() == 1 {
            return None;
        }
        let mut n: u32 = 0;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c)? << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

/// The certhash string for a certificate (multibase 'f' +
/// base64url(0x12 0x20 || sha256(cert DER))).
pub fn certhash_of_cert(cert: &Certificate) -> String {
    let digest = crate::crypto::sha256(&cert.der);
    let mut mh = vec![0x12, 0x20];
    mh.extend_from_slice(&digest);
    format!("f{}", b64url_encode(&mh))
}

/// Parse a certhash into the 32-byte sha256 digest it pins.
pub fn parse_certhash(s: &str) -> Option<[u8; 32]> {
    let encoded = s.strip_prefix('f')?;
    let mh = b64url_decode(encoded)?;
    if mh.len() != 34 || mh[0] != 0x12 || mh[1] != 0x20 {
        return None;
    }
    mh[2..].try_into().ok()
}

/// SDP-style colon-hex fingerprint for a sha256 digest, as
/// `DtlsConfig::expected_peer_fingerprint` expects.
pub fn fingerprint_of_digest(digest: &[u8; 32]) -> String {
    digest
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

// ---------------------------------------------------------------------------
// multiaddr (the /webrtc-direct subset)
// ---------------------------------------------------------------------------

/// `/ip4/<a>/udp/<port>/webrtc-direct/certhash/<hash>` (also
/// accepts ip6). Returns the socket address and pinned digest.
pub fn parse_direct_multiaddr(s: &str) -> Option<(SocketAddr, [u8; 32])> {
    let parts: Vec<&str> = s.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() != 7 || parts[2] != "udp" || parts[4] != "webrtc-direct" || parts[5] != "certhash" {
        return None;
    }
    let ip: std::net::IpAddr = match parts[0] {
        "ip4" | "ip6" => parts[1].parse().ok()?,
        _ => return None,
    };
    let port: u16 = parts[3].parse().ok()?;
    let digest = parse_certhash(parts[6])?;
    Some((SocketAddr::new(ip, port), digest))
}

/// The direct multiaddr for a listener address + certhash.
pub fn direct_multiaddr(addr: SocketAddr, certhash: &str) -> String {
    let family = if addr.is_ipv6() { "ip6" } else { "ip4" };
    format!("/{family}/{}/udp/{}/webrtc-direct/certhash/{certhash}", addr.ip(), addr.port())
}

// ---------------------------------------------------------------------------
// listener + dialer
// ---------------------------------------------------------------------------

/// Shared listener socket demultiplexer: one reader thread
/// routes every datagram by source address -- to the live
/// endpoint that claimed that peer, or to a pending queue for
/// a peer whose handshake has not been accepted yet. Without
/// this, concurrent dialers sharing one listener socket would
/// steal each other's handshake packets.
struct DirectDemux {
    socket: UdpSocket,
    routes: Mutex<HashMap<SocketAddr, mpsc::Sender<Vec<u8>>>>,
    pending: Mutex<(HashMap<SocketAddr, VecDeque<Vec<u8>>>, VecDeque<SocketAddr>)>,
    pending_ready: Condvar,
    claim_gate: Mutex<()>,
    shutdown: AtomicBool,
}

impl DirectDemux {
    fn start(socket: UdpSocket) -> io::Result<Arc<Self>> {
        let demux = Arc::new(Self {
            socket: socket.try_clone()?,
            routes: Mutex::new(HashMap::new()),
            pending: Mutex::new((HashMap::new(), VecDeque::new())),
            pending_ready: Condvar::new(),
            claim_gate: Mutex::new(()),
            shutdown: AtomicBool::new(false),
        });
        let reader = demux.clone();
        std::thread::spawn(move || loop {
            if reader.shutdown.load(Ordering::SeqCst)
                && reader.routes.lock().unwrap().is_empty()
            {
                return;
            }
            let mut buf = vec![0u8; 65536];
            match reader.socket.recv_from(&mut buf) {
                Ok((n, addr)) => {
                    buf.truncate(n);
                    if buf.is_empty() {
                        continue;
                    }
                    // Match claim's lock order so the route cannot change
                    // between lookup and enqueueing a pending datagram.
                    let mut pending = reader.pending.lock().unwrap();
                    if let Some(tx) = reader.routes.lock().unwrap().get(&addr) {
                        let _ = tx.send(buf);
                        continue;
                    }
                    if !pending.0.contains_key(&addr) {
                        // Late data or shutdown records from a closed session
                        // must not consume the next accept().
                        use crate::proto_gen::{dtls_content, dtls_handshake};
                        if buf.len() < 25 || buf[0] != dtls_content::HANDSHAKE
                            || buf[3..5] != [0, 0] || buf[13] != dtls_handshake::CLIENT_HELLO
                        {
                            continue;
                        }
                        pending.1.push_back(addr);
                    }
                    pending.0.entry(addr).or_default().push_back(buf);
                    reader.pending_ready.notify_all();
                }
                Err(ref e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(_) => return,
            }
        });
        demux.socket.set_read_timeout(Some(Duration::from_millis(200)))?;
        Ok(demux)
    }

    /// Claim the next unclaimed peer: register its route and
    /// return its packet receiver, seeded with any datagrams
    /// that arrived before the claim. Serialized so two
    /// concurrent `accept` calls never claim the same peer.
    fn claim(&self) -> (SocketAddr, mpsc::Receiver<Vec<u8>>) {
        let _gate = self.claim_gate.lock().unwrap();
        let mut pending = self.pending.lock().unwrap();
        loop {
            if let Some(addr) = pending.1.pop_front() {
                let queued: Vec<Vec<u8>> = pending
                    .0
                    .remove(&addr)
                    .map(|q| q.into_iter().collect())
                    .unwrap_or_default();
                let (tx, rx) = mpsc::channel::<Vec<u8>>();
                for packet in queued {
                    let _ = tx.send(packet);
                }
                self.routes.lock().unwrap().insert(addr, tx);
                return (addr, rx);
            }
            let (next, _) = self
                .pending_ready
                .wait_timeout(pending, Duration::from_millis(200))
                .unwrap();
            pending = next;
        }
    }
}

/// Packet IO for one accepted connection: sends go straight to
/// the claimed peer; receives come from the demux route.
struct DirectIo {
    demux: Arc<DirectDemux>,
    peer: SocketAddr,
    rx: Mutex<mpsc::Receiver<Vec<u8>>>,
}

impl Drop for DirectIo {
    fn drop(&mut self) {
        // The reader also checks this map to decide when a dropped
        // listener has no remaining sessions and can release its socket.
        self.demux.routes.lock().unwrap().remove(&self.peer);
    }
}

impl DtlsIo for DirectIo {
    fn send_packet(&mut self, packet: &[u8]) -> io::Result<()> {
        self.demux.socket.send_to(packet, self.peer)?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn send_records(&mut self, records: &[crate::dtls::SealedRecord]) -> io::Result<()> {
        crate::mux::batch::send_records(&self.demux.socket, records, self.peer)
    }

    fn recv_packet(&mut self, timeout: Duration) -> io::Result<Option<Vec<u8>>> {
        match self.rx.lock().unwrap().recv_timeout(timeout) {
            Ok(packet) => Ok(Some(packet)),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => Ok(None),
        }
    }
}

fn server_config(certificate: Certificate) -> DtlsConfig {
    DtlsConfig {
        certificate,
        expected_peer_fingerprint: None,
        require_peer_certificate: false,
        session_resumption: false,
        session_ticket_key: None,
        connection_id: None,
        pair_hint: None,
    }
}

fn client_config(certificate: Certificate, digest: &[u8; 32]) -> DtlsConfig {
    DtlsConfig {
        certificate,
        expected_peer_fingerprint: Some(fingerprint_of_digest(digest)),
        require_peer_certificate: true,
        session_resumption: false,
        session_ticket_key: None,
        connection_id: None,
        pair_hint: None,
    }
}

/// A WebRTC-Direct listener: one UDP socket, one certificate,
/// any number of sequential or concurrent dialers (one
/// `accept` per connection; call it in a loop/thread).
pub struct DirectListener {
    socket: UdpSocket,
    certificate: Certificate,
    demux: Arc<DirectDemux>,
}

impl DirectListener {
    pub fn bind(addr: SocketAddr, certificate: Certificate) -> io::Result<Self> {
        let socket = UdpSocket::bind(addr)?;
        let demux = DirectDemux::start(socket.try_clone()?)?;
        Ok(Self { socket, certificate, demux })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.socket.local_addr().expect("bound socket")
    }

    /// This listener's certhash (its libp2p identity pin).
    pub fn certhash(&self) -> String {
        certhash_of_cert(&self.certificate)
    }

    /// The multiaddr dialers use to reach this listener.
    pub fn multiaddr(&self) -> String {
        direct_multiaddr(self.local_addr(), &self.certhash())
    }

    /// Accept one direct connection (blocking DTLS accept) and
    /// spawn its datachannel endpoint.
    pub fn accept(&self) -> io::Result<DcEndpoint> {
        let (peer, rx) = self.demux.claim();
        let io = DirectIo {
            demux: self.demux.clone(),
            peer,
            rx: Mutex::new(rx),
        };
        let dtls = Dtls::accept(io, &server_config(self.certificate.clone()))?;
        Ok(DcEndpoint::spawn(dtls, Role::Server, crate::sctp::SCTP_PORT))
    }
}

/// Dial a WebRTC-Direct listener at `addr`, pinning its
/// certificate to `certhash` (the string form, `f...`).
/// `certificate` is our own DTLS identity (self-signed is
/// fine; generate one when in doubt).
pub fn direct_dial(addr: SocketAddr, certhash: &str, certificate: Certificate) -> io::Result<DcEndpoint> {
    let digest = parse_certhash(certhash)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad certhash"))?;
    let socket = UdpSocket::bind(if addr.is_ipv6() {
        SocketAddr::new(std::net::Ipv6Addr::UNSPECIFIED.into(), 0)
    } else {
        SocketAddr::new(std::net::Ipv4Addr::UNSPECIFIED.into(), 0)
    })?;
    let io = crate::dtls::UdpDtlsIo { socket, peer: addr };
    let dtls = Dtls::connect(io, &client_config(certificate, &digest))?;
    Ok(DcEndpoint::spawn(dtls, Role::Client, crate::sctp::SCTP_PORT))
}

/// Packet IO over a TURN allocation: DTLS datagrams are wrapped
/// in Send indications / ChannelData to the listener and
/// unwrapped from Data indications / ChannelData on the way
/// back. This is the symmetric-NAT path: the dialer never sends
/// or receives a direct UDP packet to/from the listener, only
/// to its TURN server, so NAT mapping behavior cannot break it.
struct TurnDtlsIo {
    _refresh: std::sync::mpsc::Sender<()>,
    socket: UdpSocket,
    client: crate::turn::TurnClient,
    remote: SocketAddr,
    /// Stream-transport (TCP/TLS) inbound messages drained from
    /// the allocation's reader thread, awaiting unwrap.
    stream_queue: std::collections::VecDeque<Vec<u8>>,
}

impl DtlsIo for TurnDtlsIo {
    fn send_packet(&mut self, packet: &[u8]) -> io::Result<()> {
        crate::turn::send_pair(&self.socket, Some(&self.client), true, packet, self.remote)
    }

    fn recv_packet(&mut self, timeout: Duration) -> io::Result<Option<Vec<u8>>> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            // Stream transports deliver via the client inbox
            // (the reader thread owns the TCP/TLS connection);
            // UDP allocations have no inbox and fall through to
            // the socket poll below.
            for msg in self.client.drain_inbox() {
                self.stream_queue.push_back(msg);
            }
            while let Some(msg) = self.stream_queue.pop_front() {
                if msg.is_empty() {
                    return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "TURN stream closed"));
                }
                match crate::turn::unwrap_incoming(Some(&self.client), &msg, self.client.server) {
                    Some((data, peer)) if peer == self.remote => return Ok(Some(data)),
                    _ => continue,
                }
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            if self.client.stream.is_some() {
                // No UDP datagrams on a stream allocation: nap
                // briefly and re-drain the inbox.
                std::thread::sleep(Duration::from_millis(5).min(deadline - now));
                continue;
            }
            self.socket.set_read_timeout(Some(deadline - now))?;
            let mut buf = vec![0u8; 65536];
            match self.socket.recv_from(&mut buf) {
                Ok((n, src)) => {
                    if src != self.client.server { continue; }
                    buf.truncate(n);
                    match crate::turn::unwrap_incoming(Some(&self.client), &buf, src) {
                        Some((data, peer)) if peer == self.remote => return Ok(Some(data)),
                        _ => continue, // control traffic or another peer: keep waiting
                    }
                }
                Err(ref e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut =>
                {
                    return Ok(None)
                }
                Err(e) => return Err(io::Error::new(e.kind(), format!("{e}"))),
            }
        }
    }
}

/// Dial a WebRTC-Direct listener through a TURN allocation —
/// the path for a dialer behind a symmetric NAT (or any NAT
/// where direct UDP to the listener fails). `turn_cfg` carries
/// the TURN server + credentials; the allocation, permission
/// and channel binding for `addr` are set up before the DTLS
/// handshake, and a background refresher keeps them alive for
/// the life of the endpoint.
pub fn direct_dial_turn(
    addr: SocketAddr,
    certhash: &str,
    certificate: Certificate,
    turn_cfg: &crate::turn::TurnServerConfig,
) -> io::Result<DcEndpoint> {
    let digest = parse_certhash(certhash)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad certhash"))?;
    let timeout = Duration::from_secs(5);
    let socket = UdpSocket::bind(if addr.is_ipv6() {
        SocketAddr::new(std::net::Ipv6Addr::UNSPECIFIED.into(), 0)
    } else {
        SocketAddr::new(std::net::Ipv4Addr::UNSPECIFIED.into(), 0)
    })?;
    let mut client = crate::turn::allocate_turn(&socket, turn_cfg, timeout)?;
    if client.relayed.is_none() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "turn: no relayed address"));
    }
    crate::turn::create_permissions(&socket, &client, &[addr], timeout);
    crate::turn::bind_channels(&socket, &mut client, &[addr], timeout);
    let io = TurnDtlsIo {
        _refresh: crate::turn::direct_refresher(socket.try_clone()?, client.clone(), addr),
        socket,
        client,
        remote: addr,
        stream_queue: std::collections::VecDeque::new(),
    };
    let dtls = Dtls::connect(io, &client_config(certificate, &digest))?;
    Ok(DcEndpoint::spawn(dtls, Role::Client, crate::sctp::SCTP_PORT))
}

/// Dial by multiaddr through a TURN allocation (see
/// `direct_dial_turn`).
pub fn direct_dial_turn_multiaddr(
    multiaddr: &str,
    certificate: Certificate,
    turn_cfg: &crate::turn::TurnServerConfig,
) -> io::Result<DcEndpoint> {
    let (addr, digest) = parse_direct_multiaddr(multiaddr)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad direct multiaddr"))?;
    let certhash = {
        let mut mh = vec![0x12, 0x20];
        mh.extend_from_slice(&digest);
        format!("f{}", b64url_encode(&mh))
    };
    direct_dial_turn(addr, &certhash, certificate, turn_cfg)
}

/// Dial by multiaddr: `/ip4/.../udp/.../webrtc-direct/certhash/f...`.
pub fn direct_dial_multiaddr(multiaddr: &str, certificate: Certificate) -> io::Result<DcEndpoint> {
    let (addr, digest) = parse_direct_multiaddr(multiaddr)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad direct multiaddr"))?;
    let certhash = {
        let mut mh = vec![0x12, 0x20];
        mh.extend_from_slice(&digest);
        format!("f{}", b64url_encode(&mh))
    };
    direct_dial(addr, &certhash, certificate)
}

impl Drop for DirectListener {
    fn drop(&mut self) {
        self.demux.shutdown.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_record_does_not_create_another_pending_peer() {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = socket.local_addr().unwrap();
        let demux = DirectDemux::start(socket).unwrap();
        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        let mut packet = [0u8; 25];
        packet[0] = crate::proto_gen::dtls_content::APPLICATION_DATA;
        peer.send_to(&packet, addr).unwrap();
        packet[0] = crate::proto_gen::dtls_content::HANDSHAKE;
        packet[13] = crate::proto_gen::dtls_handshake::CLIENT_HELLO;
        peer.send_to(&packet, addr).unwrap();
        let (src, rx) = demux.claim();
        assert_eq!(rx.recv().unwrap(), packet);
        demux.routes.lock().unwrap().remove(&src);
        demux.shutdown.store(true, Ordering::SeqCst);
    }

    #[test]
    fn dropped_session_releases_route_and_listener_socket() {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let demux = DirectDemux::start(socket).unwrap();
        let peer = "127.0.0.1:1234".parse().unwrap();
        let (tx, rx) = mpsc::channel();
        demux.routes.lock().unwrap().insert(peer, tx);
        demux.shutdown.store(true, Ordering::SeqCst);
        drop(DirectIo { demux: demux.clone(), peer, rx: Mutex::new(rx) });
        assert!(demux.routes.lock().unwrap().is_empty());
        let weak = Arc::downgrade(&demux);
        drop(demux);
        for _ in 0..50 {
            if weak.upgrade().is_none() { return; }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("reader still holds the listening socket");
    }
}
