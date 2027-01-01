//! Admission, accounting, cancellation and isolation on a shared endpoint.
use bytes::Bytes;
use futures_util::StreamExt;
use grpc_dc::codec::{Frame, Headers};
use grpc_dc::endpoint::{
    ReceiveBudget, StreamEvent, MAX_ACTIVE_STREAMS, MAX_QUEUED_FRAMES, MAX_RECEIVE_BYTES,
};
use grpc_dc::{loopback_pair, Code, DcTransport, Endpoint, Status, StreamIdParity};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::timeout;

#[test]
fn charge_lives_until_last_slice_is_released() {
    let budget = ReceiveBudget::default();
    // Multiple zero-copy slices of the same allocation must each be charged.
    let data = Bytes::from(vec![0; MAX_RECEIVE_BYTES / 4]);
    let mut held: Vec<_> = (0..4)
        .map(|_| budget.reserve(data.clone()).unwrap())
        .collect();
    let last = held.pop().unwrap().slice(0..1);
    assert_eq!(
        budget.reserve(Bytes::from_static(b"x")).unwrap_err().code,
        Code::ResourceExhausted
    );
    drop(last);
    budget.reserve(data).unwrap();
    drop(held);
    let frames: Vec<_> = (0..MAX_QUEUED_FRAMES)
        .map(|_| budget.reserve(Bytes::new()).unwrap())
        .collect();
    assert_eq!(
        budget.reserve(Bytes::new()).unwrap_err().code,
        Code::ResourceExhausted
    );
    drop(frames);
    budget.reserve(Bytes::new()).unwrap();
}

#[tokio::test]
async fn admission_recovers_and_closed_endpoints_stay_closed() {
    let (a, b) = loopback_pair();
    let ep = Endpoint::new(Arc::new(a), StreamIdParity::Odd);
    let calls: Vec<_> = (0..MAX_ACTIVE_STREAMS)
        .map(|_| ep.try_open_stream().unwrap())
        .collect();
    assert_eq!(
        ep.try_open_stream().err().unwrap().code,
        Code::ResourceExhausted
    );
    let (_, mut declined) = ep.open_stream();
    assert!(
        matches!(declined.next().await, Some(StreamEvent::Rst(s)) if s.code==Code::ResourceExhausted)
    );
    ep.close_stream(calls[0].0);
    ep.try_open_stream().unwrap();
    drop(b);
    ep.clone().run().await;
    assert_eq!(ep.try_open_stream().err().unwrap().code, Code::Unavailable);
}

#[tokio::test]
async fn stalled_reader_gets_one_reset_and_does_not_block_other_calls() {
    let (a, b) = loopback_pair();
    let ep = Endpoint::new(Arc::new(a), StreamIdParity::Odd);
    let (id, mut rx) = ep.open_stream();
    let read = tokio::spawn(ep.clone().run());
    for _ in 0..=MAX_QUEUED_FRAMES {
        b.send(Frame::data(id, vec![42]).encode().unwrap())
            .await
            .unwrap();
    }
    let reset = timeout(Duration::from_secs(3), b.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let frame = Frame::decode(&reset).unwrap();
    assert_eq!(frame.stream_id, id);
    assert_eq!(frame.parse_status().unwrap().code, Code::ResourceExhausted);
    for _ in 0..MAX_QUEUED_FRAMES {
        assert!(matches!(rx.next().await, Some(StreamEvent::Data(_))));
    }
    assert!(matches!(rx.next().await,Some(StreamEvent::Rst(s)) if s.code==Code::ResourceExhausted));
    assert!(rx.next().await.is_none());
    let (ok, mut next) = ep.open_stream();
    for f in [
        Frame::data(id, vec![9]),
        Frame::data(ok, vec![1]),
        Frame::trailers(ok, &Status::ok()).unwrap(),
    ] {
        b.send(f.encode().unwrap()).await.unwrap();
    }
    assert!(matches!(next.next().await, Some(StreamEvent::Data(d)) if d[..]==[1]));
    assert!(matches!(next.next().await, Some(StreamEvent::Trailers(s)) if s.is_ok()));
    drop(b);
    read.await.unwrap();
}

#[tokio::test]
async fn reset_or_disconnect_drops_suspended_unary_without_more_input() {
    for reset in [true, false] {
        let (a, b) = loopback_pair();
        let ep = Endpoint::new(Arc::new(a), StreamIdParity::Even);
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        ep.register_handler(
            "/demo/Idle".into(),
            Arc::new(move |_call| {
                let tx = tx.clone();
                Box::pin(async move {
                    let (guard, dropped) = tokio::sync::oneshot::channel::<()>();
                    tx.send(dropped).await.unwrap();
                    let _guard = guard;
                    std::future::pending().await
                })
            }),
        );
        let read = tokio::spawn(ep.run());
        let frame = Frame::headers(
            1,
            &Headers {
                path: Some("/demo/Idle".into()),
                metadata: Default::default(),
            },
        )
        .unwrap();
        b.send(frame.encode().unwrap()).await.unwrap();
        let dropped = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        if reset {
            b.send(
                Frame::rst(1, &Status::cancelled("done"))
                    .unwrap()
                    .encode()
                    .unwrap(),
            )
            .await
            .unwrap();
            assert!(timeout(Duration::from_secs(2), dropped)
                .await
                .unwrap()
                .is_err());
            drop(b);
        } else {
            drop(b);
            assert!(timeout(Duration::from_secs(2), dropped)
                .await
                .unwrap()
                .is_err());
        }
        read.await.unwrap();
    }
}

#[test]
fn http_message_batches_have_bounded_complete_frames() {
    use grpc_dc::http2::{lpm, LpmParser};
    let mut parser = LpmParser::default();
    let data = lpm(b"hello");
    assert!(parser.push(&data[..4]).unwrap().is_empty());
    assert!(parser.finish().is_err());
    assert!(parser.push(&data[4..7]).unwrap().is_empty());
    assert!(parser.finish().is_err());
    assert_eq!(parser.push(&data[7..]).unwrap()[0], b"hello"[..]);
    parser.finish().unwrap();
    assert!(parser.push(&[2, 0, 0, 0, 0]).is_err());
    let batch = vec![0; (MAX_QUEUED_FRAMES + 1) * 5];
    assert_eq!(
        LpmParser::default().push(&batch).unwrap_err().code,
        Code::ResourceExhausted
    );
}

#[cfg(feature = "connect")]
#[tokio::test]
async fn generated_connect_transport_preserves_deadline_headers_and_trailers() {
    use grpc_dc::connect_server::{connect_client_transport, connect_server_transport};
    use grpc_dc::server::unary_method;
    use grpc_dc::{CallOptions, Channel, Metadata, Server, ServiceDef};
    use std::sync::Mutex;
    let binding = br#"{"version":1,"transport":"connect","methods":[{"path":"/demo/Echo","kind":"unary"},{"path":"/demo/Missing","kind":"unary"}]}"#;
    let (a, b) = loopback_pair();
    let client = Channel::new(connect_client_transport(Arc::new(a), binding).unwrap());
    let service = ServiceDef::new(
        "demo",
        vec![unary_method("Echo", |req: Vec<u8>, ctx| async move {
            assert_eq!(ctx.metadata["x-job"], "interactive");
            assert!(ctx.time_remaining().unwrap() <= Duration::from_secs(2));
            ctx.set_headers(Metadata::from([("x-start".into(), "good".into())]));
            ctx.set_trailers(Metadata::from([("x-end".into(), "done".into())]));
            Ok(req)
        })],
    );
    let server = Server::serve_handle(connect_server_transport(Arc::new(b)), vec![service]);
    let (tx, mut signals) = tokio::sync::mpsc::channel(8);
    server.set_monitor(Some(grpc_dc::endpoint::monitor_to(Arc::new(move |s| {
        tx.try_send(s).unwrap();
    }))));
    let initial = Arc::new(Mutex::new(Metadata::new()));
    let trailing = Arc::new(Mutex::new(Metadata::new()));
    let options = CallOptions::with_timeout(Duration::from_secs(2))
        .metadata(Metadata::from([("x-job".into(), "interactive".into())]))
        .capture_headers(initial.clone())
        .capture_trailers(trailing.clone());
    let response: Vec<u8> = client
        .unary_with_options("/demo/Echo", vec![1, 2], options)
        .await
        .unwrap();
    assert_eq!(response, vec![1, 2]);
    assert_eq!(initial.lock().unwrap()["x-start"], "good");
    assert_eq!(trailing.lock().unwrap()["x-end"], "done");
    assert!(signals
        .try_recv()
        .unwrap()
        .trim_end()
        .ends_with("/demo/Echo"));
    assert!(signals.try_recv().unwrap().trim_end().ends_with("OK"));
    let missing = client
        .unary_with_options::<Vec<u8>, Vec<u8>>(
            "/demo/Missing",
            vec![],
            CallOptions::with_timeout(Duration::from_secs(2)),
        )
        .await;
    assert_eq!(missing.unwrap_err().code, Code::Unimplemented);
}
