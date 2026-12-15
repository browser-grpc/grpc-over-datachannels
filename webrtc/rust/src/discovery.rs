//! Listener STUN state. Only the listener's UDP reader drives this state
//! machine. Never start a second receiver or consume a peer's transactions.
use super::RendezvousListener;
use crate::proto_gen::{stun_attr, stun_msg};
use crate::stun::{self, Message};
use std::io;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct DiscoveryOptions {
    /// host:port pairs. Empty inherits RendezvousOptions.stun_servers.
    pub servers: Vec<String>,
    pub refresh: Duration,
    pub timeout: Duration,
    pub retries: u8,
}

impl Default for DiscoveryOptions {
    fn default() -> Self {
        Self {
            servers: vec![],
            refresh: Duration::from_secs(20),
            timeout: Duration::from_millis(500),
            retries: 2,
        }
    }
}

/// Observations only. Even consistent mappings do not prove reachability.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiscoverySnapshot {
    pub observations: Vec<(SocketAddr, Option<SocketAddr>)>,
    pub inconsistent: bool,
    pub timeouts: u64,
    pub refreshes: u64,
}

struct Probe {
    server: SocketAddr,
    mapped: Option<SocketAddr>,
    due: Instant,
    pending: Option<Message>,
    attempts: u8,
}

pub(super) struct Discovery {
    config: DiscoveryOptions,
    probes: Vec<Probe>,
    changes: SyncSender<()>,
    timeouts: u64,
    refreshes: u64,
}

impl RendezvousListener {
    /// Resolve once at startup. Notifications coalesce. Read discovery()
    /// after each wakeup for the latest state, including mapping loss.
    pub fn start_discovery(&self, mut config: DiscoveryOptions) -> io::Result<Receiver<()>> {
        if config.servers.is_empty() {
            config.servers.clone_from(&self.inner.stun_servers);
        }
        let valid = Duration::from_millis(20)..=Duration::from_secs(3600);
        if !(1..=16).contains(&config.servers.len())
            || !valid.contains(&config.refresh)
            || !valid.contains(&config.timeout)
            || config.retries > 5
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid STUN discovery settings",
            ));
        }
        let mut probes = Vec::<Probe>::new();
        for server in &config.servers {
            let addr = server
                .to_socket_addrs()?
                .find(|a| {
                    a.is_ipv6() == self.local_addr().is_ipv6()
                        && a.port() != 0
                        && !a.ip().is_unspecified()
                        && !a.ip().is_multicast()
                })
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "no compatible STUN server address",
                    )
                })?;
            if !probes.iter().any(|p| p.server == addr) {
                probes.push(Probe {
                    server: addr,
                    mapped: None,
                    due: Instant::now(),
                    pending: None,
                    attempts: 0,
                });
            }
        }
        let mut slot = self.inner.discovery.lock().unwrap();
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "listener closed",
            ));
        }
        if slot.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "discovery already running",
            ));
        }
        let (changes, rx) = sync_channel(1);
        *slot = Some(Discovery {
            config,
            probes,
            changes,
            timeouts: 0,
            refreshes: 0,
        });
        Ok(rx)
    }

    pub fn discovery(&self) -> Option<DiscoverySnapshot> {
        self.inner.discovery.lock().unwrap().as_ref().map(|d| {
            let mut mapped = d.probes.iter().filter_map(|p| p.mapped);
            let first = mapped.next();
            DiscoverySnapshot {
                inconsistent: mapped.any(|addr| Some(addr) != first),
                observations: d.probes.iter().map(|p| (p.server, p.mapped)).collect(),
                timeouts: d.timeouts,
                refreshes: d.refreshes,
            }
        })
    }

    /// The first candidate also fills the legacy host and port fields.
    /// With public_only set, no private host or private mapping is disclosed.
    pub fn descriptor_json(&self, hosts: &[IpAddr], public_only: bool) -> Option<String> {
        let mut entries = Vec::new();
        let mut add = |addr: SocketAddr, kind| {
            let ip = addr.ip();
            let private = match ip {
                IpAddr::V4(v) => {
                    v.is_private()
                        || v.is_link_local()
                        || v.is_broadcast()
                        || (v.octets()[0] == 100 && (64..128).contains(&v.octets()[1]))
                }
                IpAddr::V6(v) => v.is_unique_local() || v.is_unicast_link_local(),
            };
            if !ip.is_unspecified()
                && !ip.is_multicast()
                && !(public_only && (private || ip.is_loopback()))
                && !entries.iter().any(|(a, _)| *a == addr)
            {
                entries.push((addr, kind));
            }
        };
        for &host in hosts {
            add(
                SocketAddr::new(stun::normalize_ip(host), self.local_addr().port()),
                "host",
            );
        }
        if let Some(snapshot) = self.discovery() {
            for (_, mapped) in snapshot.observations {
                if let Some(addr) = mapped {
                    add(addr, "srflx");
                }
            }
        }
        let (first, _) = entries.first()?;
        let mut descriptor = self.descriptor(&first.ip().to_string());
        descriptor.port = first.port();
        let mut json = descriptor.to_json();
        json.pop();
        json.push_str(",\"candidates\":[");
        for (i, (addr, kind)) in entries.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            json.push_str(&format!(
                "{{\"host\":\"{}\",\"port\":{},\"type\":\"{}\"}}",
                addr.ip(),
                addr.port(),
                kind
            ));
        }
        json.push_str("]}");
        Some(json)
    }
}

impl Discovery {
    pub(super) fn tick(&mut self, socket: &UdpSocket) -> Duration {
        let now = Instant::now();
        let mut wait = Duration::from_millis(200);
        for p in &mut self.probes {
            if now >= p.due {
                if p.attempts > self.config.retries {
                    self.timeouts += 1;
                    p.pending = None;
                    p.attempts = 0;
                    p.due = now + jitter(self.config.refresh);
                    if p.mapped.take().is_some() {
                        let _ = self.changes.try_send(());
                    }
                } else {
                    let request = p
                        .pending
                        .get_or_insert_with(|| Message::new(stun_msg::BINDING_REQUEST));
                    let _ = socket.send_to(&request.encode(None), p.server);
                    self.refreshes += 1;
                    p.due = now + self.config.timeout * (1 << p.attempts);
                    p.attempts += 1;
                }
            }
            wait = wait.min(p.due.saturating_duration_since(now));
        }
        wait.max(Duration::from_millis(1))
    }

    pub(super) fn consume(&mut self, src: SocketAddr, m: &Message, raw: &[u8]) -> bool {
        let Some(p) = self.probes.iter_mut().find(|p| {
            p.pending
                .as_ref()
                .is_some_and(|req| req.transaction_id == m.transaction_id)
        }) else {
            return false;
        };
        if src != p.server
            || m.msg_type != stun_msg::BINDING_SUCCESS
            || raw.len() != 20 + u16::from_be_bytes([raw[2], raw[3]]) as usize
            || raw.len() % 4 != 0
            || (m.attr(stun_attr::FINGERPRINT).is_some() && !stun::fingerprint_ok(raw))
        {
            return true;
        }
        if let Some(addr) = m
            .attr(stun_attr::XOR_MAPPED_ADDRESS)
            .and_then(|attr| stun::decode_xor_mapped(attr, &m.transaction_id))
            .map(stun::normalize_addr)
        {
            if addr.port() == 0 || addr.ip().is_unspecified() || addr.ip().is_multicast() {
                return true;
            }
            p.attempts = 0;
            p.pending = None;
            p.due = Instant::now() + jitter(self.config.refresh);
            if p.mapped.replace(addr) != Some(addr) {
                let _ = self.changes.try_send(());
            }
        }
        true
    }
}

fn jitter(base: Duration) -> Duration {
    base.mul_f64(0.9 + f64::from(crate::crypto::random_bytes(1)[0]) / 1275.0)
}
