//! One-shot HTTP/1 signaling used by the Direct sidecar and grpc-dc.
//! The caller owns sessions and SDP. This module owns the framing limits.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

pub const SIGNAL_PATH: &str = "/grpc-dc/signal";
const MAX_SIGNAL_BYTES: usize = 1 << 20;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Offer,
    Candidate,
    Restart,
}

type Problem = (u16, &'static str);
const INCOMPLETE: Problem = (400, "incomplete signaling request");
const INVALID_LENGTH: Problem = (400, "invalid content length");

fn read_post<R: Read>(source: R, path: &str) -> Result<(Action, String), Problem> {
    let mut reader = BufReader::new(source);
    let mut head = String::new();
    let mut headers = reader.by_ref().take(MAX_SIGNAL_BYTES as u64);
    loop {
        let n = headers.read_line(&mut head).map_err(|_| INCOMPLETE)?;
        if n == 0 {
            return Err(INCOMPLETE);
        }
        if head.ends_with("\r\n\r\n") {
            break;
        }
        if headers.limit() == 0 {
            return Err((400, "headers too large"));
        }
    }
    let mut lines = head.lines();
    let mut request = lines.next().ok_or(INCOMPLETE)?.split_whitespace();
    let method = request.next().ok_or(INCOMPLETE)?;
    let suffix = request.next().ok_or(INCOMPLETE)?.strip_prefix(path);
    let action = match suffix {
        Some("") => Action::Offer,
        Some("/candidate") => Action::Candidate,
        Some("/restart") => Action::Restart,
        _ => return Err((404, "not found")),
    };
    if method != "POST" {
        return Err((405, "method not allowed"));
    }
    let mut length = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (k, v) = line.split_once(':').ok_or(INCOMPLETE)?;
        if k.trim().eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return Err(INVALID_LENGTH);
            }
            length = Some(v.trim().parse::<usize>().map_err(|_| INVALID_LENGTH)?);
        }
    }
    let size = length.ok_or(INVALID_LENGTH)?;
    if size > MAX_SIGNAL_BYTES {
        return Err((400, "signaling body too large"));
    }
    let mut buf = vec![0; size];
    reader.read_exact(&mut buf).map_err(|_| INCOMPLETE)?;
    Ok((
        action,
        String::from_utf8(buf).map_err(|_| (400, "expected UTF-8"))?,
    ))
}

/// Reads one content-length-delimited JSON body or writes a terminal error.
pub fn read_request(stream: &mut TcpStream, path: &str) -> Option<(Action, String)> {
    let timeout = Some(Duration::from_secs(30));
    stream.set_read_timeout(timeout).ok()?;
    stream.set_write_timeout(timeout).ok()?;
    match read_post(&mut *stream, path) {
        Ok(v) => Some(v),
        Err((code, message)) => {
            let _ = write_response(stream, code, &error_body(message));
            None
        }
    }
}

pub fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Extract one string field from a flat JSON object. Returns
/// None on any malformed input (fail closed).
pub fn json_string_field(body: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\"");
    let after_key = &body[body.find(&needle)? + needle.len()..];
    let after_colon = after_key.trim_start().strip_prefix(':')?.trim_start();
    let mut chars = after_colon.chars();
    if chars.next()? != '"' {
        return None;
    }
    let mut out = String::new();
    let mut rest = chars.as_str();
    loop {
        let mut it = rest.chars();
        match it.next()? {
            '"' => return Some(out),
            '\\' => {
                let esc = it.next()?;
                rest = it.as_str();
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000C}'),
                    'u' => {
                        let hex = rest.get(..4)?;
                        out.push(char::from_u32(u32::from_str_radix(hex, 16).ok()?)?);
                        rest = &rest[4..];
                        continue;
                    }
                    _ => return None,
                }
            }
            c => {
                out.push(c);
                rest = it.as_str();
            }
        }
    }
}

pub fn write_response(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())
}

pub fn error_body(message: &str) -> String {
    format!("{{\"error\":\"{}\"}}", json_escape(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_exactly_one_body_with_custom_path() {
        for (suffix, action) in [
            ("", Action::Offer),
            ("/candidate", Action::Candidate),
            ("/restart", Action::Restart),
        ] {
            let text =
                format!("POST /custom{suffix} HTTP/1.1\r\nContent-Length: 2\r\n\r\n{{}}extra");
            assert_eq!(
                read_post(text.as_bytes(), "/custom"),
                Ok((action, "{}".into()))
            );
        }
        assert_eq!(
            read_post(&b"GET /x HTTP/1.0\r\n\r\n"[..], "/x")
                .unwrap_err()
                .0,
            405
        );
        for len in [4, MAX_SIGNAL_BYTES + 1] {
            let text = format!("POST /x HTTP/1.1\r\ncontent-length: {len}\r\n\r\n{{}}");
            assert_eq!(read_post(text.as_bytes(), "/x").unwrap_err().0, 400);
        }
        let sdp = "a=quoted\\\"\r\n";
        let msg = format!("{{\"sdp\":\"{}\"}}", json_escape(sdp));
        assert_eq!(json_string_field(&msg, "sdp").as_deref(), Some(sdp));
    }
}
