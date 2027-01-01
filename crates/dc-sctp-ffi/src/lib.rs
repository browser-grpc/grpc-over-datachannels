//! C ABI over the dc-webrtc SCTP association (see
//! include/grpcdc_sctp.h for the contract). The association
//! stays a sans-io state machine; hosts pump datagrams.
//! Panics are contained at the boundary (-100), never unwind
//! into the host.

use dc_webrtc::chunking::DcAssociation as Association;
use dc_webrtc::sctp::{Event, SendOptions};
use std::panic::{catch_unwind, AssertUnwindSafe};

pub struct GrpcdcSctp {
    assoc: Association,
    // Keep the original packet and event vectors. Encode directly into
    // the caller buffers on each drain, never back into an intermediate Vec.
    last: Burst,
    // Outbound commands have always supported retrying with a larger
    // buffer. Retain only a short result, never the caller's pointers.
    pending: Option<(Command, Burst)>,
}

#[derive(Debug, PartialEq)]
enum Command {
    Connect,
    Send(u16, u32, usize, SendOptions),
    Reset(u16),
    Close,
}

#[derive(Default)]
struct Burst {
    packets: Vec<Vec<u8>>,
    events: Vec<Event>,
    raw: bool,
}

fn event_parts(event: &Event) -> (u8, u16, u32, &[u8]) {
    match event {
        Event::Connected => (1, 0, 0, &[]),
        Event::Data {
            stream,
            ppid,
            payload,
        } => (2, *stream, *ppid, payload),
        Event::StreamReset { stream } => (3, *stream, 0, &[]),
        Event::Closed => (4, 0, 0, &[]),
    }
}

fn valid_buffer(p: *mut u8, size: usize) -> bool {
    size <= isize::MAX as usize && (size == 0 || !p.is_null())
}

// Avoid constructing slices over uninitialized host memory, including
// null, zero-capacity buffers. The FFI caller grants exclusive access.
struct Output {
    next: *mut u8,
    left: usize,
}

impl Output {
    fn put(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        assert!(bytes.len() <= self.left);
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), self.next, bytes.len());
            self.next = self.next.add(bytes.len());
        }
        self.left -= bytes.len();
    }
}

impl Burst {
    fn sizes(&self) -> (usize, usize) {
        let prefix = if self.raw { 0 } else { 4 };
        let packets = self.packets.iter().map(|p| prefix + p.len()).sum();
        let events = self
            .events
            .iter()
            .map(|e| 11 + event_parts(e).3.len())
            .sum();
        (packets, events)
    }

    // Output buffers are disjoint and writable for the advertised capacities.
    // Check both sizes before writing anything, including events_len.
    fn copy_out(
        &self,
        packets: *mut u8,
        pcap: usize,
        events: *mut u8,
        ecap: usize,
        events_len: *mut usize,
    ) -> i64 {
        if !valid_buffer(packets, pcap) || !valid_buffer(events, ecap) || events_len.is_null() {
            return ERR_NULL;
        }
        let (pbytes, ebytes) = self.sizes();
        if pbytes > pcap || ebytes > ecap {
            return ERR_SMALL;
        }
        let mut p = Output {
            next: packets,
            left: pbytes,
        };
        for packet in &self.packets {
            if !self.raw {
                p.put(&(packet.len() as u32).to_be_bytes());
            }
            p.put(packet);
        }
        let mut e = Output {
            next: events,
            left: ebytes,
        };
        for event in &self.events {
            let (kind, stream, ppid, payload) = event_parts(event);
            e.put(&[kind]);
            e.put(&stream.to_be_bytes());
            e.put(&ppid.to_be_bytes());
            e.put(&(payload.len() as u32).to_be_bytes());
            e.put(payload);
        }
        debug_assert_eq!((p.left, e.left), (0, 0));
        unsafe { *events_len = ebytes };
        pbytes as i64
    }
}

impl GrpcdcSctp {
    fn new(assoc: Association) -> Self {
        Self {
            assoc,
            last: Burst::default(),
            pending: None,
        }
    }

    fn command(
        &mut self,
        kind: Command,
        out: *mut u8,
        cap: usize,
        run: impl FnOnce(&mut Association) -> Vec<Vec<u8>>,
    ) -> i64 {
        if !valid_buffer(out, cap) {
            return ERR_NULL;
        }
        if self.pending.as_ref().is_some_and(|(old, _)| old != &kind) {
            return ERR_PENDING;
        }
        let burst = match self.pending.take() {
            Some((_, output)) => output,
            None => Burst {
                packets: run(&mut self.assoc),
                raw: kind == Command::Connect,
                ..Burst::default()
            },
        };
        let rc = burst.copy_out(out, cap, std::ptr::null_mut(), 0, &mut 0);
        if rc == ERR_SMALL {
            self.pending = Some((kind, burst));
        }
        rc
    }

    fn pump(
        &mut self,
        output: Buffers,
        run: impl FnOnce(&mut Association) -> (Vec<Vec<u8>>, Vec<Event>),
    ) -> i64 {
        let (p, pcap, e, ecap, n) = output;
        if !valid_buffer(p, pcap) || !valid_buffer(e, ecap) || n.is_null() {
            return ERR_NULL;
        }
        if self.pending.is_some() {
            return ERR_PENDING;
        }
        let (packets, events) = run(&mut self.assoc);
        self.last = Burst {
            packets,
            events,
            raw: false,
        };
        self.last.copy_out(p, pcap, e, ecap, n)
    }
}

type Buffers = (*mut u8, usize, *mut u8, usize, *mut usize);
const ERR_PENDING: i64 = -3;
const ERR_NULL: i64 = -1;
const ERR_SMALL: i64 = -2;
const ERR_PANIC: i64 = -100;

fn guard_i64(f: impl FnOnce() -> i64) -> i64 {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(ERR_PANIC)
}

fn guard_ptr(f: impl FnOnce() -> *mut GrpcdcSctp) -> *mut GrpcdcSctp {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(std::ptr::null_mut())
}

macro_rules! handle {
    ($h:expr) => {
        match unsafe { $h.as_mut() } {
            Some(w) => w,
            None => return ERR_NULL,
        }
    };
}

#[no_mangle]
pub extern "C" fn grpcdc_sctp_new_client(local_port: u16, peer_port: u16) -> *mut GrpcdcSctp {
    guard_ptr(|| {
        Box::into_raw(Box::new(GrpcdcSctp::new(Association::new_client(
            local_port, peer_port,
        ))))
    })
}

#[no_mangle]
pub extern "C" fn grpcdc_sctp_new_server(local_port: u16, peer_port: u16) -> *mut GrpcdcSctp {
    guard_ptr(|| {
        Box::into_raw(Box::new(GrpcdcSctp::new(Association::new_server(
            local_port, peer_port,
        ))))
    })
}

/// # Safety
/// Transfer ownership of a live handle exactly once or pass null.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_free(h: *mut GrpcdcSctp) {
    if !h.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
            drop(Box::from_raw(h));
        }));
    }
}

/// # Safety
/// Borrow a live, idle handle for the duration of the call.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_is_established(h: *const GrpcdcSctp) -> i32 {
    catch_unwind(AssertUnwindSafe(|| match unsafe { h.as_ref() } {
        Some(w) => w.assoc.is_established() as i32,
        None => 0,
    }))
    .unwrap_or(0)
}

/// # Safety
/// Borrow a live handle exclusively until the call returns.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_set_chunk_messages(h: *mut GrpcdcSctp, enabled: i32) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        if w.pending.is_some() {
            return ERR_PENDING;
        }
        w.assoc.set_chunk_messages(enabled != 0);
        0
    })
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_connect(
    h: *mut GrpcdcSctp,
    now_ms: u64,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        w.command(Command::Connect, out, cap, |a| vec![a.connect(now_ms)])
    })
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_send_data(
    h: *mut GrpcdcSctp,
    stream: u16,
    ppid: u32,
    data: *const u8,
    len: usize,
    unordered: u8,
    max_retransmits: i32,
    max_lifetime_ms: i64,
    now_ms: u64,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        if len > isize::MAX as usize || (data.is_null() && len > 0) {
            return ERR_NULL;
        }
        let payload: &[u8] = if len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(data, len) }
        };
        let opts = SendOptions {
            unordered: unordered != 0,
            max_retransmits: if max_retransmits < 0 {
                None
            } else {
                Some(max_retransmits as u32)
            },
            max_lifetime_ms: if max_lifetime_ms < 0 {
                None
            } else {
                Some(max_lifetime_ms as u64)
            },
        };
        w.command(Command::Send(stream, ppid, len, opts), out, cap, |a| {
            a.send_data(stream, ppid, payload, opts, now_ms)
        })
    })
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_handle_packet(
    h: *mut GrpcdcSctp,
    packet: *const u8,
    len: usize,
    now_ms: u64,
    out_packets: *mut u8,
    packets_cap: usize,
    out_events: *mut u8,
    events_cap: usize,
    events_len: *mut usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        if packet.is_null() || len > isize::MAX as usize || events_len.is_null() {
            return ERR_NULL;
        }
        let bytes = unsafe { std::slice::from_raw_parts(packet, len) };
        w.pump(
            (out_packets, packets_cap, out_events, events_cap, events_len),
            |a| a.handle_packet(bytes, now_ms),
        )
    })
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_tick(
    h: *mut GrpcdcSctp,
    now_ms: u64,
    out_packets: *mut u8,
    packets_cap: usize,
    out_events: *mut u8,
    events_cap: usize,
    events_len: *mut usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        if events_len.is_null() {
            return ERR_NULL;
        }
        w.pump(
            (out_packets, packets_cap, out_events, events_cap, events_len),
            |a| a.tick(now_ms),
        )
    })
}

/// Re-read the stashed outputs of the last handle_packet
/// or tick call (after a -2 return with bigger buffers).
/// Never re-runs the core; safe to call repeatedly.
/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_drain(
    h: *mut GrpcdcSctp,
    out_packets: *mut u8,
    packets_cap: usize,
    out_events: *mut u8,
    events_cap: usize,
    events_len: *mut usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        if events_len.is_null() {
            return ERR_NULL;
        }
        w.last
            .copy_out(out_packets, packets_cap, out_events, events_cap, events_len)
    })
}

/// # Safety
/// Borrow a live, idle handle and provide space for seven u64 counters.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_stats(h: *const GrpcdcSctp, out7: *mut u64) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        let w = match unsafe { h.as_ref() } {
            Some(w) => w,
            None => return -1,
        };
        if out7.is_null() {
            return -1;
        }
        // Keep the published seven-word buffer size checked at compile time.
        let vals: [u64; 7] = w.assoc.stats().counters();
        unsafe { std::ptr::copy_nonoverlapping(vals.as_ptr(), out7, vals.len()) };
        0
    }))
    .unwrap_or(ERR_PANIC as i32)
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_close_stream(
    h: *mut GrpcdcSctp,
    stream: u16,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        w.command(Command::Reset(stream), out, cap, |a| a.close_stream(stream))
    })
}

/// # Safety
/// Exclusively borrow a live handle. Non-null buffers are valid for their
/// stated lengths and disjoint. Non-null counts are writable. See grpcdc_sctp.h.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_close(
    h: *mut GrpcdcSctp,
    now_ms: u64,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard_i64(|| {
        let w = handle!(h);
        w.command(Command::Close, out, cap, |a| a.close(now_ms))
    })
}

/// Lengths needed to retry a short outbound command or drain a pump result.
/// # Safety
/// Borrow a live, idle handle and two distinct writable size_t outputs.
#[no_mangle]
pub unsafe extern "C" fn grpcdc_sctp_output_sizes(
    h: *const GrpcdcSctp,
    packets: *mut usize,
    events: *mut usize,
) -> i64 {
    guard_i64(|| {
        let Some(w) = (unsafe { h.as_ref() }) else {
            return ERR_NULL;
        };
        if packets.is_null() || events.is_null() {
            return ERR_NULL;
        }
        let (p, e) = w.pending.as_ref().map_or(&w.last, |(_, b)| b).sizes();
        unsafe {
            *packets = p;
            *events = e;
        }
        0
    })
}
