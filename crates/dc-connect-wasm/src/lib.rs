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
        // DataChannels need one contiguous JS message. Keep the application
        // buffer on the JS side and let Rust supply just the wire prefix.
        let converted;
        let bytes = match payload.dyn_ref::<js_sys::Uint8Array>() {
            Some(view) => view,
            None => {
                converted = js_sys::Uint8Array::new(payload);
                &converted
            }
        };
        let head = Mux::frame_header(stream, 0, bytes.length());
        let offset = head.len() as u32;
        let size = bytes.length().checked_add(offset)
            .unwrap_or_else(|| wasm_bindgen::throw_str("frame length overflow"));
        let output = js_sys::Uint8Array::new_with_length(size);
        output.subarray(0, offset).copy_from(&head);
        output.set(bytes, offset);
        output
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

    /// Dispatch unknown procedures through the server registry so a
    /// missing method returns UNIMPLEMENTED without closing the channel.
    #[wasm_bindgen(js_name = forServer)]
    pub fn for_server() -> ConnectAdapter {
        Self { inner: dc_connect::adapter::Adapter::for_server(), client: false }
    }

    pub fn encode(&self, frame: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.inner.to_connect(self.client, frame).map_err(|e| JsValue::from_str(&e))
    }

    pub fn decode(&self, frame: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.inner.to_grpc(!self.client, frame).map_err(|e| JsValue::from_str(&e))
    }
}

/// Optional unary fan-out planner. Commands and batches have exactly the
/// same representation as dc_scatter_step. No RPC payload crosses this API.
#[wasm_bindgen]
#[derive(Default)]
pub struct Scatter {
    inner: dc_connect::scatter::Session,
}

#[wasm_bindgen]
impl Scatter {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Scatter {
        Scatter::default()
    }

    pub fn step(&mut self, input: &str) -> String {
        self.inner.step_json(input.as_bytes())
    }
}

/// JavaScript clocks use fractional milliseconds. Preserve the wire
/// precision for small inputs and avoid overflowing a nanosecond counter.
#[wasm_bindgen(js_name = rpcTimeoutRead)]
pub fn rpc_timeout_read(text: &str) -> Option<f64> {
    let d = dc_connect::control::parse_timeout(text)?;
    Some(d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6)
}

/// Keep seconds and nanoseconds separate for hosts with exact durations.
/// Both components fit in the exact integer range of JavaScript numbers.
#[wasm_bindgen(js_name = rpcTimeoutParts)]
pub fn rpc_timeout_parts(text: &str) -> Option<Vec<f64>> {
    let d = dc_connect::control::parse_timeout(text)?;
    Some(vec![d.as_secs() as f64, f64::from(d.subsec_nanos())])
}

#[wasm_bindgen(js_name = rpcTimeoutWrite)]
pub fn rpc_timeout_write(ms: f64) -> String {
    // Preserve the JS formatter's cap for NaN and positive infinity.
    let ms = if ms.is_nan() { u64::MAX } else { ms.ceil() as u64 };
    dc_connect::control::encode_timeout(std::time::Duration::from_millis(ms))
}

/// Keep the validated IDs in the host string.
#[wasm_bindgen(js_name = rpcTraceparent)]
pub fn rpc_traceparent(text: &str) -> i32 {
    dc_connect::control::trace_fields(text).map_or(-1, |(_, _, sampled)| i32::from(sampled))
}

/// Pass only a header view. The payload stays in JS memory.
#[wasm_bindgen(js_name = rpcFrameWrite)]
pub fn rpc_frame_write(kind: u32, id: u32, len: u32, out: &mut [u8]) -> i32 {
    use dc_connect::frame;
    let Some(out) = out.get_mut(..frame::SIZE) else {
        return frame::Error::Truncated.code() as i32;
    };
    match frame::encode(kind.into(), id.into(), len.into()) {
        Ok(header) => {
            out.copy_from_slice(&header);
            header.len() as i32
        }
        Err(e) => e.code() as i32,
    }
}

#[wasm_bindgen(js_name = rpcFrameRead)]
pub fn rpc_frame_read(header: &[u8], total: f64) -> f64 {
    use dc_connect::frame;
    if !(0.0..=f64::from(u32::MAX) + frame::SIZE as f64).contains(&total) || total.fract() != 0.0 {
        return frame::Error::Range.code() as f64;
    }
    frame::decode(header, total as u64).map_or_else(frame::Error::code, frame::Header::tag) as f64
}

/// See dc_control_json. A successful result always contains at least one byte.
#[wasm_bindgen(js_name = rpcControlJson)]
pub fn rpc_control_json(op: i32, data: &[u8]) -> Option<Vec<u8>> {
    dc_connect::control_json::transcode(op, data)
}

#[wasm_bindgen(js_name = rpcPbWrite)]
pub fn rpc_pb_write(value: u64, out: &mut [u8]) -> usize {
    dc_connect::control::pb_write(value, out)
}

/// Pass at most 20 bytes from the current position. total includes
/// the rest of the field, which stays in the caller's byte array.
#[wasm_bindgen(js_name = rpcPbScan)]
pub fn rpc_pb_scan(prefix: &[u8], total: f64, wire: i32, out: &mut [u8]) -> f64 {
    use dc_connect::control;
    if !(0.0..=f64::from(u32::MAX)).contains(&total) || total.fract() != 0.0 {
        return control::PB_BUFFER as f64;
    }
    control::pb_scan(prefix, total as usize, wire, out) as f64
}

/// A worker may drive several streams on a single event loop. Call free()
/// after close. The byte result is an owned copy, independent of Wasm memory.
#[wasm_bindgen]
pub struct RpcSession(dc_connect::session::Session);

#[wasm_bindgen]
impl RpcSession {
    #[wasm_bindgen(constructor)]
    pub fn new(incoming: bool, limit: u32) -> Result<RpcSession, JsValue> {
        dc_connect::session::Session::new(incoming, limit as usize)
            .map(RpcSession)
            .ok_or_else(|| JsValue::from_str("invalid RPC concurrency limit"))
    }

    pub fn step(&mut self, op: u32, id: u32, arg: u32, input: &[u8]) -> f64 {
        let Ok(op) = dc_connect::session::Operation::try_from(op) else {
            self.0.take_output();
            return dc_connect::session::INVALID as f64;
        };
        self.0.step(op, id, arg, input) as f64
    }

    pub fn output(&mut self) -> Vec<u8> {
        self.0.take_output()
    }
}
