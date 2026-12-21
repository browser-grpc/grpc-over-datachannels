//! C ABI over dc-connect (see include/dc_connect.h).
//! Same buffer convention as dc-sctp-ffi: >=0 written,
//! -1 null, -2 too small, -100 panic (contained).

use dc_connect::envelope::HeadersPayload;
use dc_connect::{EndStream, Envelope, Mux, MuxEvent};
use std::ffi::{c_char, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::slice;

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

#[no_mangle]
pub extern "C" fn dc_connect_mux_free(h: *mut dc_connect_mux) {
    if !h.is_null() {
        unsafe {
            drop(Box::from_raw(h));
        }
    }
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_open_stream(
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
        match mux.open_stream(&headers) {
            Ok((id, frame)) => {
                if !out_stream.is_null() {
                    unsafe { *out_stream = id };
                }
                write_out(&frame, out, cap)
            }
            Err(_) => -100,
        }
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_data(
    h: *mut dc_connect_mux,
    stream: u32,
    payload: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        if payload.is_null() && len > 0 {
            return -1;
        }
        let bytes: &[u8] = if len == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(payload, len) }
        };
        write_out(&mux.data_frame(stream, bytes.to_vec(), false), out, cap)
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_half_close(
    h: *mut dc_connect_mux,
    stream: u32,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        match mux.half_close_frame(stream) {
            Ok(frame) => write_out(&frame, out, cap),
            Err(_) => -100,
        }
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_end(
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
        match mux.end_frame(stream, &end) {
            Ok(frame) => write_out(&frame, out, cap),
            Err(_) => -100,
        }
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_reset(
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
        write_out(&mux.reset_frame(stream, code_v, msg), out, cap)
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_on_message(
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
        let event = match mux.on_message(input) {
            Ok(e) => e,
            Err(_) => return -100,
        };
        let (stream, kind, payload): (u32, u8, Vec<u8>) = match event {
            MuxEvent::Headers { stream, headers } => {
                (stream, 1, headers.to_json_bytes().unwrap_or_default())
            }
            MuxEvent::Data { stream, payload, .. } => (stream, 2, payload),
            MuxEvent::End { stream, end } => {
                (stream, 3, end.to_json_bytes().unwrap_or_default())
            }
            MuxEvent::Reset { stream, code, message } => {
                let json = serde_json::json!({
                    "code": dc_connect::status::code_to_string(code),
                    "message": message,
                });
                (stream, 4, json.to_string().into_bytes())
            }
            MuxEvent::UnknownStream { stream } => (stream, 5, Vec::new()),
        };
        if !out_stream.is_null() {
            unsafe { *out_stream = stream };
        }
        if !out_kind.is_null() {
            unsafe { *out_kind = kind };
        }
        write_out(&payload, out, cap)
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_mux_on_close(
    h: *mut dc_connect_mux,
    out_ids: *mut u32,
    cap_ids: usize,
) -> i64 {
    guard(|| {
        let Some(mux) = (unsafe { handle(h) }) else { return -1 };
        let live = mux.on_close();
        if live.len() > cap_ids {
            return -2;
        }
        if !out_ids.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(live.as_ptr(), out_ids, live.len());
            }
        }
        live.len() as i64
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_envelope_encode(
    flags: u8,
    payload: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    guard(|| {
        if payload.is_null() && len > 0 {
            return -1;
        }
        let bytes: &[u8] = if len == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(payload, len) }
        };
        write_out(&Envelope { flags, payload: bytes.to_vec() }.encode(), out, cap)
    })
}

#[no_mangle]
pub extern "C" fn dc_connect_end_stream_json(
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

#[no_mangle]
pub extern "C" fn dc_connect_code_from_string(s: *const c_char) -> i32 {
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
