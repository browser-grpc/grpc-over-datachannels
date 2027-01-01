//! See include/dc_session.h. No host callbacks run with a borrowed handle.
use dc_connect_core::control;
use dc_connect_core::session::{Operation, Session, INVALID, MAX_INPUT};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::Duration;
use std::{ptr, slice, str};

#[no_mangle]
pub extern "C" fn dc_session_new(incoming: u8, limit: u32) -> *mut Session {
    catch_unwind(|| {
        if incoming > 1 {
            return ptr::null_mut();
        }
        Session::new(incoming != 0, limit as usize)
            .map_or(ptr::null_mut(), |v| Box::into_raw(Box::new(v)))
    })
    .unwrap_or(ptr::null_mut())
}

/// # Safety
/// Pass null or a live, exclusively owned handle once.
#[no_mangle]
pub unsafe extern "C" fn dc_session_free(handle: *mut Session) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

/// # Safety
/// Pass a live, exclusively borrowed handle. Input is readable for size
/// bytes and does not overlap storage owned by the handle.
#[no_mangle]
pub unsafe extern "C" fn dc_session_step(
    handle: *mut Session,
    op: u32,
    id: u32,
    arg: u32,
    data: *const u8,
    size: usize,
) -> i64 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(session) = handle.as_mut() else {
            return INVALID;
        };
        let Ok(operation) = Operation::try_from(op) else {
            session.take_output();
            return INVALID;
        };
        if size > MAX_INPUT || (data.is_null() && size != 0) {
            session.take_output();
            return INVALID;
        }
        let bytes = if size == 0 {
            &[]
        } else {
            slice::from_raw_parts(data, size)
        };
        session.step(operation, id, arg, bytes)
    }))
    .unwrap_or(-100)
}

/// # Safety
/// Pass null or a live handle. Do not modify or free the returned storage.
#[no_mangle]
pub unsafe extern "C" fn dc_session_data(handle: *const Session) -> *const u8 {
    handle.as_ref().map_or(ptr::null(), |s| s.output().as_ptr())
}

/// # Safety
/// Pass null or a live handle. Contents last until the next step or free.
#[no_mangle]
pub unsafe extern "C" fn dc_session_size(handle: *const Session) -> usize {
    handle.as_ref().map_or(0, |s| s.output().len())
}

// Keep borrowed bytes inside the callback. The length check must precede
// slice construction, even if the protocol parser also enforces a limit.
unsafe fn read_control<T>(
    text: *const u8,
    len: usize,
    max: usize,
    parse: impl FnOnce(&str) -> Option<T>,
) -> Option<T> {
    if text.is_null() || len == 0 || len > max || len > isize::MAX as usize {
        return None;
    }
    let value = str::from_utf8(slice::from_raw_parts(text, len)).ok()?;
    parse(value)
}

/// # Safety
/// Pass null or text readable for len bytes.
#[no_mangle]
pub unsafe extern "C" fn dc_control_timeout_ms(text: *const u8, len: usize) -> i64 {
    catch_unwind(|| read_control(text, len, 9, control::timeout_ms))
        .ok()
        .flatten()
        .map_or(-1, |ms| ms as i64)
}

/// # Safety
/// Pass null or text readable for len bytes. nanos must be null or a
/// writable, aligned u32 that does not overlap the input.
#[no_mangle]
pub unsafe extern "C" fn dc_control_timeout_parts(
    text: *const u8,
    len: usize,
    nanos: *mut u32,
) -> i64 {
    catch_unwind(|| {
        if nanos.is_null() {
            return -1;
        }
        let Some(value) = read_control(text, len, 9, control::parse_timeout) else {
            return -1;
        };
        nanos.write(value.subsec_nanos());
        value.as_secs() as i64
    })
    .unwrap_or(-1)
}

/// # Safety
/// Pass null or a writable region of cap bytes.
#[no_mangle]
pub unsafe extern "C" fn dc_control_timeout_encode(ms: u64, out: *mut u8, cap: usize) -> usize {
    catch_unwind(|| {
        if out.is_null() {
            return 0;
        }
        let value = control::encode_timeout(Duration::from_millis(ms));
        if cap <= value.len() {
            return 0;
        }
        ptr::copy_nonoverlapping(value.as_ptr(), out, value.len());
        out.add(value.len()).write(0);
        value.len()
    })
    .unwrap_or(0)
}

/// # Safety
/// Pass null or text readable for len bytes.
#[no_mangle]
pub unsafe extern "C" fn dc_control_traceparent(text: *const u8, len: usize) -> i32 {
    catch_unwind(|| {
        read_control(text, len, MAX_INPUT, |value| {
            control::trace_fields(value).map(|(_, _, sampled)| i32::from(sampled))
        })
    })
    .ok()
    .flatten()
    .unwrap_or(-1)
}

/// # Safety
/// Pass null or a pointer to at least nine writable bytes if cap >= 9.
/// The destination is unchanged on failure.
#[no_mangle]
pub unsafe extern "C" fn dc_control_frame_write(
    kind: u64,
    id: u64,
    len: u64,
    out: *mut u8,
    cap: usize,
) -> i64 {
    use dc_connect_core::frame;
    if out.is_null() || cap < frame::SIZE {
        return frame::Error::Truncated.code();
    }
    match frame::encode(kind, id, len) {
        Ok(header) => {
            std::ptr::copy_nonoverlapping(header.as_ptr(), out, header.len());
            header.len() as i64
        }
        Err(e) => e.code(),
    }
}

/// # Safety
/// Pass null or a pointer to at least nine readable bytes if size >= 9.
/// total is the message size, including header and any unborrowed body.
#[no_mangle]
pub unsafe extern "C" fn dc_control_frame_read(header: *const u8, size: usize, total: u64) -> i64 {
    use dc_connect_core::frame;
    if header.is_null() || size < frame::SIZE {
        return frame::Error::Truncated.code();
    }
    let bytes = slice::from_raw_parts(header, frame::SIZE);
    frame::decode(bytes, total).map_or_else(frame::Error::code, frame::Header::tag)
}

/// # Safety
/// A non-null output must be writable for at least min(cap,10) bytes.
#[no_mangle]
pub unsafe extern "C" fn dc_control_pb_write(value: u64, out: *mut u8, cap: usize) -> usize {
    if out.is_null() {
        return 0;
    }
    control::pb_write(value, slice::from_raw_parts_mut(out, cap.min(10)))
}

/// # Safety
/// For non-null pointers, prefix must be readable for min(size,total,20)
/// bytes. The result must be writable for 16 bytes when cap >= 16. The
/// two ranges must not overlap. No payload or trailing bytes are read.
#[no_mangle]
pub unsafe extern "C" fn dc_control_pb_scan(
    prefix: *const u8,
    size: usize,
    total: usize,
    wire: i32,
    out: *mut u8,
    cap: usize,
) -> i64 {
    if prefix.is_null() || out.is_null() || cap < control::PB_RESULT {
        return control::PB_BUFFER;
    }
    let bytes = slice::from_raw_parts(prefix, size.min(total).min(control::PB_PREFIX));
    let result = slice::from_raw_parts_mut(out, control::PB_RESULT);
    control::pb_scan(bytes, total, wire, result)
}

/// # Safety
/// Input points to len readable bytes. A non-null output must be writable
/// for cap bytes. No buffers are retained and a short output is untouched.
#[no_mangle]
pub unsafe extern "C" fn dc_control_json(
    op: i32,
    data: *const u8,
    len: usize,
    out: *mut u8,
    cap: usize,
) -> i64 {
    use dc_connect_core::control_json;
    if data.is_null() || len > control_json::MAX_SCRATCH {
        return -1;
    }
    catch_unwind(|| {
        let Some(result) = control_json::transcode(op, slice::from_raw_parts(data, len)) else {
            return -1;
        };
        if !out.is_null() && cap >= result.len() {
            ptr::copy_nonoverlapping(result.as_ptr(), out, result.len());
        }
        result.len() as i64
    })
    .unwrap_or(-1)
}
