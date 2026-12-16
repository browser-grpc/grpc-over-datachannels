use super::{hex, invalid, now, password, valid_scope};
use crate::crypto::{hmac_sha256, md5};
use crate::proto_gen::{stun_attr as a, stun_msg as m};
use crate::stun::{decode_xor_mapped, xor_mapped_address, Message};
use crate::turn::{unwrap_channel_data, wrap_channel_data};
use std::{
    collections::HashMap,
    io,
    net::{SocketAddr, UdpSocket},
    time::{Duration, Instant},
};

const REALM: &[u8] = b"grpc-dc";
#[derive(Clone, Copy)]
pub struct Limits {
    pub allocations: usize,
    pub bytes_per_second: u64,
    pub lifetime: u32,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            allocations: 256,
            bytes_per_second: 4 * 1024 * 1024,
            lifetime: 600,
        }
    }
}
#[derive(Default, Debug, Clone, Copy)]
pub struct Usage {
    pub allocations: usize,
    pub bytes: u64,
    pub denied: u64,
}
struct Allocation {
    user: String,
    scope: String,
    listener: bool,
    port: u16,
    until: u64,
    permitted: u64,
    channels: HashMap<u16, (u16, u64)>,
    window: Instant,
    bytes: u64,
}
impl Allocation {
    fn fits(&mut self, size: u64, limit: u64) -> bool {
        if self.window.elapsed() >= Duration::from_secs(1) {
            self.bytes = 0;
            self.window = Instant::now();
        }
        size <= limit.saturating_sub(self.bytes)
    }
}

/// Drive poll() from one thread. Only the bound TURN socket needs ingress.
pub struct Relay {
    socket: UdpSocket,
    public: SocketAddr,
    secret: Vec<u8>,
    limits: Limits,
    clients: HashMap<SocketAddr, Allocation>,
    routes: HashMap<u16, SocketAddr>,
    usage: Usage,
    challenges: u32,
    last_sweep: u64,
    port: u16,
}
impl Relay {
    pub fn bind(addr: SocketAddr, secret: Vec<u8>, limits: Limits) -> io::Result<Self> {
        if !addr.is_ipv4()
            || addr.ip().is_unspecified()
            || secret.len() < 32
            || !(1..=16000).contains(&limits.allocations)
            || limits.bytes_per_second == 0
            || !(2..=3600).contains(&limits.lifetime)
        {
            return Err(invalid(
                "need a specific IPv4, strong secret and valid relay limits",
            ));
        }
        let socket = UdpSocket::bind(addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(100)))?;
        let public = socket.local_addr()?;
        Ok(Self {
            socket,
            public,
            secret,
            limits,
            clients: HashMap::new(),
            routes: HashMap::new(),
            usage: Usage::default(),
            challenges: 0,
            last_sweep: 0,
            port: 49151,
        })
    }
    pub fn address(&self) -> SocketAddr {
        self.public
    }
    pub fn usage(&self) -> Usage {
        Usage {
            allocations: self.clients.len(),
            ..self.usage
        }
    }
    fn remove(&mut self, src: SocketAddr) {
        if let Some(old) = self.clients.remove(&src) {
            self.routes.remove(&old.port);
        }
    }
    pub fn poll(&mut self) -> io::Result<()> {
        let mut buf = [0u8; 8192];
        let packet = self.socket.recv_from(&mut buf);
        let t = now();
        if t != self.last_sweep {
            self.last_sweep = t;
            self.challenges = 0;
            self.clients.retain(|_, c| {
                if c.until <= t {
                    self.routes.remove(&c.port);
                    return false;
                }
                c.channels.retain(|_, (_, end)| *end > t);
                true
            });
        }
        match packet {
            Ok((len, src)) if len < buf.len() => self.handle(src, &buf[..len], t),
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(e),
        }
        Ok(())
    }
    fn nonce(&self, src: SocketAddr, epoch: u64) -> Vec<u8> {
        hex(&hmac_sha256(&self.secret, &[format!("nonce/{src}/{epoch}").as_bytes()])[..16])
            .into_bytes()
    }
    fn reply(
        &self,
        src: SocketAddr,
        req: &Message,
        key: Option<&[u8]>,
        code: u16,
        mut attrs: Vec<(u16, Vec<u8>)>,
    ) {
        let mut resp = Message {
            msg_type: req.msg_type | if code == 0 { 0x100 } else { 0x110 },
            transaction_id: req.transaction_id,
            attrs: vec![],
        };
        if code != 0 {
            attrs.push((
                a::ERROR_CODE,
                vec![0, 0, (code / 100) as u8, (code % 100) as u8],
            ));
            if code == 401 || code == 438 {
                attrs.push((a::REALM, REALM.to_vec()));
                attrs.push((a::NONCE, self.nonce(src, now() / 86400)));
            }
        }
        resp.attrs = attrs;
        let _ = self.socket.send_to(&resp.encode(key), src);
    }
    fn handle(&mut self, src: SocketAddr, raw: &[u8], t: u64) {
        if matches!(raw.first(), Some(0x40..=0x4f)) {
            let Some((ch, payload)) = unwrap_channel_data(raw) else {
                return;
            };
            if let Some(&(dest, end)) = self.clients.get(&src).and_then(|c| c.channels.get(&ch)) {
                if end > t {
                    self.forward(src, dest, &payload, t);
                }
            }
            return;
        }
        let Some(q) = Message::decode(raw) else {
            return;
        };
        let encoded_len = 20
            + q.attrs
                .iter()
                .map(|(_, v)| 4 + ((v.len() + 3) & !3))
                .sum::<usize>();
        if encoded_len != raw.len()
            || raw.len() != 20 + u16::from_be_bytes([raw[2], raw[3]]) as usize
        {
            return;
        }
        let peer = || {
            decode_xor_mapped(q.attr(a::XOR_PEER_ADDRESS)?, &q.transaction_id)
                .filter(|p| p.ip() == self.public.ip())
                .map(|p| p.port())
        };
        if q.msg_type == m::SEND_INDICATION {
            if let (Some(port), Some(data)) = (peer(), q.attr(a::DATA)) {
                self.forward(src, port, data, t);
            }
            return;
        }
        if !matches!(
            q.msg_type,
            m::ALLOCATE_REQUEST
                | m::REFRESH_REQUEST
                | m::CREATE_PERMISSION_REQUEST
                | m::CHANNEL_BIND_REQUEST
        ) {
            return;
        }
        let Some(user) = q
            .attr(a::USERNAME)
            .and_then(|x| std::str::from_utf8(x).ok())
        else {
            if q.msg_type == m::ALLOCATE_REQUEST
                && q.attr(a::REQUESTED_TRANSPORT).and_then(|v| v.first()) == Some(&17)
                && self.challenges < 256
            {
                self.challenges += 1;
                self.reply(src, &q, None, 401, vec![]);
            }
            return;
        };
        let mut parts = user.split(':');
        let Some(expiry) = parts.next().and_then(|s| s.parse::<u64>().ok()) else {
            return;
        };
        let (Some(scope), Some(role), Some(_), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return;
        };
        if !valid_scope(scope) || !matches!(role, "listen" | "dial") || user.len() > 128 {
            return;
        }
        let key = md5(format!("{user}:grpc-dc:{}", password(&self.secret, user)).as_bytes());
        let Some(mi) = q
            .attrs
            .iter()
            .position(|(ty, _)| *ty == a::MESSAGE_INTEGRITY)
        else {
            return;
        };
        if q.attrs[mi + 1..]
            .iter()
            .any(|(ty, _)| *ty != a::FINGERPRINT)
            || q.attr(a::REALM) != Some(REALM)
            || !q.check_integrity(raw, &key)
            || expiry <= t
        {
            self.reply(src, &q, None, 401, vec![]);
            return;
        }
        // A valid nonce spans the longest credential lifetime, including midnight.
        if ![t / 86400, (t / 86400).saturating_sub(1)]
            .iter()
            .any(|&e| q.attr(a::NONCE) == Some(&self.nonce(src, e)))
        {
            self.reply(src, &q, Some(&key), 438, vec![]);
            return;
        }
        let error = |code| self.reply(src, &q, Some(&key), code, vec![]);
        if let Some(c) = self.clients.get(&src) {
            if c.user != user {
                return error(441);
            }
        } else if q.msg_type != m::ALLOCATE_REQUEST {
            return error(437);
        }
        let mut attrs = vec![];
        let life = (expiry - t).min(self.limits.lifetime as u64);
        match q.msg_type {
            m::ALLOCATE_REQUEST => {
                if q.attr(a::REQUESTED_TRANSPORT).and_then(|x| x.first()) != Some(&17) {
                    return error(442);
                }
                if !self.clients.contains_key(&src) {
                    if self.clients.len() >= self.limits.allocations
                        || self.clients.values().filter(|c| c.user == user).count() >= 4
                    {
                        self.reply(src, &q, Some(&key), 486, vec![]);
                        self.usage.denied += 1;
                        return;
                    }
                    loop {
                        self.port = self.port.checked_add(1).unwrap_or(49152);
                        if self.port != self.public.port() && !self.routes.contains_key(&self.port)
                        {
                            break;
                        }
                    }
                    self.routes.insert(self.port, src);
                    self.clients.insert(
                        src,
                        Allocation {
                            user: user.into(),
                            scope: scope.into(),
                            listener: role == "listen",
                            port: self.port,
                            until: t + life,
                            permitted: 0,
                            channels: HashMap::new(),
                            window: Instant::now(),
                            bytes: 0,
                        },
                    );
                }
                let c = &self.clients[&src];
                let addr = SocketAddr::new(self.public.ip(), c.port);
                attrs.push((
                    a::XOR_RELAYED_ADDRESS,
                    xor_mapped_address(&addr, &q.transaction_id),
                ));
                attrs.push((
                    a::XOR_MAPPED_ADDRESS,
                    xor_mapped_address(&src, &q.transaction_id),
                ));
                attrs.push((a::LIFETIME, ((c.until - t) as u32).to_be_bytes().to_vec()));
            }
            m::REFRESH_REQUEST => {
                let lifetime = if q.attr(a::LIFETIME) == Some(&[0; 4]) {
                    0
                } else {
                    life
                };
                if lifetime == 0 {
                    self.remove(src)
                } else {
                    self.clients.get_mut(&src).unwrap().until = t + lifetime;
                }
                attrs.push((a::LIFETIME, (lifetime as u32).to_be_bytes().to_vec()));
            }
            _ => {
                let Some(dest) = peer() else {
                    return error(403);
                };
                if q.msg_type == m::CHANNEL_BIND_REQUEST {
                    let Some([hi, lo, _, _]) = q.attr(a::CHANNEL_NUMBER) else {
                        return error(400);
                    };
                    let ch = u16::from_be_bytes([*hi, *lo]);
                    let channels = &self.clients[&src].channels;
                    if channels.len() >= 128 && !channels.contains_key(&ch) {
                        return error(508);
                    }
                    if !(0x4000..=0x4fff).contains(&ch)
                        || channels
                            .iter()
                            .any(|(k, (v, _))| (*k == ch) != (*v == dest))
                    {
                        return error(400);
                    }
                    self.clients
                        .get_mut(&src)
                        .unwrap()
                        .channels
                        .insert(ch, (dest, t + 600));
                }
                self.clients.get_mut(&src).unwrap().permitted = t + 300;
            }
        }
        self.reply(src, &q, Some(&key), 0, attrs);
    }

    fn forward(&mut self, src: SocketAddr, dest: u16, data: &[u8], t: u64) {
        let Some(&remote) = self.routes.get(&dest) else {
            return;
        };
        let Some(from) = self.clients.get(&src) else {
            return;
        };
        let to = &self.clients[&remote];
        if from.scope != to.scope
            || from.listener == to.listener
            || from.permitted <= t
            || to.permitted <= t
        {
            self.usage.denied += 1;
            return;
        }
        let port = from.port;
        let ch = to
            .channels
            .iter()
            .find(|(_, (p, end))| *p == port && *end > t)
            .map(|(&n, _)| n);
        let size = data.len() as u64;
        if ![src, remote].iter().all(|k| {
            self.clients
                .get_mut(k)
                .unwrap()
                .fits(size, self.limits.bytes_per_second)
        }) {
            self.usage.denied += 1;
            return;
        }
        let packet = if let Some(n) = ch {
            wrap_channel_data(n, data)
        } else {
            let mut msg = Message::new(m::DATA_INDICATION);
            let peer = SocketAddr::new(self.public.ip(), port);
            msg.attrs.push((
                a::XOR_PEER_ADDRESS,
                xor_mapped_address(&peer, &msg.transaction_id),
            ));
            msg.attrs.push((a::DATA, data.to_vec()));
            msg.encode(None)
        };
        if self.socket.send_to(&packet, remote).is_ok() {
            for k in [src, remote] {
                self.clients.get_mut(&k).unwrap().bytes += size;
            }
            self.usage.bytes += size;
        }
    }
}
