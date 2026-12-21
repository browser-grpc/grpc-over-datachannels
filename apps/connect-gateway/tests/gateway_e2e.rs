//! Gateway e2e: a Rust mux client speaks dc-connect
//! framing over TCP to the connect_gateway binary, which
//! forwards to the connect-go Eliza oracle (spawned
//! externally; path from ELIZA_ORACLE_BIN, port from the
//! test). Covers unary (via a stream), server-streaming,
//! bidi chat, and backend error mapping.
//!
//! Without ELIZA_ORACLE_BIN the tests are no-ops so plain
//! `cargo test` stays green; the oracle-runner script
//! (oracle/connect-eliza) sets it explicitly.

use dc_connect::{EndStream, Envelope, HeadersPayload, Mux, MuxEvent};
use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

fn oracle_bin() -> Option<String> {
    std::env::var("ELIZA_ORACLE_BIN").ok()
}

struct KillOnDrop(Child);
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait_port(port: u16, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return;
        }
        assert!(Instant::now() < deadline, "{what} never listened on {port}");
        std::thread::sleep(Duration::from_millis(150));
    }
}

fn free_port() -> u16 {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().port()
}

/// Minimal Eliza protobuf shapes, hand-encoded: SayRequest
/// { string sentence = 1 } / SayResponse { string sentence = 1 }.
fn say_request(sentence: &str) -> Vec<u8> {
    let mut out = vec![0x0a, sentence.len() as u8];
    out.extend_from_slice(sentence.as_bytes());
    out
}
fn parse_say_response(bytes: &[u8]) -> String {
    assert!(bytes.len() >= 2 && bytes[0] == 0x0a);
    let len = bytes[1] as usize;
    String::from_utf8(bytes[2..2 + len].to_vec()).unwrap()
}

struct MuxClient {
    stream: std::net::TcpStream,
    mux: Mux,
    inbox: Vec<(u32, MuxEvent)>,
}

impl MuxClient {
    fn connect(port: u16) -> Self {
        let stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        MuxClient { stream, mux: Mux::new(true), inbox: Vec::new() }
    }
    fn send_raw(&mut self, frame: &[u8]) {
        self.stream.write_all(&(frame.len() as u32).to_be_bytes()).unwrap();
        self.stream.write_all(frame).unwrap();
        self.stream.flush().unwrap();
    }
    fn recv_event(&mut self) -> (u32, MuxEvent) {
        if !self.inbox.is_empty() {
            return self.inbox.remove(0);
        }
        let mut len_buf = [0u8; 4];
        self.stream.read_exact(&mut len_buf).unwrap();
        let len = u32::from_be_bytes(len_buf) as usize;
        let mut buf = vec![0u8; len];
        self.stream.read_exact(&mut buf).unwrap();
        let stream = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
        let ev = self.mux.on_message(&buf).unwrap();
        (stream, ev)
    }
    fn open(&mut self, path: &str) -> u32 {
        self.open_kind(path, "streaming")
    }
    fn open_kind(&mut self, path: &str, kind: &str) -> u32 {
        let headers = HeadersPayload {
            path: Some(path.into()),
            metadata: vec![("connect-kind".into(), kind.into())],
        };
        let (id, frame) = self.mux.open_stream(&headers).unwrap();
        self.send_raw(&frame);
        id
    }
    fn say(&mut self, id: u32, sentence: &str) {
        let frame = self.mux.data_frame(id, say_request(sentence), false);
        self.send_raw(&frame);
    }
    fn half_close(&mut self, id: u32) {
        let frame = self.mux.half_close_frame(id).unwrap();
        self.send_raw(&frame);
    }
    /// Collect data payloads for a stream until its End.
    fn collect(&mut self, want_stream: u32) -> (Vec<String>, EndStream) {
        let mut out = Vec::new();
        loop {
            let (stream, ev) = self.recv_event();
            match ev {
                MuxEvent::Headers { .. } => continue,
                MuxEvent::Data { payload, .. } if stream == want_stream => {
                    out.push(parse_say_response(&payload));
                }
                MuxEvent::End { end, .. } if stream == want_stream => return (out, end),
                MuxEvent::Reset { code, message, .. } if stream == want_stream => {
                    panic!("stream reset: code {code} {message}");
                }
                other => panic!("unexpected event on stream {stream}: {other:?}"),
            }
        }
    }
}

fn setup() -> Option<(KillOnDrop, KillOnDrop, u16)> {
    let bin = oracle_bin()?;
    let oracle_port = free_port();
    let oracle = KillOnDrop(
        Command::new(&bin)
            .arg(format!("127.0.0.1:{oracle_port}"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    wait_port(oracle_port, "eliza oracle");
    let gw_port = free_port();
    let gateway = KillOnDrop(
        Command::new(env!("CARGO_BIN_EXE_connect_gateway"))
            .args([
                "--tcp",
                &format!("127.0.0.1:{gw_port}"),
                "--backend",
                &format!("http://127.0.0.1:{oracle_port}"),
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    wait_port(gw_port, "connect gateway");
    Some((oracle, gateway, gw_port))
}

#[test]
fn gateway_unary_and_error_mapping() {
    let Some((_o, _g, gw)) = setup() else { return };
    let mut client = MuxClient::connect(gw);
    let id = client.open_kind("/eliza.v1.ElizaService/Say", "unary");
    client.say(id, "hello gateway");
    client.half_close(id);
    let (values, end) = client.collect(id);
    assert_eq!(values, vec!["You said: hello gateway".to_string()]);
    assert!(end.error.is_none(), "{end:?}");

    // Backend Connect error -> end-stream error with code.
    let id2 = client.open_kind("/eliza.v1.ElizaService/Say", "unary");
    client.say(id2, "");
    client.half_close(id2);
    let (values2, end2) = client.collect(id2);
    assert!(values2.is_empty());
    let err = end2.error.expect("expected end-stream error");
    assert_eq!(err.code, dc_connect::status::code::INVALID_ARGUMENT);
    assert!(err.message.contains("sentence is required"), "{}", err.message);
}

#[test]
fn gateway_server_streaming() {
    let Some((_o, _g, gw)) = setup() else { return };
    let mut client = MuxClient::connect(gw);
    let id = client.open("/eliza.v1.ElizaService/SayMany");
    client.say(id, "one two three");
    client.half_close(id);
    let (values, end) = client.collect(id);
    assert_eq!(values, vec!["one".to_string(), "two".to_string(), "three".to_string()]);
    assert!(end.error.is_none(), "{end:?}");
}

#[test]
fn gateway_bidi_chat() {
    let Some((_o, _g, gw)) = setup() else { return };
    let mut client = MuxClient::connect(gw);
    let id = client.open("/eliza.v1.ElizaService/Chat");
    client.say(id, "first");
    // Read the reply before sending more (conversational);
    // a response-headers event may arrive first.
    let (stream, ev) = loop {
        let (st, ev) = client.recv_event();
        if matches!(ev, MuxEvent::Headers { .. }) {
            continue;
        }
        break (st, ev);
    };
    assert_eq!(stream, id);
    match ev {
        MuxEvent::Data { payload, .. } => {
            assert_eq!(parse_say_response(&payload), "Eliza: you said \"first\"");
        }
        other => panic!("expected Data, got {other:?}"),
    }
    client.say(id, "second");
    client.half_close(id);
    let (values, end) = client.collect(id);
    assert_eq!(values, vec!["Eliza: you said \"second\"".to_string()]);
    assert!(end.error.is_none(), "{end:?}");
    // Keep the Envelope import used (frame shape parity).
    let _ = Envelope::data(vec![]);
}

#[test]
fn gateway_burst_preserves_every_message() {
    let Some((_o, _g, gw)) = setup() else { return };
    let mut client = MuxClient::connect(gw);
    let id = client.open("/eliza.v1.ElizaService/Chat");
    for i in 0..256 {
        client.say(id, &i.to_string());
    }
    client.half_close(id);
    let (values, end) = client.collect(id);
    assert!(end.error.is_none(), "{end:?}");
    assert_eq!(values.len(), 256);
    for (i, value) in values.iter().enumerate() {
        assert_eq!(value, &format!("Eliza: you said \"{i}\""));
    }
}
