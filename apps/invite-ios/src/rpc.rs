// The generated allowlist fixes the method shape. Payloads are standard
// protobuf wire bytes, one base64 record per line. A dot is an empty message.
use super::{methods::METHODS, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{stream, StreamExt};
use grpc_dc::{CallOptions, Channel};

pub fn menu() -> String {
    METHODS
        .iter()
        .map(|(path, _)| *path)
        .collect::<Vec<_>>()
        .join("\n")
}

pub struct Request<'a> {
    pub path: &'a str,
    kind: &'static str,
    payloads: Vec<Vec<u8>>,
}

pub fn parse<'a>(path: &'a str, input: &str) -> Result<Request<'a>> {
    let kind = METHODS
        .iter()
        .find(|m| m.0 == path)
        .ok_or("Unknown method")?
        .1;
    if input.len() > 1024 * 1024 {
        return Err("Input exceeds 1 MiB");
    }
    let mut payloads = Vec::new();
    for line in input.lines() {
        if payloads.len() >= 256 {
            return Err("Too many input messages");
        }
        let line = line.trim();
        if line.is_empty() {
            return Err("Use . for an empty message");
        }
        payloads.push(if line == "." {
            vec![]
        } else {
            STANDARD
                .decode(line)
                .map_err(|_| "Expected base64 protobuf bytes")?
        });
    }
    if matches!(kind, "unary" | "server-streaming") && payloads.len() != 1 {
        return Err("Expected one input message");
    }
    Ok(Request {
        path,
        kind,
        payloads,
    })
}

pub async fn call(channel: Channel, mut req: Request<'_>, token: &str) -> Result<String> {
    let mut options = CallOptions::default();
    if !token.is_empty() {
        options
            .metadata
            .insert("authorization".into(), format!("Bearer {token}"));
    }
    let mut text = String::new();
    let mut count = 0;
    let mut add = |reply: Vec<u8>| -> Result<()> {
        if count >= 256 || text.len() + reply.len().div_ceil(3) * 4 + 2 > 1024 * 1024 {
            return Err("Response limit exceeded");
        }
        count += 1;
        if reply.is_empty() {
            text.push('.');
        } else {
            STANDARD.encode_string(reply, &mut text);
        }
        text.push('\n');
        Ok(())
    };
    let path = req.path;
    let fail = |_: grpc_dc::Status| "RPC failed";
    match req.kind {
        "unary" => add(channel
            .unary_with_options(path, req.payloads.remove(0), options)
            .await
            .map_err(fail)?)?,
        "client-streaming" => add(channel
            .client_stream_with_options(path, stream::iter(req.payloads), options)
            .await
            .map_err(fail)?)?,
        "server-streaming" | "bidi" => {
            let mut replies = if req.kind == "bidi" {
                channel
                    .bidi_with_options(path, stream::iter(req.payloads), options)
                    .await
            } else {
                channel
                    .server_stream_with_options(path, req.payloads.remove(0), options)
                    .await
            }
            .map_err(fail)?;
            while let Some(item) = replies.next().await {
                add(item.map_err(fail)?)?;
            }
        }
        _ => return Err("Unknown method kind"),
    }
    Ok(if text.is_empty() {
        "No replies".into()
    } else {
        text
    })
}
