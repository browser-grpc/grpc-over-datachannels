//! One bounded TCP poll loop for virtual Ethernet, UDP and Linux TUN.
#[cfg(target_os = "linux")]
pub use crate::device::Port as TunDevice;
pub use crate::device::{Port as UdpDevice, QueueRx, QueueTx};
use crate::{
    device::{Port, Wire},
    stats::WireStats,
    Loss, SidecarStream, TcpStats, LISTEN_PORT,
};

use smoltcp::iface::{Config, Interface, PollIngressSingleResult, SocketHandle, SocketSet};
use smoltcp::socket::tcp::{Socket, SocketBuffer, State};
use smoltcp::time::{Duration, Instant};
use smoltcp::wire::{EthernetAddress, HardwareAddress, IpAddress, IpCidr};
use std::collections::VecDeque;
use std::io;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};
use tokio::io::{duplex, AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, oneshot};

const PIPE_BYTES: usize = 64 * 1024;
const MAX_CONNECTIONS: usize = 128;
const BACKLOG: usize = 32;
const MAX_INGRESS: usize = 64;
const EPHEMERAL_START: u16 = 49152;

// One on-link subnet per family. The virtual link has no router or DNS.
type Addresses = [Option<IpCidr>; 2];

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn virtual_ip(ip: IpAddr) -> io::Result<IpAddress> {
    let addr = match ip {
        IpAddr::V4(addr) => IpAddress::Ipv4(addr),
        #[cfg(feature = "ipv6")]
        IpAddr::V6(addr) => IpAddress::Ipv6(addr),
        #[cfg(not(feature = "ipv6"))]
        IpAddr::V6(_) => {
            return Err(invalid(
                "virtual IPv6 requires the tcp-sidecar ipv6 feature",
            ))
        }
    };
    if !addr.is_unicast() {
        return Err(invalid("expected a unicast virtual IP"));
    }
    Ok(addr)
}

fn addresses(ips: &[IpAddr]) -> io::Result<Addresses> {
    if ips.is_empty() || ips.len() > smoltcp::config::IFACE_MAX_ADDR_COUNT.min(2) {
        return Err(invalid(
            "expected one virtual address per enabled IP family",
        ));
    }
    let mut out = [None; 2];
    for &ip in ips {
        let (slot, prefix) = if ip.is_ipv4() { (0, 24) } else { (1, 64) };
        if out[slot].is_some() {
            return Err(invalid("duplicate virtual IP family"));
        }
        out[slot] = Some(IpCidr::new(virtual_ip(ip)?, prefix));
    }
    Ok(out)
}

struct Connect {
    ip: IpAddress,
    port: u16,
    respond: oneshot::Sender<io::Result<SidecarStream>>,
    established: Option<oneshot::Sender<io::Result<()>>>,
}

/// One smoltcp interface with an optional listener and a shared observer.
pub struct Stack {
    requests: mpsc::Sender<Connect>,
    accepted: tokio::sync::Mutex<mpsc::Receiver<SidecarStream>>,
    stats: Arc<Mutex<WireStats>>,
}

impl Stack {
    /// Tunnel Ethernet in UDP datagrams to one peer (no privileges).
    pub fn udp(bind: SocketAddr, peer: SocketAddr, ip: [u8; 4], mac: [u8; 6]) -> io::Result<Self> {
        Self::udp_from_socket(UdpSocket::bind(bind)?, peer, ip, mac)
    }

    /// Use an already bound socket so peers can exchange dynamically
    /// allocated addresses without closing and racing to rebind a port.
    pub fn udp_from_socket(
        socket: UdpSocket,
        peer: SocketAddr,
        ip: [u8; 4],
        mac: [u8; 6],
    ) -> io::Result<Self> {
        Self::udp_with_listener(socket, peer, ip, mac, Some(LISTEN_PORT))
    }

    /// Configure the virtual TCP listener independently of the UDP tunnel.
    /// A client-only stack can disable the listener with None.
    pub fn udp_with_listener(
        socket: UdpSocket,
        peer: SocketAddr,
        ip: [u8; 4],
        mac: [u8; 6],
        listen: Option<u16>,
    ) -> io::Result<Self> {
        Self::udp_with_addresses(socket, peer, &[ip.into()], mac, listen)
    }

    /// Carry Ethernet over a connected UDP socket. Configure IPv4 (/24),
    /// IPv6 (/64, feature `ipv6`) or both, independently of the tunnel family.
    pub fn udp_with_addresses(
        socket: UdpSocket,
        peer: SocketAddr,
        ips: &[IpAddr],
        mac: [u8; 6],
        listen: Option<u16>,
    ) -> io::Result<Self> {
        let ips = addresses(ips)?;
        if listen == Some(0) || mac[0] & 1 != 0 || mac == [0; 6] {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid virtual address, port or MAC",
            ));
        }
        socket.connect(peer)?;
        socket.set_nonblocking(true)?;
        Ok(Self::standalone(
            Port::new(Wire::Udp(socket)),
            ips,
            EthernetAddress(mac).into(),
            listen,
        ))
    }

    /// Linux TUN uses bare IP packets. The caller configures the other
    /// end of the interface separately. An empty name selects a free TUN.
    #[cfg(target_os = "linux")]
    pub fn tun(name: &str, ip: [u8; 4]) -> io::Result<Self> {
        Self::tun_with_addresses(name, &[ip.into()])
    }

    /// Linux raw IP interface with the same virtual prefixes as Ethernet.
    #[cfg(target_os = "linux")]
    pub fn tun_with_addresses(name: &str, ips: &[IpAddr]) -> io::Result<Self> {
        let ips = addresses(ips)?;
        Ok(Self::standalone(
            Port::tun(name)?,
            ips,
            HardwareAddress::Ip,
            Some(LISTEN_PORT),
        ))
    }

    fn standalone(port: Port, ips: Addresses, hw: HardwareAddress, listen: Option<u16>) -> Self {
        let (stack, driver) = Driver::new(port, ips, hw, listen);
        run([driver]);
        stack
    }

    pub(crate) fn pair(loss: Loss) -> (Self, Self) {
        let ((client, a), (server, b)) = Driver::pair(loss);
        run([a, b]);
        (client, server)
    }

    /// A stream is returned once TCP starts connecting. First writes
    /// wait in the bounded pipe until the handshake succeeds.
    pub async fn connect(&self, ip: [u8; 4], port: u16) -> io::Result<SidecarStream> {
        self.connect_to((ip, port).into()).await
    }

    /// Open a virtual stream, buffering until the handshake succeeds.
    pub async fn connect_to(&self, peer: SocketAddr) -> io::Result<SidecarStream> {
        self.open(peer, None).await
    }

    /// Match OS dial semantics for HTTP/2 and TLS. An unreachable peer
    /// must not appear to be a successful connection with buffered writes.
    pub async fn connect_established(&self, ip: [u8; 4], port: u16) -> io::Result<SidecarStream> {
        self.connect_established_to((ip, port).into()).await
    }

    /// Wait for the TCP handshake before returning an IP stream.
    pub async fn connect_established_to(&self, peer: SocketAddr) -> io::Result<SidecarStream> {
        let (tx, rx) = oneshot::channel();
        let stream = self.open(peer, Some(tx)).await?;
        rx.await.map_err(|_| stopped())??;
        Ok(stream)
    }

    async fn open(
        &self,
        peer: SocketAddr,
        established: Option<oneshot::Sender<io::Result<()>>>,
    ) -> io::Result<SidecarStream> {
        if peer.port() == 0 || matches!(peer, SocketAddr::V6(v6) if v6.scope_id() != 0) {
            return Err(invalid("invalid virtual TCP endpoint"));
        }
        let ip = virtual_ip(peer.ip())?;
        let (tx, rx) = oneshot::channel();
        self.requests
            .send(Connect {
                ip,
                port: peer.port(),
                respond: tx,
                established,
            })
            .await
            .map_err(|_| stopped())?;
        rx.await.map_err(|_| stopped())?
    }

    pub async fn accept(&self) -> io::Result<SidecarStream> {
        self.accepted.lock().await.recv().await.ok_or_else(stopped)
    }

    pub fn stats(&self) -> TcpStats {
        self.stats.lock().unwrap().snapshot()
    }

    pub(crate) fn observer(&self) -> grpc_dc::http2::TcpObserver {
        let stats = self.stats.clone();
        Arc::new(move || stats.lock().unwrap().snapshot())
    }

    pub fn link_stats(&self) -> grpc_dc::link_stats::LinkStats {
        grpc_dc::link_stats::LinkStats::new().with_tcp(self.stats())
    }
}

fn stopped() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "stack stopped")
}

struct PollThread(std::thread::Thread);

impl Wake for PollThread {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

#[cfg(unix)]
struct PollDevice(mio::Waker);

#[cfg(unix)]
impl Wake for PollDevice {
    fn wake(self: Arc<Self>) {
        let _ = self.0.wake();
    }
}

// A standalone UDP or TUN stack can wait on both its file descriptor
// and the same pipes used by the in-process pair.
#[cfg(unix)]
fn device_waiter(port: &Port) -> io::Result<(Waker, impl FnMut(std::time::Duration))> {
    let mut poll = port.poller()?;
    let signal = mio::Waker::new(poll.registry(), mio::Token(1))?;
    let mut events = mio::Events::with_capacity(2);
    let wait = move |delay| {
        if let Err(e) = poll.poll(&mut events, Some(delay)) {
            if e.kind() != io::ErrorKind::Interrupted {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        }
    };
    Ok((Waker::from(Arc::new(PollDevice(signal))), wait))
}

fn run<const N: usize>(drivers: [Driver; N]) {
    std::thread::spawn(move || {
        #[cfg(unix)]
        if N == 1 {
            if let Ok((waker, wait)) = device_waiter(&drivers[0].device) {
                return drive(drivers, waker, wait);
            }
        }
        // Unpark retains a wake sent just before park_timeout. Standalone
        // devices without readiness support retain the 1 ms receive tick.
        let waker = Waker::from(Arc::new(PollThread(std::thread::current())));
        drive(drivers, waker, |delay| {
            std::thread::park_timeout(if N == 1 {
                std::time::Duration::from_millis(1)
            } else {
                delay
            });
        });
    });
}

fn drive<const N: usize>(
    mut drivers: [Driver; N],
    waker: Waker,
    mut wait: impl FnMut(std::time::Duration),
) {
    let start = std::time::Instant::now();
    let mut cx = Context::from_waker(&waker);
    while !drivers.iter().all(|d| d.requests.is_closed()) {
        let now = Instant::from_millis(start.elapsed().as_millis() as i64);
        for driver in &mut drivers {
            driver.tick(now, &mut cx);
        }
        if drivers.iter().any(|d| d.device.needs_poll()) {
            continue;
        }
        // Wake on the next TCP timer with a bounded fallback. Avoid
        // spinning on an expired timer until the next clock tick.
        let ms = drivers
            .iter_mut()
            .filter_map(|d| d.iface.poll_delay(now, &d.sockets))
            .map(|delay| delay.total_millis())
            .min()
            .unwrap_or(50)
            .clamp(1, 50);
        wait(std::time::Duration::from_millis(ms));
    }
}

struct Entry {
    handle: SocketHandle,
    // None while an inbound handshake is in progress.
    app: Option<SidecarStream>,
    connecting: bool,
    established: Option<oneshot::Sender<io::Result<()>>>,
}

struct Driver {
    device: Port,
    iface: Interface,
    requests: mpsc::Receiver<Connect>,
    accepted: Option<mpsc::Sender<SidecarStream>>,
    sockets: SocketSet<'static>,
    listener: Option<SocketHandle>,
    listen_port: Option<u16>,
    entries: Vec<Entry>,
    time_wait: VecDeque<SocketHandle>,
    next_port: u16,
}

fn socket() -> Socket<'static> {
    let buffer = || SocketBuffer::new(vec![0; 65535]);
    let mut sock = Socket::new(buffer(), buffer());
    // HEADERS, DATA and trailers can be separate short writes. Send
    // them promptly and acknowledge incoming segments without a timer.
    sock.set_nagle_enabled(false);
    sock.set_ack_delay(None);
    sock.set_timeout(Some(Duration::from_secs(30)));
    sock
}

impl Driver {
    fn pair(loss: Loss) -> ((Stack, Self), (Stack, Self)) {
        let (a, b) = Port::pair(loss);
        let mac = |last| EthernetAddress([2, 0, 0, 0, 0, last]).into();
        let local = |ip: [u8; 4]| {
            addresses(&[
                ip.into(),
                #[cfg(feature = "ipv6")]
                crate::cable_ipv6(ip[3]).into(),
            ])
            .expect("smoltcp must allow one address per enabled IP family")
        };
        let (client, a) = Driver::new(a, local(crate::CLIENT_IP), mac(1), None);
        let (server, b) = Driver::new(b, local(crate::SERVER_IP), mac(2), Some(LISTEN_PORT));
        ((client, a), (server, b))
    }

    fn new(
        mut device: Port,
        ips: Addresses,
        hw: HardwareAddress,
        listen: Option<u16>,
    ) -> (Stack, Self) {
        let mut iface = Interface::new(Config::new(hw), &mut device, Instant::ZERO);
        iface.update_ip_addrs(|addrs| {
            for addr in ips.into_iter().flatten() {
                addrs.push(addr).expect("address capacity already checked");
            }
        });
        let (req_tx, req_rx) = mpsc::channel(BACKLOG);
        let (accept_tx, accept_rx) = mpsc::channel(BACKLOG);
        let stack = Stack {
            requests: req_tx,
            accepted: tokio::sync::Mutex::new(accept_rx),
            stats: device.stats.clone(),
        };
        let driver = Self {
            device,
            iface,
            requests: req_rx,
            accepted: listen.map(|_| accept_tx),
            listen_port: listen,
            sockets: SocketSet::new(Vec::new()),
            listener: None,
            entries: Vec::new(),
            time_wait: VecDeque::new(),
            next_port: EPHEMERAL_START,
        };
        (stack, driver)
    }

    fn start(
        &mut self,
        ip: IpAddress,
        port: u16,
        established: Option<oneshot::Sender<io::Result<()>>>,
    ) -> io::Result<SidecarStream> {
        if self.entries.len() + usize::from(self.listener.is_some()) >= MAX_CONNECTIONS {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "TCP connection limit reached",
            ));
        }
        if !self
            .iface
            .ip_addrs()
            .iter()
            .any(|local| local.address().version() == ip.version())
        {
            return Err(invalid("no local address for the requested IP family"));
        }
        let local = loop {
            let n = self.next_port;
            self.next_port = n.checked_add(1).unwrap_or(EPHEMERAL_START);
            if Some(n) != self.listen_port
                && !self
                    .entries
                    .iter()
                    .map(|e| &e.handle)
                    .chain(&self.time_wait)
                    .any(|handle| {
                        self.sockets
                            .get::<Socket>(*handle)
                            .local_endpoint()
                            .is_some_and(|ep| ep.port == n)
                    })
            {
                break n;
            }
        };
        let mut sock = socket();
        let remote = (ip, port);
        sock.connect(self.iface.context(), remote, local)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid TCP endpoint"))?;
        let (stream, app) = duplex(PIPE_BYTES);
        self.entries.push(Entry {
            handle: self.sockets.add(sock),
            app: Some(app),
            connecting: true,
            established,
        });
        Ok(stream)
    }

    fn arm(&mut self) {
        let Some(port) = self.listen_port else { return };
        if self.entries.len() == MAX_CONNECTIONS {
            return;
        }
        if let Some(handle) = self.listener {
            match self.sockets.get::<Socket>(handle).state() {
                State::Listen => return,
                State::Closed => {
                    self.sockets.remove(handle);
                }
                _ => {
                    self.entries.push(Entry {
                        handle,
                        app: None,
                        connecting: false,
                        established: None,
                    });
                }
            }
            self.listener = None;
        }
        if self.entries.len() < MAX_CONNECTIONS {
            let mut sock = socket();
            sock.listen(port).expect("valid listener port");
            self.listener = Some(self.sockets.add(sock));
        }
    }

    fn tick(&mut self, now: Instant, cx: &mut Context<'_>) {
        for i in 0..BACKLOG {
            let Poll::Ready(Some(req)) = self.requests.poll_recv(cx) else {
                break;
            };
            // Re-arm the receiver after a full batch without delaying
            // the other interface or processing unbounded requests.
            if i + 1 == BACKLOG {
                cx.waker().wake_by_ref();
            }
            if !req.respond.is_closed() {
                let _ = req
                    .respond
                    .send(self.start(req.ip, req.port, req.established));
            }
        }
        self.arm();
        for _ in 0..MAX_INGRESS {
            match self
                .iface
                .poll_ingress_single(now, &mut self.device, &mut self.sockets)
            {
                PollIngressSingleResult::None => break,
                PollIngressSingleResult::SocketStateChanged => self.arm(),
                PollIngressSingleResult::PacketProcessed => {}
            }
        }
        for entry in &mut self.entries {
            let sock = self.sockets.get_mut::<Socket>(entry.handle);
            // Send the last handshake ACK before taking any buffered
            // application bytes. Otherwise scheduling can change which TCP
            // segment is retransmitted after the handshake packet is lost.
            if entry.connecting && sock.may_send() {
                entry.connecting = false;
                cx.waker().wake_by_ref();
                continue;
            }
            if let Some(sender) = entry.established.take() {
                if sender.is_closed() {
                    sock.abort();
                } else if sock.may_send() {
                    let _ = sender.send(Ok(()));
                } else if sock.is_open() {
                    entry.established = Some(sender);
                } else {
                    let _ = sender.send(Err(io::Error::new(
                        io::ErrorKind::NotConnected,
                        "virtual TCP handshake failed",
                    )));
                }
            }
            // Deliver a new inbound socket only after the handshake.
            if entry.app.is_none() && sock.may_send() {
                let (stream, app) = duplex(PIPE_BYTES);
                if self.accepted.as_ref().unwrap().try_send(stream).is_err() {
                    sock.abort();
                } else {
                    entry.app = Some(app);
                }
            }
            if let Some(app) = entry.app.as_mut() {
                pump(sock, app, cx);
            }
        }
        self.iface
            .poll_egress(now, &mut self.device, &mut self.sockets);
        // Flush a pending RST or final ACK before retiring a stream.
        // TIME-WAIT needs to answer duplicate FINs, but must never
        // hold an application pipe or exhaust the active stream limit.
        self.time_wait.retain(|&handle| {
            if self.sockets.get::<Socket>(handle).state() == State::Closed {
                self.sockets.remove(handle);
                return false;
            }
            true
        });
        self.entries.retain(|entry| {
            let sock = self.sockets.get::<Socket>(entry.handle);
            if (sock.is_open() && sock.state() != State::Listen) || sock.can_recv() {
                return true;
            }
            if sock.state() == State::TimeWait {
                if self.time_wait.len() == BACKLOG {
                    self.sockets.remove(self.time_wait.pop_front().unwrap());
                }
                self.time_wait.push_back(entry.handle);
            } else {
                self.sockets.remove(entry.handle);
            }
            false
        });
    }
}

// Consume only the bytes each bounded destination can accept. No
// independent per-connection staging queue or pending slice is needed.
fn pump(sock: &mut Socket<'_>, app: &mut SidecarStream, cx: &mut Context<'_>) {
    while sock.can_send() {
        let n = sock.send(|buf| {
            let mut read = ReadBuf::new(buf);
            match Pin::new(&mut *app).poll_read(cx, &mut read) {
                Poll::Ready(Ok(())) => (read.filled().len(), Some(read.filled().len())),
                Poll::Ready(Err(_)) => (0, Some(0)),
                Poll::Pending => (0, None),
            }
        });
        match n {
            Ok(Some(0)) => {
                sock.close();
                break;
            }
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    while sock.can_recv() {
        let n = sock.recv(|buf| {
            let count = match Pin::new(&mut *app).poll_write(cx, buf) {
                Poll::Ready(Ok(n)) => n,
                Poll::Ready(Err(_)) => buf.len(), // reader dropped
                Poll::Pending => 0,
            };
            (count, count)
        });
        if !matches!(n, Ok(1..)) {
            break;
        }
    }
    if !sock.may_recv() && !matches!(sock.state(), State::SynSent | State::SynReceived) {
        let _ = Pin::new(app).poll_shutdown(cx);
    }
}

#[test]
fn rpc_sockets_send_small_writes_and_acks_immediately() {
    let sock = socket();
    assert!(!sock.nagle_enabled());
    assert_eq!(sock.ack_delay(), None);
}

#[tokio::test]
async fn buffered_writes_follow_the_handshake_even_when_the_final_ack_is_lost() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Queue the bytes before either interface is polled. Advance the
    // virtual TCP clocks directly instead of depending on thread timing.
    let ((client, mut a), (server, mut b)) = Driver::pair(Loss::EveryFrame(5));
    let mut stream = a
        .start(
            virtual_ip(crate::SERVER_IP.into()).unwrap(),
            LISTEN_PORT,
            None,
        )
        .unwrap();
    let data = [42; 16 * 1024];
    stream.write_all(&data).await.unwrap();
    let mut cx = Context::from_waker(Waker::noop());
    let mut handshake = false;
    for ms in 0..30_000 {
        let now = Instant::from_millis(ms);
        a.tick(now, &mut cx);
        b.tick(now, &mut cx);
        let sock = a.sockets.get::<Socket>(a.entries[0].handle);
        if !handshake && sock.may_send() {
            assert_eq!(sock.send_queue(), 0, "first ACK carried application data");
            handshake = true;
        } else if handshake && sock.send_queue() == 0 {
            break;
        }
    }
    assert!(handshake);
    let mut peer = server.accepted.lock().await.try_recv().unwrap();
    let mut back = [0; 16 * 1024];
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        peer.read_exact(&mut back),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(back, data);
    assert!(client.stats().tcp_retransmits > 0);
}
