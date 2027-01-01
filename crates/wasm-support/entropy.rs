//! Host adapter shared by the separate SCTP, ICE and DTLS Wasm modules.
//! Each module installs its own Web Crypto source once. The portable
//! dc-webrtc core remains independent of JavaScript and wasm-bindgen.
use dc_webrtc::platform::Rng;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

struct JsRng;

impl Rng for JsRng {
    fn fill(&self, dest: &mut [u8]) {
        let global = js_sys::global();
        let crypto =
            js_sys::Reflect::get(&global, &JsValue::from_str("crypto")).expect("crypto global");
        let get_random = js_sys::Reflect::get(&crypto, &JsValue::from_str("getRandomValues"))
            .expect("crypto.getRandomValues");
        let get_random: &js_sys::Function = get_random.unchecked_ref();
        for chunk in dest.chunks_mut(65536) {
            let arr = js_sys::Uint8Array::new_with_length(chunk.len() as u32);
            get_random
                .call1(&crypto, &JsValue::from(arr.clone()))
                .expect("getRandomValues call");
            arr.copy_to(chunk);
        }
    }
}

pub(crate) fn ensure_entropy() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        dc_webrtc::platform::install_rng(Arc::new(JsRng));
    });
}
