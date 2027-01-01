//! Per-stream mailboxes for blocking and cooperative bindings. The host owns the reader
//! and runs synchronous handlers outside the lock. A packet may own a
//! foreign receive buffer. No payload copy is required for routing.
use crate::adapter::{grpc_frame, valid_length, FRAME_HEADER_BYTES, MAX_PAYLOAD};
use crate::status::code;
use crate::wire_gen::frame_type as grpc;
use std::collections::{HashMap, VecDeque};

pub const MAX_CALLS: usize = 256;
const MAX_BYTES: usize = 4 * MAX_PAYLOAD;
const MAX_FRAMES: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub enum Delivery {
    Start(u32),
    Queued,
    Ignored,
    Reset(Vec<u8>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Read<P> {
    Packet(P),
    Pending,
    Closed,
}

struct Stream<P> {
    packets: VecDeque<P>,
    bytes: usize,
    headers: bool,
    half_closed: bool,
    terminal: bool,
}

impl<P> Default for Stream<P> {
    fn default() -> Self {
        Self {
            packets: VecDeque::new(),
            bytes: 0,
            headers: false,
            half_closed: false,
            terminal: false,
        }
    }
}

pub struct Inbox<P> {
    incoming: bool,
    pub(crate) check_protobuf: bool,
    pub(crate) check_control: bool,
    limit: usize,
    streams: HashMap<u32, Stream<P>>,
    bytes: usize,
    frames: usize,
    next: u32,
    closed: bool,
}

pub fn reset(id: u32, status: u8, message: &str) -> Vec<u8> {
    let data = crate::control_json::status_payload(status, message).expect("bounded reset message");
    grpc_frame(grpc::RST, id, &data).expect("bounded reset")
}

pub fn checked_frame_id(frame: &[u8]) -> Option<u32> {
    let (_, id, _) = crate::adapter::grpc_parts(frame).ok()?;
    (id != 0).then_some(id)
}

pub(crate) fn frame_id(frame: &[u8]) -> Option<u32> {
    Some(u32::from_be_bytes(frame.get(1..5)?.try_into().ok()?))
}

impl<P: AsRef<[u8]> + From<Vec<u8>>> Inbox<P> {
    pub fn new(incoming: bool, limit: usize) -> Option<Self> {
        if !(1..=MAX_CALLS).contains(&limit) {
            return None;
        }
        Some(Self {
            incoming,
            check_protobuf: false,
            check_control: false,
            limit,
            streams: HashMap::new(),
            bytes: 0,
            frames: 0,
            next: 1,
            closed: false,
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn close(&mut self) {
        self.closed = true;
    }

    pub fn can_send(&self, id: u32) -> bool {
        !self.closed && self.streams.get(&id).is_some_and(|s| !s.terminal)
    }

    pub(crate) fn has_input(&self, id: u32) -> bool {
        self.streams.get(&id).is_some_and(|s| !s.packets.is_empty())
    }

    pub(crate) fn valid_outgoing(&self, kind: u8, data: &[u8]) -> bool {
        crate::metadata::valid(kind, !self.incoming, data)
    }

    pub(crate) fn opposite(&self) -> Self {
        let mut other = Self::new(!self.incoming, self.limit).expect("valid inbox limit");
        other.check_protobuf = self.check_protobuf;
        other.check_control = self.check_control;
        other
    }

    pub(crate) fn len(&self) -> usize {
        self.streams.len()
    }

    /// A host with its own stream allocator can reserve the matching
    /// response slot when a request HEADERS passes admission.
    pub(crate) fn reserve(&mut self, id: u32) -> bool {
        if self.incoming
            || self.closed
            || self.streams.len() >= self.limit
            || id == 0
            || self.streams.contains_key(&id)
        {
            return false;
        }
        self.streams.insert(id, Stream::default());
        true
    }

    pub fn open(&mut self) -> Option<u32> {
        let id = self.next;
        if !self.reserve(id) {
            return None;
        }
        self.next = id.checked_add(2).unwrap_or(0);
        Some(id)
    }

    pub fn remove(&mut self, id: u32) {
        if let Some(s) = self.streams.remove(&id) {
            self.frames -= s.packets.len();
            self.bytes -= s.bytes;
        }
    }

    pub fn take(&mut self, id: u32) -> Read<P> {
        let Some(s) = self.streams.get_mut(&id) else {
            return Read::Closed;
        };
        if let Some(p) = s.packets.pop_front() {
            self.frames -= 1;
            self.bytes -= p.as_ref().len();
            s.bytes -= p.as_ref().len();
            Read::Packet(p)
        } else if self.closed || s.terminal {
            Read::Closed
        } else {
            Read::Pending
        }
    }

    /// A rejection must also wake a local reader. Replace buffered data
    /// with a single small terminal packet even when the DATA budget is full.
    pub fn reject(&mut self, id: u32, status: u8, message: &str) -> Delivery {
        let packet = reset(id, status, message);
        if self.streams.contains_key(&id) {
            self.remove(id);
            self.frames += 1;
            self.bytes += packet.len();
            self.streams.insert(
                id,
                Stream {
                    packets: [P::from(packet.clone())].into(),
                    bytes: packet.len(),
                    terminal: true,
                    ..Stream::default()
                },
            );
        }
        Delivery::Reset(packet)
    }

    /// Validate and route a canonical grpc-dc frame, after optional Connect
    /// translation. Only HEADERS can create an incoming stream. Late packets
    /// for completed streams never wake or cancel another call.
    pub fn push(&mut self, packet: P) -> Delivery {
        let frame = packet.as_ref();
        let delivery = self.admit(frame, frame.get(FRAME_HEADER_BYTES..).unwrap_or_default());
        if matches!(delivery, Delivery::Start(_) | Delivery::Queued) {
            let id = frame_id(frame).expect("admitted frame");
            let s = self.streams.get_mut(&id).expect("admitted stream");
            self.frames += 1;
            self.bytes += frame.len();
            s.bytes += frame.len();
            s.packets.push_back(packet);
        }
        delivery
    }

    /// Apply the same stream transitions when the host can consume a
    /// borrowed frame immediately. Retain no message bytes on success.
    pub(crate) fn admit(&mut self, frame: &[u8], body: &[u8]) -> Delivery {
        let size = body.len();
        let Some(id) = frame_id(frame) else {
            return Delivery::Ignored;
        };
        if id == 0 || self.closed {
            return Delivery::Ignored;
        }
        let start = self.incoming && frame[0] == grpc::HEADERS && !self.streams.contains_key(&id);
        if !start && !self.can_send(id) {
            return Delivery::Ignored;
        }
        if !valid_length(frame, size) {
            return self.reject(id, code::INVALID_ARGUMENT, "invalid RPC frame length");
        };
        if start && self.streams.len() >= self.limit {
            return self.reject(id, code::RESOURCE_EXHAUSTED, "active call limit exceeded");
        }
        if self.frames >= MAX_FRAMES
            || size + FRAME_HEADER_BYTES > MAX_BYTES.saturating_sub(self.bytes)
        {
            return self.reject(id, code::RESOURCE_EXHAUSTED, "receive budget exceeded");
        }
        if self.check_control && !crate::metadata::valid(frame[0], self.incoming, body) {
            return self.reject(id, code::INVALID_ARGUMENT, "invalid RPC control frame");
        }
        let s = self.streams.entry(id).or_default();
        // A stalled call must leave space for traffic on another stream.
        if self.limit > 1
            && (s.packets.len() >= MAX_FRAMES / 2
                || size + FRAME_HEADER_BYTES > (MAX_BYTES / 2).saturating_sub(s.bytes))
        {
            return self.reject(
                id,
                code::RESOURCE_EXHAUSTED,
                "stream receive budget exceeded",
            );
        }
        match frame[0] {
            grpc::HEADERS if !s.headers && s.packets.is_empty() => s.headers = true,
            // Response HEADERS are optional, but cannot follow DATA.
            grpc::DATA if !s.half_closed => {
                if self.check_protobuf && !crate::fields::valid(body) {
                    return self.reject(id, code::INVALID_ARGUMENT, "invalid protobuf message");
                }
                s.headers = true;
            }
            grpc::HALF_CLOSE if self.incoming && size == 0 && !s.half_closed => {
                s.half_closed = true
            }
            grpc::TRAILERS if !self.incoming => s.terminal = true,
            grpc::RST => s.terminal = true,
            _ => return self.reject(id, code::INTERNAL, "unexpected stream frame"),
        }
        if start {
            Delivery::Start(id)
        } else {
            Delivery::Queued
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(ty: u8, id: u32) -> Vec<u8> {
        grpc_frame(ty, id, &[]).unwrap()
    }

    #[test]
    fn opposite_completion_order_keeps_empty_data_and_status() {
        let mut q = Inbox::<Vec<u8>>::new(false, 2).unwrap();
        let (a, b) = (q.open().unwrap(), q.open().unwrap());
        assert_eq!(q.open(), None);
        for id in [b, a] {
            q.push(packet(grpc::DATA, id));
            q.push(packet(grpc::TRAILERS, id));
            assert_eq!(q.push(packet(grpc::RST, id)), Delivery::Ignored);
        }
        q.close();
        for id in [a, b] {
            assert_eq!(q.take(id), Read::Packet(packet(grpc::DATA, id)));
            assert_eq!(q.take(id), Read::Packet(packet(grpc::TRAILERS, id)));
            assert_eq!(q.take(id), Read::Closed);
        }
        assert_eq!((q.bytes, q.frames), (0, 0));
    }

    #[test]
    fn late_headers_and_invalid_lengths_are_rejected() {
        let mut q = Inbox::<Vec<u8>>::new(false, 1).unwrap();
        let id = q.open().unwrap();
        let data = packet(grpc::DATA, id);
        q.push(data.clone());
        assert_eq!(q.take(id), Read::Packet(data.clone()));
        assert!(matches!(
            q.push(packet(grpc::HEADERS, id)),
            Delivery::Reset(_)
        ));
        assert_eq!(checked_frame_id(&data), Some(id));
        assert_eq!(checked_frame_id(&data[..5]), None);
        q.remove(id);
        let next = q.open().unwrap();
        assert!(matches!(
            q.push(packet(grpc::DATA, next)[..5].to_vec()),
            Delivery::Reset(_)
        ));
        q.remove(next);
        assert_eq!((q.bytes, q.frames), (0, 0));
    }

    #[test]
    fn overflow_and_interleaved_rejection_do_not_starve_other_calls() {
        let mut q = Inbox::<Vec<u8>>::new(true, 2).unwrap();
        assert_eq!(q.push(packet(grpc::DATA, 1)), Delivery::Ignored);
        for id in [1, 3] {
            assert_eq!(q.push(packet(grpc::HEADERS, id)), Delivery::Start(id));
            q.take(id);
        }
        assert!(matches!(
            q.push(packet(grpc::HEADERS, 5)),
            Delivery::Reset(_)
        ));
        for _ in 0..MAX_FRAMES / 2 {
            assert_eq!(q.push(packet(grpc::DATA, 1)), Delivery::Queued);
        }
        assert_eq!(q.push(packet(grpc::DATA, 3)), Delivery::Queued);
        assert_eq!(q.take(3), Read::Packet(packet(grpc::DATA, 3)));
        assert!(matches!(q.push(packet(grpc::DATA, 1)), Delivery::Reset(_)));
        assert!(matches!(q.take(1),Read::Packet(ref p) if p[0]==grpc::RST));
        assert_eq!(q.take(1), Read::Closed);
        assert_eq!(q.push(packet(grpc::HALF_CLOSE, 3)), Delivery::Queued);
        assert!(matches!(q.push(packet(grpc::DATA, 3)), Delivery::Reset(_)));
        q.remove(3);
        assert_eq!((q.bytes, q.frames), (0, 0));
        assert_eq!(q.push(packet(grpc::HEADERS, 5)), Delivery::Start(5));
    }
}
