#![cfg(feature = "wasm-coverage")]

use dc_connect::{dc_control_activity, dc_control_frame_read, dc_control_frame_write};
use dc_connect_core::{control_json, protobuf};

// Run in a separate test process, as each Wasm module owns its own bits.
#[test]
fn direct_and_ffi_calls_share_a_probe_after_argument_validation() {
    assert_eq!(dc_control_activity(), 0);
    let mut header = [0; 9];
    unsafe {
        assert!(dc_control_frame_read(std::ptr::null(), 0, 0) < 0);
        assert_eq!(dc_control_activity(), 0);
        assert_eq!(dc_control_frame_write(1, 1, 0, header.as_mut_ptr(), 9), 9);
        assert_eq!(dc_control_activity(), 2);
        assert!(dc_control_frame_read(header.as_ptr(), 9, 9) > 0);
        assert_eq!(dc_control_activity(), 3);
    }
    control_json::read_headers::<control_json::Metadata>(b"{}").unwrap();
    assert_eq!(dc_control_activity(), 7);
    protobuf::PbPrefix::scan(&[8, 1], 2, None).unwrap();
    assert_eq!(dc_control_activity(), 15);
    protobuf::pb_varint_bytes(128, &mut [0; 10]);
    assert_eq!(dc_control_activity(), 31);
}
