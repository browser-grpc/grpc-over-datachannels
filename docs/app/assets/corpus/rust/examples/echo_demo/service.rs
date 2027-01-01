//! Shared four-mode Echo service. Transport examples reflect every input.
//! The demo also exercises errors, metadata and caller-supplied delays.
use crate::{pb, stub::Echo};
use futures_util::{StreamExt, TryStreamExt};
use grpc_dc::{CallCtx, RequestStream, ResponseStream, Status};

#[derive(Clone, Copy, Default)]
pub enum EchoService {
    #[default]
    Plain,
    Demo,
}

#[grpc_dc::async_trait]
impl Echo for EchoService {
    async fn unary(&self, req: pb::EchoRequest, ctx: CallCtx) -> Result<pb::EchoResponse, Status> {
        if matches!(self, Self::Plain) {
            return Ok(pb::EchoResponse {
                message: format!("echo: {}", req.message),
                ..Default::default()
            });
        }
        if req.delay_ms > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(req.delay_ms as u64)).await;
        }
        if req.message == "fail" {
            return Err(Status::invalid_argument("asked to fail"));
        }
        let suffix = ctx
            .metadata
            .get("x-echo")
            .map(|v| format!(" [{v}]"))
            .unwrap_or_default();
        Ok(pb::EchoResponse {
            message: format!("echo: {}{}", req.message, suffix),
            index: 0,
            ..Default::default()
        })
    }

    async fn server_stream(
        &self,
        req: pb::EchoRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        if matches!(self, Self::Demo) && req.message == "fail" {
            return Err(Status::invalid_argument("asked to fail"));
        }
        let responses = (0..req.count.max(0)).map(move |i| {
            Ok(pb::EchoResponse {
                message: req.message.clone(),
                index: i,
                ..Default::default()
            })
        });
        Ok(Box::pin(futures_util::stream::iter(responses)))
    }

    async fn client_stream(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<pb::EchoResponse, Status> {
        let parts: Vec<String> = reqs.map_ok(|r| r.message).try_collect().await?;
        Ok(pb::EchoResponse {
            message: parts.join("+"),
            index: parts.len() as i32,
            ..Default::default()
        })
    }

    async fn bidi(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let demo = matches!(self, Self::Demo);
        let stream =
            futures_util::stream::unfold((reqs, 0i32), move |(mut reqs, mut index)| async move {
                match reqs.next().await {
                    Some(Ok(req)) if demo && req.message == "fail" => Some((
                        Err(Status::invalid_argument("asked to fail")),
                        (reqs, index),
                    )),
                    Some(Ok(req)) => {
                        let resp = pb::EchoResponse {
                            message: req.message,
                            index,
                            ..Default::default()
                        };
                        index += 1;
                        Some((Ok(resp), (reqs, index)))
                    }
                    Some(Err(e)) => Some((Err(e), (reqs, index))),
                    None => None,
                }
            });
        Ok(Box::pin(stream))
    }
}
