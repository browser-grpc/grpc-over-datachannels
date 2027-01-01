//! A cooperative host drives one connection from one thread. This is the
//! same bounded Inbox used by the blocking C dispatcher, with a wake queue
//! and interruptible timers for event loops, coroutines and Wasm workers.
//! No sockets, clock reads, language callbacks or thread-local state.
use crate::adapter::{grpc_frame, FRAME_HEADER_BYTES, MAX_PAYLOAD};
use crate::inbox::{frame_id, Delivery, Inbox, Read};
pub use crate::session_gen::Operation;
use crate::wire_gen::frame_type as frame;
use std::collections::{BTreeSet, HashMap, VecDeque};

pub const INVALID: i64 = -2;
pub const MAX_INPUT: usize = MAX_PAYLOAD + FRAME_HEADER_BYTES;

#[derive(Clone, Copy, PartialEq)]
enum Wake {
    Waiting,
    Queued,
    Asleep(u64),
    AwaitingInput(u64),
}

/// One instance per direction of a connection. A host can pull packets by
/// id directly or use Ready to run one task at a time. A task runs until
/// pending or Sleep and must Release its id even on a handler error.
pub struct Session {
    inbox: Inbox<Vec<u8>>,
    outbound: Option<Inbox<Vec<u8>>>,
    tasks: HashMap<u32, Wake>,
    ready: VecDeque<u32>,
    alarms: BTreeSet<(u64, u32)>,
    now: u64,
    fields: Option<Box<crate::fields::Fields>>,
    output: Vec<u8>,
}

impl Session {
    pub fn new(incoming: bool, limit: usize) -> Option<Self> {
        Some(Self {
            inbox: Inbox::new(incoming, limit)?,
            outbound: None,
            tasks: HashMap::new(),
            ready: VecDeque::new(),
            alarms: BTreeSet::new(),
            now: 0,
            fields: None,
            output: Vec::new(),
        })
    }

    /// Valid until the next step. Empty unless a packet was produced.
    pub fn output(&self) -> &[u8] {
        &self.output
    }

    pub fn take_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.output)
    }

    fn schedule(&mut self, id: u32) {
        let Some(task) = self.tasks.get_mut(&id) else {
            return;
        };
        match *task {
            Wake::Queued => return,
            Wake::Asleep(_) if self.inbox.can_send(id) => return,
            Wake::Asleep(at) | Wake::AwaitingInput(at) => {
                self.alarms.remove(&(at, id));
            }
            Wake::Waiting => {}
        }
        *task = Wake::Queued;
        self.ready.push_back(id);
    }

    fn unschedule(&mut self, id: u32) {
        match self.tasks.remove(&id) {
            Some(Wake::Queued) => self.ready.retain(|&v| v != id),
            Some(Wake::Asleep(at) | Wake::AwaitingInput(at)) => {
                self.alarms.remove(&(at, id));
            }
            _ => {}
        }
    }

    fn advance(&mut self, elapsed_ms: u32) -> i64 {
        self.now = self.now.saturating_add(u64::from(elapsed_ms));
        while let Some(&(at, id)) = self.alarms.first() {
            if at > self.now {
                return if self.ready.is_empty() {
                    (at - self.now) as i64
                } else {
                    0
                };
            }
            self.alarms.pop_first();
            self.tasks.insert(id, Wake::Queued);
            self.ready.push_back(id);
        }
        if self.ready.is_empty() {
            -1
        } else {
            0
        }
    }

    fn push(&mut self, bytes: &[u8]) -> i64 {
        let Some(id) = frame_id(bytes) else { return 0 };
        let started = match self.inbox.push(bytes.to_vec()) {
            Delivery::Ignored => return 0,
            Delivery::Start(_) => {
                self.tasks.insert(id, Wake::Waiting);
                i64::from(id)
            }
            Delivery::Queued => 0,
            Delivery::Reset(packet) => {
                self.output = packet;
                0
            }
        };
        self.schedule(id);
        started
    }

    /// Inline mode for an existing endpoint. Observe both directions so
    /// the peer cannot allocate response streams and a rejected or late
    /// terminal frees both halves. No copies on an accepted frame.
    /// Pass the original header and the borrowed payload. Scatter
    /// transports can keep separate buffers all the way to the socket.
    /// Returns the same disposition and reset as Encode / Decode.
    pub fn forward(&mut self, sending: bool, bytes: &[u8], body: &[u8]) -> i64 {
        self.output.clear();
        if body.len() > MAX_PAYLOAD || !self.tasks.is_empty() {
            return INVALID;
        }
        if self.inbox.is_closed() {
            return 0;
        }
        let Some(id) = frame_id(bytes).filter(|id| *id != 0) else {
            return INVALID;
        };
        let outgoing = self.outbound.get_or_insert_with(|| self.inbox.opposite());
        let (side, other) = if sending {
            (outgoing, &mut self.inbox)
        } else {
            (&mut self.inbox, outgoing)
        };
        let result = match side.admit(bytes, body) {
            Delivery::Ignored => return 0,
            Delivery::Start(_) if !other.reserve(id) => {
                side.remove(id);
                return INVALID;
            }
            Delivery::Start(_) | Delivery::Queued => 1,
            Delivery::Reset(bytes) => {
                self.output = bytes;
                -1
            }
        };
        if result == -1 || matches!(bytes[0], frame::TRAILERS | frame::RST) {
            side.remove(id);
            other.remove(id);
        }
        result
    }

    /// All adapters use this same operation contract, including error
    /// codes. Invalid inputs cannot consume a packet or start a timer.
    pub fn step(&mut self, op: Operation, id: u32, arg: u32, data: &[u8]) -> i64 {
        use Operation::*;
        self.output = Vec::new();
        if data.len() > MAX_INPUT
            || (!data.is_empty()
                && !matches!(
                    op,
                    Push | Frame
                        | Encode
                        | Decode
                        | PbBegin
                        | PbValidate
                        | PbPut
                        | TimeoutRead
                        | TraceRead
                        | StatusRead
                        | StatusWrite
                        | ConnectCode
                ))
            || (self.outbound.is_some()
                && matches!(op, Open | Push | Take | Advance | Ready | Wait | Sleep))
        {
            return INVALID;
        }
        match op {
            Open => {
                let Some(id) = self.inbox.open() else {
                    return 0;
                };
                self.tasks.insert(id, Wake::Waiting);
                i64::from(id)
            }
            Push => self.push(data),
            Encode | Decode => self.forward(
                op == Encode,
                data,
                data.get(FRAME_HEADER_BYTES..).unwrap_or_default(),
            ),
            Active => self.inbox.len() as i64,
            TimeoutRead | TimeoutWrite | TraceRead | StatusRead | StatusWrite | ConnectError
            | ConnectCode | HttpError => {
                crate::metadata::step(op, id, arg, data, &mut self.output).unwrap_or(-1)
            }
            PbGuard | ControlGuard => {
                if self.inbox.len() != 0 || arg > 1 {
                    return INVALID;
                }
                for side in std::iter::once(&mut self.inbox).chain(self.outbound.iter_mut()) {
                    if op == PbGuard {
                        side.check_protobuf = arg == 1;
                    } else {
                        side.check_control = arg == 1;
                    }
                }
                0
            }
            PbValidate => i64::from(crate::fields::valid(data)),
            PbBegin | PbNext | PbRaw | PbCopy | PbPut | PbFinish => {
                crate::fields::Fields::step(&mut self.fields, op, id, arg, data, &mut self.output)
            }
            Take => {
                if self.tasks.get(&id) == Some(&Wake::Queued) {
                    self.ready.retain(|&v| v != id);
                    self.tasks.insert(id, Wake::Waiting);
                }
                match self.inbox.take(id) {
                    Read::Packet(packet) => {
                        self.output = packet;
                        1
                    }
                    Read::Pending => 0,
                    Read::Closed => -1,
                }
            }
            Release => {
                self.unschedule(id);
                self.inbox.remove(id);
                if let Some(outbound) = &mut self.outbound {
                    outbound.remove(id);
                }
                0
            }
            CanSend => self.inbox.can_send(id).into(),
            Close => {
                self.inbox.close();
                if let Some(outbound) = &mut self.outbound {
                    outbound.close();
                }
                for id in self.tasks.keys().copied().collect::<Vec<_>>() {
                    self.schedule(id);
                }
                0
            }
            Sleep | Wait => {
                if !self.inbox.can_send(id) {
                    return -1;
                }
                self.unschedule(id);
                let at = self.now.saturating_add(u64::from(arg));
                if op == Wait && self.inbox.has_input(id) {
                    self.tasks.insert(id, Wake::Waiting);
                    self.schedule(id);
                    return 0;
                }
                let wake = if op == Wait {
                    Wake::AwaitingInput(at)
                } else {
                    Wake::Asleep(at)
                };
                self.tasks.insert(id, wake);
                self.alarms.insert((at, id));
                0
            }
            Advance => self.advance(arg),
            Ready => {
                let Some(id) = self.ready.pop_front() else {
                    return 0;
                };
                self.tasks.insert(id, Wake::Waiting);
                i64::from(id)
            }
            Frame => {
                let Ok(kind) = u8::try_from(arg) else {
                    return INVALID;
                };
                if id == 0
                    || !matches!(
                        kind,
                        frame::HEADERS
                            | frame::DATA
                            | frame::TRAILERS
                            | frame::HALF_CLOSE
                            | frame::RST
                    )
                    || (kind == frame::HALF_CLOSE && !data.is_empty())
                {
                    return INVALID;
                }
                if self.inbox.check_control && !self.inbox.valid_outgoing(kind, data) {
                    return INVALID;
                }
                if kind == frame::DATA && self.inbox.check_protobuf && !crate::fields::valid(data) {
                    return INVALID;
                }
                let Ok(packet) = grpc_frame(kind, id, data) else {
                    return INVALID;
                };
                self.output = packet;
                1
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{frame::*, Operation::*, *};
    fn send(s: &mut Session, id: u32, kind: u8, message: &[u8]) -> i64 {
        let wire = grpc_frame(kind, id, message).unwrap();
        s.step(Push, 0, 0, &wire)
    }
    fn take(s: &mut Session, id: u32, kind: u8, message: &[u8]) {
        assert_eq!(s.step(Take, id, 0, &[]), 1);
        assert_eq!(s.output(), grpc_frame(kind, id, message).unwrap());
    }

    #[test]
    fn overlapping_calls_and_timers_do_not_block_the_reader() {
        let mut s = Session::new(true, 2).unwrap();
        assert_eq!(s.step(Advance, 0, 0, &[]), -1);
        for id in [7, 5] {
            assert_eq!(send(&mut s, id, HEADERS, b"{}"), id as i64);
        }
        assert_eq!(send(&mut s, 9, HEADERS, b"{}"), 0);
        assert_eq!(s.output()[0], RST);
        assert_eq!(s.step(Ready, 0, 0, &[]), 7);
        take(&mut s, 7, HEADERS, b"{}");
        assert_eq!(s.step(Sleep, 7, 200, &[]), 0);
        assert_eq!(send(&mut s, 7, HALF_CLOSE, &[]), 0);
        assert_eq!(s.step(Advance, 0, 49, &[]), 0);
        assert_eq!(s.step(Ready, 0, 0, &[]), 5);
        take(&mut s, 5, HEADERS, b"{}");
        assert_eq!(s.step(Advance, 0, 1, &[]), 150);
        send(&mut s, 5, DATA, b"");
        send(&mut s, 5, DATA, b"abc");
        assert_eq!(s.step(Ready, 0, 0, &[]), 5);
        assert_eq!(s.step(Ready, 0, 0, &[]), 0);
        take(&mut s, 5, DATA, b"");
        take(&mut s, 5, DATA, b"abc");
        assert_eq!(s.step(Take, 5, 0, &[]), 0);
        assert_eq!(s.step(Advance, 0, 149, &[]), 1);
        assert_eq!(s.step(Advance, 0, 1, &[]), 0);
        assert_eq!(s.step(Ready, 0, 0, &[]), 7);
        take(&mut s, 7, HALF_CLOSE, &[]);
        assert_eq!(s.step(Advance, 0, 0, &[]), -1);
    }

    #[test]
    fn reset_close_and_release_interrupt_sleep_and_clear_stale_wakes() {
        let mut s = Session::new(false, 1).unwrap();
        for id in (1..4001u32).step_by(2) {
            assert_eq!(s.step(Open, 0, 0, &[]), i64::from(id));
            assert_eq!(s.step(Open, 0, 0, &[]), 0);
            assert_eq!(s.step(Sleep, id, u32::MAX, &[]), 0);
            assert_eq!(s.step(Sleep, id, 100, &[]), 0);
            if id % 4 == 1 {
                send(&mut s, id, RST, b"{}");
                assert_eq!(s.step(CanSend, id, 0, &[]), 0);
                assert_eq!(s.step(Sleep, id, 1, &[]), -1);
                assert_eq!(s.step(Ready, 0, 0, &[]), i64::from(id));
                take(&mut s, id, RST, b"{}");
                assert_eq!(s.step(Take, id, 0, &[]), -1);
            }
            s.step(Release, id, 0, &[]);
            send(&mut s, id, DATA, &[0]);
            assert!(s.tasks.is_empty() && s.ready.is_empty() && s.alarms.is_empty());
        }
        let id = s.step(Open, 0, 0, &[]) as u32;
        s.step(Sleep, id, 100, &[]);
        s.step(Close, 0, 0, &[]);
        assert_eq!(s.step(Ready, 0, 0, &[]), i64::from(id));
        assert_eq!(s.step(Advance, 0, 100, &[]), -1);
        assert_eq!(s.step(Take, id, 0, &[]), -1);
        assert_eq!(s.step(Open, 0, 0, &[]), 0);
    }

    #[test]
    fn timed_read_wakes_for_pending_new_or_missing_input() {
        let mut s = Session::new(false, 1).unwrap();
        s.step(Open, 0, 0, &[]);
        for already_queued in [true, false] {
            if already_queued {
                send(&mut s, 1, DATA, &[]);
            }
            assert_eq!(s.step(Wait, 1, 500, &[]), 0);
            if !already_queued {
                send(&mut s, 1, DATA, &[]);
            }
            assert_eq!(s.step(Ready, 0, 0, &[]), 1);
            take(&mut s, 1, DATA, &[]);
            assert_eq!(s.step(Advance, 0, 500, &[]), -1);
        }
        s.step(Wait, 1, 500, &[]);
        assert_eq!(s.step(Advance, 0, 1, &[]), 499);
        assert_eq!(s.step(Advance, 0, 499, &[]), 0);
        assert_eq!(s.step(Ready, 0, 0, &[]), 1);
        assert_eq!(s.step(Take, 1, 0, &[]), 0);
    }

    #[test]
    fn forwarding_reuses_admission_without_payload_queues() {
        for (server, request, response) in [(true, Decode, Encode), (false, Encode, Decode)] {
            let mut s = Session::new(server, 1).unwrap();
            let open = grpc_frame(HEADERS, 7, b"{}").unwrap();
            let extra = grpc_frame(HEADERS, 9, b"{}").unwrap();
            let msg = grpc_frame(DATA, 7, b"\x00\xff").unwrap();
            let half = grpc_frame(HALF_CLOSE, 7, &[]).unwrap();
            let end = grpc_frame(TRAILERS, 7, b"{}").unwrap();
            assert_eq!(s.step(response, 0, 0, &open), 0);
            assert_eq!(s.step(request, 0, 0, &open), 1);
            assert_eq!(s.step(Active, 0, 0, &[]), 1);
            assert_eq!(s.step(Open, 0, 0, &[]), INVALID);
            assert_eq!(s.step(Push, 0, 0, &extra), INVALID);
            assert_eq!(s.step(request, 0, 0, &extra), -1);
            assert_eq!(s.output()[0], RST);
            for _ in 0..5000 {
                assert_eq!(s.step(request, 0, 0, &msg), 1);
                assert_eq!(s.step(response, 0, 0, &msg), 1);
                assert!(s.output().is_empty());
            }
            assert_eq!(s.step(request, 0, 0, &half), 1);
            assert_eq!(s.step(response, 0, 0, &end), 1);
            assert_eq!(s.step(Active, 0, 0, &[]), 0);
            assert_eq!(s.step(response, 0, 0, &msg), 0);
            assert_eq!(s.step(request, 0, 0, &open), 1);
            assert_eq!(s.step(request, 0, 0, &half), 1);
            assert_eq!(s.step(request, 0, 0, &msg), -1);
            assert_eq!(s.output()[0], RST);
            assert_eq!(s.step(Active, 0, 0, &[]), 0);
            assert_eq!(s.step(request, 0, 0, &extra), 1);
            assert_eq!(s.step(Release, 9, 0, &[]), 0);
            s.step(Close, 0, 0, &[]);
            assert_eq!(s.step(request, 0, 0, &open), 0);
        }
    }

    #[test]
    fn input_validation_and_overload_preserve_other_streams() {
        let mut s = Session::new(true, 2).unwrap();
        assert_eq!(s.step(Frame, 7, DATA as u32, b"abc"), 1);
        assert_eq!(s.take_output(), [2, 0, 0, 0, 7, 0, 0, 0, 3, 97, 98, 99]);
        for (id, arg) in [(0, 2), (1, 4), (1, 256), (1, 9)] {
            assert_eq!(s.step(Frame, id, arg, &[1]), INVALID);
            assert!(s.output().is_empty());
        }
        for id in [1, 3] {
            send(&mut s, id, HEADERS, b"{}");
            assert_eq!(s.step(Take, id, 0, b"extra"), INVALID);
            take(&mut s, id, HEADERS, b"{}");
        }
        s.step(Sleep, 3, 100, &[]);
        for _ in 0..4096 {
            send(&mut s, 3, DATA, &[]);
            if !s.output().is_empty() {
                break;
            }
        }
        let reset = s.take_output();
        assert_eq!(reset[0], RST);
        assert_eq!(s.step(Ready, 0, 0, &[]), 3);
        assert_eq!(s.step(Take, 3, 0, &[]), 1);
        assert_eq!(s.output(), reset);
        assert_eq!(s.step(CanSend, 1, 0, &[]), 1);
        assert_eq!(s.step(Ready, 0, 0, &[]), 0);
    }
}
