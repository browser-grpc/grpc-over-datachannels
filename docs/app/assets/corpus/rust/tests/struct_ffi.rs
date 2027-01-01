//! Ownership contract for the common C ABI used by generated bindings.
use grpc_dc::structdc_ffi::{
    grpcdc_struct_decode, grpcdc_struct_encode, grpcdc_struct_error_free, grpcdc_struct_free,
};
use std::ffi::{c_char, CStr};
use std::ptr;

type Codec = unsafe extern "C" fn(
    *const u8,
    usize,
    *const u8,
    usize,
    *const u8,
    usize,
    *mut *mut u8,
    *mut usize,
    *mut *mut c_char,
) -> i32;

fn convert(codec: Codec, input: &[u8]) -> Result<Vec<u8>, String> {
    let schema = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/echo_descriptor_set.bin"
    ))
    .unwrap();
    let name = b"echo.EchoRequest";
    let data = if input.is_empty() {
        ptr::null()
    } else {
        input.as_ptr()
    };
    let (mut out, mut len, mut error) = (ptr::null_mut(), usize::MAX, ptr::null_mut());
    // All inputs outlive the call. The outputs start empty, have separate
    // storage, and are copied before the corresponding deallocator runs.
    unsafe {
        let rc = codec(
            schema.as_ptr(),
            schema.len(),
            name.as_ptr(),
            name.len(),
            data,
            input.len(),
            &mut out,
            &mut len,
            &mut error,
        );
        if rc == 0 {
            assert!(error.is_null());
            let bytes = if len == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(out, len).to_vec()
            };
            grpcdc_struct_free(out, len);
            Ok(bytes)
        } else {
            assert_eq!(rc, -1);
            assert!(out.is_null() && len == 0 && !error.is_null());
            let message = CStr::from_ptr(error).to_string_lossy().into_owned();
            grpcdc_struct_error_free(error);
            Err(message)
        }
    }
}

#[test]
fn ffi_round_trip_including_empty_and_failed_results() {
    for protobuf in [&b""[..], &b"\x0a\x04echo"[..]] {
        let encoded = convert(grpcdc_struct_encode, protobuf).unwrap();
        assert!(encoded.starts_with(b"DCS1"));
        assert_eq!(convert(grpcdc_struct_decode, &encoded).unwrap(), protobuf);
    }
    assert!(!convert(grpcdc_struct_decode, b"not a layout")
        .unwrap_err()
        .is_empty());
    assert!(!convert(grpcdc_struct_encode, &[0x0a, 0x03])
        .unwrap_err()
        .is_empty());
    unsafe {
        grpcdc_struct_free(ptr::null_mut(), 0);
        grpcdc_struct_error_free(ptr::null_mut());
    }
}
