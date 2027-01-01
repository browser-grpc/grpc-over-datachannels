//! Trace a generated stub through real WebRTC and the generated HTTP/2
//! wrapper to grpc-go, once over OS TCP and once over a virtual cable.
//! GRPC_DC_REQUIRE_ORACLE=1 makes a missing Go server a hard failure.

#[path = "../../../rust/tests/oracle_support/trace.rs"]
mod trace;
use futures_util::{stream, TryStreamExt};
use grpc_dc::{link_stats::LinkStats, CallOptions, Code, Metadata};
use std::sync::Mutex;
use trace::Recorder;

#[path = "../../../rust/examples/interop_server_stdio/pb_glue.rs"]
pub mod pb;

#[path = "../../../rust/gen/test_grpc_dc.rs"]
mod test_stub;

use dc_webrtc::dcep::ChannelParams;
use dc_webrtc::endpoint::EndpointEvent;
use dc_webrtc::peer::{Peer, PeerConfig};
pub mod support;
use grpc_dc::webrtc_transport::WebRtcDc;
use grpc_dc::{Channel, DcTransport};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::Duration;
use test_stub::TestServiceClient;

fn loopback_peer() -> Peer {
    Peer::new(PeerConfig {
        local_ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
        require_peer_certificate: true,
        certificate: None,
        session_resumption: false,
        session_ticket_key: None,
        resume_session: None,
        stun_servers: Vec::new(),
        turn_servers: Vec::new(),
    })
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn link_stats_and_trace_across_both_tcp_paths() {
    // The observer is global. Exercise both transports in one test.
    for every in [None, Some(0)] {
        tokio::time::timeout(Duration::from_secs(60), exercise(every))
            .await
            .expect("WebRTC/HTTP2 test timed out");
    }
}

async fn until(ready: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("waiting for shutdown or trace callback");
}

fn output(size: i32) -> pb::StreamingOutputCallRequest {
    pb::StreamingOutputCallRequest {
        response_parameters: vec![pb::ResponseParameters {
            size,
            ..Default::default()
        }],
        ..Default::default()
    }
}

async fn assert_trace(
    recorder: &Recorder,
    method: &str,
    status: Code,
    headers: Option<&Mutex<Metadata>>,
    expect_tcp: bool,
) {
    until(|| recorder.ends.lock().unwrap().len() >= 3).await;
    {
        let starts = recorder.starts.lock().unwrap();
        let ends = recorder.ends.lock().unwrap();
        assert_eq!(starts.len(), 3);
        assert_eq!(ends.len(), 3);
        let links = recorder.links.lock().unwrap();
        assert_eq!(links.len(), 1);
        let (trace, span, sample) = &links[0];
        assert_eq!((trace, span), (&starts[2].2, &starts[2].3));
        assert_eq!(sample.link.http2, Some(sample.wire.totals));
        assert!(sample.wire.bytes_received > 0 && sample.wire.bytes_sent > 0);
        assert!(sample.link.sctp.unwrap().chunks_received > 0);
        assert_eq!(sample.link.tcp.is_some(), expect_tcp);
        if let Some(tcp) = sample.link.tcp {
            assert!(tcp.frames_sent > 0 && tcp.frames_received > 0);
        }
        for (i, kind) in ["client", "server", "proxy"].into_iter().enumerate() {
            let (role, path, trace, span, parent) = &starts[i];
            assert_eq!(role, kind);
            assert_eq!(path, &format!("/grpc.testing.TestService/{method}"));
            assert_eq!(trace, &starts[0].2);
            assert_eq!(parent, if i == 0 { "" } else { &starts[i - 1].3 });
            let end = ends
                .iter()
                .find(|e| &e.3 == span)
                .expect("span has a matching end");
            assert_eq!((&end.0, &end.1, &end.2), (role, path, trace));
            assert_eq!(end.4, status.name(), "{kind} {method}");
            assert!(end.5.is_finite() && end.5 >= 0.0);
        }
        if let Some(headers) = headers {
            let headers = headers.lock().unwrap();
            let seen = grpc_dc::status::parse_traceparent(headers.get("x-grpc-test-traceparent"))
                .expect("grpc-go received the outgoing proxy header");
            assert_eq!(seen.trace_id, starts[2].2);
            assert_eq!(seen.span_id, starts[2].3);
            assert!(seen.sampled);
        }
    }
    recorder.clear();
}

async fn exercise(every: Option<u64>) {
    // SCTP leg: two real peers, client + wrapper channels.
    let mut offerer = loopback_peer();
    let mut answerer = loopback_peer();
    let offer = offerer.create_offer();
    let answer = answerer.handle_offer(&offer).unwrap();
    offerer.handle_answer(&answer).unwrap();
    let answerer_thread = std::thread::spawn(move || answerer.connect());
    let offerer_ep = Arc::new(offerer.connect().expect("offerer connect"));
    let answerer_ep = Arc::new(answerer_thread.join().unwrap().expect("answerer connect"));

    let client_channel = offerer_ep
        .open_channel(ChannelParams {
            label: "grpc".into(),
            ..Default::default()
        })
        .unwrap();
    let server_channel = {
        let ep = answerer_ep.clone();
        tokio::task::spawn_blocking(move || loop {
            match ep.recv_event_timeout(Duration::from_secs(10)) {
                Some(EndpointEvent::ChannelOpened { channel }) => break channel,
                Some(_) => continue,
                None => panic!("timed out waiting for grpc channel"),
            }
        })
        .await
        .unwrap()
    };

    let wrapper_transport_obj = WebRtcDc::new(answerer_ep.clone(), server_channel);
    let wrapper_transport: Arc<dyn DcTransport> = Arc::new(wrapper_transport_obj);
    let Some(backend) = support::Backend::start(wrapper_transport, every, true).await else {
        return;
    };
    let h2 = &backend.h2;
    let dc = Arc::new(WebRtcDc::new(offerer_ep.clone(), client_channel));
    let client = TestServiceClient::new(Channel::new(dc.clone()));
    let snapshot = || dc.link_stats().merge(h2.link_stats());
    let recorder = Arc::new(Recorder::default());
    let headers = Arc::new(Mutex::new(Metadata::new()));
    let options = || {
        headers.lock().unwrap().clear();
        CallOptions::new().capture_headers(headers.clone())
    };
    let check = |method| assert_trace(&recorder, method, Code::Ok, Some(&headers), every.is_some());
    let baseline: LinkStats = snapshot();
    let wire = h2.wire_stats();
    grpc_dc::status::set_tracer(Some(recorder.clone()));

    let empty = client
        .empty_call_with_options(pb::Empty::default(), options())
        .await
        .unwrap();
    assert_eq!(empty, pb::Empty::default());
    check("EmptyCall").await;
    let first = snapshot().since(&baseline);
    assert_eq!(first.http2.unwrap().streams_opened, 1);
    assert!(first.sctp.unwrap().chunks_sent > 0);

    let mut req = output(137);
    req.response_parameters.push(pb::ResponseParameters {
        size: 55,
        ..Default::default()
    });
    let out = client
        .streaming_output_call_with_options(req, options())
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(body_sizes(out), [137, 55]);
    check("StreamingOutputCall").await;

    let input = [31, 107].map(|size| pb::StreamingInputCallRequest {
        payload: Some(Box::new(pb::Payload {
            body: vec![0; size],
            ..Default::default()
        })),
        ..Default::default()
    });
    let out = client
        .streaming_input_call_with_options(stream::iter(input), options())
        .await
        .unwrap();
    assert_eq!(out.aggregated_payload_size, 138);
    check("StreamingInputCall").await;

    let out = client
        .full_duplex_call_with_options(stream::iter([output(29), output(57)]), options())
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(body_sizes(out), [29, 57]);
    check("FullDuplexCall").await;

    let err = client
        .unimplemented_call(pb::Empty::default())
        .await
        .unwrap_err();
    assert_eq!(err.code, Code::Unimplemented);
    assert_trace(
        &recorder,
        "UnimplementedCall",
        err.code,
        None,
        every.is_some(),
    )
    .await;

    // Start a bidirectional call without sending any application data.
    // Wait for the proxy to open it, then drop the response without polling.
    let idle = client.full_duplex_call(stream::pending()).await.unwrap();
    until(|| h2.stats().streams_opened == wire.totals.streams_opened + 6).await;
    drop(idle);
    assert_trace(
        &recorder,
        "FullDuplexCall",
        Code::Cancelled,
        None,
        every.is_some(),
    )
    .await;
    until(|| {
        let end = h2.wire_stats();
        end.active_streams == 0 && end.resets_sent > wire.resets_sent
    })
    .await;

    // An unsampled call keeps its trace id and sampling flag on the wire,
    // without notifying the observer. A private call carries no trace at all.
    let mut unsampled = options();
    let parent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00";
    unsampled
        .metadata
        .insert("traceparent".into(), parent.into());
    client
        .empty_call_with_options(pb::Empty::default(), unsampled)
        .await
        .unwrap();
    let seen =
        grpc_dc::status::parse_traceparent(headers.lock().unwrap().get("x-grpc-test-traceparent"))
            .unwrap();
    assert_eq!(seen.trace_id, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert!(!seen.sampled);

    let mut private = options();
    private.metadata.insert("zk-proof".into(), "test".into());
    private.metadata.insert("zk-slot".into(), "0".into());
    client
        .empty_call_with_options(pb::Empty::default(), private)
        .await
        .unwrap();
    assert!(!headers
        .lock()
        .unwrap()
        .contains_key("x-grpc-test-traceparent"));
    assert!(recorder.starts.lock().unwrap().is_empty());
    assert!(recorder.ends.lock().unwrap().is_empty());
    assert!(recorder.links.lock().unwrap().is_empty());

    grpc_dc::status::set_tracer(None);
    client
        .empty_call_with_options(pb::Empty::default(), options())
        .await
        .unwrap();
    assert!(recorder.starts.lock().unwrap().is_empty());
    assert!(recorder.links.lock().unwrap().is_empty());
    assert!(!headers
        .lock()
        .unwrap()
        .contains_key("x-grpc-test-traceparent"));
    until(|| h2.wire_stats().active_streams == 0).await;
    let end = h2.wire_stats();
    assert_eq!(end.resets_sent - wire.resets_sent, 1);
    assert!(end.bytes_sent > wire.bytes_sent && end.bytes_received > wire.bytes_received);
    let final_stats = snapshot();
    let stats = final_stats.since(&baseline);
    let s = stats.sctp.unwrap();
    assert!(s.packets_sent > 0 && s.packets_received > 0 && s.chunks_received > 0);
    let h = stats.http2.unwrap();
    assert_eq!(h.streams_opened, 9);
    assert!(h.frames_sent > 0 && h.frames_received > 0);
    assert_eq!(stats.tcp.is_some(), every.is_some());
    if let Some(t) = stats.tcp {
        assert!(t.frames_sent > 0 && t.frames_received > 0);
        assert!(t.bytes_sent > 0 && t.bytes_received > 0);
        // The selected dialer waits for the TCP handshake to complete.
        assert!(final_stats.tcp.unwrap().syn_count >= 1);
    }
    println!(
        "{}: four traced modes, error, cancellation and recovery: {stats:?}",
        if every.is_some() { "smoltcp" } else { "kernel" }
    );
}

fn body_sizes(replies: Vec<pb::StreamingOutputCallResponse>) -> Vec<usize> {
    replies
        .into_iter()
        .map(|message| message.payload.unwrap().body.len())
        .collect()
}
