//! C ABI over dc-connect (see include/dc_connect.h).
//! Same buffer convention as dc-sctp-ffi: >=0 written,
//! -1 null, -2 too small, -100 panic (contained).

#[cfg(feature = "wasm-coverage")]
#[no_mangle]
pub extern "C" fn dc_control_activity() -> u32 {
    dc_connect_core::control_probe::activity()
}

#[cfg(not(target_arch = "wasm32"))]
mod dispatch;
mod scatter;
mod session;
pub use session::*;
pub use scatter::{dc_scatter_free, dc_scatter_new, dc_scatter_step, ScatterHandle};

use dc_connect_core as dc_connect;
use dc_connect::envelope::HeadersPayload;
use dc_connect::mux::Pending;
use std::borrow::Cow;
use dc_connect::{EndStream, Envelope, Mux, MuxEvent};
use std::ffi::{c_char, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::slice;

#[allow(non_camel_case_types)] // Matches the opaque struct tag in dc_connect.h.
pub struct dc_connect_mux {
    mux: Mux,
}

fn write_out(bytes: &[u8], out: *mut u8, cap: usize) -> i64 {
    if out.is_null() {
        return -1;
    }
    if bytes.len() > cap {
        return -2;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len());
    }
    bytes.len() as i64
}

// SAFETY: the caller supplies disjoint, live input and output buffers. Do
// the range checks before copying either part so a retry sees no changes.
unsafe fn write_frame(head: &[u8], payload: *const u8, len: usize, out: *mut u8, cap: usize) -> i64 {
    if out.is_null() || (payload.is_null() && len != 0) || len > u32::MAX as usize {
        return -1;
    }
    let Some(total) = head.len().checked_add(len) else { return -1 };
    if total > cap { return -2; }
    std::ptr::copy_nonoverlapping(head.as_ptr(), out, head.len());
    if len != 0 {
        std::ptr::copy_nonoverlapping(payload, out.add(head.len()), len);
    }
    total as i64
}

// A codec or buffer failure must leave the operation retryable. Never
// clone the mux: one frame changes at most one stream and the recent list.
fn write_pending<T>(pending: Pending<'_, T>, write: impl FnOnce(&T) -> i64) -> i64 {
    let n = write(pending.value());
    if n >= 0 {
        pending.commit();
    }
    n
}

fn guard<F: FnOnce() -> i64>(f: F) -> i64 {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(-100)
}

unsafe fn handle<'a>(h: *mut dc_connect_mux) -> Option<&'a mut Mux> {
    if h.is_null() {
        return None;
    }
    Some(&mut (*h).mux)
}

unsafe fn cstr<'a>(p: *const c_char) -> Option<&'a str> {
    if p.is_null() {
        return None;
    }
    CStr::from_ptr(p).to_str().ok()
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_new(client_side: u8) -> *mut dc_connect_mux {
    let boxed = Box::new(dc_connect_mux { mux: Mux::new(client_side != 0) });
    Box::into_raw(boxed)
}

/// # Safety
/// The mux is null or a live owned handle with no outstanding borrows.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_free(h: *mut dc_connect_mux) {
    if !h.is_null() {
        unsafe {
            drop(Box::from_raw(h));
        }
    }
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_open_stream(
    h: *mut dc_connect_mux,
    headers_json: *const c_char,
    out_stream: *mut u32,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let Some(json) = (unsafe { cstr(headers_json) }) else { return -1 };
        let parsed: serde_json::Value = match serde_json::from_str(json) {
            Ok(v) => v,
            Err(_) => return -1,
        };
        let mut headers = HeadersPayload {
            path: parsed.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()),
            metadata: Vec::new(),
        };
        if let Some(kind) = parsed.get("kind").and_then(|v| v.as_str()) {
            headers.metadata.push(("connect-kind".into(), kind.to_string()));
        }
        if let Some(md) = parsed.get("metadata").and_then(|v| v.as_object()) {
            for (k, values) in md {
                if let Some(arr) = values.as_array() {
                    for v in arr {
                        if let Some(s) = v.as_str() {
                            headers.metadata.push((k.clone(), s.to_string()));
                        }
                    }
                } else if let Some(s) = values.as_str() {
                    headers.metadata.push((k.clone(), s.to_string()));
                }
            }
        }
        let Ok(pending) = mux.prepare_open_stream(&headers) else { return -100 };
        write_pending(pending, |(id, frame)| {
            let n = write_out(frame, out, cap);
            if n >= 0 && !out_stream.is_null() {
                unsafe { *out_stream = *id };
            }
            n
        })
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_data(
    h: *mut dc_connect_mux,
    stream: u32,
    payload: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        if h.is_null() { return -1; }
        write_frame(&Mux::frame_header(stream, 0, len as u32), payload, len, out, cap)
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_half_close(
    h: *mut dc_connect_mux,
    stream: u32,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        match mux.prepare_half_close_frame(stream) {
            Ok(pending) => write_pending(pending, |frame| write_out(frame, out, cap)),
            Err(_) => -100,
        }
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_end(
    h: *mut dc_connect_mux,
    stream: u32,
    end_json: *const c_char,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let Some(json) = (unsafe { cstr(end_json) }) else { return -1 };
        let end = match EndStream::from_json_bytes(json.as_bytes()) {
            Ok(e) => e,
            Err(_) => return -1,
        };
        match mux.prepare_end_frame(stream, &end) {
            Ok(pending) => write_pending(pending, |frame| write_out(frame, out, cap)),
            Err(_) => -100,
        }
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_reset(
    h: *mut dc_connect_mux,
    stream: u32,
    code_v: u8,
    message: *const c_char,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let msg = unsafe { cstr(message) }.unwrap_or("");
        let pending = mux.prepare_reset_frame(stream, code_v, msg);
        write_pending(pending, |frame| write_out(frame, out, cap))
    })
}

/// Translate between a server's ordinary endpoint and the Connect wire.
///
/// # Safety
/// The server mux is exclusively borrowed for the duration of this call.
/// Input and output must be valid, non-overlapping buffers of the stated sizes.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_server_frame(
    h: *mut dc_connect_mux,
    mode: u8,
    frame: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    if frame.is_null() || out.is_null() || mode > 2 {
        return -1;
    }
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let input = unsafe { slice::from_raw_parts(frame, len) };
        if mode == 2 {
            return write_out(&mux.server_rejection(input), out, cap);
        }
        match mux.prepare_server_frame(mode == 1, input) {
            Ok(pending) => write_pending(pending, |bytes| write_out(bytes, out, cap)),
            Err(_) => -3,
        }
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_on_message(
    h: *mut dc_connect_mux,
    bytes: *const u8,
    len: usize,
    out_stream: *mut u32,
    out_kind: *mut u8,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        if bytes.is_null() {
            return -1;
        }
        let input = unsafe { slice::from_raw_parts(bytes, len) };
        let Ok(pending) = mux.prepare_message(input) else { return -100 };
        write_pending(pending, |event| {
            let (stream, kind, payload): (&u32, u8, Cow<'_, [u8]>) = match event {
                MuxEvent::Headers { stream, headers } => {
                    let Ok(payload) = headers.to_json_bytes() else { return -100 };
                    (stream, 1, Cow::Owned(payload))
                }
                MuxEvent::Data { stream, payload, .. } => (stream, 2, Cow::Borrowed(payload)),
                MuxEvent::End { stream, end } => {
                    let Ok(payload) = end.to_json_bytes() else { return -100 };
                    (stream, 3, Cow::Owned(payload))
                }
                MuxEvent::Reset { stream, code, message } => {
                    let json = serde_json::json!({
                        "code": dc_connect::status::code_to_string(*code),
                        "message": message,
                    });
                    (stream, 4, Cow::Owned(json.to_string().into_bytes()))
                }
                MuxEvent::UnknownStream { stream } => (stream, 5, Cow::Borrowed(&[])),
            };
            let n = write_out(&payload, out, cap);
            if n >= 0 {
                if !out_stream.is_null() {
                    unsafe { *out_stream = *stream };
                }
                if !out_kind.is_null() {
                    unsafe { *out_kind = kind };
                }
            }
            n
        })
    })
}

/// # Safety
/// The caller exclusively borrows the live mux for this call.
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_mux_on_close(
    h: *mut dc_connect_mux,
    out_ids: *mut u32,
    cap_ids: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let Some(live) = mux.try_close(cap_ids) else { return -2 };
        if !out_ids.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(live.as_ptr(), out_ids, live.len());
            }
        }
        live.len() as i64
    })
}

/// # Safety
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_envelope_encode(
    flags: u8,
    payload: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        write_frame(&Envelope::header(flags, len as u32), payload, len, out, cap)
    })
}

/// # Safety
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_end_stream_json(
    code_v: u8,
    message: *const c_char,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let msg = unsafe { cstr(message) }.unwrap_or("");
        let end = if code_v == 0 && msg.is_empty() {
            EndStream::default()
        } else {
            EndStream::error(code_v, msg, vec![])
        };
        match end.to_json_bytes() {
            Ok(bytes) => write_out(&bytes, out, cap),
            Err(_) => -100,
        }
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_code_string(code_v: u8) -> *const c_char {
    // Static strings from the status table; leak-free.
    match code_v {
        1 => c"canceled".as_ptr(),
        2 => c"unknown".as_ptr(),
        3 => c"invalid_argument".as_ptr(),
        4 => c"deadline_exceeded".as_ptr(),
        5 => c"not_found".as_ptr(),
        6 => c"already_exists".as_ptr(),
        7 => c"permission_denied".as_ptr(),
        8 => c"resource_exhausted".as_ptr(),
        9 => c"failed_precondition".as_ptr(),
        10 => c"aborted".as_ptr(),
        11 => c"out_of_range".as_ptr(),
        12 => c"unimplemented".as_ptr(),
        13 => c"internal".as_ptr(),
        14 => c"unavailable".as_ptr(),
        15 => c"data_loss".as_ptr(),
        16 => c"unauthenticated".as_ptr(),
        _ => c"unknown".as_ptr(),
    }
}

/// # Safety
/// C strings are terminated. Buffers are valid for the stated lengths,
/// with no overlap between inputs and writable outputs. See dc_connect.h.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_code_from_string(s: *const c_char) -> i32 {
    let Some(text) = (unsafe { cstr(s) }) else { return -1 };
    dc_connect::status::code_from_string(text).map(|c| c as i32).unwrap_or(-1)
}

#[no_mangle]
pub extern "C" fn dc_connect_code_http_status(code_v: u8) -> u16 {
    dc_connect::status::code_to_http_status(code_v)
}

pub struct ConnectAdapter {
    inner: dc_connect::adapter::Adapter,
    client: bool,
}

/// # Safety
/// The caller supplies a readable JSON buffer of length len.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_adapter_new(
    json: *const u8, len: usize, client: u8,
) -> *mut ConnectAdapter {
    if json.is_null() || client > 1 {
        return std::ptr::null_mut();
    }
    catch_unwind(|| {
        let bytes = unsafe { slice::from_raw_parts(json, len) };
        let inner = dc_connect::adapter::Adapter::new(bytes).ok()?;
        Some(Box::into_raw(Box::new(ConnectAdapter { inner, client: client == 1 })))
    }).ok().flatten().unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// Pass a live handle exactly once, after all frame operations have returned.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_adapter_free(handle: *mut ConnectAdapter) {
    if !handle.is_null() {
        unsafe { drop(Box::from_raw(handle)) };
    }
}

/// # Safety
/// The handle must be live. The input and output buffers are non-overlapping
/// and valid for len and cap bytes respectively.
#[no_mangle]
pub unsafe extern "C" fn dc_connect_adapter_frame(
    handle: *const ConnectAdapter,
    encode: u8,
    frame: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    if handle.is_null() || frame.is_null() || out.is_null() || encode > 1 {
        return -1;
    }
    guard(|| {
        let h = unsafe { &*handle };
        let data = unsafe { slice::from_raw_parts(frame, len) };
        let result = if encode == 1 {
            h.inner.to_connect(h.client, data)
        } else {
            h.inner.to_grpc(!h.client, data)
        };
        match result {
            Ok(bytes) => write_out(&bytes, out, cap),
            Err(_) => -3,
        }
    })
}
