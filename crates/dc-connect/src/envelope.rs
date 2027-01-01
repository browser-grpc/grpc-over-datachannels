//! Connect enveloped-message codec.
//!
//! Wire format (Connect protocol, streaming RPCs): one
//! flag byte, a u32 big-endian payload length, then the
//! payload. Flag bits: 0x01 compressed, 0x02 end-stream.
//! Two flag values extend the data plane for transports
//! that multiplex streams over one connection (the
//! connect-bidi-web WebSocket variant): 0x06 headers
//! (JSON metadata incl. `:path`) and 0x07 reset.
//!
//! The terminal envelope of a stream carries an
//! EndStreamResponse JSON payload:
//! `{"metadata":{"k":["v"]},"error":{"code":"not_found",
//! "message":"..."}}` — both keys optional.

use crate::status;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fmt;

pub const FLAG_COMPRESSED: u8 = 0x01;
pub const FLAG_END_STREAM: u8 = 0x02;
pub const FLAG_HEADERS: u8 = 0x06;
pub const FLAG_RESET: u8 = 0x07;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    pub flags: u8,
    pub payload: Vec<u8>,
}

impl Envelope {
    pub fn data(payload: Vec<u8>) -> Self {
        Envelope { flags: 0, payload }
    }
    pub fn compressed(payload: Vec<u8>) -> Self {
        Envelope { flags: FLAG_COMPRESSED, payload }
    }
    pub fn end_stream(end: &EndStream) -> Result<Self, EnvelopeError> {
        Ok(Envelope { flags: FLAG_END_STREAM, payload: end.to_json_bytes()? })
    }
    pub fn headers(h: &HeadersPayload) -> Result<Self, EnvelopeError> {
        Ok(Envelope { flags: FLAG_HEADERS, payload: h.to_json_bytes()? })
    }
    pub fn reset(code_value: u8, message: &str) -> Self {
        let payload = json!({"code": status::code_to_string(code_value), "message": message})
            .to_string()
            .into_bytes();
        Envelope { flags: FLAG_RESET, payload }
    }
    pub fn is_end_stream(&self) -> bool {
        self.flags & FLAG_END_STREAM != 0
    }
    pub fn is_compressed(&self) -> bool {
        self.flags & FLAG_COMPRESSED != 0
    }
    /// Header for callers writing an envelope into an existing buffer.
    pub fn header(flags: u8, len: u32) -> [u8; 5] {
        let mut head = [0; 5];
        head[0] = flags;
        head[1..].copy_from_slice(&len.to_be_bytes());
        head
    }

    pub fn encode(&self) -> Vec<u8> {
        let head = Self::header(self.flags, self.payload.len() as u32);
        let mut out = Vec::with_capacity(head.len() + self.payload.len());
        out.extend_from_slice(&head);
        out.extend_from_slice(&self.payload);
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    /// Payload length prefix exceeds the configured cap.
    TooLarge(u32),
    /// End-stream / headers JSON is malformed.
    InvalidJson(String),
}

impl fmt::Display for EnvelopeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EnvelopeError::TooLarge(n) => write!(f, "envelope payload too large: {n} bytes"),
            EnvelopeError::InvalidJson(m) => write!(f, "invalid envelope JSON: {m}"),
        }
    }
}
impl std::error::Error for EnvelopeError {}

/// Incremental envelope decoder: feed arbitrary byte
/// chunks (DataChannel messages may be chunked by the
/// grpc-dc chunking layer), get completed envelopes.
pub struct EnvelopeDecoder {
    buf: Vec<u8>,
    max_payload: u32,
}

impl Default for EnvelopeDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl EnvelopeDecoder {
    pub fn new() -> Self {
        EnvelopeDecoder { buf: Vec::new(), max_payload: 64 * 1024 * 1024 }
    }
    pub fn with_max_payload(mut self, max: u32) -> Self {
        self.max_payload = max;
        self
    }
    /// Feed bytes; returns envelopes completed by this
    /// chunk and whether more bytes are buffered.
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Envelope>, EnvelopeError> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            if self.buf.len() < 5 {
                break;
            }
            let len = u32::from_be_bytes([self.buf[1], self.buf[2], self.buf[3], self.buf[4]]);
            if len > self.max_payload {
                return Err(EnvelopeError::TooLarge(len));
            }
            let total = 5 + len as usize;
            if self.buf.len() < total {
                break;
            }
            let flags = self.buf[0];
            let payload = self.buf[5..total].to_vec();
            self.buf.drain(..total);
            out.push(Envelope { flags, payload });
        }
        Ok(out)
    }
    pub fn buffered(&self) -> usize {
        self.buf.len()
    }
}

/// EndStreamResponse: terminal trailers + optional error.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EndStream {
    /// Trailer metadata, wire order preserved per key.
    pub metadata: Vec<(String, String)>,
    pub error: Option<EndError>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndError {
    /// Connect code number (see status::code).
    pub code: u8,
    pub message: String,
    /// Error details (google.protobuf.Any in JSON form:
    /// `{"type": "...", "value": "<base64>", ...}`),
    /// preserved verbatim as JSON values so no shim ever
    /// silently drops them.
    pub details: Vec<serde_json::Value>,
}

impl EndStream {
    pub fn ok(metadata: Vec<(String, String)>) -> Self {
        EndStream { metadata, error: None }
    }
    pub fn error(code_value: u8, message: impl Into<String>, metadata: Vec<(String, String)>) -> Self {
        EndStream {
            metadata,
            error: Some(EndError { code: code_value, message: message.into(), details: Vec::new() }),
        }
    }
    pub fn to_json_bytes(&self) -> Result<Vec<u8>, EnvelopeError> {
        let mut obj = Map::new();
        if !self.metadata.is_empty() {
            let mut md: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for (k, v) in &self.metadata {
                md.entry(k.clone()).or_default().push(v.clone());
            }
            obj.insert("metadata".into(), json!(md));
        }
        if let Some(e) = &self.error {
            let mut err = Map::new();
            err.insert("code".into(), json!(status::code_to_string(e.code)));
            err.insert("message".into(), json!(e.message));
            if !e.details.is_empty() {
                err.insert("details".into(), Value::Array(e.details.clone()));
            }
            obj.insert("error".into(), Value::Object(err));
        }
        serde_json::to_vec(&Value::Object(obj)).map_err(|e| EnvelopeError::InvalidJson(e.to_string()))
    }
    pub fn from_json_bytes(bytes: &[u8]) -> Result<Self, EnvelopeError> {
        let v: Value = serde_json::from_slice(bytes)
            .map_err(|e| EnvelopeError::InvalidJson(e.to_string()))?;
        let obj = v
            .as_object()
            .ok_or_else(|| EnvelopeError::InvalidJson("end stream is not an object".into()))?;
        let mut metadata = Vec::new();
        if let Some(md) = obj.get("metadata") {
            let md = md
                .as_object()
                .ok_or_else(|| EnvelopeError::InvalidJson("metadata is not an object".into()))?;
            for (k, values) in md {
                let values = values
                    .as_array()
                    .ok_or_else(|| EnvelopeError::InvalidJson("metadata value is not an array".into()))?;
                for val in values {
                    let s = val
                        .as_str()
                        .ok_or_else(|| EnvelopeError::InvalidJson("metadata value is not a string".into()))?;
                    metadata.push((k.clone(), s.to_string()));
                }
            }
        }
        let error = match obj.get("error") {
            None | Some(Value::Null) => None,
            Some(e) => {
                let eobj = e
                    .as_object()
                    .ok_or_else(|| EnvelopeError::InvalidJson("error is not an object".into()))?;
                let code = eobj
                    .get("code")
                    .and_then(|c| c.as_str())
                    .and_then(status::code_from_string)
                    .unwrap_or(status::code::UNKNOWN);
                let message = eobj
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("")
                    .to_string();
                let details = eobj
                    .get("details")
                    .and_then(|d| d.as_array())
                    .cloned()
                    .unwrap_or_default();
                Some(EndError { code, message, details })
            }
        };
        Ok(EndStream { metadata, error })
    }
}

/// Headers frame payload (FLAG_HEADERS): `:path` plus
/// metadata, JSON object of string -> array of strings.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HeadersPayload {
    pub path: Option<String>,
    pub metadata: Vec<(String, String)>,
}

impl HeadersPayload {
    pub fn to_json_bytes(&self) -> Result<Vec<u8>, EnvelopeError> {
        let mut obj = Map::new();
        if let Some(p) = &self.path {
            obj.insert(":path".into(), json!(p));
        }
        let mut md: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (k, v) in &self.metadata {
            md.entry(k.clone()).or_default().push(v.clone());
        }
        for (k, v) in md {
            obj.insert(k, json!(v));
        }
        serde_json::to_vec(&Value::Object(obj)).map_err(|e| EnvelopeError::InvalidJson(e.to_string()))
    }
    pub fn from_json_bytes(bytes: &[u8]) -> Result<Self, EnvelopeError> {
        let v: Value = serde_json::from_slice(bytes)
            .map_err(|e| EnvelopeError::InvalidJson(e.to_string()))?;
        let obj = v
            .as_object()
            .ok_or_else(|| EnvelopeError::InvalidJson("headers is not an object".into()))?;
        let mut out = HeadersPayload::default();
        for (k, val) in obj {
            if k == ":path" {
                out.path = val.as_str().map(|s| s.to_string());
            } else if let Some(arr) = val.as_array() {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        out.metadata.push((k.clone(), s.to_string()));
                    }
                }
            } else if let Some(s) = val.as_str() {
                out.metadata.push((k.clone(), s.to_string()));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_round_trip_and_flags() {
        let e = Envelope::data(b"hello".to_vec());
        let bytes = e.encode();
        assert_eq!(bytes[0], 0);
        assert_eq!(&bytes[1..5], &5u32.to_be_bytes());
        let mut dec = EnvelopeDecoder::new();
        let out = dec.push(&bytes).unwrap();
        assert_eq!(out, vec![e]);
    }

    #[test]
    fn decoder_handles_split_and_batched() {
        let a = Envelope::data(b"one".to_vec()).encode();
        let b = Envelope::compressed(b"two".to_vec()).encode();
        let mut wire = a.clone();
        wire.extend_from_slice(&b);
        let mut dec = EnvelopeDecoder::new();
        // Feed byte by byte: nothing until each completes.
        let mut got = Vec::new();
        for i in 0..wire.len() {
            got.extend(dec.push(&wire[i..i + 1]).unwrap());
        }
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].payload, b"one");
        assert!(got[1].is_compressed());
    }

    #[test]
    fn decoder_rejects_oversize() {
        let mut dec = EnvelopeDecoder::new().with_max_payload(4);
        let bytes = Envelope::data(b"12345".to_vec()).encode();
        assert!(matches!(dec.push(&bytes), Err(EnvelopeError::TooLarge(5))));
    }

    #[test]
    fn end_stream_json_round_trip() {
        let es = EndStream::error(
            status::code::NOT_FOUND,
            "no such thing",
            vec![("x-trace".into(), "abc".into())],
        );
        let bytes = es.to_json_bytes().unwrap();
        let text = String::from_utf8(bytes.clone()).unwrap();
        assert!(text.contains("\"not_found\""), "{text}");
        let back = EndStream::from_json_bytes(&bytes).unwrap();
        assert_eq!(back, es);
    }

    #[test]
    fn end_stream_parses_reference_shape() {
        // Shape emitted by @connectrpc/connect endStreamToJson.
        let bytes = br#"{"metadata":{"content-type":["application/connect+proto"]},"error":{"code":"invalid_argument","message":"bad input"}}"#;
        let es = EndStream::from_json_bytes(bytes).unwrap();
        assert_eq!(es.error.unwrap().code, status::code::INVALID_ARGUMENT);
        assert_eq!(es.metadata.len(), 1);
        let ok = EndStream::from_json_bytes(b"{}").unwrap();
        assert_eq!(ok, EndStream::default());
        assert!(EndStream::from_json_bytes(b"not json").is_err());
    }

    #[test]
    fn error_details_survive_round_trip() {
        let mut es = EndStream::error(
            status::code::INVALID_ARGUMENT,
            "bad input",
            vec![],
        );
        es.error.as_mut().unwrap().details = vec![
            serde_json::json!({"type": "google.rpc.BadRequest", "value": "CgkxMg=="}),
            serde_json::json!({"type": "example.v1.Detail", "value": "AAE="}),
        ];
        let bytes = es.to_json_bytes().unwrap();
        let text = String::from_utf8(bytes.clone()).unwrap();
        assert!(text.contains("google.rpc.BadRequest"), "{text}");
        let back = EndStream::from_json_bytes(&bytes).unwrap();
        assert_eq!(back, es);
        // And parse the reference shape with details.
        let reference = br#"{"error":{"code":"invalid_argument","message":"x","details":[{"type":"t.v1.D","value":"AA=="}]}}"#;
        let parsed = EndStream::from_json_bytes(reference).unwrap();
        assert_eq!(parsed.error.unwrap().details.len(), 1);
    }

    #[test]
    fn headers_payload_round_trip() {
        let h = HeadersPayload {
            path: Some("/eliza.v1.ElizaService/Say".into()),
            metadata: vec![("authorization".into(), "Bearer x".into())],
        };
        let back = HeadersPayload::from_json_bytes(&h.to_json_bytes().unwrap()).unwrap();
        assert_eq!(back, h);
    }
}
