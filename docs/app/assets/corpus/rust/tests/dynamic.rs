//! Dynamic (descriptor-driven) runtime: schemas consumed as data at
//! runtime, no generated stubs. Loopback plus the official grpc-java
//! oracle in both directions (the oracle is the runtime test bed).

#[path = "../examples/dynamic_echo_server_stdio/service.rs"]
mod service;

use futures_util::StreamExt;
use grpc_dc::dynamic::{
    decode_generic, dynamic_service, encode_generic, parse_descriptor_set, DynamicClient,
    FileModel, GenericMessage,
};
use grpc_dc::{loopback_pair, Channel, DcTransport, Server};
use std::sync::Arc;

pub mod oracle_support;

const SERVICE: &str = "echo.Echo";

fn load_model() -> Arc<FileModel> {
    let path = format!(
        "{}/../fixtures/echo_descriptor_set.bin",
        env!("CARGO_MANIFEST_DIR")
    );
    let bytes = std::fs::read(&path).expect("descriptor fixture (run make generate)");
    Arc::new(parse_descriptor_set(&bytes).expect("parse descriptor set"))
}

fn req(model: &FileModel, message: &str, count: i64) -> GenericMessage {
    let mut m = GenericMessage::new();
    m.set(1, message.to_string());
    m.set(2, count);
    let _ = model;
    m
}

fn reqs(model: &FileModel, messages: &[String]) -> Vec<GenericMessage> {
    messages.iter().map(|m| req(model, m, 0)).collect()
}

fn unmsg(token: &str) -> String {
    if token == "-" {
        String::new()
    } else {
        token.to_string()
    }
}

struct Scenario {
    kind: String,
    messages: Vec<String>,
    count: i64,
    expect_status: Option<u32>,
}

fn load_scenarios() -> Vec<Scenario> {
    let path = format!("{}/../fixtures/oracle_scenarios.txt", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(path).expect("scenario fixture");
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let kind = tokens[0].to_string();
        let mut messages: Vec<String> = Vec::new();
        let mut count: i64 = 0;
        let mut expect_status: Option<u32> = None;
        let mut i = 1;
        while i < tokens.len() {
            if tokens[i] == "EXPECT_STATUS" {
                expect_status = Some(tokens[i + 1].parse().unwrap());
                i += 2;
            } else if kind == "SERVER_STREAM" && i == tokens.len() - 1 {
                count = tokens[i].parse().unwrap();
                i += 1;
            } else {
                messages.push(tokens[i].to_string());
                i += 1;
            }
        }
        out.push(Scenario { kind, messages, count, expect_status });
    }
    out
}

async fn run_scenarios(client: &DynamicClient, model: &FileModel) -> Result<(), String> {
    for c in load_scenarios() {
        let line = format!("{} {}", c.kind, c.messages.join(" "));
        let messages: Vec<String> = c.messages.iter().map(|m| unmsg(m)).collect();
        match c.kind.as_str() {
            "UNARY" => match client.unary(SERVICE, "Unary", req(model, &messages[0], 0)).await {
                Ok(resp) => {
                    if c.expect_status.is_some() {
                        return Err(format!("{line}: expected status, got {resp:?}"));
                    }
                    if resp.get_string(1) != format!("echo: {}", messages[0])
                        || resp.get_i64(2) != 0
                    {
                        return Err(format!("{line}: resp = {resp:?}"));
                    }
                }
                Err(status) => {
                    if c.expect_status != Some(status.code as u32) {
                        return Err(format!("{line}: status = {status}"));
                    }
                }
            },
            "SERVER_STREAM" => {
                let mut stream = client
                    .server_stream(SERVICE, "ServerStream", req(model, &messages[0], c.count))
                    .await
                    .map_err(|s| format!("{line}: {s}"))?;
                let mut i: i64 = 0;
                while let Some(item) = stream.next().await {
                    let resp = item.map_err(|s| format!("{line}: {s}"))?;
                    if resp.get_string(1) != messages[0] || resp.get_i64(2) != i {
                        return Err(format!("{line}: resp = {resp:?} at {i}"));
                    }
                    i += 1;
                }
                if i != c.count {
                    return Err(format!("{line}: got {i} responses, want {}", c.count));
                }
            }
            "CLIENT_STREAM" => {
                let resp = client
                    .client_stream(SERVICE, "ClientStream", reqs(model, &messages))
                    .await
                    .map_err(|s| format!("{line}: {s}"))?;
                if resp.get_string(1) != messages.join("+")
                    || resp.get_i64(2) != messages.len() as i64
                {
                    return Err(format!("{line}: resp = {resp:?}"));
                }
            }
            "BIDI" => {
                let mut stream = client
                    .bidi(SERVICE, "Bidi", reqs(model, &messages))
                    .await
                    .map_err(|s| format!("{line}: {s}"))?;
                let mut i: i64 = 0;
                while let Some(item) = stream.next().await {
                    let resp = item.map_err(|s| format!("{line}: {s}"))?;
                    if i as usize >= messages.len()
                        || resp.get_string(1) != messages[i as usize]
                        || resp.get_i64(2) != i
                    {
                        return Err(format!("{line}: resp = {resp:?} at {i}"));
                    }
                    i += 1;
                }
                if i as usize != messages.len() {
                    return Err(format!("{line}: got {i} responses, want {}", messages.len()));
                }
            }
            other => return Err(format!("unknown scenario kind: {other}")),
        }
    }
    Ok(())
}

#[test]
fn generic_codec_and_unknown_field_retention() {
    let model = load_model();
    let request_type = model.message(".echo.EchoRequest").unwrap();
    // message="hi", count=2, then unknown fields 99 (varint 42) and
    // 100 (length-delimited "x"): retained raw and re-emitted verbatim.
    let payload: &[u8] = &[
        0x0a, 0x02, b'h', b'i', 0x10, 0x02, 0x98, 0x06, 0x2a, 0xa2, 0x06, 0x01, b'x',
    ];
    let decoded = decode_generic(&request_type, payload, &model).unwrap();
    assert_eq!(decoded.unknown.len(), 2, "unknown retained: {decoded:?}");
    assert_eq!(encode_generic(&request_type, &decoded, &model).unwrap(), payload);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dynamic_loopback() {
    let model = load_model();
    let (a, b) = loopback_pair();
    let service = dynamic_service(&model, SERVICE, Arc::new(service::DynamicEchoService)).unwrap();
    let server_transport: Arc<dyn DcTransport> = Arc::new(b);
    tokio::spawn(Server::serve(server_transport, vec![service]));
    let client_transport: Arc<dyn DcTransport> = Arc::new(a);
    let client = DynamicClient::new(Channel::new(client_transport), model.clone());
    let result = run_scenarios(&client, &model).await;
    assert!(result.is_ok(), "{}", result.unwrap_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dynamic_oracle_rust_client_calls_official_server() {
    let Some((_java, _bridge, channel)) = oracle_support::echo_channel() else { return };
    let model = load_model();
    let client = DynamicClient::new(channel, model.clone());
    run_scenarios(&client, &model).await.unwrap();
}

#[test]
fn dynamic_oracle_official_client_calls_rust() {
    oracle_support::check_echo_server("dynamic_echo_server_stdio");
}

#[test]
fn packed_repeated_scalars_decode_as_elements() {
    use grpc_dc::dynamic::{FieldModel, MessageModel};
    use std::collections::{BTreeMap, HashMap};
    let mut fields = BTreeMap::new();
    fields.insert(
        1,
        FieldModel { number: 1, name: "nums".into(), ty: 5, repeated: true, type_name: String::new() },
    );
    fields.insert(
        2,
        FieldModel { number: 2, name: "vals".into(), ty: 6, repeated: true, type_name: String::new() },
    );
    fields.insert(
        3,
        FieldModel { number: 3, name: "words".into(), ty: 7, repeated: true, type_name: String::new() },
    );
    let model = MessageModel {
        full_name: "t.M".into(),
        fields,
        by_name: HashMap::new(),
        map_entry: false,
    };
    // Packed varints [1, 300, 5], fixed64 [7] and interleaved
    // packed and unpacked fixed32 values with an empty chunk.
    let payload: &[u8] = &[
        0x0a, 0x04, 0x01, 0xac, 0x02, 0x05,
        0x12, 0x08, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x1a, 0x04, 0x01, 0x00, 0x00, 0x00,
        0x1d, 0x02, 0x00, 0x00, 0x00, 0x1a, 0x00,
        0x1a, 0x04, 0x03, 0x00, 0x00, 0x00,
    ];
    let file = FileModel { messages: HashMap::new(), services: HashMap::new() };
    let decoded = decode_generic(&model, payload, &file).unwrap();
    let nums: Vec<i64> = decoded
        .get_all(1)
        .iter()
        .map(|v| match v {
            grpc_dc::dynamic::GenericValue::I64(n) => *n,
            other => panic!("want I64, got {other:?}"),
        })
        .collect();
    assert_eq!(nums, vec![1, 300, 5]);
    use grpc_dc::dynamic::GenericValue::U64;
    assert_eq!(decoded.get_all(2), &[U64(7)]);
    assert_eq!(decoded.get_all(3), &[U64(1), U64(2), U64(3)]);
    let empty = decode_generic(&model, &[0x1a, 0x00], &file).unwrap();
    assert!(empty.values.is_empty());
    for tag in [0x12, 0x1a] {
        for n in 1..if tag == 0x12 { 8 } else { 4 } {
            let mut bad = vec![tag, n];
            bad.resize(n as usize + 2, 0);
            assert!(decode_generic(&model, &bad, &file).is_err());
        }
    }
}
