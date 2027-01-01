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
//! envelopes pass through byte-for-byte unless a DCS1
//! descriptor and a matching stream marker enable transcoding. Backend errors
//! (non-200, unary error JSON) are mapped to end-stream
//! errors via dc_connect::status. Plaintext HTTP only;
//! TLS termination is future work (documented gap).

mod codec;
use codec::{Codecs, Payloads};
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
    payloads: Payloads,
    // Retain the abort handle until the *response* finishes.
    backend_tx: Option<tokio::sync::mpsc::Sender<Vec<u8>>>,
    abort: tokio::task::AbortHandle,
}

struct Gateway {
    codecs: Codecs,
    backend: String, // host:port
    conn: Arc<Conn>,
    mux: Mutex<Mux>,
    streams: Mutex<HashMap<u32, StreamTask>>,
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
            | "dc-codec"
            | "dc-struct-schema"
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

/// Streaming exchange over HTTP/2 (h2c, prior knowledge):
/// Connect client/bidi streaming requires full-duplex
/// HTTP/2; HTTP/1.1 cannot answer mid-request. Envelopes
/// pass through as DATA payloads byte-for-byte.
async fn run_stream_h2(
    gw: Arc<Gateway>,
    stream: u32,
    path: String,
    metadata: Vec<(String, String)>,
    payloads: Payloads,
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
        let mux = gw.mux.lock().await;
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
        for mut env in envelopes {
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
                env.payload = match payloads.convert(false, env.is_compressed(), env.payload) {
                    Ok(data) => data,
                    Err((code, msg)) => return fail_stream(&gw, stream, code, msg).await,
                };
                let frame = Mux::frame(stream, &env);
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
            let mut fwd_metadata: Vec<(String, String)> = headers
                .metadata
                .iter()
                .filter(|(k, _)| {
                    let lk = k.to_ascii_lowercase();
                    lk != "connect-kind" && !lk.starts_with(':')
                })
                .cloned()
                .collect();
            let payloads = match gw.codecs.select(&path, unary, &mut fwd_metadata) {
                Ok(codec) => codec,
                Err((code, msg)) => return fail_stream(gw, stream, code, msg).await,
            };
            let reply = payloads.clone();
            let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
            let mut streams = gw.streams.lock().await;
            let task_gw = gw.clone();
            let handle = tokio::spawn(async move {
                // Unary and streaming both ride HTTP/2
                // (h2c): unary unframed, streaming
                // enveloped.
                if unary {
                    run_unary_h2(task_gw.clone(), stream, path, fwd_metadata, reply, rx).await;
                } else {
                    run_stream_h2(task_gw.clone(), stream, path, fwd_metadata, reply, rx).await;
                }
                task_gw.streams.lock().await.remove(&stream);
            });
            streams.insert(
                stream,
                StreamTask { payloads, backend_tx: Some(tx), abort: handle.abort_handle() },
            );
        }
        MuxEvent::Data { stream, payload, compressed } => {
            // Do not hold the registry lock during conversion or backpressure.
            let target = gw.streams.lock().await.get(&stream)
                .and_then(|t| Some((t.backend_tx.clone()?, t.payloads.clone())));
            let Some((tx, payloads)) = target else { return };
            let payload = match payloads.convert(true, compressed, payload) {
                Ok(data) => data,
                Err((code, msg)) => {
                    if let Some(task) = gw.streams.lock().await.remove(&stream) {
                        task.abort.abort();
                    }
                    return fail_stream(gw, stream, code, msg).await;
                }
            };
            let env = Envelope { flags: if compressed { 1 } else { 0 }, payload }.encode();
            let _ = tx.send(env).await;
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

async fn handle_conn(gw_backend: String, socket: TcpStream, codecs: Codecs) {
    let (mut rx, tx) = socket.into_split();
    let conn = Arc::new(Conn { tx: Mutex::new(tx) });
    let gw = Arc::new(Gateway {
        codecs,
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
    let mut codecs = Codecs::default();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                println!("Usage: connect_gateway [--tcp ADDR] [--backend http://HOST:PORT] [--dcs1-descriptor FILE]");
                return;
            }
            "--dcs1-descriptor" => {
                i += 1;
                codecs = match args.get(i).ok_or_else(|| "missing descriptor".into())
                    .and_then(|file| Codecs::load(file))
                {
                    Ok(codecs) => codecs,
                    Err(msg) => {
                        eprintln!("DCS1: {msg}");
                        std::process::exit(2);
                    }
                };
            }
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
                let codecs = codecs.clone();
                tokio::spawn(async move { handle_conn(b, socket, codecs).await });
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
    payloads: Payloads,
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
        let mux = gw.mux.lock().await;
        if let Ok(frame) = mux.response_headers_frame(stream, &response_metadata) {
            drop(mux);
            gw.conn.send_frame(&frame).await;
        }
    }
    // Unary HTTP errors carry a Connect error object; response headers,
    // trailers and opaque protobuf details are meaningful on failure too.
    let mut end = EndStream::ok(trailer_metadata);
    if status == http::StatusCode::OK {
        let payload = match payloads.convert(false, false, raw) {
            Ok(data) => data,
            Err((code, msg)) => return fail_stream(&gw, stream, code, msg).await,
        };
        let mux = gw.mux.lock().await;
        let frame = mux.data_frame(stream, payload, false);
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
        codecs: Codecs::default(),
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
