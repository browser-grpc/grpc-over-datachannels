//! Translate whole, ordered messages between a generated grpc-dc endpoint
//! and a Connect mux. The endpoint owns call lifetimes and flow control.
//! Request/response direction is explicit because both peers can initiate.

use crate::envelope::{EndError, FLAG_END_STREAM, FLAG_HEADERS, FLAG_RESET};
use crate::status::{code, code_from_string};
use crate::wire_gen::frame_type as grpc;
use crate::{EndStream, Envelope, HeadersPayload, Mux};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::control_json::{self, Headers, Metadata};
pub use crate::wire_gen::{FRAME_HEADER_BYTES, MAX_PAYLOAD};
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
struct Binding {
    version: u32,
    transport: String,
    methods: Vec<Method>,
}

#[derive(Deserialize)]
struct Method {
    path: String,
    kind: String,
}

/// Method shapes from the protoc plugin's .connect.json output.
pub struct Adapter {
    kinds: Option<BTreeMap<String, &'static str>>,
}

fn parse<T: serde::de::DeserializeOwned>(data: &[u8]) -> Result<T> {
    serde_json::from_slice(data).map_err(|e| e.to_string())
}

fn grpc_timeout(value: &str) -> Result<String> {
    if value.len() > 10 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid connect-timeout-ms".into());
    }
    let ms = value
        .parse::<u64>()
        .map_err(|_| "invalid connect-timeout-ms")?;
    Ok(crate::control::encode_timeout(
        std::time::Duration::from_millis(ms),
    ))
}

fn check_metadata(name: &str) -> Result<()> {
    if name.is_empty()
        || name.starts_with(':')
        || name.contains(['\n', '\r'])
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "connect-kind" | "connect-timeout-ms" | "grpc-timeout"
        )
    {
        return Err(format!("reserved metadata name {name:?}"));
    }
    Ok(())
}

// The portable grpc-dc metadata contract has one string per name.
// Reject ambiguous fields instead of silently selecting a credential.
fn metadata(pairs: Vec<(String, String)>) -> Result<Metadata> {
    let mut md = Metadata::new();
    for (key, value) in pairs {
        check_metadata(&key)?;
        if md.insert(key.to_ascii_lowercase(), value).is_some() {
            return Err("duplicate metadata requires the full mux API".into());
        }
    }
    Ok(md)
}

/// Wire prefix for one borrowed, uncompressed DATA payload. The prefix and
/// the advertised bytes must be delivered in a single transport message.
pub fn data_header(connect: bool, id: u32, len: usize) -> Option<[u8; FRAME_HEADER_BYTES]> {
    if len > MAX_PAYLOAD || id == 0 {
        return None;
    }
    Some(if connect {
        Mux::frame_header(id, 0, len as u32)
    } else {
        crate::wire_gen::frame_header(grpc::DATA, id, len as u32)
    })
}

/// Return the replacement header for uncompressed DATA without touching
/// its payload. For any other frame (including invalid input) use the full
/// adapter, which validates control frames and reports stream errors.
pub fn translate_data_header(
    to_connect: bool,
    header: &[u8],
    payload_len: usize,
) -> Option<[u8; FRAME_HEADER_BYTES]> {
    let header = header.get(..FRAME_HEADER_BYTES)?;
    if !valid_length(header, payload_len) {
        return None;
    }
    let id = match to_connect {
        true if header[0] == grpc::DATA => &header[1..5],
        false if header[4] == 0 => &header[..4],
        _ => return None,
    };
    data_header(
        to_connect,
        u32::from_be_bytes(id.try_into().ok()?),
        payload_len,
    )
}

pub(crate) fn valid_length(header: &[u8], len: usize) -> bool {
    len <= MAX_PAYLOAD && header.get(5..FRAME_HEADER_BYTES) == Some(&(len as u32).to_be_bytes()[..])
}

pub(crate) fn grpc_frame(ty: u8, id: u32, payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_PAYLOAD {
        return Err("oversized grpc-dc payload".into());
    }
    let mut frame = Vec::with_capacity(payload.len() + FRAME_HEADER_BYTES);
    let header = crate::frame::encode(ty.into(), id.into(), payload.len() as u64)
        .map_err(|_| "invalid grpc-dc header")?;
    frame.extend_from_slice(&header);
    frame.extend_from_slice(payload);
    Ok(frame)
}

pub(crate) fn grpc_parts(frame: &[u8]) -> Result<(u8, u32, &[u8])> {
    let body = frame.get(FRAME_HEADER_BYTES..).ok_or("truncated frame")?;
    if body.len() > MAX_PAYLOAD {
        return Err("invalid payload length".into());
    }
    let h = crate::frame::split(frame, frame.len() as u64).map_err(|_| "invalid payload length")?;
    Ok((h.kind, h.id, body))
}

pub(crate) fn payload(frame: &[u8]) -> Result<&[u8]> {
    let data = frame.get(FRAME_HEADER_BYTES..).ok_or("truncated frame")?;
    if !valid_length(frame, data.len()) {
        return Err("invalid payload length".into());
    }
    Ok(data)
}

impl Adapter {
    pub fn new(binding: &[u8]) -> Result<Self> {
        let spec: Binding = parse(binding)?;
        if spec.version != 1 || !matches!(spec.transport.as_str(), "connect" | "all") {
            return Err("unsupported Connect binding".into());
        }
        let mut kinds = BTreeMap::new();
        for method in spec.methods {
            let kind = match method.kind.as_str() {
                "unary" => "unary",
                "client-streaming" | "server-streaming" | "bidi" => "streaming",
                _ => return Err("invalid RPC kind".into()),
            };
            if kinds.insert(method.path, kind).is_some() {
                return Err("duplicate method".into());
            }
        }
        Ok(Self { kinds: Some(kinds) })
    }

    /// For inbound dispatch when an endpoint already owns the service table.
    /// The endpoint must reject unknown paths and dispatch by its local schema.
    /// This mode cannot originate calls. Bound clients still validate kinds.
    pub fn for_server() -> Self {
        Self { kinds: None }
    }

    fn kind(&self, path: &str) -> Result<&'static str> {
        self.kinds
            .as_ref()
            .ok_or("a client must provide a binding")?
            .get(path)
            .copied()
            .ok_or_else(|| format!("unbound method {path}"))
    }

    /// Outbound from a generated endpoint. Set request=true for a client.
    pub fn to_connect(&self, request: bool, frame: &[u8]) -> Result<Vec<u8>> {
        let (kind, id, bytes) = grpc_parts(frame)?;
        let env = match kind {
            grpc::HEADERS => {
                let Headers { path, mut metadata } =
                    control_json::read_headers::<Metadata>(bytes).map_err(|e| e.to_string())?;
                if path.is_some() != request {
                    return Err("wrong headers direction".into());
                }
                let timeout = metadata.remove("grpc-timeout");
                for name in metadata.keys() {
                    check_metadata(name)?;
                }
                if let Some(ref path) = path {
                    metadata.insert("connect-kind".into(), self.kind(path)?.into());
                    if let Some(t) = timeout {
                        let ms = crate::control::timeout_ms(&t).ok_or("invalid grpc-timeout")?;
                        if ms > 9999999999 {
                            return Err("timeout exceeds Connect range".into());
                        }
                        metadata.insert("connect-timeout-ms".into(), ms.to_string());
                    }
                }
                Envelope::headers(&HeadersPayload {
                    path,
                    metadata: metadata.into_iter().collect(),
                })
                .map_err(|e| e.to_string())?
            }
            grpc::DATA => return Ok(Mux::frame_bytes(id, 0, bytes)),
            grpc::HALF_CLOSE if request && bytes.is_empty() => {
                Envelope::end_stream(&EndStream::ok(vec![])).map_err(|e| e.to_string())?
            }
            grpc::TRAILERS if !request => {
                let status =
                    control_json::read_status::<Metadata>(bytes).map_err(|e| e.to_string())?;
                for name in status.metadata.keys() {
                    check_metadata(name)?;
                }
                let end = EndStream {
                    metadata: status.metadata.into_iter().collect(),
                    error: (status.code != code::OK).then_some(EndError {
                        code: status.code,
                        message: status.message,
                        details: status.details,
                    }),
                };
                Envelope::end_stream(&end).map_err(|e| e.to_string())?
            }
            grpc::RST => {
                let status =
                    control_json::read_status::<Metadata>(bytes).map_err(|e| e.to_string())?;
                Envelope::reset(status.code, &status.message)
            }
            _ => return Err("unexpected grpc-dc frame".into()),
        };
        if env.payload.len() > MAX_PAYLOAD {
            return Err("oversized Connect payload".into());
        }
        Ok(Mux::frame(id, &env))
    }

    /// Existing mux clients expect DATA first unless the handler sent
    /// initial metadata. Suppress only the empty response headers.
    pub fn server_reply(&self, frame: &[u8]) -> Result<Vec<u8>> {
        let bytes = self.to_connect(false, frame)?;
        if bytes[4] == FLAG_HEADERS && &bytes[FRAME_HEADER_BYTES..] == b"{}" {
            return Ok(Vec::new());
        }
        Ok(bytes)
    }

    /// Inbound to a generated endpoint. Set request=true for a server.
    pub fn to_grpc(&self, request: bool, frame: &[u8]) -> Result<Vec<u8>> {
        let bytes = payload(frame)?;
        let id = u32::from_be_bytes(frame[..4].try_into().unwrap());
        match frame[4] {
            FLAG_HEADERS => {
                let h = HeadersPayload::from_json_bytes(bytes).map_err(|e| e.to_string())?;
                if h.path.is_some() != request {
                    return Err("wrong headers direction".into());
                }
                let mut fields = Vec::new();
                let mut kind = None;
                let mut timeout = None;
                for (key, value) in h.metadata {
                    match key.as_str() {
                        "connect-kind" if request && kind.is_none() => kind = Some(value),
                        "connect-timeout-ms" if request && timeout.is_none() => {
                            timeout = Some(grpc_timeout(&value)?)
                        }
                        _ => fields.push((key, value)),
                    }
                }
                let mut md = metadata(fields)?;
                if let Some(t) = timeout {
                    md.insert("grpc-timeout".into(), t);
                }
                if let Some(ref path) = h.path {
                    if self.kinds.is_some() {
                        let expected = self.kind(path)?;
                        if kind.as_deref().is_some_and(|k| k != expected) {
                            return Err("wrong RPC kind".into());
                        }
                    }
                }
                let body = control_json::write_headers(&Headers {
                    path: h.path,
                    metadata: md,
                })
                .map_err(|e| e.to_string())?;
                grpc_frame(grpc::HEADERS, id, &body)
            }
            0 => grpc_frame(grpc::DATA, id, bytes),
            FLAG_END_STREAM => {
                let end = EndStream::from_json_bytes(bytes).map_err(|e| e.to_string())?;
                if request {
                    if end.error.is_some() || !end.metadata.is_empty() {
                        return Err("invalid half-close".into());
                    }
                    return grpc_frame(grpc::HALF_CLOSE, id, &[]);
                }
                let md = metadata(end.metadata)?;
                let (code, message, details) = match &end.error {
                    Some(e) => (e.code, e.message.as_str(), e.details.as_slice()),
                    None => (code::OK, "", &[][..]),
                };
                let body = control_json::write_status(code, message, Some(&md), details)
                    .map_err(|e| e.to_string())?;
                grpc_frame(grpc::TRAILERS, id, &body)
            }
            FLAG_RESET => {
                let reset: Value = parse(bytes)?;
                let code = reset["code"]
                    .as_str()
                    .and_then(code_from_string)
                    .unwrap_or(code::CANCELED);
                let msg = reset["message"].as_str().unwrap_or("");
                let body = control_json::status_payload(code, msg).ok_or("invalid reset")?;
                grpc_frame(grpc::RST, id, &body)
            }
            _ => Err("unsupported Connect envelope flag".into()),
        }
    }
}
