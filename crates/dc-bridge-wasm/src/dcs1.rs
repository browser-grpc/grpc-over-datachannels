//! Shared opt-in DCS1 conversion for JS and language facades over the JS bridge.

use super::status_error;
use grpc_dc::{dcs1, Frame, Status};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Dcs1Schema(dcs1::Dcs1Schema);

#[wasm_bindgen]
impl Dcs1Schema {
    #[wasm_bindgen(constructor)]
    pub fn new(descriptor: &[u8]) -> Result<Dcs1Schema, JsValue> {
        dcs1::Dcs1Schema::from_binding(descriptor)
            .map(Self)
            .map_err(|e| status_error(&e))
    }

    #[wasm_bindgen(js_name = schemaId)]
    pub fn schema_id(&self, path: &str) -> Result<String, JsValue> {
        self.0
            .schema_id(path)
            .map(str::to_owned)
            .map_err(|e| status_error(&e))
    }

    pub fn marker(&self, path: &str) -> Result<String, JsValue> {
        self.0.marker(path).map_err(|e| status_error(&e))
    }

    #[wasm_bindgen(js_name = checkMarker)]
    pub fn check_marker(&self, path: &str, value: &str) -> Result<(), JsValue> {
        self.0
            .check_marker(path, value)
            .map_err(|e| status_error(&e))
    }

    #[wasm_bindgen(js_name = toStruct)]
    pub fn to_struct(&self, path: &str, request: bool, data: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .to_struct(path, request, data)
            .map_err(|e| status_error(&e))
    }

    #[wasm_bindgen(js_name = toProtobuf)]
    pub fn to_protobuf(&self, path: &str, request: bool, data: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .to_protobuf(path, request, data)
            .map_err(|e| status_error(&e))
    }

    /// The returned adapter retains its own reference to the schema.
    pub fn adapter(&self) -> Dcs1Adapter {
        Dcs1Adapter(dcs1::Dcs1Adapter::new(self.0.clone()))
    }
}

#[wasm_bindgen]
pub struct Dcs1Adapter(dcs1::Dcs1Adapter);

fn frame_error(data: &[u8], status: Status) -> JsValue {
    let error = status_error(&status);
    // Only attach a per-call reset when we know the frame boundary.
    if let Ok(bytes) = Frame::decode(data)
        .and_then(|f| Frame::rst(f.stream_id, &status))
        .and_then(|f| f.encode())
    {
        let reset = js_sys::Uint8Array::from(&bytes[..]);
        let _ = js_sys::Reflect::set(&error, &"reset".into(), &reset);
    }
    error
}

#[wasm_bindgen]
impl Dcs1Adapter {
    pub fn encode(&mut self, data: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .encode(data)
            .map(|bytes| bytes.map(|b| b.to_vec()).unwrap_or_default())
            .map_err(|e| frame_error(data, e))
    }

    pub fn decode(&mut self, data: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .decode(data)
            .map(|bytes| bytes.map(|b| b.to_vec()).unwrap_or_default())
            .map_err(|e| frame_error(data, e))
    }

    #[wasm_bindgen(js_name = activeStreams)]
    pub fn active_streams(&self) -> usize {
        self.0.active_streams()
    }
}

#[wasm_bindgen(js_name = structTranscode)]
pub fn struct_transcode(
    descriptor: &[u8],
    name: &str,
    input: &[u8],
    encode: bool,
) -> Result<Vec<u8>, JsValue> {
    grpc_dc::structdc_ffi::convert(descriptor, name.as_bytes(), input, encode)
        .map_err(|e| JsValue::from_str(&e))
}
