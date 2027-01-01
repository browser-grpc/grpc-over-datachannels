//! Single-owner C handle over the same planner used in WebAssembly.
use dc_connect_core::scatter::{Session, MAX_REQUEST_BYTES};
use std::ffi::{c_char, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

#[derive(Default)]
pub struct ScatterHandle {
    session: Session,
    result: CString,
}

#[no_mangle]
pub extern "C" fn dc_scatter_new() -> *mut ScatterHandle {
    catch_unwind(|| Box::into_raw(Box::<ScatterHandle>::default())).unwrap_or(ptr::null_mut())
}

/// # Safety
/// Pass a live, exclusively borrowed handle. Non-null input is readable
/// for len bytes and does not overlap handle storage. Copy the returned
/// UTF-8 JSON before another call on this handle. Never free the string.
#[no_mangle]
pub unsafe extern "C" fn dc_scatter_step(
    handle: *mut ScatterHandle,
    input: *const u8,
    len: usize,
) -> *const c_char {
    if input.is_null() || handle.is_null() || len > MAX_REQUEST_BYTES {
        return ptr::null();
    }
    catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the caller grants exclusive handle access and the length
        // is bounded above. No caller-owned pointer outlives this call.
        let handle = unsafe { &mut *handle };
        let bytes = unsafe { std::slice::from_raw_parts(input, len) };
        let json = handle.session.step_json(bytes);
        handle.result = CString::new(json).expect("JSON cannot contain raw NUL");
        handle.result.as_ptr()
    }))
    .unwrap_or(ptr::null())
}

/// # Safety
/// Transfer ownership of a live, idle handle once, or pass null.
#[no_mangle]
pub unsafe extern "C" fn dc_scatter_free(handle: *mut ScatterHandle) {
    if !handle.is_null() {
        // All fields have non-panicking destructors.
        unsafe {
            drop(Box::from_raw(handle));
        }
    }
}
