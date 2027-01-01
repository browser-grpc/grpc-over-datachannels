//! Raw ABI contract. All calls borrow disjoint live data, copy the result
//! before advancing and give up ownership exactly once.
use dc_connect::{dc_scatter_free, dc_scatter_new, dc_scatter_step};
use std::ffi::CStr;
use std::ptr;

#[test]
fn session_handles_are_independent_and_bad_commands_do_not_consume_attempts() {
    let a = dc_scatter_new();
    let b = dc_scatter_new();
    assert!(!a.is_null() && !b.is_null() && a != b);
    let run = |handle, data: &[u8]| -> serde_json::Value {
        let p = unsafe { dc_scatter_step(handle, data.as_ptr(), data.len()) };
        assert!(!p.is_null());
        let bytes = unsafe { CStr::from_ptr(p) }.to_bytes();
        serde_json::from_slice(bytes).unwrap()
    };
    let start = br#"{"op":"start","config":{"mode":"broadcast","timeout_ms":5,"targets":2}}"#;
    let cancel = br#"{"op":"cancel","now_ms":2}"#;
    unsafe {
        assert!(dc_scatter_step(ptr::null_mut(), start.as_ptr(), start.len()).is_null());
        assert!(dc_scatter_step(a, ptr::null(), 0).is_null());
        let large = vec![b' '; 65537];
        assert!(dc_scatter_step(a, large.as_ptr(), large.len()).is_null());
        dc_scatter_free(ptr::null_mut());
    }
    assert!(run(a, &[0xff])["error"].is_string());
    assert_eq!(run(a, start)["start"][1]["id"], 2);
    assert!(run(b, cancel)["error"].is_string());
    assert_eq!(run(b, start)["start"][0]["id"], 1);
    assert_eq!(run(b, cancel)["cancel"], serde_json::json!([1, 2]));
    let first = run(a, br#"{"op":"complete","id":1,"now_ms":1,"code":0}"#);
    assert_eq!(first["wake_ms"], 5);
    let last = run(a, cancel);
    assert_eq!(last["cancel"], serde_json::json!([2]));
    assert_eq!(last["done"]["partial"], true);
    assert_eq!(last["done"]["code"], 1);
    unsafe {
        dc_scatter_free(a);
        dc_scatter_free(b);
    }
}
