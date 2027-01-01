//! In-memory datagram transport shared by driven DTLS tests.
use dc_webrtc::dtls::DtlsIo;
use std::io;
use std::sync::mpsc;
use std::time::Duration;

pub struct MemoryIo {
    tx: mpsc::Sender<Vec<u8>>,
    rx: mpsc::Receiver<Vec<u8>>,
}

pub fn io_pair() -> (MemoryIo, MemoryIo) {
    let (tx1, rx1) = mpsc::channel();
    let (tx2, rx2) = mpsc::channel();
    (
        MemoryIo { tx: tx1, rx: rx2 },
        MemoryIo { tx: tx2, rx: rx1 },
    )
}

impl DtlsIo for MemoryIo {
    fn send_packet(&mut self, packet: &[u8]) -> io::Result<()> {
        self.tx
            .send(packet.to_vec())
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "peer gone"))
    }

    fn recv_packet(&mut self, timeout: Duration) -> io::Result<Option<Vec<u8>>> {
        match self.rx.recv_timeout(timeout) {
            Ok(packet) => Ok(Some(packet)),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "peer gone"))
            }
        }
    }
}
