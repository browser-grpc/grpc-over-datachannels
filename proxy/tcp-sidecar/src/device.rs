//! All three front ends use one frame path. A paired cable counts a
//! frame at the sender only. Real devices observe TX and RX separately.
use crate::{stats::WireStats, Loss};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::time::Instant;
use std::collections::VecDeque;
use std::io;
use std::net::UdpSocket;
use std::sync::{Arc, Mutex};

type Frames = Arc<Mutex<VecDeque<Vec<u8>>>>;
const MAX_CABLE_FRAMES: usize = 256;
const ETHERNET_MTU: usize = 1514;

pub(crate) enum Wire {
    Cable {
        rx: Frames,
        tx: Frames,
        loss: Loss,
    },
    Udp(UdpSocket),
    #[cfg(target_os = "linux")]
    Tun(std::fs::File),
}

impl Wire {
    fn medium(&self) -> Medium {
        match self {
            Self::Cable { .. } | Self::Udp(_) => Medium::Ethernet,
            #[cfg(target_os = "linux")]
            Self::Tun(_) => Medium::Ip,
        }
    }

    fn read(&mut self) -> Option<Vec<u8>> {
        // No intermediate unbounded queue. Each poll reads at most
        // one frame. One extra byte lets the port detect truncation.
        let mut buf = [0; ETHERNET_MTU + 1];
        let n = match self {
            Self::Cable { rx, .. } => return rx.lock().unwrap().pop_front(),
            Self::Udp(socket) => socket.recv(&mut buf).ok()?,
            #[cfg(target_os = "linux")]
            Self::Tun(file) => std::io::Read::read(file, &mut buf).ok()?,
        };
        Some(buf[..n].to_vec())
    }

    fn write(&mut self, stats: &Mutex<WireStats>, frame: Vec<u8>) {
        if let Self::Cable { tx, loss, .. } = self {
            let mut queue = tx.lock().unwrap();
            let loss = if queue.len() >= MAX_CABLE_FRAMES {
                Loss::EveryFrame(1)
            } else {
                *loss
            };
            if stats.lock().unwrap().forward(&frame, loss) {
                queue.push_back(frame);
            }
            return;
        }
        stats.lock().unwrap().observe_tx(&frame);
        // A nonblocking device that cannot accept a complete datagram
        // loses that frame. TCP will recover via its normal retry path.
        let _ = match self {
            Self::Udp(socket) => socket.send(&frame),
            #[cfg(target_os = "linux")]
            Self::Tun(file) => std::io::Write::write(file, &frame),
            Self::Cable { .. } => unreachable!(),
        };
    }
}

pub struct Port {
    wire: Wire,
    read_more: bool,
    pub(crate) stats: Arc<Mutex<WireStats>>,
}

impl Port {
    pub(crate) fn pair(loss: Loss) -> (Self, Self) {
        let a = Frames::default();
        let b = Frames::default();
        let mut first = Self::new(Wire::Cable {
            rx: a.clone(),
            tx: b.clone(),
            loss,
        });
        let second = Self::new(Wire::Cable { rx: b, tx: a, loss });
        first.stats = second.stats.clone();
        (first, second)
    }

    pub(crate) fn needs_poll(&self) -> bool {
        match &self.wire {
            // The other endpoint may have just queued a reply.
            Wire::Cable { rx, .. } => !rx.lock().unwrap().is_empty(),
            // After a readiness edge, drain the device through WouldBlock.
            _ => self.read_more,
        }
    }

    #[cfg(unix)]
    pub(crate) fn poller(&self) -> io::Result<mio::Poll> {
        use std::os::fd::AsRawFd;
        let fd = match &self.wire {
            Wire::Udp(socket) => socket.as_raw_fd(),
            #[cfg(target_os = "linux")]
            Wire::Tun(file) => file.as_raw_fd(),
            Wire::Cable { .. } => return Err(io::ErrorKind::Unsupported.into()),
        };
        let poll = mio::Poll::new()?;
        poll.registry().register(
            &mut mio::unix::SourceFd(&fd),
            mio::Token(0),
            mio::Interest::READABLE,
        )?;
        Ok(poll)
    }

    pub(crate) fn new(wire: Wire) -> Self {
        let stats = Arc::new(Mutex::new(WireStats::new(wire.medium())));
        Self {
            wire,
            read_more: false,
            stats,
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn tun(name: &str) -> io::Result<Self> {
        use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
        if name.len() >= libc::IFNAMSIZ || name.as_bytes().contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid TUN name",
            ));
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open("/dev/net/tun")?;
        // SAFETY: ifreq contains only C scalars, pointers and arrays
        // for which an all-zero representation is valid. The kernel
        // receives a writable ifreq for the duration of this call.
        let mut req: libc::ifreq = unsafe { std::mem::zeroed() };
        for (dst, src) in req.ifr_name.iter_mut().zip(name.bytes()) {
            *dst = src as libc::c_char;
        }
        req.ifr_ifru.ifru_flags = (libc::IFF_TUN | libc::IFF_NO_PI) as libc::c_short;
        if unsafe { libc::ioctl(file.as_raw_fd(), libc::TUNSETIFF, &mut req) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self::new(Wire::Tun(file)))
    }
}

pub struct QueueRx(Vec<u8>);
pub struct QueueTx<'a>(&'a mut Port);

impl RxToken for QueueRx {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

impl TxToken for QueueTx<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut buf = vec![0u8; len];
        let out = f(&mut buf);
        self.0.wire.write(&self.0.stats, buf);
        out
    }
}

impl Device for Port {
    type RxToken<'a> = QueueRx;
    type TxToken<'a> = QueueTx<'a>;

    fn receive(&mut self, _timestamp: Instant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
        let frame = self.wire.read();
        // The ingress budget may expire before the queue empties. A
        // rejected datagram also consumes one read, even at length zero.
        self.read_more = frame.is_some();
        let frame = frame?;
        if frame.is_empty() || frame.len() > ETHERNET_MTU {
            return None;
        }
        if !matches!(self.wire, Wire::Cable { .. }) {
            self.stats.lock().unwrap().observe_rx(&frame);
        }
        Some((QueueRx(frame), QueueTx(self)))
    }

    fn transmit(&mut self, _timestamp: Instant) -> Option<Self::TxToken<'_>> {
        Some(QueueTx(self))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.medium = self.wire.medium();
        caps.max_transmission_unit = if caps.medium == Medium::Ip {
            1500
        } else {
            ETHERNET_MTU
        };
        caps
    }
}

#[cfg(all(test, unix))]
#[test]
fn drain_a_udp_burst_across_rejected_datagrams_and_poll_budgets() {
    let rx = UdpSocket::bind("127.0.0.1:0").unwrap();
    let tx = UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_nonblocking(true).unwrap();
    tx.connect(rx.local_addr().unwrap()).unwrap();
    let mut port = Port::new(Wire::Udp(rx));
    let mut poll = port.poller().unwrap();
    let mut events = mio::Events::with_capacity(2);
    let now = Instant::from_millis(0);

    for frame in [&[][..], &[0; ETHERNET_MTU + 10], b"first", b"second"] {
        tx.send(frame).unwrap();
    }
    poll.poll(&mut events, Some(std::time::Duration::from_secs(2)))
        .unwrap();
    assert!(events
        .iter()
        .any(|e| e.token() == mio::Token(0) && e.is_readable()));
    // Don't require a second readiness edge after a zero-length or
    // oversized datagram, or when the last read used up our budget.
    for _ in 0..2 {
        assert!(port.receive(now).is_none());
        assert!(port.needs_poll());
    }
    for data in [&b"first"[..], b"second"] {
        let (QueueRx(frame), _) = port.receive(now).unwrap();
        assert_eq!(frame, data);
        assert!(port.needs_poll());
    }
    assert!(port.receive(now).is_none());
    assert!(!port.needs_poll());
    assert_eq!(port.stats.lock().unwrap().snapshot().frames_received, 2);
}
