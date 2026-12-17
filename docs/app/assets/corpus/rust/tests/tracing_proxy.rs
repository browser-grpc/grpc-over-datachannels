// Exercise both proxy directions on one loopback channel, without network listeners.
use futures_util::StreamExt;
use grpc_dc::{
    http2::{accept_h2, proxy, H2ClientConn, H2Event},
    loopback_pair, status, Endpoint, StreamIdParity,
};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Observer {
    starts: Mutex<Vec<(String, String, String)>>,
    ends: Mutex<Vec<String>>,
}

impl status::Tracer for Observer {
    fn on_start(&self, kind: &str, _: &str, _: &str, id: &str, parent: &str) {
        self.starts
            .lock()
            .unwrap()
            .push((kind.into(), id.into(), parent.into()));
    }

    fn on_end(&self, _: &str, _: &str, _: &str, id: &str, outcome: &str, _: f64) {
        self.ends.lock().unwrap().push(format!("{id}:{outcome}"));
    }
}

#[tokio::test]
async fn proxy_chain() {
    tokio::time::timeout(std::time::Duration::from_secs(5), round_trip())
        .await
        .unwrap();
}

async fn round_trip() {
    let observer = Arc::new(Observer::default());
    status::set_tracer(Some(observer.clone()));
    let (a, b) = loopback_pair();
    let ep = Endpoint::new(Arc::new(a), StreamIdParity::Odd);
    tokio::spawn(ep.clone().run());
    let (client, ingress) = tokio::io::duplex(65536);
    tokio::spawn(proxy::serve_h2_connection(ingress, ep));
    let client = H2ClientConn::from_stream(client).await.unwrap();
    let (egress, backend) = tokio::io::duplex(65536);
    let upstream = Arc::new(H2ClientConn::from_stream(egress).await.unwrap());
    tokio::spawn(proxy::serve_dc_to_http2_conn(
        Arc::new(b),
        upstream,
        "local",
    ));
    let mut backend = accept_h2(backend).await.unwrap();

    for flags in ["01", "00"] {
        let trace = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let parent = "bbbbbbbbbbbbbbbb";
        let request = client.open_stream();
        request
            .send_headers(
                vec![
                    (":method".into(), "POST".into()),
                    (":path".into(), "/echo.Echo/Unary".into()),
                    ("traceparent".into(), format!("00-{trace}-{parent}-{flags}")),
                ],
                true,
            )
            .unwrap();
        let stream = backend.incoming.next().await.unwrap();
        let Some(H2Event::Headers { headers, .. }) = stream.next_event().await else {
            panic!("expected backend headers")
        };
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
        assert_eq!(starts.len(), 3);
        assert_eq!(
            starts.iter().map(|s| s.0.as_str()).collect::<Vec<_>>(),
            ["proxy", "server", "proxy"]
        );
        assert_eq!(starts[0].2, parent);
        assert_eq!(starts[1].2, starts[0].1);
        assert_eq!(starts[2].2, starts[1].1);
        if incoming.sampled {
            assert_eq!(incoming.span_id, starts[2].1);
        }
        let ends = observer.ends.lock().unwrap();
        assert_eq!(ends.len(), 3);
        for (_, id, _) in starts.iter() {
            assert!(ends.contains(&format!("{id}:OK")));
        }
    }
    status::set_tracer(None);
}
