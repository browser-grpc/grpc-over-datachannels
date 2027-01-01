//! Blocking host adapter over the shared RPC inbox. C owns transport IO and
//! the handlers. Exactly one reader runs per connection, writes are serialized,
//! and no dispatch lock is held across host IO or application callbacks.
use crate::{dc_connect, guard};
use dc_connect::adapter::{data_header, Adapter};
use dc_connect::inbox::{checked_frame_id, reset, Delivery, Inbox, Read};
use dc_connect::status::code;
use std::{
    ffi::c_void,
    panic::{catch_unwind, AssertUnwindSafe},
    ptr, slice,
    sync::{Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

type WriteParts = unsafe extern "C" fn(*mut c_void, *const u8, usize, *const u8, usize) -> i32;
type Release = unsafe extern "C" fn(*mut u8);
type Alloc = unsafe extern "C" fn(usize) -> *mut u8;

#[derive(Clone, Copy)]
#[repr(C)]
pub struct Host {
    ctx: *mut c_void,
    send: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32,
    read: unsafe extern "C" fn(*mut c_void, i64, *mut *mut u8, *mut usize) -> i32,
    alloc: Alloc,
    release: Release,
}

// SAFETY: The constructor requires the host to allow one read and one
// write in parallel. The caller keeps the context alive until free/return.
unsafe impl Send for Host {}
unsafe impl Sync for Host {}

/// Preserve ownership of the malloc buffer across queues. A grpc-dc
/// packet passes from C to Rust and back without a second allocation.
enum Packet {
    Foreign(*mut u8, usize, Release),
    Local(Vec<u8>),
}

// SAFETY: Host transfers exclusive ownership and permits release on any thread.
unsafe impl Send for Packet {}
impl AsRef<[u8]> for Packet {
    fn as_ref(&self) -> &[u8] {
        match self {
            Self::Foreign(ptr, len, _) => unsafe { slice::from_raw_parts(*ptr, *len) },
            Self::Local(bytes) => bytes,
        }
    }
}
impl From<Vec<u8>> for Packet {
    fn from(value: Vec<u8>) -> Self {
        Self::Local(value)
    }
}
impl Drop for Packet {
    fn drop(&mut self) {
        if let Self::Foreign(p, _, release) = self {
            if !p.is_null() {
                unsafe { release(*p) }
            }
        }
    }
}
impl Packet {
    fn give(mut self, alloc: Alloc) -> (*mut u8, usize) {
        match &mut self {
            Self::Foreign(p, len, _) => (std::mem::replace(p, ptr::null_mut()), *len),
            Self::Local(bytes) => unsafe {
                let p = alloc(bytes.len().max(1));
                if !p.is_null() {
                    ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
                }
                (p, bytes.len())
            },
        }
    }
}

struct State {
    calls: Inbox<Packet>,
    reading: bool,
}
pub struct Dispatch {
    host: Host,
    adapter: Option<Adapter>,
    server: bool,
    state: Mutex<State>,
    ready: Condvar,
    writer: Mutex<()>,
}

impl Dispatch {
    fn new(host: Host, server: bool, max: usize, adapter: Option<Adapter>) -> Option<Self> {
        let calls = Inbox::new(server, max)?;
        Some(Self {
            host,
            server,
            adapter,
            state: Mutex::new(State {
                calls,
                reading: false,
            }),
            ready: Condvar::new(),
            writer: Mutex::new(()),
        })
    }

    fn close(&self) {
        self.state.lock().unwrap().calls.close();
        self.ready.notify_all();
    }

    fn serialized(&self, id: Option<u32>, send: impl FnOnce() -> i32) -> i32 {
        let _writer = self.writer.lock().unwrap();
        if let Some(id) = id {
            // Recheck after waiting for a previous write. An early server
            // status belongs to recv even if a half-close was already queued.
            let state = self.state.lock().unwrap();
            if !state.calls.can_send(id) {
                return if self.server || state.calls.is_closed() {
                    -1
                } else {
                    0
                };
            }
        }
        send()
    }

    fn finish_write(&self, rc: i32) -> i32 {
        if rc != 0 {
            self.close();
        }
        rc
    }

    // Resets for rejected calls are sent outside the active call table.
    fn write(&self, frame: &[u8]) -> i32 {
        self.serialized(None, || self.write_locked(frame))
    }

    fn write_locked(&self, frame: &[u8]) -> i32 {
        let converted;
        let bytes = if let Some(adapter) = &self.adapter {
            let result = if self.server {
                adapter.server_reply(frame)
            } else {
                adapter.to_connect(true, frame)
            };
            let Ok(data) = result else { return -1 };
            if data.is_empty() {
                return 0;
            }
            converted = data;
            &converted[..]
        } else {
            frame
        };
        self.finish_write(unsafe { (self.host.send)(self.host.ctx, bytes.as_ptr(), bytes.len()) })
    }

    fn take_input(&self, timeout: i64) -> Result<Delivery, i32> {
        let mut p = ptr::null_mut();
        let mut n = 0;
        let rc = unsafe { (self.host.read)(self.host.ctx, timeout, &mut p, &mut n) };
        // A bounded IPC reader can transfer a rejected stream ID after
        // consuming a complete, length-checked gRPC-DC DATA frame.
        if rc == -3 && !p.is_null() && n == 4 && self.adapter.is_none() {
            let packet = Packet::Foreign(p, n, self.host.release);
            let id = u32::from_be_bytes(packet.as_ref().try_into().unwrap());
            let rejected = self.state.lock().unwrap().calls.reject(
                id,
                code::RESOURCE_EXHAUSTED,
                "DATA payload exceeds receive limit",
            );
            self.ready.notify_all();
            return Ok(rejected);
        }
        if rc != 0 || p.is_null() {
            if !p.is_null() {
                unsafe { (self.host.release)(p) }
            }
            if rc == -2 {
                return Err(-2);
            }
            self.close();
            return Err(-1);
        }
        let mut packet = Packet::Foreign(p, n, self.host.release);
        if let Some(adapter) = &self.adapter {
            match adapter.to_grpc(self.server, packet.as_ref()) {
                Ok(v) => packet = Packet::Local(v),
                Err(_) => {
                    let raw = packet.as_ref();
                    if raw.len() < 5 {
                        return Ok(Delivery::Ignored);
                    }
                    let id = u32::from_be_bytes(raw[..4].try_into().unwrap());
                    let rejected = self.state.lock().unwrap().calls.reject(
                        id,
                        code::INVALID_ARGUMENT,
                        "invalid Connect frame",
                    );
                    self.ready.notify_all();
                    return Ok(if raw[4] == dc_connect::envelope::FLAG_RESET {
                        Delivery::Ignored
                    } else {
                        rejected
                    });
                }
            }
        }
        let delivery = self.state.lock().unwrap().calls.push(packet);
        self.ready.notify_all();
        Ok(delivery)
    }

    fn read(&self, id: u32, wait: i64) -> Result<Packet, i32> {
        let until = (wait >= 0)
            .then(|| Instant::now().checked_add(Duration::from_millis(wait as u64)))
            .flatten();
        loop {
            let mut state = self.state.lock().unwrap();
            // A cancellation poll by a synchronous server must not steal
            // application messages or move them outside the receive budget.
            if self.server && wait == 0 {
                return Err(if state.calls.can_send(id) { -2 } else { -1 });
            }
            match state.calls.take(id) {
                Read::Packet(p) => return Ok(p),
                Read::Closed => return Err(-1),
                Read::Pending => {}
            }
            let remaining = until.map(|t| t.saturating_duration_since(Instant::now()));
            if remaining == Some(Duration::ZERO) {
                return Err(-2);
            }
            if self.server || state.reading {
                if let Some(duration) = remaining {
                    drop(self.ready.wait_timeout(state, duration).unwrap());
                } else {
                    drop(self.ready.wait(state).unwrap());
                }
                continue;
            }
            // Readers of other streams may wake and take their packets even
            // when the elected client reader is waiting for its own reply.
            state.reading = true;
            drop(state);
            let timeout = remaining.map_or(-1, |d| d.as_millis().clamp(1, i64::MAX as u128) as i64);
            let result = self.take_input(timeout);
            self.state.lock().unwrap().reading = false;
            self.ready.notify_all();
            if let Ok(Delivery::Reset(bytes)) = result {
                self.write(&bytes);
            }
        }
    }

    fn release_call(&self, id: u32) {
        self.state.lock().unwrap().calls.remove(id);
        self.ready.notify_all();
    }
}

type DispatchHandler = unsafe extern "C" fn(*mut c_void, *const Dispatch, u32);
struct Handler(*mut c_void, DispatchHandler);
// SAFETY: C opt-in promises that the handler and application context support
// concurrent invocations. The scoped threads finish before returning to C.
unsafe impl Sync for Handler {}
impl Handler {
    fn run(&self, router: &Dispatch, id: u32) {
        unsafe { (self.1)(self.0, router, id) }
    }
}

/// # Safety
/// See dc_connect.h for callback lifetime, ownership and concurrency rules.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_serve(
    host: *const Host,
    max: usize,
    connect: u8,
    context: *mut c_void,
    run: Option<DispatchHandler>,
) -> i64 {
    guard(|| {
        let (Some(&host), Some(run)) = (host.as_ref(), run) else {
            return -1;
        };
        let Some(router) = Dispatch::new(host, true, max, (connect != 0).then(Adapter::for_server))
        else {
            return -1;
        };
        let handler = Handler(context, run);
        thread::scope(|scope| {
            // Bound retained thread handles even on a long-lived connection.
            let mut active: Vec<thread::ScopedJoinHandle<'_, ()>> = Vec::new();
            let router = &router;
            let handler = &handler;
            while !router.state.lock().unwrap().calls.is_closed() {
                match router.take_input(-1) {
                    Ok(Delivery::Start(id)) => {
                        active.retain(|worker| !worker.is_finished());
                        let spawned = thread::Builder::new()
                            .name(format!("grpc-dc-{id}"))
                            .spawn_scoped(scope, move || {
                                handler.run(router, id);
                                router.release_call(id);
                            });
                        match spawned {
                            Ok(h) => active.push(h),
                            Err(_) => {
                                router.release_call(id);
                                router.write(&reset(
                                    id,
                                    code::RESOURCE_EXHAUSTED,
                                    "cannot start handler",
                                ));
                            }
                        }
                    }
                    Ok(Delivery::Reset(bytes)) => {
                        router.write(&bytes);
                    }
                    Ok(_) | Err(-2) => {}
                    Err(_) => break,
                }
            }
            router.close();
        });
        0
    })
}

/// # Safety
/// Host context stays valid through dc_dispatch_free. A nonempty binding
/// points to a readable generated Connect descriptor.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_client(
    host: *const Host,
    max: usize,
    binding: *const u8,
    n: usize,
) -> *mut Dispatch {
    catch_unwind(AssertUnwindSafe(|| {
        let host = *host.as_ref()?;
        let adapter = if n == 0 {
            None
        } else {
            if binding.is_null() {
                return None;
            }
            Some(Adapter::new(slice::from_raw_parts(binding, n)).ok()?)
        };
        Dispatch::new(host, false, max, adapter).map(|h| Box::into_raw(Box::new(h)))
    }))
    .ok()
    .flatten()
    .unwrap_or(ptr::null_mut())
}

/// # Safety
/// The pointer is the sole owner returned by dc_dispatch_client and all
/// calls have finished. It must never be used after this function.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_free(h: *mut Dispatch) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

/// # Safety
/// The caller holds a live client handle.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_open(h: *const Dispatch) -> i64 {
    guard(|| {
        let Some(router) = h.as_ref() else { return -1 };
        let mut state = router.state.lock().unwrap();
        if state.calls.is_closed() {
            return -2;
        }
        state.calls.open().map_or(-1, i64::from)
    })
}

/// # Safety
/// The client handle outlives the call, which has no active operations.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_release(h: *const Dispatch, id: u32) {
    if let Some(d) = h.as_ref() {
        let _ = guard(|| {
            d.release_call(id);
            0
        });
    }
}

/// # Safety
/// Borrow a live router and a whole readable grpc-dc frame for this call.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_send(
    h: *const Dispatch,
    id: u32,
    p: *const u8,
    n: usize,
) -> i64 {
    guard(|| {
        let Some(d) = h.as_ref() else { return -1 };
        if p.is_null() {
            return -1;
        }
        let b = slice::from_raw_parts(p, n);
        if checked_frame_id(b) != Some(id) {
            return -1;
        }
        i64::from(d.serialized(Some(id), || d.write_locked(b)))
    })
}

/// # Safety
/// Borrow the payload through the synchronous callback. It must accept
/// the host context and write one ordered message before returning.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_send_data(
    h: *const Dispatch,
    id: u32,
    payload: *const u8,
    len: usize,
    send: Option<WriteParts>,
) -> i64 {
    guard(|| {
        let (Some(d), Some(send)) = (h.as_ref(), send) else {
            return -1;
        };
        if len != 0 && payload.is_null() {
            return -1;
        }
        let Some(head) = data_header(d.adapter.is_some(), id, len) else {
            return -1;
        };
        i64::from(d.serialized(Some(id), || {
            d.finish_write(send(d.host.ctx, head.as_ptr(), head.len(), payload, len))
        }))
    })
}

/// # Safety
/// On success the caller owns the returned packet and releases it using
/// the host allocator. Both out parameters must be writable and unique.
#[no_mangle]
pub unsafe extern "C" fn dc_dispatch_recv(
    h: *const Dispatch,
    id: u32,
    timeout_ms: i64,
    out: *mut *mut u8,
    len: *mut usize,
) -> i64 {
    guard(|| {
        let (Some(d), Some(p), Some(n)) = (h.as_ref(), out.as_mut(), len.as_mut()) else {
            return -1;
        };
        match d.read(id, timeout_ms) {
            Ok(packet) => {
                (*p, *n) = packet.give(d.host.alloc);
                if p.is_null() {
                    -1
                } else {
                    0
                }
            }
            Err(e) => i64::from(e),
        }
    })
}
