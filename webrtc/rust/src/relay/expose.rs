//! Keep the first inbound ICE check or DTLS handshake reachable via TURN.
use super::invalid;
use crate::{
    proto_gen::{stun_attr as a, stun_msg as m},
    stun::{xor_mapped_address, Message},
    turn::{self, TurnClient, TurnServerConfig},
};
use std::{
    collections::HashMap,
    io,
    net::{SocketAddr, UdpSocket},
    time::{Duration, Instant},
};

struct Flow {
    socket: UdpSocket,
    seen: Instant,
}
struct Pending {
    msg: Message,
    sent: Instant,
    retries: u8,
}

pub struct Exposure {
    socket: UdpSocket,
    client: TurnClient,
    target: SocketAddr,
    public: SocketAddr,
    flows: HashMap<SocketAddr, Flow>,
    pending: Vec<Pending>,
    renew: Instant,
    expires: Instant,
    pub latency: Duration,
    pub bytes: u64,
}
impl Exposure {
    /// The dialer must allocate on the same relay IP. Only forward to a fixed local service.
    pub fn open(
        server: SocketAddr,
        user: &str,
        password: &str,
        target: SocketAddr,
    ) -> io::Result<Self> {
        let cfg = TurnServerConfig::new(&server.to_string(), user, password);
        Self::with_config(&cfg, target)
    }
    pub fn with_config(cfg: &TurnServerConfig, target: SocketAddr) -> io::Result<Self> {
        let server: SocketAddr = cfg
            .address
            .parse()
            .map_err(|_| invalid("expected IPv4 relay address"))?;
        if !server.is_ipv4() || !target.ip().is_loopback() || target.port() == 0 {
            return Err(invalid("need IPv4 TURN and a loopback service"));
        }
        let start = Instant::now();
        let socket = UdpSocket::bind("0.0.0.0:0")?;
        if cfg.transport == turn::TurnTransport::Udp {
            socket.connect(server)?;
        }
        let timeout = Duration::from_secs(2);
        let client = turn::allocate_turn(&socket, cfg, timeout)?;
        let public = client
            .relayed
            .ok_or_else(|| invalid("missing relay address"))?;
        // Own the allocation before any fallible setup. Drop releases it
        // even when a permission is denied or the response times out.
        let ttl = client.lifetime.min(Duration::from_secs(30));
        let mut exposure = Self {
            socket,
            client,
            target,
            public,
            flows: HashMap::new(),
            pending: vec![],
            renew: start + ttl / 2,
            expires: start + ttl,
            latency: Duration::ZERO,
            bytes: 0,
        };
        let client = &exposure.client;
        if client.key.is_empty() {
            return Err(invalid("listener requires authenticated TURN"));
        }
        let req = turn::build_create_permission(client, &[public]).unwrap();
        let resp = turn::turn_request(&exposure.socket, client, &req, Some(&client.key), timeout)?;
        if resp.msg_type != m::CREATE_PERMISSION_REQUEST | 0x100 {
            return Err(invalid("TURN permission failed"));
        }
        exposure
            .socket
            .set_read_timeout(Some(Duration::from_millis(3)))?;
        exposure.latency = start.elapsed();
        if Instant::now() >= exposure.expires {
            return Err(invalid("TURN lease expired during setup"));
        }
        Ok(exposure)
    }
    pub fn address(&self) -> SocketAddr {
        self.public
    }
    fn incoming(&mut self, raw: &[u8]) -> io::Result<()> {
        if raw.is_empty() && self.client.stream.is_some() {
            return Err(invalid("TURN stream closed"));
        }
        let Some(msg) = Message::decode(raw) else {
            return Ok(());
        };
        if let Some(i) = self
            .pending
            .iter()
            .position(|p| p.msg.transaction_id == msg.transaction_id)
        {
            if !msg.check_integrity(raw, &self.client.key) {
                return Ok(());
            }
            let p = self.pending.swap_remove(i);
            if msg.msg_type != p.msg.msg_type | 0x100 {
                return Err(invalid("TURN renewal rejected"));
            }
            if msg.msg_type == m::REFRESH_REQUEST | 0x100 {
                self.client.lifetime = turn::lifetime_of(&msg);
                self.latency = p.sent.elapsed();
            }
            if self.pending.is_empty() {
                let ttl = self.client.lifetime.min(Duration::from_secs(30));
                self.renew = Instant::now() + ttl / 2;
                self.expires = Instant::now() + ttl;
            }
            return Ok(());
        }
        if msg.msg_type != m::DATA_INDICATION {
            return Ok(());
        }
        let Some((data, peer)) = turn::unwrap_incoming(Some(&self.client), raw, self.client.server)
        else {
            return Ok(());
        };
        if peer.ip() != self.public.ip() {
            return Ok(());
        }
        if !self.flows.contains_key(&peer) {
            if self.flows.len() >= 128 {
                return Ok(());
            }
            let socket = UdpSocket::bind(if self.target.is_ipv4() {
                "127.0.0.1:0"
            } else {
                "[::1]:0"
            })?;
            socket.connect(self.target)?;
            socket.set_nonblocking(true)?;
            self.flows.insert(
                peer,
                Flow {
                    socket,
                    seen: Instant::now(),
                },
            );
        }
        let f = self.flows.get_mut(&peer).unwrap();
        f.seen = Instant::now();
        self.bytes += f.socket.send(&data).unwrap_or_default() as u64;
        Ok(())
    }
    /// Reopen on error and republish the new address. Renewals run alongside data.
    pub fn poll(&mut self) -> io::Result<()> {
        let now = Instant::now();
        if now >= self.expires {
            return Err(invalid("TURN lease expired"));
        }
        if now >= self.renew && self.pending.is_empty() {
            for msg in [
                turn::build_refresh(&self.client),
                turn::build_create_permission(&self.client, &[self.public]).unwrap(),
            ] {
                turn::send_to_server(
                    &self.socket,
                    &self.client,
                    &msg.encode(Some(&self.client.key)),
                    false,
                )?;
                self.pending.push(Pending {
                    msg,
                    sent: now,
                    retries: 0,
                });
            }
        }
        for p in &mut self.pending {
            if p.sent.elapsed() >= Duration::from_millis(500) {
                if p.retries >= 3 {
                    return Err(invalid("TURN renewal timed out"));
                }
                turn::send_to_server(
                    &self.socket,
                    &self.client,
                    &p.msg.encode(Some(&self.client.key)),
                    false,
                )?;
                p.retries += 1;
                p.sent = now;
            }
        }
        let mut buf = [0u8; 8192];
        if self.client.stream.is_some() {
            if let Some(raw) = self
                .client
                .wait_inbox(Instant::now() + Duration::from_millis(3))
            {
                self.incoming(&raw)?;
                for frame in self.client.drain_inbox() {
                    self.incoming(&frame)?;
                }
            }
        } else {
            match self.socket.recv(&mut buf) {
                Ok(n) if n < buf.len() => self.incoming(&buf[..n])?,
                Ok(_) => {}
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => return Err(e),
            }
        }
        self.flows
            .retain(|_, f| f.seen.elapsed() < Duration::from_secs(90));
        for (peer, f) in &mut self.flows {
            for _ in 0..16 {
                let Ok(n) = f.socket.recv(&mut buf) else {
                    break;
                };
                if n >= buf.len() {
                    continue;
                }
                let mut msg = Message::new(m::SEND_INDICATION);
                msg.attrs.push((
                    a::XOR_PEER_ADDRESS,
                    xor_mapped_address(peer, &msg.transaction_id),
                ));
                msg.attrs.push((a::DATA, buf[..n].to_vec()));
                turn::send_to_server(&self.socket, &self.client, &msg.encode(None), false)?;
                f.seen = Instant::now();
                self.bytes += n as u64;
            }
        }
        Ok(())
    }
}
impl Drop for Exposure {
    fn drop(&mut self) {
        let mut req = turn::build_refresh(&self.client);
        req.attrs.retain(|(ty, _)| *ty != a::LIFETIME);
        req.attrs.push((a::LIFETIME, vec![0; 4]));
        let _ = turn::send_to_server(
            &self.socket,
            &self.client,
            &req.encode(Some(&self.client.key)),
            false,
        );
        if let Some(stream) = &self.client.stream {
            stream.shutdown();
        }
    }
}
