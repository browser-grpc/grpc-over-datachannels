// Exercise both proxy directions on one loopback channel, without network listeners.
use futures_util::StreamExt;
use grpc_dc::{
    http2::{accept_h2, proxy, H2ClientConn, H2Event, H2Scheme},
    loopback_pair, status, Endpoint, StreamIdParity,
};
use std::sync::Arc;

#[path = "oracle_support/trace.rs"]
mod trace;
use trace::Recorder;

#[tokio::test]
async fn proxy_chain() {
    for scheme in [
        H2Scheme::Http,
        H2Scheme::from_tls_alpn(Some(b"h2")).unwrap(),
    ] {
        tokio::time::timeout(std::time::Duration::from_secs(5), round_trip(scheme))
            .await
            .unwrap();
    }
}

#[test]
fn tls_requires_negotiated_http2() {
    assert_eq!(
        H2Scheme::from_tls_alpn(Some(b"h2")).unwrap(),
        H2Scheme::Https
    );
    for protocol in [None, Some(b"".as_slice()), Some(b"http/1.1"), Some(b"h2c")] {
        assert!(H2Scheme::from_tls_alpn(protocol).is_err());
    }
}

async fn round_trip(scheme: H2Scheme) {
    let observer = Arc::new(Recorder::default());
    status::set_tracer(Some(observer.clone()));
    let (a, b) = loopback_pair();
    let ep = Endpoint::new(Arc::new(a), StreamIdParity::Odd);
    tokio::spawn(ep.clone().run());
    let (client, ingress) = tokio::io::duplex(65536);
    tokio::spawn(proxy::serve_h2_connection(ingress, ep));
    let client = H2ClientConn::from_stream(client).await.unwrap();
    let (egress, backend) = tokio::io::duplex(65536);
    let upstream = Arc::new(
        match scheme {
            H2Scheme::Http => H2ClientConn::from_stream(egress).await,
            H2Scheme::Https => H2ClientConn::from_stream_with_scheme(egress, scheme).await,
        }
        .unwrap(),
    );
    tokio::spawn(proxy::serve_dc_to_http2_conn(
        Arc::new(b),
        upstream,
        "local",
    ));
    let mut backend = accept_h2(backend).await.unwrap();

    for flags in ["01", "00"] {
        observer.clear();
        let trace = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let parent = "bbbbbbbbbbbbbbbb";
        let request = client.open_stream();
        request
            .send_headers(
                vec![
                    (":method".into(), "POST".into()),
                    (":path".into(), "/echo.Echo/Unary".into()),
                    (":scheme".into(), "http".into()),
                    ("traceparent".into(), format!("00-{trace}-{parent}-{flags}")),
                ],
                true,
            )
            .unwrap();
        let stream = backend.incoming.next().await.unwrap();
        let Some(H2Event::Headers { headers, .. }) = stream.next_event().await else {
            panic!("expected backend headers")
        };
        let schemes: Vec<_> = headers
            .iter()
            .filter(|(k, _)| k == ":scheme")
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(
            schemes,
            [if scheme == H2Scheme::Https {
                "https"
            } else {
                "http"
            }]
        );
        let forwarded = grpc_dc::http2::metadata_from_h2(&headers);
        let incoming = status::parse_traceparent(forwarded.get("traceparent")).unwrap();
        assert_eq!(incoming.trace_id, trace);
        assert_eq!(incoming.sampled, flags == "01");
        assert_ne!(incoming.span_id, parent);
        stream
            .send_headers(
                vec![
                    (":status".into(), "200".into()),
                    ("grpc-status".into(), "0".into()),
                ],
                true,
            )
            .unwrap();
        loop {
            let event = request.next_event().await.unwrap();
            if matches!(
                event,
                H2Event::Headers {
                    end_stream: true,
                    ..
                }
            ) {
                break;
            }
        }
        let starts = observer.starts.lock().unwrap();
        if !incoming.sampled {
            assert!(starts.is_empty());
            assert!(observer.ends.lock().unwrap().is_empty());
            assert!(observer.links.lock().unwrap().is_empty());
            continue;
        }
        assert_eq!(starts.len(), 3);
        assert_eq!(
            starts.iter().map(|s| s.0.as_str()).collect::<Vec<_>>(),
            ["proxy", "server", "proxy"]
        );
        assert_eq!(starts[0].4, parent);
        assert_eq!(starts[1].4, starts[0].3);
        assert_eq!(starts[2].4, starts[1].3);
        assert_eq!(incoming.span_id, starts[2].3);
        let ends = observer.ends.lock().unwrap();
        assert_eq!(ends.len(), 3);
        let links = observer.links.lock().unwrap();
        assert_eq!(links.len(), 2);
        for i in [0, 2] {
            let (trace, _, sample) = links.iter().find(|l| l.1 == starts[i].3).unwrap();
            assert_eq!(trace, &starts[i].2);
            assert!(sample.link.sctp.is_none() && sample.link.tcp.is_none());
            assert_eq!(sample.link.http2, Some(sample.wire.totals));
            assert!(sample.wire.bytes_received > 0 && sample.wire.bytes_sent > 0);
        }
        for start in starts.iter() {
            assert!(ends.iter().any(|e| e.3 == start.3 && e.4 == "OK"));
        }
    }

    // A client can still abandon a response after it half-closed its
    // request. Wait until the far server has seen END_STREAM first.
    for headers_only in [true, false] {
        observer.clear();
        let request = client.open_stream();
        request
            .send_headers(
                vec![
                    (":method".into(), "POST".into()),
                    (":path".into(), "/echo.Echo/Unary".into()),
                ],
                headers_only,
            )
            .unwrap();
        if !headers_only {
            request
                .send_data(grpc_dc::http2::lpm(&[]), true)
                .await
                .unwrap();
        }
        let far = backend.incoming.next().await.unwrap();
        loop {
            match far.next_event().await.unwrap() {
                H2Event::Data {
                    end_stream: true, ..
                } => break,
                H2Event::Headers { .. } | H2Event::Data { .. } => {}
                _ => panic!("upstream request terminated unexpectedly"),
            }
        }
        let cancel = grpc_dc::http2::error_h2::CANCEL;
        request.reset(cancel);
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), far.next_event())
            .await
            .expect("half-closed HTTP/2 request must still forward cancellation");
        assert!(matches!(event, Some(H2Event::Rst(code)) if code == cancel));
        while observer.ends.lock().unwrap().len() < 3 {
            tokio::task::yield_now().await;
        }
        let ends = observer.ends.lock().unwrap();
        assert_eq!(ends.len(), 3);
        assert!(ends.iter().all(|e| e.4 == "CANCELLED"), "{ends:?}");
        assert_eq!(observer.links.lock().unwrap().len(), 2);
    }
    status::set_tracer(None);
}
