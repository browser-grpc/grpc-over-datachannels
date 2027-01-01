//! Independent checks at the schema, transport and endpoint boundaries.
#[path = "../examples/dynamic_echo_server_stdio/service.rs"]
mod service;

use grpc_dc::codec::{Frame, Headers};
use grpc_dc::dcs1::{Dcs1Adapter, Dcs1Schema, Dcs1Transport};
use grpc_dc::dynamic::{dynamic_service, parse_descriptor_set, DynamicClient, GenericMessage};
use grpc_dc::{loopback_pair, Channel, Code, DcTransport, Server, Status};
use std::sync::Arc;

const FDS: &[u8] = include_bytes!("../../fixtures/echo_descriptor_set.bin");
const PATH: &str = "/echo.Echo/Unary";

fn replace(old: &[u8], new: &[u8]) -> Vec<u8> {
    let mut fd = FDS.to_vec();
    let i = fd.windows(old.len()).position(|w| w == old).unwrap();
    fd[i..i + old.len()].copy_from_slice(new);
    fd
}

fn head(id: u32) -> Frame {
    Frame::headers(
        id,
        &Headers {
            path: Some(PATH.into()),
            metadata: [
                ("authorization".into(), "test-only".into()),
                ("traceparent".into(), "preserved".into()),
                ("grpc-timeout".into(), "3S".into()),
            ]
            .into(),
        },
    )
    .unwrap()
}

#[test]
fn method_guard_distinguishes_layout_but_ignores_unrelated_changes() {
    let schema = Dcs1Schema::new(FDS).unwrap();
    let id = schema.schema_id(PATH).unwrap();
    assert_eq!(id.len(), 64);
    assert_ne!(id, schema.schema_id("/echo.Echo/Bidi").unwrap());
    assert_eq!(
        schema.schema_id("/unknown").unwrap_err().code,
        Code::Unimplemented
    );
    for fd in [
        replace(b"echo.proto", b"copy.proto"),
        replace(b"Bidi", b"Bido"),
        replace(b"delayMs", b"delayJS"),
    ] {
        Dcs1Schema::new(&fd).unwrap().check(PATH, id).unwrap();
    }
    for fd in [
        replace(b"count", b"total"),
        replace(b"\x18\x02\x20\x01\x28\x05", b"\x18\x02\x20\x03\x28\x05"),
        replace(b"\x18\x02\x20\x01\x28\x05", b"\x18\x02\x20\x01\x28\x11"),
        replace(b"index", b"total"),
        replace(b"proto3", b"proto2"),
    ] {
        let changed = Dcs1Schema::new(&fd).unwrap();
        assert_eq!(
            changed.check(PATH, id).unwrap_err().code,
            Code::FailedPrecondition
        );
    }
}

#[test]
fn explicit_defaults_unknown_chunks_and_directions() {
    let schema = Dcs1Schema::new(FDS).unwrap();
    for pb in [
        &[][..],
        b"\x0a\x00\x10\x00",
        b"\x0a\x01Z\x10\x02\x98\x06\x02",
    ] {
        for request in [false, true] {
            let encoded = schema.to_struct(PATH, request, pb).unwrap();
            assert_eq!(&encoded[..4], b"DCS1");
            assert_eq!(schema.to_protobuf(PATH, request, &encoded).unwrap(), pb);
            assert!(schema.to_protobuf(PATH, !request, &encoded).is_err());
        }
    }
    assert!(schema.to_struct(PATH, true, b"\x10\x05\x10\x04").is_err());
    assert!(schema.to_protobuf(PATH, true, b"").is_err());
}

#[test]
fn multiplexes_both_roles_preserves_metadata_and_resets_independently() {
    let schema = Dcs1Schema::new(FDS).unwrap();
    let mut a = Dcs1Adapter::new(schema.clone());
    let mut b = Dcs1Adapter::new(schema.clone());
    for id in [1, 3] {
        let headers = a.process(head(id), true).unwrap();
        let marker = &headers.parse_headers().unwrap().metadata["dc-codec"];
        assert_eq!(
            marker,
            &format!("struct-v1/{}", schema.schema_id(PATH).unwrap())
        );
        assert_eq!(
            b.process(headers, false).unwrap().parse_headers().unwrap(),
            head(id).parse_headers().unwrap()
        );
    }
    let reverse = b.process(head(2), true).unwrap();
    a.process(reverse, false).unwrap();
    assert_eq!(a.active_streams(), 3);

    let bad = Frame::data(1, &b"ordinary protobuf"[..]);
    assert_eq!(
        b.process(bad, false).unwrap_err().code,
        Code::InvalidArgument
    );
    a.process(Frame::rst(1, &Status::cancelled("abort")).unwrap(), false)
        .unwrap();
    for id in [2, 3] {
        let data = Frame::data(id, &b"\x0a\x01a"[..]);
        let wire = a.process(data.clone(), true).unwrap();
        assert!(wire.payload.starts_with(b"DCS1"));
        assert_eq!(b.process(wire, false).unwrap().payload, data.payload);
        let back = b.process(data.clone(), true).unwrap();
        assert_eq!(a.process(back, false).unwrap().payload, data.payload);
        let terminal =
            Frame::trailers(id, &Status::new(Code::DeadlineExceeded, "expired")).unwrap();
        let terminal = a.process(terminal, id == 2).unwrap();
        assert_eq!(
            b.process(terminal, id != 2)
                .unwrap()
                .parse_status()
                .unwrap()
                .code,
            Code::DeadlineExceeded
        );
    }
    assert_eq!((a.active_streams(), b.active_streams()), (0, 0));
}

#[test]
fn no_sniffing_no_silent_downgrade() {
    let mut a = Dcs1Adapter::new(Dcs1Schema::new(FDS).unwrap());
    a.process(head(1), false).unwrap();
    let data = Frame::data(1, &b"DCS1xxxx"[..]);
    assert_eq!(
        a.process(data.clone(), false).unwrap().payload,
        data.payload
    );
    a.process(Frame::half_close(1), false).unwrap();
    assert!(a.process(data, false).is_err());
    for v in ["struct-v1", "struct-v2", "struct-v1/bad"] {
        let mut h = head(3).parse_headers().unwrap();
        h.metadata.insert("dc-codec".into(), v.into());
        let code = a
            .process(Frame::headers(3, &h).unwrap(), false)
            .unwrap_err()
            .code;
        assert_eq!(
            code,
            if v.contains('/') {
                Code::FailedPrecondition
            } else {
                Code::Unimplemented
            }
        );
        assert!(a.process(Frame::headers(3, &h).unwrap(), true).is_err());
        assert_eq!(a.active_streams(), 0);
    }
}

#[tokio::test]
async fn version_skew_fails_before_dispatch_and_plain_clients_work() {
    let model = Arc::new(parse_descriptor_set(FDS).unwrap());
    let schema = Dcs1Schema::new(FDS).unwrap();
    for (client_codec, server_codec, expected) in [
        (Some(schema.clone()), Some(schema.clone()), Code::Ok),
        (None, Some(schema.clone()), Code::Ok),
        (Some(schema.clone()), None, Code::Unimplemented),
        (
            Some(Dcs1Schema::new(&replace(b"count", b"total")).unwrap()),
            Some(schema),
            Code::FailedPrecondition,
        ),
    ] {
        let (a, b) = loopback_pair();
        let wrap = |dc: Arc<dyn DcTransport>, codec: Option<Dcs1Schema>| -> Arc<dyn DcTransport> {
            match codec {
                Some(s) => Arc::new(Dcs1Transport::new(dc, s)),
                None => dc,
            }
        };
        let svc =
            dynamic_service(&model, "echo.Echo", Arc::new(service::DynamicEchoService)).unwrap();
        let server = Server::serve_handle(wrap(Arc::new(b), server_codec), vec![svc]);
        server.set_struct_codec(true); // a legacy server can already speak bare struct-v1
        let client =
            DynamicClient::new(Channel::new(wrap(Arc::new(a), client_codec)), model.clone());
        let mut req = GenericMessage::new();
        req.set(1, "hello");
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            client.unary("echo.Echo", "Unary", req),
        )
        .await
        .expect("RPC stalled");
        match response {
            Ok(resp) => {
                assert_eq!(expected, Code::Ok);
                assert_eq!(resp.get_string(1), "echo: hello");
            }
            Err(e) => assert_eq!(e.code, expected),
        }
    }
}

#[test]
fn a_reset_crossing_a_late_reply_drops_only_that_stream() {
    let mut a = Dcs1Adapter::new(Dcs1Schema::new(FDS).unwrap());
    let mut b = Dcs1Adapter::new(Dcs1Schema::new(FDS).unwrap());
    for id in [1, 3] {
        let wire = a.encode(&head(id).encode().unwrap()).unwrap().unwrap();
        b.decode(&wire).unwrap().unwrap();
    }
    let rst = Frame::rst(1, &Status::cancelled("caller cancelled"))
        .unwrap()
        .encode()
        .unwrap();
    let late = Frame::data(1, &b"\x0a\x01a"[..]).encode().unwrap();
    let crossed = b.encode(&late).unwrap().unwrap();
    b.decode(&a.encode(&rst).unwrap().unwrap())
        .unwrap()
        .unwrap();
    assert!(b.encode(&late).unwrap().is_none());
    assert!(a.decode(&crossed).unwrap().is_none());
    assert!(b
        .encode(
            &Frame::headers(1, &Headers::default())
                .unwrap()
                .encode()
                .unwrap()
        )
        .unwrap()
        .is_none());
    assert_eq!((a.active_streams(), b.active_streams()), (1, 1));
    let good = Frame::data(3, &b"\x0a\x01a"[..]).encode().unwrap();
    assert_eq!(
        a.decode(&b.encode(&good).unwrap().unwrap())
            .unwrap()
            .unwrap(),
        good
    );
}

#[tokio::test]
async fn rejected_response_headers_reset_the_waiting_call_only() {
    let schema = Dcs1Schema::new(FDS).unwrap();
    let (local, remote) = loopback_pair();
    let client = Dcs1Transport::new(Arc::new(local), schema.clone());
    let server = Dcs1Transport::new(Arc::new(remote), schema);
    // An invalid initial request has no waiting peer and sends no reset.
    let mut invalid = head(5).parse_headers().unwrap();
    invalid
        .metadata
        .insert("dc-codec".into(), "reserved".into());
    let rejected = Frame::headers(5, &invalid).unwrap().encode().unwrap();
    assert_eq!(
        client.send(rejected).await.unwrap_err().code,
        Code::InvalidArgument
    );
    for id in [1, 3] {
        let request = head(id).encode().unwrap();
        client.send(request).await.unwrap();
        let received = server.next().await.unwrap().unwrap();
        assert_eq!(Frame::decode(&received).unwrap().stream_id, id);
    }
    let bad = Headers {
        metadata: [("Dc-Struct-Schema".into(), "application value".into())].into(),
        ..Headers::default()
    };
    let frame = Frame::headers(1, &bad).unwrap().encode().unwrap();
    let err = server.send(frame).await.unwrap_err();
    assert_eq!(err.code, Code::InvalidArgument);
    // Queue a separate, valid reply so a missing reset fails deterministically.
    let other = Frame::data(3, &b"\x0a\x01b"[..]).encode().unwrap();
    server.send(other.clone()).await.unwrap();
    let reset = Frame::decode(&client.next().await.unwrap().unwrap()).unwrap();
    assert_eq!(reset.stream_id, 1);
    assert_eq!(reset.frame_type, grpc_dc::wire_gen::frame_type::RST);
    assert_eq!(reset.parse_status().unwrap().code, err.code);
    assert_eq!(client.next().await.unwrap().unwrap(), other);
}

#[test]
fn early_trailers_can_cross_request_data_in_both_directions() {
    let schema = Dcs1Schema::new(FDS).unwrap();
    let mut a = Dcs1Adapter::new(schema.clone());
    let mut b = Dcs1Adapter::new(schema);
    for id in [1, 3] {
        let wire = a.encode(&head(id).encode().unwrap()).unwrap().unwrap();
        b.decode(&wire).unwrap().unwrap();
    }
    let request = Frame::data(1, &b"\x0a\x01a"[..]).encode().unwrap();
    let in_flight = a.encode(&request).unwrap().unwrap();
    let terminal = Frame::trailers(1, &Status::unimplemented("no handler"))
        .unwrap()
        .encode()
        .unwrap();
    let reply = b.encode(&terminal).unwrap().unwrap();
    // The server returns before it sees the first request message.
    assert!(b.decode(&in_flight).unwrap().is_none());
    assert_eq!(a.decode(&reply).unwrap().unwrap(), terminal);
    // The caller still has queued writes when the terminal status arrives.
    assert!(a.encode(&request).unwrap().is_none());
    assert!(a
        .encode(&Frame::half_close(1).encode().unwrap())
        .unwrap()
        .is_none());
    assert_eq!((a.active_streams(), b.active_streams()), (1, 1));
    let other = Frame::data(3, &b"\x0a\x01b"[..]).encode().unwrap();
    assert_eq!(
        b.decode(&a.encode(&other).unwrap().unwrap())
            .unwrap()
            .unwrap(),
        other
    );
    // No blanket exemption for DATA on an unknown stream.
    assert!(b
        .decode(&Frame::data(7, &b""[..]).encode().unwrap())
        .is_err());
}

#[test]
fn closing_another_call_never_forgets_all_recent_terminal_ids() {
    let mut a = Dcs1Adapter::new(Dcs1Schema::new(FDS).unwrap());
    let last = grpc_dc::endpoint::MAX_ACTIVE_STREAMS as u32 + 1;
    for id in 1..=last {
        a.process(Frame::rst(id, &Status::cancelled("closed")).unwrap(), false)
            .unwrap();
    }
    let data = |id| Frame::data(id, &b""[..]).encode().unwrap();
    assert!(a.encode(&data(last - 1)).unwrap().is_none());
    assert!(a.encode(&data(1)).is_err());
    // A fresh request can reuse an id once the previous call is over.
    assert!(a.encode(&head(last).encode().unwrap()).unwrap().is_some());
    assert!(a.encode(&data(last)).unwrap().is_some());
}

#[test]
fn binding_indentation_and_binary_prefixes_do_not_change_the_layout() {
    let original = Dcs1Schema::new(FDS).unwrap();
    let id = original.schema_id(PATH).unwrap();
    let hex: String = FDS.iter().map(|b| format!("{b:02x}")).collect();
    let binding = serde_json::json!({"version":1,"codec":"dcs1","descriptorHex":hex});
    for prefix in ["", "  \r\n\t", "\n"] {
        let json = format!("{prefix}{binding}\n");
        Dcs1Schema::from_binding(json.as_bytes())
            .unwrap()
            .check(PATH, id)
            .unwrap();
    }
    // A valid length-delimited FileDescriptorProto of 123 bytes starts
    // with a newline and an open brace. Trimming the binary would corrupt it.
    let mut binary = vec![10, 123, 10, 121];
    binary.extend_from_slice(&[b'f'; 121]);
    binary.extend_from_slice(FDS);
    Dcs1Schema::from_binding(&binary)
        .unwrap()
        .check(PATH, id)
        .unwrap();
    for (key, bad) in [
        ("version", serde_json::json!(2)),
        ("codec", serde_json::json!("protobuf")),
        ("descriptorHex", serde_json::json!("")),
        ("descriptorHex", serde_json::json!("0")),
        ("descriptorHex", serde_json::json!("gg")),
    ] {
        let mut invalid = binding.clone();
        invalid[key] = bad;
        assert!(Dcs1Schema::from_binding(invalid.to_string().as_bytes()).is_err());
    }
}
