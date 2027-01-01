//! Shared HEADERS, TRAILERS and RST payloads. The wire format is always
//! UTF-8 JSON. The SDK may keep its own map type and borrow it on send.
use crate::wire_gen::MAX_PAYLOAD;
use serde::{de::Error, Deserialize, Serialize};
use serde_json::{Result, Value};
use std::collections::BTreeMap;

pub type Metadata = BTreeMap<String, String>;

fn empty<M: Default + PartialEq>(map: &M) -> bool {
    map == &M::default()
}

/// An absent path identifies a response. Preserve a present empty path
/// on decode so the dispatcher can reject a malformed request.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Headers<M: Default + PartialEq = Metadata> {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "empty")]
    pub metadata: M,
}

#[derive(Deserialize)]
pub struct Status<M = Metadata> {
    pub code: u8,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub metadata: M,
    #[serde(default)]
    pub details: Vec<Value>,
}

// Serde also accepts the sequence representation of a struct. Control
// frames require an object, including when every field is optional.
fn object<'a, T: Deserialize<'a>>(data: &'a [u8]) -> Result<T> {
    #[cfg(feature = "wasm-coverage")]
    crate::control_probe::json();
    if data.len() > MAX_PAYLOAD || data.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(serde_json::Error::custom("expected a bounded JSON object"));
    }
    serde_json::from_slice(data)
}

pub fn read_headers<'a, M>(data: &'a [u8]) -> Result<Headers<M>>
where
    M: Default + PartialEq + Deserialize<'a>,
{
    object(data)
}

pub fn read_status<'a, M>(data: &'a [u8]) -> Result<Status<M>>
where
    M: Default + Deserialize<'a>,
{
    let status: Status<M> = object(data)?;
    check_code(status.code)?;
    Ok(status)
}

fn check_code(code: u8) -> Result<()> {
    if code > 16 {
        return Err(serde_json::Error::custom("invalid gRPC status code"));
    }
    Ok(())
}

// An escaped string can be six times as large as its input. Serialize
// directly into a bounded destination instead of constructing a JSON tree.
struct Payload(Vec<u8>);

impl std::io::Write for Payload {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > MAX_PAYLOAD - self.0.len() {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn write(payload: &impl Serialize) -> Result<Vec<u8>> {
    #[cfg(feature = "wasm-coverage")]
    crate::control_probe::json();
    let mut bytes = Payload(Vec::new());
    serde_json::to_writer(&mut bytes, payload)?;
    Ok(bytes.0)
}

pub fn write_headers<M: Serialize + Default + PartialEq>(headers: &Headers<M>) -> Result<Vec<u8>> {
    write(headers)
}

pub fn write_status<M: Serialize>(
    code: u8,
    message: &str,
    metadata: Option<&M>,
    details: &[Value],
) -> Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Reply<'a, M> {
        code: u8,
        message: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        metadata: Option<&'a M>,
        #[serde(skip_serializing_if = "<[Value]>::is_empty")]
        details: &'a [Value],
    }
    check_code(code)?;
    write(&Reply {
        code,
        message,
        metadata,
        details,
    })
}

pub fn status_payload(code: u8, message: &str) -> Option<Vec<u8>> {
    write_status::<Metadata>(code, message, None, &[]).ok()
}

/// Scratch space for the C and Wasm bindings. Parsing a metadata pair
/// replaces at least six bytes of punctuation with two four-byte lengths.
/// Lengths also preserve embedded NULs in status text and metadata.
pub const MAX_SCRATCH: usize = 2 * MAX_PAYLOAD;

fn collect(tag: u8, text: String, metadata: Metadata) -> Vec<u8> {
    fn push(dst: &mut Vec<u8>, text: &str) {
        dst.extend_from_slice(&(text.len() as u32).to_le_bytes());
        dst.extend_from_slice(text.as_bytes());
    }
    let mut result = Vec::with_capacity(5 + text.len() + 8 * metadata.len());
    result.push(tag);
    push(&mut result, &text);
    for (key, value) in metadata {
        push(&mut result, &key);
        push(&mut result, &value);
    }
    result
}

fn next(bytes: &mut &[u8]) -> Option<String> {
    let (size, rest) = bytes.split_at_checked(4)?;
    let len = u32::from_le_bytes(size.try_into().ok()?) as usize;
    let (text, tail) = rest.split_at_checked(len)?;
    *bytes = tail;
    Some(std::str::from_utf8(text).ok()?.into())
}

/// Convert a control payload to host strings or back in a single call.
/// Positive kinds read wire JSON, negative kinds write it. TRAILERS and
/// RST have the same shape. Connect details stay in the full Rust API.
pub fn transcode(op: i32, bytes: &[u8]) -> Option<Vec<u8>> {
    use crate::wire_gen::frame_type as kind;
    const HEADER: i32 = kind::HEADERS as i32;
    const STATUS: i32 = kind::TRAILERS as i32;
    match op {
        HEADER => {
            let h = read_headers::<Metadata>(bytes).ok()?;
            Some(collect(
                u8::from(h.path.is_some()),
                h.path.unwrap_or_default(),
                h.metadata,
            ))
        }
        STATUS => {
            let s = read_status::<Metadata>(bytes).ok()?;
            Some(collect(s.code, s.message, s.metadata))
        }
        _ if (op == -HEADER || op == -STATUS) && bytes.len() <= MAX_SCRATCH => {
            let (&tag, mut fields) = bytes.split_first()?;
            let text = next(&mut fields)?;
            let mut metadata = Metadata::new();
            while !fields.is_empty() {
                if metadata
                    .insert(next(&mut fields)?, next(&mut fields)?)
                    .is_some()
                {
                    return None;
                }
            }
            if op == -HEADER {
                let path = match tag {
                    0 if text.is_empty() => None,
                    1 => Some(text),
                    _ => return None,
                };
                write_headers(&Headers { path, metadata }).ok()
            } else {
                let md = (!metadata.is_empty()).then_some(&metadata);
                write_status(tag, &text, md, &[]).ok()
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lossless_strings_on_both_abi_paths() {
        for (kind, json, tag) in [
            (1, "{}", 0),
            (1, r#"{"path":"","metadata":{"-bin":"AP8="}}"#, 1),
            (1, r#"{"path":"/p/你好","metadata":{"x":"a\u0000b"}}"#, 1),
            (
                3,
                r#"{"code":16,"message":"\n\"雪🙂\\","metadata":{"a":"","b":"é"}}"#,
                16,
            ),
            (3, r#"{"code":0,"message":""}"#, 0),
        ] {
            let raw = transcode(kind, json.as_bytes()).unwrap();
            assert_eq!(raw[0], tag);
            assert_eq!(transcode(-kind, &raw).unwrap(), json.as_bytes());
        }
        let no_text = transcode(3, br#"{"code":4}"#).unwrap();
        assert_eq!(no_text, [4, 0, 0, 0, 0]);
        let data = br#"{"code":7,"details":[{"type":"p.D","value":"AP8="}]}"#;
        let error = read_status::<Metadata>(data).unwrap();
        let out =
            write_status::<Metadata>(error.code, &error.message, None, &error.details).unwrap();
        assert_eq!(
            read_status::<Metadata>(&out).unwrap().details,
            error.details
        );
    }

    #[test]
    fn invalid_objects_tags_lengths_and_utf8() {
        for (kind, bad) in [
            (1, b"[]".as_slice()),
            (1, br#"{"metadata":{"key":true}}"#),
            (1, br#"{"path":1}"#),
            (1, b"{\"path\":\"\xff\"}"),
            (3, br#"{"code":1,"code":0}"#),
            (3, br#"{"code":17}"#),
            (3, br#"{"code":-1}"#),
            (3, br#"{"message":"missing"}"#),
            (3, br#"{"code":0,"message":{}}"#),
            (3, b"[0]"),
            (2, b"{}"),
            (-1, &[0, 1, 0, 0, 0, 97]),
            (-1, &[2, 0, 0, 0, 0]),
            (-3, &[17, 0, 0, 0, 0]),
            (-3, &[0, 0, 0, 0, 0, 1]),
            (-3, &[1, 255, 255, 255, 255]),
            (-3, &[0, 1, 0, 0, 0, 255]),
            (-3, &[0; 13 + 8]),
            (-3, &[0; 9]),
            (i32::MIN, &[]),
        ] {
            assert_eq!(transcode(kind, bad), None, "{kind} {bad:?}");
        }
        let mut too_big = b"{}".to_vec();
        too_big.resize(MAX_PAYLOAD + 1, b' ');
        assert_eq!(transcode(1, &too_big), None);
        assert!(write_status::<Metadata>(0, &"\0".repeat(MAX_PAYLOAD / 6), None, &[]).is_err());
    }
}
