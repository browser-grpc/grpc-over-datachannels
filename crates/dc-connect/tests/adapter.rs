use dc_connect::adapter::Adapter;
use dc_connect::{EndStream, Envelope, HeadersPayload, Mux, MuxEvent};
use serde_json::{json, Value};

const BINDING: &[u8] = br#"{"version":1,"transport":"all","methods":[
    {"path":"/echo.Echo/Unary","kind":"unary"},
    {"path":"/echo.Echo/Bidi","kind":"bidi"}
]}"#;

fn grpc(ty: u8, data: &[u8]) -> Vec<u8> {
    let mut bytes = vec![ty, 0, 0, 0, 7];
    bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
    bytes.extend_from_slice(data);
    bytes
}

fn body(frame: &[u8]) -> Value {
    serde_json::from_slice(&frame[9..]).unwrap()
}

#[test]
fn native_request_is_accepted_by_the_connect_mux() {
    let adapter = Adapter::new(BINDING).unwrap();
    for (method, expected) in [("Unary", "unary"), ("Bidi", "streaming")] {
        let path = format!("/echo.Echo/{method}");
        let request = json!({"path": path, "metadata":{"x-echo":"test","grpc-timeout":"1001u"}});
        let frame = adapter
            .to_connect(true, &grpc(1, request.to_string().as_bytes()))
            .unwrap();
        let mut mux = Mux::new(false);
        let MuxEvent::Headers { stream, headers } = mux.on_message(&frame).unwrap() else {
            panic!()
        };
        assert_eq!(stream, 7);
        assert_eq!(headers.path.as_ref(), Some(&path));
        assert!(headers
            .metadata
            .contains(&("connect-kind".into(), expected.into())));
        assert!(headers
            .metadata
            .contains(&("connect-timeout-ms".into(), "2".into())));
        let incoming = adapter.to_grpc(true, &frame).unwrap();
        assert_eq!(
            body(&incoming),
            json!({"path":path,"metadata":{"x-echo":"test","grpc-timeout":"2m"}})
        );
        let data = adapter.to_connect(true, &grpc(2, b"hello")).unwrap();
        assert_eq!(
            mux.on_message(&data).unwrap(),
            MuxEvent::Data {
                stream,
                payload: b"hello".to_vec(),
                compressed: false
            }
        );
        let end = adapter.to_connect(true, &grpc(4, &[])).unwrap();
        assert_eq!(adapter.to_grpc(true, &end).unwrap(), grpc(4, &[]));
        assert!(matches!(
            mux.on_message(&end).unwrap(),
            MuxEvent::End { .. }
        ));
    }
}

#[test]
fn replies_preserve_status_and_metadata() {
    let adapter = Adapter::new(BINDING).unwrap();
    let headers = br#"{"metadata":{"h":"abc"}}"#;
    let status = br#"{"code":7,"message":"denied","metadata":{"custom":"v"},"details":[{"type":"test","value":"YQ"}]}"#;
    let reset = br#"{"code":1,"message":"stop"}"#;
    for (ty, original) in [(1, &headers[..]), (3, &status[..]), (5, &reset[..])] {
        let encoded = adapter.to_connect(false, &grpc(ty, original)).unwrap();
        let decoded = adapter.to_grpc(false, &encoded).unwrap();
        assert_eq!(decoded[0], ty);
        assert_eq!(
            body(&decoded),
            serde_json::from_slice::<Value>(original).unwrap()
        );
    }
    let data = Mux::frame(7, &Envelope::data(vec![0, 1, 255]));
    assert_eq!(
        adapter.to_grpc(false, &data).unwrap(),
        grpc(2, &[0, 1, 255])
    );
}

#[test]
fn invalid_method_and_ambiguous_metadata_fail_closed() {
    let adapter = Adapter::new(BINDING).unwrap();
    for req in [
        json!({"path":"/echo.Echo/Missing"}),
        json!({"path":"/echo.Echo/Unary","metadata":{"Connect-Kind":"streaming"}}),
        json!({"path":"/echo.Echo/Unary","metadata":{"grpc-timeout":"-1m"}}),
        json!({"path":"/echo.Echo/Unary","metadata":{":path":"other"}}),
    ] {
        assert!(adapter
            .to_connect(true, &grpc(1, req.to_string().as_bytes()))
            .is_err());
    }
    let headers = HeadersPayload {
        path: Some("/echo.Echo/Unary".into()),
        metadata: vec![
            ("Authorization".into(), "a".into()),
            ("authorization".into(), "b".into()),
        ],
    };
    assert!(adapter
        .to_grpc(true, &Mux::frame(7, &Envelope::headers(&headers).unwrap()))
        .is_err());
    let error = Envelope::end_stream(&EndStream::error(7, "error", vec![])).unwrap();
    assert!(adapter.to_grpc(true, &Mux::frame(7, &error)).is_err());
    for frame in [
        vec![],
        vec![0; 8],
        vec![1, 0, 0, 0, 1, 0, 0, 0, 4],
        vec![0; 11],
    ] {
        assert!(adapter.to_grpc(false, &frame).is_err());
        assert!(adapter.to_connect(false, &frame).is_err());
    }
}
