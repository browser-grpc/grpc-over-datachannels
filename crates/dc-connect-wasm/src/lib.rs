//! The dc-connect core compiled to wasm32, with the
//! Mux surface the browser shim presents (frames in/out
//! as Uint8Array, events as plain objects). Lets browser
//! code run the shared Rust mux instead of a JS mirror;
//! the generated JS connectmux runtime remains the
//! dependency-free default, and this module is the
//! parity-checked Rust-inside option (same conversation
//! as crates/dc-connect's mux tests, asserted from JS).

use dc_connect::envelope::HeadersPayload;
use dc_connect::{EndStream, Mux, MuxEvent};
use wasm_bindgen::prelude::*;

fn bytes(v: &JsValue) -> Vec<u8> {
    js_sys::Uint8Array::new(v).to_vec()
}

fn out(b: &[u8]) -> js_sys::Uint8Array {
    js_sys::Uint8Array::from(b)
}

fn event_obj(kind: &str, stream: u32, payload: &[u8], end_json: Option<String>) -> JsValue {
    let obj = js_sys::Object::new();
    let set = |k: &str, v: JsValue| {
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str(k), &v);
    };
    set("kind", JsValue::from_str(kind));
    set("stream", JsValue::from_f64(stream as f64));
    set("payload", out(payload).into());
    if let Some(j) = end_json {
        set("endJson", JsValue::from_str(&j));
    }
    obj.into()
}

#[wasm_bindgen]
pub struct ConnectMux {
    inner: Mux,
}

#[wasm_bindgen]
impl ConnectMux {
    #[wasm_bindgen(constructor)]
    pub fn new(client_side: bool) -> ConnectMux {
        ConnectMux { inner: Mux::new(client_side) }
    }

    /// headers_json: {"path": "...", "kind": "unary"|"streaming",
    /// "metadata": {"k": ["v"]}} — returns {stream, frame}.
    #[wasm_bindgen(js_name = openStream)]
    pub fn open_stream(&mut self, headers_json: &str) -> Result<JsValue, JsValue> {
        let parsed: serde_json::Value =
            serde_json::from_str(headers_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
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
                }
            }
        }
        let (id, frame) = self
            .inner
            .open_stream(&headers)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let obj = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("stream"), &JsValue::from_f64(id as f64));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("frame"), &out(&frame));
        Ok(obj.into())
    }

    #[wasm_bindgen(js_name = dataFrame)]
    pub fn data_frame(&self, stream: u32, payload: &JsValue) -> js_sys::Uint8Array {
        out(&self.inner.data_frame(stream, bytes(payload), false))
    }

    #[wasm_bindgen(js_name = halfCloseFrame)]
    pub fn half_close_frame(&mut self, stream: u32) -> Result<js_sys::Uint8Array, JsValue> {
        self.inner
            .half_close_frame(stream)
            .map(|f| out(&f))
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen(js_name = endFrame)]
    pub fn end_frame(&mut self, stream: u32, end_json: &str) -> Result<js_sys::Uint8Array, JsValue> {
        let end = EndStream::from_json_bytes(end_json.as_bytes())
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner
            .end_frame(stream, &end)
            .map(|f| out(&f))
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen(js_name = resetFrame)]
    pub fn reset_frame(&mut self, stream: u32, code: u8, message: &str) -> js_sys::Uint8Array {
        out(&self.inner.reset_frame(stream, code, message))
    }

    #[wasm_bindgen(js_name = onMessage)]
    pub fn on_message(&mut self, frame: &JsValue) -> Result<JsValue, JsValue> {
        let ev = self
            .inner
            .on_message(&bytes(frame))
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(match ev {
            MuxEvent::Headers { stream, headers } => {
                let json = String::from_utf8(headers.to_json_bytes().unwrap_or_default())
                    .unwrap_or_default();
                event_obj("headers", stream, &[], Some(json))
            }
            MuxEvent::Data { stream, payload, .. } => event_obj("data", stream, &payload, None),
            MuxEvent::End { stream, end } => {
                let json = String::from_utf8(end.to_json_bytes().unwrap_or_default())
                    .unwrap_or_default();
                event_obj("end", stream, &[], Some(json))
            }
            MuxEvent::Reset { stream, code, message } => {
                let json = serde_json::json!({
                    "code": dc_connect::status::code_to_string(code),
                    "message": message,
                })
                .to_string();
                event_obj("reset", stream, &[], Some(json))
            }
            MuxEvent::UnknownStream { stream } => event_obj("unknown", stream, &[], None),
        })
    }

    #[wasm_bindgen(js_name = onClose)]
    pub fn on_close(&mut self) -> Vec<u32> {
        self.inner.on_close()
    }
}

#[wasm_bindgen(js_name = codeString)]
pub fn code_string(code_v: u8) -> String {
    dc_connect::status::code_to_string(code_v).to_string()
}

#[wasm_bindgen(js_name = codeHttpStatus)]
pub fn code_http_status(code_v: u8) -> u16 {
    dc_connect::status::code_to_http_status(code_v)
}

/// Frame adapter for typed clients and servers emitted by the grpc-dc plugins.
/// A client sends requests and receives responses. A server does the inverse.
#[wasm_bindgen]
pub struct ConnectAdapter {
    inner: dc_connect::adapter::Adapter,
    client: bool,
}

#[wasm_bindgen]
impl ConnectAdapter {
    #[wasm_bindgen(constructor)]
    pub fn new(binding: &str, client: bool) -> Result<ConnectAdapter, JsValue> {
        let inner = dc_connect::adapter::Adapter::new(binding.as_bytes())
            .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self { inner, client })
    }

    pub fn encode(&self, frame: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.inner.to_connect(self.client, frame).map_err(|e| JsValue::from_str(&e))
    }

    pub fn decode(&self, frame: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.inner.to_grpc(!self.client, frame).map_err(|e| JsValue::from_str(&e))
    }
}
