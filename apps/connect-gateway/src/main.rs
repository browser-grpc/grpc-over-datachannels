//! connect-gateway: terminates Connect over a data
//! channel (dc-connect mux framing) and forwards each
//! stream to an untouched Connect HTTP backend.
//!
//! ```text
//! browser/peer -- mux frames over DataChannel/TCP --> gateway
//! gateway      -- Connect protocol over HTTP -------> connect-go/es backend
//! ```
//!
//! The backend never learns WebRTC exists. This binary is
//! the gateway hosting from docs/connect-spike.md (step 2
//! of the Connect coverage program). Modes:
//!
//!   connect_gateway --tcp 127.0.0.1:50211 --backend http://127.0.0.1:18099
//!
//! TCP mode frames each mux frame with a u32 big-endian
//! length prefix (byte streams lose message boundaries);
//! on a real DataChannel each message is one mux frame
//! and the gateway core (`handle_message`) is unchanged.
//!
//! Backend forwarding: one cleartext HTTP/2 request per mux stream.
//! Unary bodies are unframed. Streaming Connect
//! envelopes pass through byte-for-byte (only the mux
//! stream-ID prefix is added/removed). Backend errors
//! (non-200, unary error JSON) are mapped to end-stream
//! errors via dc_connect::status. Plaintext HTTP only;
//! TLS termination is future work (documented gap).

use dc_connect::status::{code, code_from_http_status};
use dc_connect::{EndStream, Envelope, EnvelopeDecoder, Mux, MuxEvent};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

struct Conn {
    tx: Mutex<tokio::net::tcp::OwnedWriteHalf>,
}

impl Conn {
    async fn send_frame(&self, bytes: &[u8]) {
        let mut tx = self.tx.lock().await;
        let _ = tx.write_u32(bytes.len() as u32).await;
        let _ = tx.write_all(bytes).await;
        let _ = tx.flush().await;
    }
}

const MAX_MESSAGE: usize = 16 * 1024 * 1024;

struct StreamTask {
    // Retain the abort handle until the *response* finishes.
    backend_tx: Option<tokio::sync::mpsc::Sender<Vec<u8>>>,
    abort: tokio::task::AbortHandle,
}

struct Gateway {
    backend: String, // host:port
    conn: Arc<Conn>,
    mux: Mutex<Mux>,
    streams: Mutex<HashMap<u32, StreamTask>>,
}

async fn write_chunk<W: AsyncWriteExt + Unpin>(w: &mut W, data: &[u8]) -> std::io::Result<()> {
    if data.is_empty() {
        return Ok(());
    }
    w.write_all(format!("{:x}\r\n", data.len()).as_bytes()).await?;
    w.write_all(data).await?;
    w.write_all(b"\r\n").await?;
    w.flush().await
}

async fn read_line<R: AsyncReadExt + Unpin>(rx: &mut R, buf: &mut Vec<u8>) -> std::io::Result<String> {
    let mut line = Vec::new();
    loop {
        if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
            line.extend_from_slice(&buf[..pos]);
            buf.drain(..pos + 2);
            return Ok(String::from_utf8_lossy(&line).into_owned());
        }
        let mut chunk = [0u8; 4096];
        let n = rx.read(&mut chunk).await?;
        if n == 0 {
            return Ok(String::from_utf8_lossy(&line).into_owned());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn read_n<R: AsyncReadExt + Unpin>(rx: &mut R, buf: &mut Vec<u8>, n: usize) -> std::io::Result<Vec<u8>> {
    while buf.len() < n {
        let mut chunk = [0u8; 8192];
        let got = rx.read(&mut chunk).await?;
        if got == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..got]);
    }
    let take = n.min(buf.len());
    Ok(buf.drain(..take).collect())
}

/// Forward one response envelope to the client mux.
async fn forward_envelope(gw: &Arc<Gateway>, stream: u32, env: &Envelope) -> bool {
    let mut mux = gw.mux.lock().await;
    if env.is_end_stream() {
        let end = EndStream::from_json_bytes(&env.payload)
            .unwrap_or_else(|_| EndStream::error(code::UNKNOWN, "bad end-stream", vec![]));
        if let Ok(frame) = mux.end_frame(stream, &end) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
        true
    } else {
        let frame = Mux::frame(stream, env);
        drop(mux);
        gw.conn.send_frame(&frame).await;
        false
    }
}

async fn fail_stream(gw: &Arc<Gateway>, stream: u32, code_v: u8, msg: String) {
    let mut mux = gw.mux.lock().await;
    if mux.is_live(stream) {
        if let Ok(frame) = mux.end_frame(stream, &EndStream::error(code_v, msg, vec![])) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
}

/// Unary exchange over HTTP/1.1: Connect unary is an
/// unframed protobuf body (application/proto), not
/// envelopes. Collect request messages until half-close
/// (exactly one is expected), POST, wrap the raw response
/// body as one mux data frame + end-stream.
async fn run_unary_h1(
    gw: Arc<Gateway>,
    stream: u32,
    path: String,
    metadata: Vec<(String, String)>,
    mut env_rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
) {
    let mut decoder = EnvelopeDecoder::new().with_max_payload(MAX_MESSAGE as u32);
    let mut request_body: Vec<u8> = Vec::new();
    let mut messages = 0usize;
    while let Some(env_bytes) = env_rx.recv().await {
        match decoder.push(&env_bytes) {
            Ok(envs) => {
                for env in envs {
                    messages += 1;
                    if messages > 1 {
                        return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "multiple unary requests".into()).await;
                    }
                    request_body = env.payload;
                }
            }
            Err(_) => return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "bad request envelope".into()).await,
        }
    }
    if messages != 1 {
        return fail_stream(&gw, stream, code::INVALID_ARGUMENT, format!("unary call carried {messages} messages")).await;
    }
    let mut backend = match TcpStream::connect(&gw.backend).await {
        Ok(s) => s,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend connect: {e}")).await,
    };
    let (mut brx, mut btx) = backend.into_split();
    let mut head = format!(
        "POST {path} HTTP/1.1\r\nhost: {}\r\ncontent-type: {}\r\nconnect-protocol-version: 1\r\ncontent-length: {}\r\nconnection: close\r\n",
        gw.backend,
        request_content_type(&metadata, false),
        request_body.len()
    );
    for (k, v) in &metadata {
        let lk = k.to_ascii_lowercase();
        if is_forwardable(&lk) {
            head.push_str(&format!("{lk}: {v}\r\n"));
        }
    }
    head.push_str("\r\n");
    if btx.write_all(head.as_bytes()).await.is_err() || btx.write_all(&request_body).await.is_err() {
        return fail_stream(&gw, stream, code::UNAVAILABLE, "backend write failed".into()).await;
    }
    let mut buf: Vec<u8> = Vec::new();
    let status_line = match read_line(&mut brx, &mut buf).await {
        Ok(l) => l,
        Err(_) => return fail_stream(&gw, stream, code::UNAVAILABLE, "backend response read failed".into()).await,
    };
    let http_status: u16 = status_line.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut chunked = false;
    let mut content_length: Option<usize> = None;
    let mut response_metadata: Vec<(String, String)> = Vec::new();
    loop {
        match read_line(&mut brx, &mut buf).await {
            Ok(l) if l.is_empty() => break,
            Ok(l) => {
                let lower = l.to_ascii_lowercase();
                if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
                    chunked = true;
                }
                if let Some(v) = lower.strip_prefix("content-length:") {
                    content_length = v.trim().parse().ok();
                }
                if let Some((k, v)) = l.split_once(':') {
                    let lk = k.trim().to_ascii_lowercase();
                    if is_forwardable(&lk) {
                        response_metadata.push((lk, v.trim().to_string()));
                    }
                }
            }
            Err(_) => break,
        }
    }
    // Connect unary encodes trailers as `trailer-*`
    // headers on HTTP/1.1; those belong in the mux
    // end-stream metadata, not the response headers.
    let (trailer_metadata, header_metadata): (Vec<(String, String)>, Vec<(String, String)>) =
        response_metadata
            .iter()
            .cloned()
            .partition(|(k, _)| k.starts_with("trailer-"));
    let trailer_metadata: Vec<(String, String)> = trailer_metadata
        .iter()
        .map(|(k, v)| (k.trim_start_matches("trailer-").to_string(), v.clone()))
        .collect();
    if http_status == 200 {
        let mut mux = gw.mux.lock().await;
        if let Ok(frame) = mux.response_headers_frame(stream, &header_metadata) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
    // Read the body to EOF (connection: close).
    let mut raw = buf.clone();
    buf.clear();
    loop {
        let mut chunk = [0u8; 8192];
        match brx.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
        }
    }
    let body: Vec<u8> = if chunked {
        decode_chunked(&raw)
    } else if let Some(n) = content_length {
        raw.iter().take(n).cloned().collect()
    } else {
        raw
    };
    if http_status != 200 {
        let text = String::from_utf8_lossy(&body);
        if let Some((c, m)) = extract_connect_error(&text) {
            return fail_stream(&gw, stream, c, m).await;
        }
        let msg = format!("backend HTTP {http_status}");
        return fail_stream(&gw, stream, code_from_http_status(http_status), msg).await;
    }
    {
        let mut mux = gw.mux.lock().await;
        let frame = mux.data_frame(stream, body, false);
        drop(mux);
        gw.conn.send_frame(&frame).await;
    }
    {
        let mut mux = gw.mux.lock().await;
        if let Ok(frame) = mux.end_frame(stream, &EndStream::ok(trailer_metadata)) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
}

async fn fail_free_end(gw: &Arc<Gateway>, stream: u32) {
    let mut mux = gw.mux.lock().await;
    if let Ok(frame) = mux.end_frame(stream, &EndStream::ok(vec![])) {
        drop(mux);
        gw.conn.send_frame(&frame).await;
    }
}

fn decode_chunked(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < raw.len() {
        let mut end = pos;
        while end + 1 < raw.len() && !(raw[end] == b'\r' && raw[end + 1] == b'\n') {
            end += 1;
        }
        let line = String::from_utf8_lossy(&raw[pos..end]).into_owned();
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        if size == 0 {
            break;
        }
        let start = (end + 2).min(raw.len());
        let take = size.min(raw.len().saturating_sub(start));
        out.extend_from_slice(&raw[start..start + take]);
        pos = start + take + 2;
    }
    out
}

/// Headers the gateway must not forward (hop-by-hop or
/// Connect-protocol-owned). Everything else the client
/// sent reaches the backend, and vice versa.

/// The Connect content-type for a call: the client's
/// signaled codec (mux headers metadata "content-type")
/// when it is a Connect codec this gateway speaks,
/// normalized per call shape (unary JSON is
/// application/json, streaming JSON is
/// application/connect+json); otherwise protobuf.
/// Inflate a gzip payload (backend-compressed envelope).
fn gunzip(data: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let decoder = flate2::read::GzDecoder::new(data);
    let mut out = Vec::new();
    decoder.take(MAX_MESSAGE as u64 + 1).read_to_end(&mut out)?;
    if out.len() > MAX_MESSAGE {
        return Err(std::io::Error::other("compressed response too large"));
    }
    Ok(out)
}

fn request_content_type(metadata: &[(String, String)], streaming: bool) -> &'static str {
    let signaled = metadata
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.to_ascii_lowercase());
    match (signaled.as_deref(), streaming) {
        (Some("application/json"), false) => "application/json",
        (Some("application/connect+json"), false) => "application/json",
        (Some("application/connect+json"), true) => "application/connect+json",
        (Some("application/json"), true) => "application/connect+json",
        (Some("application/proto"), false) => "application/proto",
        (Some("application/connect+proto"), true) => "application/connect+proto",
        _ if streaming => "application/connect+proto",
        _ => "application/proto",
    }
}

fn is_forwardable(lower_key: &str) -> bool {
    !matches!(
        lower_key,
        "host"
            | "content-type"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "connect-protocol-version"
            | "te"
    ) && !lower_key.starts_with(':')
}

fn md_pairs(headers: &http::HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(k, v)| {
            let lk = k.as_str().to_ascii_lowercase();
            if is_forwardable(&lk) {
                v.to_str().ok().map(|s| (lk, s.to_string()))
            } else {
                None
            }
        })
        .collect()
}

fn extract_connect_error(body: &str) -> Option<(u8, String)> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let code_s = v.get("code")?.as_str()?;
    let code_v = dc_connect::status::code_from_string(code_s)?;
    let msg = v.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string();
    Some((code_v, msg))
}

/// Streaming exchange over HTTP/2 (h2c, prior knowledge):
/// Connect client/bidi streaming requires full-duplex
/// HTTP/2; HTTP/1.1 cannot answer mid-request. Envelopes
/// pass through as DATA payloads byte-for-byte.
async fn run_stream_h2(
    gw: Arc<Gateway>,
    stream: u32,
    path: String,
    metadata: Vec<(String, String)>,
    mut env_rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
) {
    let tcp = match TcpStream::connect(&gw.backend).await {
        Ok(s) => s,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend connect: {e}")).await,
    };
    // Backends may flush one short DATA frame per RPC message. Allow
    // up to 1024 such frames while the socket writer drains a burst.
    // The overhead budget is replenished as we consume response data.
    let handshake = h2::client::Builder::new().data_frame_budget(256 * 1024)
        .handshake::<_, bytes::Bytes>(tcp);
    let (mut sender, conn_task) = match handshake.await {
        Ok(pair) => pair,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 handshake: {e}")).await,
    };
    tokio::spawn(async move {
        let _ = conn_task.await;
    });
    let mut builder = http::Request::builder()
        .method(http::Method::POST)
        .uri(format!("http://{}{}", gw.backend, path))
        .header("content-type", request_content_type(&metadata, true))
        .header("connect-protocol-version", "1")
        .header("te", "trailers");
    for (k, v) in &metadata {
        let lk = k.to_ascii_lowercase();
        if is_forwardable(&lk) {
            builder = builder.header(lk, v);
        }
    }
    let request = match builder.body(()) {
        Ok(request) => request,
        Err(_) => return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "invalid HTTP request metadata".into()).await,
    };
    let (response_fut, mut send_stream) = match sender.send_request(request, false) {
        Ok(pair) => pair,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 request: {e}")).await,
    };
    // Dropping the parent task on RESET must stop this pump as well.
    let mut req_task = tokio::task::JoinSet::new();
    req_task.spawn(async move {
        while let Some(mut batch) = env_rx.recv().await {
            // Coalesce queued envelopes into DATA frames. Hundreds of tiny
            // frames in a burst can trigger the backend's excessive-load
            // protection. Never wait for another RPC message to flush one.
            while batch.len() < 16 * 1024 {
                let Ok(next) = env_rx.try_recv() else { break };
                batch.extend_from_slice(&next);
            }
            // Reserve before writing so a slow peer bounds our send queue.
            let mut bytes = bytes::Bytes::from(batch);
            while !bytes.is_empty() {
                send_stream.reserve_capacity(bytes.len());
                let Some(Ok(n)) = std::future::poll_fn(|cx| send_stream.poll_capacity(cx)).await else {
                    return;
                };
                if n > 0 && send_stream.send_data(bytes.split_to(n.min(bytes.len())), false).is_err() {
                    return;
                }
            }
        }
        let _ = send_stream.send_data(bytes::Bytes::new(), true);
    });
    let response = match response_fut.await {
        Ok(r) => r,
        Err(e) => {
            req_task.abort_all();
            return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 response: {e}")).await;
        }
    };
    if response.status() != http::StatusCode::OK {
        req_task.abort_all();
        let status = response.status().as_u16();
        return fail_stream(&gw, stream, code_from_http_status(status), format!("backend HTTP {status}")).await;
    }
    // Response headers go to the client first, as a mux
    // response-headers frame.
    {
        let response_metadata = md_pairs(response.headers());
        let mut mux = gw.mux.lock().await;
        if let Ok(frame) = mux.response_headers_frame(stream, &response_metadata) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
    let mut body = response.into_body();
    let mut decoder = EnvelopeDecoder::new().with_max_payload(MAX_MESSAGE as u32);
    let mut pending_end: Option<EndStream> = None;
    while let Some(chunk) = body.data().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 body: {e}")).await,
        };
        let _ = body.flow_control().release_capacity(chunk.len());
        let envelopes = match decoder.push(&chunk) {
            Ok(e) => e,
            Err(e) => return fail_stream(&gw, stream, code::INTERNAL, format!("invalid envelope: {e:?}")).await,
        };
        for env in &envelopes {
            if env.is_end_stream() {
                // A backend that negotiated compression
                // compresses the end-stream envelope too;
                // inflate before parsing its JSON.
                let payload = if env.is_compressed() {
                    gunzip(&env.payload).unwrap_or_else(|_| env.payload.clone())
                } else {
                    env.payload.clone()
                };
                pending_end = EndStream::from_json_bytes(&payload).ok();
            } else if pending_end.is_none() {
                let frame = Mux::frame(stream, env);
                gw.conn.send_frame(&frame).await;
            }
        }
        // Drain to None either way: trailers() only
        // resolves once the body is fully consumed.
    }
    match pending_end {
        Some(mut end) => {
            // HTTP trailers ride the end-stream metadata.
            if let Ok(Some(trailers)) = body.trailers().await {
                end.metadata.extend(md_pairs(&trailers));
            }
            let mut mux = gw.mux.lock().await;
            if let Ok(frame) = mux.end_frame(stream, &end) {
                drop(mux);
                gw.conn.send_frame(&frame).await;
            }
        }
        None => {
            fail_stream(&gw, stream, code::UNAVAILABLE, "backend closed without end-stream".into()).await;
        }
    }
    req_task.abort_all();
}

fn extract_connect_error_message(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    v.get("message")?.as_str().map(|s| s.to_string())
}

async fn handle_message(gw: &Arc<Gateway>, bytes: &[u8]) {
    let mut mux = gw.mux.lock().await;
    let event = match mux.on_message(bytes) {
        Ok(e) => e,
        Err(_) => return,
    };
    drop(mux);
    match event {
        MuxEvent::Headers { stream, headers } => {
            let path = headers.path.clone().unwrap_or_default();
            if !path.starts_with('/') || path.starts_with("//") || path.contains(['?', '#']) {
                return fail_stream(gw, stream, code::INVALID_ARGUMENT, "invalid procedure".into()).await;
            }
            // Clients declare the Connect method kind in
            // headers metadata ("connect-kind": "unary" |
            // "streaming" — see dc-connect HeadersPayload).
            // Unary uses an unframed body. Absent = streaming.
            let unary = headers
                .metadata
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("connect-kind") && v == "unary");
            let fwd_metadata: Vec<(String, String)> = headers
                .metadata
                .iter()
                .filter(|(k, _)| {
                    let lk = k.to_ascii_lowercase();
                    lk != "connect-kind" && !lk.starts_with(':')
                })
                .cloned()
                .collect();
            let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
            let mut streams = gw.streams.lock().await;
            let task_gw = gw.clone();
            let handle = tokio::spawn(async move {
                // Unary and streaming both ride HTTP/2
                // (h2c): unary unframed, streaming
                // enveloped.
                if unary {
                    run_unary_h2(task_gw.clone(), stream, path, fwd_metadata, rx).await;
                } else {
                    run_stream_h2(task_gw.clone(), stream, path, fwd_metadata, rx).await;
                }
                task_gw.streams.lock().await.remove(&stream);
            });
            streams.insert(
                stream,
                StreamTask { backend_tx: Some(tx), abort: handle.abort_handle() },
            );
        }
        MuxEvent::Data { stream, payload, compressed } => {
            let env = Envelope { flags: if compressed { 1 } else { 0 }, payload }.encode();
            let tx = gw.streams.lock().await.get(&stream).and_then(|t| t.backend_tx.clone());
            if let Some(tx) = tx {
                // Apply backpressure without holding the registry lock. A
                // backend which already replied may have closed its receiver.
                let _ = tx.send(env).await;
            }
        }
        MuxEvent::End { stream, .. } => {
            // Client half-close: close the backend request
            // body (dropping the sender ends the pump).
            if let Some(task) = gw.streams.lock().await.get_mut(&stream) {
                task.backend_tx = None;
            }
        }
        MuxEvent::Reset { stream, .. } => {
            let mut streams = gw.streams.lock().await;
            if let Some(task) = streams.remove(&stream) {
                task.abort.abort();
            }
        }
        MuxEvent::UnknownStream { .. } => {}
    }
}

async fn handle_conn(gw_backend: String, socket: TcpStream) {
    let (mut rx, tx) = socket.into_split();
    let conn = Arc::new(Conn { tx: Mutex::new(tx) });
    let gw = Arc::new(Gateway {
        backend: gw_backend,
        conn,
        mux: Mutex::new(Mux::new(false)),
        streams: Mutex::new(HashMap::new()),
    });
    while let Ok(len) = rx.read_u32().await {
        let len = len as usize;
        if !(9..=MAX_MESSAGE + 9).contains(&len) {
            break;
        }
        let mut frame = vec![0; len];
        if rx.read_exact(&mut frame).await.is_err() {
            break;
        }
        handle_message(&gw, &frame).await;
    }
    for (_, task) in gw.streams.lock().await.drain() {
        task.abort.abort();
    }
    let _ = gw.mux.lock().await.on_close();
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut tcp = "127.0.0.1:50211".to_string();
    let mut backend = "127.0.0.1:18099".to_string();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--tcp" => {
                i += 1;
                tcp = args.get(i).cloned().unwrap_or(tcp);
            }
            "--backend" => {
                i += 1;
                if let Some(b) = args.get(i) {
                    backend = b
                        .trim_start_matches("http://")
                        .trim_end_matches('/')
                        .to_string();
                }
            }
            _ => {}
        }
        i += 1;
    }
    let listener = TcpListener::bind(&tcp).await.expect("bind tcp");
    let bound = listener.local_addr().expect("bound TCP address");
    eprintln!("connect_gateway listening on {bound}, backend {backend}");
    loop {
        match listener.accept().await {
            Ok((socket, _)) => {
                let b = backend.clone();
                tokio::spawn(async move { handle_conn(b, socket).await });
            }
            Err(_) => break,
        }
    }
}

/// Unary exchange over HTTP/2: Connect unary is an
/// unframed protobuf body (application/proto) on any
/// HTTP version. Collect the request message until
/// half-close (exactly one is expected), POST over h2c,
/// and wrap the raw response body as one mux data frame
/// plus the end-stream (trailers from HTTP trailers;
/// Connect unary trailers may also arrive as trailer-*
/// headers, normalized in md_pairs callers).
async fn run_unary_h2(
    gw: Arc<Gateway>,
    stream: u32,
    path: String,
    metadata: Vec<(String, String)>,
    mut env_rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
) {
    let mut decoder = EnvelopeDecoder::new().with_max_payload(MAX_MESSAGE as u32);
    let mut request_body: Vec<u8> = Vec::new();
    let mut messages = 0usize;
    while let Some(env_bytes) = env_rx.recv().await {
        match decoder.push(&env_bytes) {
            Ok(envs) => {
                for env in envs {
                    messages += 1;
                    if messages > 1 {
                        return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "multiple unary requests".into()).await;
                    }
                    request_body = env.payload;
                }
            }
            Err(_) => {
                return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "bad request envelope".into()).await
            }
        }
    }
    if messages != 1 {
        return fail_stream(
            &gw,
            stream,
            code::INVALID_ARGUMENT,
            format!("unary call carried {messages} messages"),
        )
        .await;
    }
    let tcp = match TcpStream::connect(&gw.backend).await {
        Ok(s) => s,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend connect: {e}")).await,
    };
    let (mut sender, conn_task) = match h2::client::handshake(tcp).await {
        Ok(pair) => pair,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 handshake: {e}")).await,
    };
    tokio::spawn(async move {
        let _ = conn_task.await;
    });
    let mut builder = http::Request::builder()
        .method(http::Method::POST)
        .uri(format!("http://{}{}", gw.backend, path))
        .header("content-type", request_content_type(&metadata, false))
        .header("connect-protocol-version", "1")
        .header("te", "trailers");
    for (k, v) in &metadata {
        let lk = k.to_ascii_lowercase();
        if is_forwardable(&lk) {
            builder = builder.header(lk, v);
        }
    }
    let request = match builder.body(()) {
        Ok(request) => request,
        Err(_) => return fail_stream(&gw, stream, code::INVALID_ARGUMENT, "invalid HTTP request metadata".into()).await,
    };
    let (response_fut, mut send_stream) = match sender.send_request(request, false) {
        Ok(pair) => pair,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 request: {e}")).await,
    };
    if send_stream.send_data(bytes::Bytes::from(request_body), true).is_err() {
        return fail_stream(&gw, stream, code::UNAVAILABLE, "backend h2 write failed".into()).await;
    }
    let response = match response_fut.await {
        Ok(r) => r,
        Err(e) => return fail_stream(&gw, stream, code::UNAVAILABLE, format!("backend h2 response: {e}")).await,
    };
    let status = response.status();
    // Connect unary encodes trailers as `trailer-*`
    // header fields (any HTTP version); normalize them
    // into end-stream metadata like real trailers.
    let (mut trailer_metadata, response_metadata): (
        Vec<(String, String)>,
        Vec<(String, String)>,
    ) = md_pairs(response.headers())
        .into_iter()
        .partition(|(k, _)| k.starts_with("trailer-"));
    for (k, _) in trailer_metadata.iter_mut() {
        *k = k.trim_start_matches("trailer-").to_string();
    }
    let mut body = response.into_body();
    let mut raw: Vec<u8> = Vec::new();
    while let Some(chunk) = body.data().await {
        match chunk {
            Ok(c) => {
                let _ = body.flow_control().release_capacity(c.len());
                if c.len() > MAX_MESSAGE - raw.len() {
                    return fail_stream(&gw, stream, code::RESOURCE_EXHAUSTED, "unary response too large".into()).await;
                }
                raw.extend_from_slice(&c);
            }
            Err(_) => return fail_stream(&gw, stream, code::UNAVAILABLE, "truncated backend response".into()).await,
        }
    }
    if let Ok(Some(trailers)) = body.trailers().await {
        trailer_metadata.extend(md_pairs(&trailers));
    }
    {
        let mut mux = gw.mux.lock().await;
        if let Ok(frame) = mux.response_headers_frame(stream, &response_metadata) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
    // Unary HTTP errors carry a Connect error object; response headers,
    // trailers and opaque protobuf details are meaningful on failure too.
    let mut end = EndStream::ok(trailer_metadata);
    if status == http::StatusCode::OK {
        let mut mux = gw.mux.lock().await;
        let frame = mux.data_frame(stream, raw, false);
        drop(mux);
        gw.conn.send_frame(&frame).await;
    } else {
        let error = serde_json::from_slice::<serde_json::Value>(&raw).unwrap_or_default();
        let code = error.get("code").and_then(|v| v.as_str())
            .and_then(dc_connect::status::code_from_string)
            .unwrap_or_else(|| code_from_http_status(status.as_u16()));
        let message = error.get("message").and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("backend HTTP {}", status.as_u16()));
        let details = error.get("details").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        end.error = Some(dc_connect::envelope::EndError { code, message, details });
    }
    let mut mux = gw.mux.lock().await;
    if let Ok(frame) = mux.end_frame(stream, &end) {
        drop(mux);
        gw.conn.send_frame(&frame).await;
    }
}

#[cfg(test)]
mod tests {
    use super::request_content_type;

    fn md(ct: &str) -> Vec<(String, String)> {
        vec![("content-type".to_string(), ct.to_string())]
    }

    #[test]
    fn content_type_defaults_to_proto() {
        assert_eq!(request_content_type(&[], false), "application/proto");
        assert_eq!(request_content_type(&[], true), "application/connect+proto");
    }

    #[test]
    fn content_type_json_normalizes_per_shape() {
        assert_eq!(request_content_type(&md("application/json"), false), "application/json");
        assert_eq!(request_content_type(&md("application/json"), true), "application/connect+json");
        assert_eq!(
            request_content_type(&md("application/connect+json"), false),
            "application/json"
        );
        assert_eq!(
            request_content_type(&md("application/connect+json"), true),
            "application/connect+json"
        );
    }

    #[test]
    fn content_type_unknown_falls_back_to_proto() {
        assert_eq!(request_content_type(&md("text/plain"), false), "application/proto");
        assert_eq!(request_content_type(&md("text/plain"), true), "application/connect+proto");
    }
}

#[tokio::test]
async fn reset_can_abort_a_half_closed_call() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let _peer = TcpStream::connect(addr).await.unwrap();
    let (socket, _) = listener.accept().await.unwrap();
    let gw = Arc::new(Gateway {
        backend: addr.to_string(), // No HTTP reply, so the call remains pending.
        conn: Arc::new(Conn { tx: Mutex::new(socket.into_split().1) }),
        mux: Mutex::new(Mux::new(false)),
        streams: Mutex::new(HashMap::new()),
    });
    let mut client = Mux::new(true);
    let (id, open) = client.open_stream(&dc_connect::HeadersPayload {
        path: Some("/test.Service/Bidi".into()),
        metadata: vec![],
    }).unwrap();
    handle_message(&gw, &open).await;
    handle_message(&gw, &client.half_close_frame(id).unwrap()).await;
    let abort = {
        let streams = gw.streams.lock().await;
        let task = streams.get(&id).unwrap();
        assert!(task.backend_tx.is_none());
        task.abort.clone()
    };
    handle_message(&gw, &client.reset_frame(id, 1, "cancel")).await;
    assert!(gw.streams.lock().await.is_empty());
    tokio::task::yield_now().await;
    assert!(abort.is_finished());
}
