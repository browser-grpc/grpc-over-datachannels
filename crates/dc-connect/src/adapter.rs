//! Translate whole, ordered messages between a generated grpc-dc endpoint
//! and a Connect mux. The endpoint owns call lifetimes and flow control.
//! Request/response direction is explicit because both peers can initiate.

use crate::envelope::{EndError, FLAG_END_STREAM, FLAG_HEADERS, FLAG_RESET};
use crate::status::{code, code_from_string};
use crate::wire_gen::frame_type as grpc;
use crate::{EndStream, Envelope, HeadersPayload, Mux};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub const MAX_PAYLOAD: usize = 16 * 1024 * 1024;
type Metadata = BTreeMap<String, String>;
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

#[derive(Deserialize)]
struct Headers {
    path: Option<String>,
    #[serde(default)]
    metadata: Metadata,
}

#[derive(Deserialize)]
struct Status {
    code: u8,
    #[serde(default)]
    message: String,
    #[serde(default)]
    metadata: Metadata,
    #[serde(default)]
    details: Vec<Value>,
}

/// Method shapes from the protoc plugin's .connect.json output.
pub struct Adapter {
    kinds: BTreeMap<String, &'static str>,
}

fn parse<T: serde::de::DeserializeOwned>(data: &[u8]) -> Result<T> {
    serde_json::from_slice(data).map_err(|e| e.to_string())
}

fn timeout_ms(value: &str) -> Result<u64> {
    let (digits, unit) = value
        .as_bytes()
        .split_last()
        .map(|(u, d)| (d, u))
        .ok_or("empty timeout")?;
    if digits.is_empty() || digits.len() > 8 || !digits.iter().all(u8::is_ascii_digit) {
        return Err("invalid grpc-timeout".into());
    }
    let v = digits.iter().fold(0_u64, |n, b| n * 10 + (b - b'0') as u64);
    match unit {
        b'H' => Ok(v * 3600000),
        b'M' => Ok(v * 60000),
        b'S' => Ok(v * 1000),
        b'm' => Ok(v),
        b'u' => Ok(v.div_ceil(1000)),
        b'n' => Ok(v.div_ceil(1000000)),
        _ => Err("invalid grpc-timeout unit".into()),
    }
}

fn grpc_timeout(value: &str) -> Result<String> {
    if value.len() > 10 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid connect-timeout-ms".into());
    }
    let ms = value
        .parse::<u64>()
        .map_err(|_| "invalid connect-timeout-ms")?;
    Ok(if ms > 99999999 {
        format!("{}S", ms.div_ceil(1000))
    } else {
        format!("{ms}m")
    })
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

fn grpc_frame(ty: u8, id: u32, payload: &[u8]) -> Result<Vec<u8>> {
    if payload.len() > MAX_PAYLOAD {
        return Err("oversized grpc-dc payload".into());
    }
    let mut frame = Vec::with_capacity(payload.len() + 9);
    frame.push(ty);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    Ok(frame)
}

fn payload(frame: &[u8]) -> Result<&[u8]> {
    let data = frame.get(9..).ok_or("truncated frame")?;
    if data.len() > MAX_PAYLOAD || frame[5..9] != (data.len() as u32).to_be_bytes() {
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
        Ok(Self { kinds })
    }

    fn kind(&self, path: &str) -> Result<&'static str> {
        self.kinds
            .get(path)
            .copied()
            .ok_or_else(|| format!("unbound method {path}"))
    }

    /// Outbound from a generated endpoint. Set request=true for a client.
    pub fn to_connect(&self, request: bool, frame: &[u8]) -> Result<Vec<u8>> {
        let bytes = payload(frame)?;
        let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
        let env = match frame[0] {
            grpc::HEADERS => {
                let Headers { path, mut metadata } = parse(bytes)?;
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
                        let ms = timeout_ms(&t)?;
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
            grpc::DATA => Envelope::data(bytes.to_vec()),
            grpc::HALF_CLOSE if request && bytes.is_empty() => {
                Envelope::end_stream(&EndStream::ok(vec![])).map_err(|e| e.to_string())?
            }
            grpc::TRAILERS if !request => {
                let status: Status = parse(bytes)?;
                if status.code > 16 {
                    return Err("invalid status".into());
                }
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
                let status: Status = parse(bytes)?;
                Envelope::reset(status.code, &status.message)
            }
            _ => return Err("unexpected grpc-dc frame".into()),
        };
        if env.payload.len() > MAX_PAYLOAD {
            return Err("oversized Connect payload".into());
        }
        Ok(Mux::frame(id, &env))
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
                let mut obj = json!({"metadata": md});
                if let Some(path) = h.path {
                    let expected = self.kind(&path)?;
                    if kind.as_deref().is_some_and(|k| k != expected) {
                        return Err("wrong RPC kind".into());
                    }
                    obj["path"] = Value::String(path);
                }
                grpc_frame(grpc::HEADERS, id, obj.to_string().as_bytes())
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
                let mut status =
                    json!({"code":0, "message":"", "metadata":metadata(end.metadata)?});
                if let Some(err) = end.error {
                    status["code"] = err.code.into();
                    status["message"] = err.message.into();
                    if !err.details.is_empty() {
                        status["details"] = err.details.into();
                    }
                }
                grpc_frame(grpc::TRAILERS, id, status.to_string().as_bytes())
            }
            FLAG_RESET => {
                let reset: Value = parse(bytes)?;
                let code = reset["code"]
                    .as_str()
                    .and_then(code_from_string)
                    .unwrap_or(code::CANCELED);
                let msg = reset["message"].as_str().unwrap_or("");
                grpc_frame(
                    grpc::RST,
                    id,
                    json!({"code":code,"message":msg}).to_string().as_bytes(),
                )
            }
            _ => Err("unsupported Connect envelope flag".into()),
        }
    }
}
