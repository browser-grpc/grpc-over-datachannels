//! Two real smoltcp endpoints over one in-process Ethernet cable. No
//! kernel TCP socket, relay or loopback backend participates in these RPCs.
#![cfg(all(unix, feature = "http2-tls"))]

#[path = "support/http2_echo.rs"]
mod fixture;

use fixture::{pb, request, stub, tls, Pair};
use futures_util::{stream, StreamExt, TryStreamExt};
use grpc_dc::{
    http2::{accept_h2_on, H2ClientConn},
    http2_tls, CallOptions, Code,
};
use std::{sync::Arc, time::Duration};
use tcp_sidecar::Sidecar;

// A fresh pair for each run keeps loss counters and observations independent.
fn links(drop_every: u64) -> impl Iterator<Item = (Sidecar, String)> {
    const ENDPOINTS: &[fn(&Sidecar) -> String] = &[
        |c| c.server_addr().to_string(),
        #[cfg(feature = "ipv6")]
        |c| c.server_addr_v6().to_string(),
    ];
    ENDPOINTS.iter().map(move |endpoint| {
        let cable = Sidecar::with_data_drop(drop_every);
        let address = endpoint(&cable);
        (cable, address)
    })
}

#[tokio::test]
async fn observed_connections_on_both_ends() {
    let id = tls::Identity::new();
    let server = http2_tls::Server::new(&id.cert, &id.key).unwrap();
    let client = http2_tls::Client::new("localhost", Some(&id.cert)).unwrap();
    for secure in [false, true] {
        for (cable, address) in links(0) {
            let pair = async {
                if secure {
                    tokio::try_join!(
                        client.http2_on(cable.dialer(), &address),
                        server.accept_http2_on(cable.listener())
                    )
                } else {
                    tokio::try_join!(
                        H2ClientConn::connect_on(cable.dialer(), &address),
                        accept_h2_on(cable.listener())
                    )
                }
            };
            let (out, incoming) = tokio::time::timeout(Duration::from_secs(10), pair)
                .await
                .unwrap()
                .unwrap();
            for counters in [out.link_stats(), incoming.link_stats()] {
                assert!(counters.tcp.unwrap().syn_count > 0);
                assert!(counters.http2.unwrap().frames_sent > 0);
                assert!(counters.sctp.is_none());
            }
        }
    }
}

#[tokio::test]
async fn both_ends_over_userspace_tcp() {
    let identity = tls::Identity::new();
    for secure in [false, true] {
        for drop_every in [0, 23] {
            for (cable, address) in links(drop_every) {
                let run = fixture::run(
                    cable.dialer(),
                    cable.listener(),
                    &address,
                    secure.then_some(&identity),
                    |pair| check(pair, secure, drop_every),
                );
                tokio::time::timeout(Duration::from_secs(45), run)
                    .await
                    .unwrap_or_else(|_| {
                        panic!("timeout: addr={address} tls={secure} drop_every={drop_every}")
                    });
            }
        }
    }
}

async fn check(Pair { echo, h2, server }: Pair, secure: bool, drop_every: u64) {
    let (tx, mut completed) = tokio::sync::mpsc::unbounded_channel();
    server.set_monitor(Some(Arc::new(move |path| {
        let tx = tx.clone();
        let path = path.to_owned();
        Box::new(move |status| {
            tx.send((path, status.to_owned())).unwrap();
        })
    })));
    let large = "x".repeat(65536);
    let response = echo.unary(request(&large, 0)).await.unwrap();
    assert_eq!(response.message, format!("echo: {large}"));
    let ticks: Vec<_> = echo
        .server_stream(request("tick", 3))
        .await
        .unwrap()
        .map_ok(|v| v.index)
        .try_collect()
        .await
        .unwrap();
    assert_eq!(ticks, [0, 1, 2]);
    let requests = || stream::iter([request("a", 0), request("b", 0)]);
    let join = echo.client_stream(requests()).await.unwrap();
    assert_eq!(join.message, "a+b");
    let msgs: Vec<_> = echo
        .bidi(requests())
        .await
        .unwrap()
        .map_ok(|m| m.message)
        .try_collect()
        .await
        .unwrap();
    assert_eq!(msgs, ["a", "b"]);
    assert_eq!(
        echo.unary(request("fail", 0)).await.err().unwrap().code,
        Code::InvalidArgument
    );
    for want in ["OK", "OK", "OK", "OK", Code::InvalidArgument.name()] {
        assert_eq!(completed.recv().await.unwrap().1, want);
    }

    // Cancel an unfinished bidi after reading the first echo. Wait for
    // the remote handler to observe it before reusing this connection.
    let input = stream::iter([request("pending", 0)]).chain(stream::pending());
    let mut bidi = echo.bidi(input).await.unwrap();
    assert_eq!(bidi.next().await.unwrap().unwrap().message, "pending");
    drop(bidi);
    let (method, status) = completed.recv().await.unwrap();
    assert!(method.ends_with("/Bidi"));
    assert_eq!(status, Code::Cancelled.name());

    let metadata = [("x-echo".into(), "meta".into())].into_iter().collect();
    let result = echo
        .unary_with_options(
            request("again", 0),
            CallOptions::default().metadata(metadata),
        )
        .await
        .unwrap();
    assert_eq!(result.message, "echo: again [meta]");
    assert_eq!(completed.recv().await.unwrap().1, "OK");
    let tcp = h2.link_stats().tcp.unwrap();
    let wire = h2.wire_stats();
    assert_eq!(wire.totals.streams_opened, 7);
    assert_eq!(wire.active_streams, 0);
    assert!(wire.resets_sent > 0 && wire.bytes_sent > 65536 && wire.bytes_received > 65536);
    assert!(tcp.syn_count > 0 && tcp.bytes_sent > 65536);
    if drop_every != 0 {
        assert!(tcp.tcp_retransmits > 0 && tcp.tcp_retransmit_bytes > 0);
    }
    eprintln!("smoltcp h2 tls={secure} drop_every={drop_every}: four modes, status, cancel, reuse, {} retransmits", tcp.tcp_retransmits);
}
