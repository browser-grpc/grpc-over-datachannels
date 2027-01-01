//! Interop harness: grpc.testing.TestService + xds ORCA
//! OpenRcaService over the generated Rust Server, stdio
//! transport. Spawned by the bridge (`bridge.mjs http2-to-dc
//! --target-cmd`) so the official grpc-java interop client can
//! grade this server through the proxy; see
//! rust/tests/interop_oracle.rs.
//!
//! Semantics mirror python/tests/interop_service.py (the
//! reference TestServiceImpl behavior the interop cases grade).

#[path = "pb_glue.rs"]
mod pb;

#[path = "../../gen/test_grpc_dc.rs"]
mod test_stub;

#[path = "../../gen/orca_grpc_dc.rs"]
mod orca_stub;

use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::TryStreamExt;
use grpc_dc::{
    CallCtx, DcTransport, Metadata, RequestStream, ResponseStream, Server, Status,
};
use std::sync::{Arc, Mutex};

fn maybe_fail(status: &Option<Box<pb::EchoStatus>>) -> Result<(), Status> {
    if let Some(s) = status {
        if s.code != 0 || !s.message.is_empty() {
            return Err(Status::from_code_u32(s.code as u32, s.message.clone()));
        }
    }
    Ok(())
}

fn echo_metadata(ctx: &CallCtx) {
    if let Some(v) = ctx.metadata.get("x-grpc-test-echo-initial") {
        let mut md = Metadata::new();
        md.insert("x-grpc-test-echo-initial".into(), v.clone());
        ctx.set_headers(md);
    }
    if let Some(v) = ctx.metadata.get("x-grpc-test-echo-trailing-bin") {
        let mut md = Metadata::new();
        md.insert("x-grpc-test-echo-trailing-bin".into(), v.clone());
        ctx.set_trailers(md);
    }
}

fn set_orca_trailer(ctx: &CallCtx, report: &pb::OrcaLoadReport) {
    let mut md = Metadata::new();
    md.insert(
        "endpoint-load-metrics-bin".into(),
        STANDARD.encode(pb::OrcaLoadReport::encode(report)),
    );
    ctx.set_trailers(md);
}

/// Compression interop (server direction): the proxy surfaces
/// the declared encoding as metadata; expect_compressed fails
/// without it, response_compressed declares gzip back.
fn compression_checks(
    ctx: &CallCtx,
    expect: &Option<Box<pb::BoolValue>>,
    response_compressed: &Option<Box<pb::BoolValue>>,
) -> Result<(), Status> {
    if expect.as_ref().is_some_and(|b| b.value)
        && ctx.metadata.get("grpc-encoding").map(String::as_str) != Some("gzip")
    {
        return Err(Status::invalid_argument(
            "expected compressed request, got uncompressed",
        ));
    }
    if response_compressed.as_ref().is_some_and(|b| b.value) {
        let mut md = Metadata::new();
        md.insert("grpc-encoding".into(), "gzip".into());
        ctx.set_headers(md);
    }
    Ok(())
}

fn unary_response(req: &pb::SimpleRequest) -> Result<pb::SimpleResponse, Status> {
    maybe_fail(&req.response_status)?;
    Ok(pb::SimpleResponse {
        payload: Some(Box::new(pb::Payload {
            r#type: req.response_type,
            body: response_body(req.response_size)?,
            ..Default::default()
        })),
        ..Default::default()
    })
}

fn response_body(size: i32) -> Result<Vec<u8>, Status> {
    let n = size.max(0) as usize;
    if n > grpc_dc::codec::MAX_DATA_PAYLOAD {
        return Err(Status::new(grpc_dc::Code::ResourceExhausted, "response exceeds message limit"));
    }
    Ok(vec![0; n])
}

// Retain only the response plan. Payloads are built on demand, even
// for a half-duplex request that must finish before the first reply.
fn plan(req: pb::StreamingOutputCallRequest) -> impl Iterator<Item = (pb::PayloadType, i32)> {
    let kind = req.response_type;
    req.response_parameters.into_iter().map(move |p| (kind, p.size))
}

fn response_stream(
    items: impl Iterator<Item = (pb::PayloadType, i32)> + Send + 'static,
) -> ResponseStream<pb::StreamingOutputCallResponse> {
    Box::pin(futures_util::stream::iter(items.map(|(kind, size)| {
        Ok(pb::StreamingOutputCallResponse {
            payload: Some(Box::new(pb::Payload {
                r#type: kind,
                body: response_body(size)?,
                ..Default::default()
            })),
            ..Default::default()
        })
    })))
}

struct TestServiceImpl {
    oob: Arc<Mutex<Option<pb::OrcaLoadReport>>>,
}

#[async_trait]
impl test_stub::TestService for TestServiceImpl {
    async fn empty_call(&self, _req: pb::Empty, ctx: CallCtx) -> Result<pb::Empty, Status> {
        echo_metadata(&ctx);
        Ok(pb::Empty::default())
    }

    async fn unary_call(
        &self,
        req: pb::SimpleRequest,
        ctx: CallCtx,
    ) -> Result<pb::SimpleResponse, Status> {
        echo_metadata(&ctx);
        compression_checks(&ctx, &req.expect_compressed, &req.response_compressed)?;
        if let Some(r) = &req.orca_per_query_report {
            set_orca_trailer(
                &ctx,
                &pb::OrcaLoadReport {
                    cpu_utilization: r.cpu_utilization,
                    mem_utilization: r.memory_utilization,
                    request_cost: r.request_cost.clone(),
                    utilization: r.utilization.clone(),
                    ..Default::default()
                },
            );
        } else if let Some(report) = self.oob.lock().unwrap().clone() {
            set_orca_trailer(&ctx, &report);
        }
        unary_response(&req)
    }

    async fn cacheable_unary_call(
        &self,
        req: pb::SimpleRequest,
        ctx: CallCtx,
    ) -> Result<pb::SimpleResponse, Status> {
        echo_metadata(&ctx);
        maybe_fail(&req.response_status)?;
        Ok(pb::SimpleResponse {
            payload: req.payload.clone(),
            ..Default::default()
        })
    }

    async fn streaming_output_call(
        &self,
        req: pb::StreamingOutputCallRequest,
        ctx: CallCtx,
    ) -> Result<ResponseStream<pb::StreamingOutputCallResponse>, Status> {
        echo_metadata(&ctx);
        maybe_fail(&req.response_status)?;
        Ok(response_stream(plan(req)))
    }

    async fn streaming_input_call(
        &self,
        reqs: RequestStream<pb::StreamingInputCallRequest>,
        ctx: CallCtx,
    ) -> Result<pb::StreamingInputCallResponse, Status> {
        echo_metadata(&ctx);
        let mut total: i32 = 0;
        let mut reqs = reqs;
        while let Some(req) = reqs.try_next().await? {
            if req.expect_compressed.as_ref().is_some_and(|b| b.value)
                && ctx.metadata.get("grpc-encoding").map(String::as_str) != Some("gzip")
            {
                return Err(Status::invalid_argument(
                    "expected compressed request, got uncompressed",
                ));
            }
            if let Some(p) = &req.payload {
                total += p.body.len() as i32;
            }
        }
        Ok(pb::StreamingInputCallResponse {
            aggregated_payload_size: total,
            ..Default::default()
        })
    }

    async fn full_duplex_call(
        &self,
        reqs: RequestStream<pb::StreamingOutputCallRequest>,
        ctx: CallCtx,
    ) -> Result<ResponseStream<pb::StreamingOutputCallResponse>, Status> {
        echo_metadata(&ctx);
        let oob = self.oob.clone();
        let stream = reqs.map_ok(move |req| {
            if let Some(r) = &req.orca_oob_report {
                *oob.lock().unwrap() = Some(pb::OrcaLoadReport {
                    cpu_utilization: r.cpu_utilization,
                    mem_utilization: r.memory_utilization,
                    utilization: r.utilization.clone(),
                    ..Default::default()
                });
            }
            if let Err(status) = maybe_fail(&req.response_status) {
                return Box::pin(futures_util::stream::iter([Err(status)]))
                    as ResponseStream<pb::StreamingOutputCallResponse>;
            }
            response_stream(plan(req))
        }).try_flatten();
        Ok(Box::pin(stream))
    }

    async fn half_duplex_call(
        &self,
        reqs: RequestStream<pb::StreamingOutputCallRequest>,
        ctx: CallCtx,
    ) -> Result<ResponseStream<pb::StreamingOutputCallResponse>, Status> {
        echo_metadata(&ctx);
        let mut reqs = reqs;
        let mut items = Vec::new();
        while let Some(req) = reqs.try_next().await? {
            maybe_fail(&req.response_status)?;
            if req.response_parameters.len() > grpc_dc::endpoint::MAX_QUEUED_FRAMES - items.len() {
                return Err(Status::new(grpc_dc::Code::ResourceExhausted, "too many pending responses"));
            }
            items.extend(plan(req));
        }
        Ok(response_stream(items.into_iter()))
    }

    async fn unimplemented_call(
        &self,
        _req: pb::Empty,
        _ctx: CallCtx,
    ) -> Result<pb::Empty, Status> {
        Err(Status::unimplemented("not implemented"))
    }
}

struct OpenRcaServiceImpl {
    oob: Arc<Mutex<Option<pb::OrcaLoadReport>>>,
}

#[async_trait]
impl orca_stub::OpenRcaService for OpenRcaServiceImpl {
    async fn stream_core_metrics(
        &self,
        _req: pb::OrcaLoadReportRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::OrcaLoadReport>, Status> {
        let oob = self.oob.clone();
        let stream = futures_util::stream::unfold((), move |()| {
            let oob = oob.clone();
            async move {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                let report = oob.lock().unwrap().clone().unwrap_or_default();
                Some((Ok(report), ()))
            }
        });
        Ok(Box::pin(stream))
    }
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let oob = Arc::new(Mutex::new(None));
    let transport: Arc<dyn DcTransport> = Arc::new(grpc_dc::stdio_dc());
    Server::serve(
        transport,
        vec![
            test_stub::test_service_service(Arc::new(TestServiceImpl { oob: oob.clone() })),
            orca_stub::open_rca_service_service(Arc::new(OpenRcaServiceImpl { oob })),
        ],
    )
    .await;
}
