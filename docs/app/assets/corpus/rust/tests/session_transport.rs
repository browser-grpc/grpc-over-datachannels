// SPDX-License-Identifier: Apache-2.0
#![cfg(feature = "connect")]

use bytes::Bytes;
use grpc_dc::session_transport::SessionTransport;
use grpc_dc::wire_gen::frame_type::{HEADERS, RST};
use grpc_dc::{async_trait, loopback_pair, Code, DcTransport, Frame, Status};
use std::sync::Arc;
use std::time::Duration;

fn open(id: u32) -> Frame {
    Frame::new(HEADERS, id, r#"{"path":"/svc/Echo"}"#)
}

async fn read(t: &dyn DcTransport) -> Frame {
    let bytes = tokio::time::timeout(Duration::from_secs(2), t.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    Frame::decode(&bytes).unwrap()
}

#[tokio::test]
async fn rejection_is_local_to_one_call_and_late_data_is_ignored() {
    let (a, b) = loopback_pair();
    let server = SessionTransport::new(Arc::new(a), true, 1).unwrap();
    b.send_frame(open(1)).await.unwrap();
    assert_eq!(read(&server).await, open(1));
    b.send_frame(open(3)).await.unwrap();
    let reset = read(&server).await;
    assert_eq!(reset, read(&b).await);
    assert_eq!((reset.frame_type, reset.stream_id), (RST, 3));
    assert_eq!(reset.parse_status().unwrap().code, Code::ResourceExhausted);

    b.send_frame(Frame::half_close(1)).await.unwrap();
    assert_eq!(read(&server).await, Frame::half_close(1));
    let response = Frame::data(1, "hi");
    server.send_frame(response.clone()).await.unwrap();
    assert_eq!(read(&b).await, response);
    let done = Frame::trailers(1, &Status::ok()).unwrap();
    server.send_frame(done.clone()).await.unwrap();
    assert_eq!(read(&b).await, done);
    b.send_frame(Frame::data(1, "late")).await.unwrap();
    b.send_frame(open(5)).await.unwrap();
    assert_eq!(read(&server).await, open(5));

    let mut malformed = Frame::data(5, "x").encode().unwrap().to_vec();
    malformed.pop();
    b.send(malformed.into()).await.unwrap();
    let reset = read(&server).await;
    assert_eq!(reset, read(&b).await);
    assert_eq!(reset.parse_status().unwrap().code, Code::InvalidArgument);
    b.send_frame(open(7)).await.unwrap();
    assert_eq!(read(&server).await, open(7));
}

#[tokio::test]
async fn response_cannot_send_headers_after_data() {
    let (a, b) = loopback_pair();
    let client = SessionTransport::new(Arc::new(a), false, 1).unwrap();
    client.send(open(7).encode().unwrap()).await.unwrap();
    assert_eq!(read(&b).await, open(7));
    b.send_frame(Frame::data(7, "")).await.unwrap();
    assert_eq!(read(&client).await, Frame::data(7, ""));
    b.send_frame(open(7)).await.unwrap();
    let reset = read(&client).await;
    assert_eq!(reset, read(&b).await);
    assert_eq!(reset.parse_status().unwrap().code, Code::Internal);
    client.send_frame(open(9)).await.unwrap();
    assert_eq!(read(&b).await, open(9));
}

struct SplitOnly;
#[async_trait]
impl DcTransport for SplitOnly {
    async fn send(&self, _: Bytes) -> Result<(), Status> {
        panic!("coalesced send")
    }
    async fn next(&self) -> Option<Result<Bytes, Status>> {
        None
    }
    fn send_parts(
        &self,
        header: [u8; grpc_dc::codec::HEADER_LEN],
        data: Bytes,
    ) -> futures_util::future::BoxFuture<'_, Result<(), Status>> {
        Box::pin(async move {
            match header[4] {
                1 => std::future::pending().await,
                3 => Err(Status::unavailable("broken pipe")),
                5 => {
                    if header[0] != HEADERS {
                        assert_eq!(data.as_ref(), b"separate");
                    }
                    Ok(())
                }
                _ => panic!("unexpected stream"),
            }
        })
    }
}

#[tokio::test]
async fn split_sends_keep_backpressure_and_restore_slots_on_failure_or_drop() {
    let client = SessionTransport::new(Arc::new(SplitOnly), false, 1).unwrap();
    let mut blocked = client.send_frame(open(1));
    assert!(futures_util::poll!(&mut blocked).is_pending());
    drop(blocked);
    let err = client.send_frame(open(3)).await.unwrap_err();
    assert_eq!(err.code, Code::Unavailable);
    client.send_frame(open(5)).await.unwrap();
    client.send_frame(Frame::data(5, "separate")).await.unwrap();
}

#[tokio::test]
async fn protobuf_checks_both_directions_without_changing_valid_bytes() {
    let (a, b) = loopback_pair();
    let server = SessionTransport::new(Arc::new(a), true, 1)
        .unwrap()
        .check_protobuf()
        .unwrap();
    for id in [1, 3] {
        b.send_frame(open(id)).await.unwrap();
        assert_eq!(read(&server).await, open(id));
        for data in [b"".as_slice(), &[8, 129, 0], &[10, 2, 0, 255]] {
            let frame = Frame::data(id, data);
            b.send_frame(frame.clone()).await.unwrap();
            assert_eq!(read(&server).await, frame);
            server.send_frame(frame.clone()).await.unwrap();
            assert_eq!(read(&b).await, frame);
        }
        let malformed = Frame::data(id, &[10, 2, 1][..]);
        if id == 1 {
            b.send_frame(malformed).await.unwrap();
            let reset = read(&server).await;
            assert_eq!(reset, read(&b).await);
            assert_eq!(reset.parse_status().unwrap().code, Code::InvalidArgument);
        } else {
            let err = server.send_frame(malformed).await.unwrap_err();
            assert_eq!(err.code, Code::InvalidArgument);
            assert_eq!(
                read(&b).await.parse_status().unwrap().code,
                Code::InvalidArgument
            );
        }
    }
}
