//! End-to-end test for the kafka_proxy **binary**: spawn
//! it on a TCP port, then drive it with the generated
//! `KafkaClient` over the proxy's u32 length-prefixed TCP
//! framing (the same framing every language's
//! SidecarTransport uses), against a real broker
//! (Apache Kafka or Redpanda).
//!
//! Set KAFKA_E2E_BROKER=host:port to run. Without it the
//! tests are no-ops so plain `cargo test` stays green;
//! the standalone kafka-proxy repo CI
//! (scripts/run-e2e.sh) starts both brokers, checks their
//! ports, and sets the variable per leg.

use bytes::Bytes;
use futures_util::StreamExt;
use grpc_dc::{Channel, DcTransport, Status};
use kafka_native::pb;
use kafka_service::stub::KafkaClient;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn broker_or_skip() -> Option<String> {
    match std::env::var("KAFKA_E2E_BROKER") {
        Ok(b) => Some(b),
        Err(_) => {
            eprintln!("KAFKA_E2E_BROKER unset: skipping");
            None
        }
    }
}

/// Kill the spawned proxy when the test ends (pass or fail).
struct ProxyChild(Child);
impl Drop for ProxyChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Length-prefixed TCP transport, client side (mirrors the
/// proxy's TcpDc; also the generated SidecarTransport
/// framing in every other language).
struct TcpDc {
    tx: tokio::sync::Mutex<tokio::net::tcp::OwnedWriteHalf>,
    rx: tokio::sync::Mutex<tokio::net::tcp::OwnedReadHalf>,
}

#[grpc_dc::async_trait]
impl DcTransport for TcpDc {
    async fn send(&self, msg: Bytes) -> Result<(), Status> {
        let mut tx = self.tx.lock().await;
        tx.write_u32(msg.len() as u32)
            .await
            .map_err(|e| Status::unavailable(format!("tcp write: {e}")))?;
        tx.write_all(&msg)
            .await
            .map_err(|e| Status::unavailable(format!("tcp write: {e}")))?;
        tx.flush()
            .await
            .map_err(|e| Status::unavailable(format!("tcp write: {e}")))?;
        Ok(())
    }

    async fn next(&self) -> Option<Result<Bytes, Status>> {
        let mut rx = self.rx.lock().await;
        let len = match rx.read_u32().await {
            Ok(n) => n as usize,
            Err(_) => return None,
        };
        let mut buf = vec![0u8; len];
        match rx.read_exact(&mut buf).await {
            Ok(_) => Some(Ok(Bytes::from(buf))),
            Err(e) => Some(Err(Status::unavailable(format!("tcp read: {e}")))),
        }
    }
}

async fn free_port() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind probe");
    let port = listener.local_addr().expect("local addr").port();
    drop(listener);
    port
}

async fn spawn_proxy(broker: &str) -> (ProxyChild, u16) {
    let port = free_port().await;
    let child = Command::new(env!("CARGO_BIN_EXE_kafka_proxy"))
        .args(["--tcp", &format!("127.0.0.1:{port}"), "--broker", broker])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn kafka_proxy");
    let child = ProxyChild(child);
    // Wait until the proxy accepts TCP (its first broker
    // connection happens per client, so a bare connect is
    // enough of a readiness signal for the listener).
    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return (child, port);
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    panic!("kafka_proxy never listened on 127.0.0.1:{port}");
}

async fn connect_client(port: u16) -> KafkaClient {
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect to proxy");
    let (rx, tx) = stream.into_split();
    let transport: Arc<dyn DcTransport> = Arc::new(TcpDc {
        tx: tokio::sync::Mutex::new(tx),
        rx: tokio::sync::Mutex::new(rx),
    });
    KafkaClient::new(Channel::new(transport))
}

fn unique_topic(prefix: &str) -> String {
    format!(
        "{prefix}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

fn record(value: &str) -> pb::Record {
    pb::Record {
        key: format!("key-{value}").into_bytes(),
        value: value.as_bytes().to_vec(),
        ..Default::default()
    }
}

async fn make_topic(client: &KafkaClient, topic: &str) {
    let created = client
        .create_topics(pb::CreateTopicsRequest {
            topics: vec![pb::NewTopic {
                name: topic.to_string(),
                num_partitions: 1,
                replication_factor: 1,
                ..Default::default()
            }],
            timeout_ms: 30_000,
            ..Default::default()
        })
        .await
        .expect("create topic rpc");
    assert_eq!(created.results[0].error_code, 0, "create failed: {created:?}");
    for _ in 0..50 {
        let meta = client
            .metadata(pb::MetadataRequest { topics: vec![topic.to_string()], ..Default::default() })
            .await
            .expect("metadata rpc");
        let visible = meta
            .topics
            .iter()
            .find(|t| t.name == topic)
            .map(|t| t.partitions.len())
            .unwrap_or(0);
        if visible == 1 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    panic!("topic {topic} never became visible");
}

async fn consume_values(client: &KafkaClient, topic: &str, want: usize) -> Vec<String> {
    let mut stream = client
        .consume(pb::ConsumeRequest {
            topic: topic.to_string(),
            partition: 0,
            offset: -2,
            max_records: 100,
            max_wait_ms: 2_000,
            ..Default::default()
        })
        .await
        .expect("consume rpc");
    let mut values = Vec::new();
    let collect = async {
        while values.len() < want {
            match stream.next().await {
                Some(Ok(chunk)) => {
                    assert_eq!(chunk.error_code, 0, "consume error: {chunk:?}");
                    for rec in chunk.records {
                        values.push(String::from_utf8(rec.value).expect("utf8"));
                    }
                }
                Some(Err(e)) => panic!("consume stream error: {e:?}"),
                None => break,
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(30), collect)
        .await
        .expect("consume timed out");
    values
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn proxy_binary_produce_consume_roundtrip() {
    let Some(broker) = broker_or_skip() else { return };
    let (_proxy, port) = spawn_proxy(&broker).await;
    let client = connect_client(port).await;
    let topic = unique_topic("kafka-proxy-bin-e2e");
    make_topic(&client, &topic).await;

    let produced = client
        .produce(pb::ProduceRequest {
            topic: topic.clone(),
            partition: 0,
            records: vec![record("one"), record("two"), record("three")],
            acks: pb::Acks::AcksAll,
            ..Default::default()
        })
        .await
        .expect("produce rpc");
    assert_eq!(produced.error_code, 0, "produce failed: {produced:?}");
    assert_eq!(produced.base_offset, 0);

    let values = consume_values(&client, &topic, 3).await;
    assert_eq!(values, vec!["one", "two", "three"]);

    let offsets = client
        .list_offsets(pb::ListOffsetsRequest {
            topic: topic.clone(),
            partition: 0,
            timestamp: -1,
            ..Default::default()
        })
        .await
        .expect("list offsets rpc");
    assert_eq!(offsets.error_code, 0, "list offsets failed: {offsets:?}");
    assert_eq!(offsets.offset, 3);

    let deleted = client
        .delete_topics(pb::DeleteTopicsRequest {
            topics: vec![topic.clone()],
            timeout_ms: 30_000,
            ..Default::default()
        })
        .await
        .expect("delete topics rpc");
    assert_eq!(deleted.results[0].error_code, 0, "delete failed: {deleted:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn proxy_binary_second_connection_reuses_proxy() {
    let Some(broker) = broker_or_skip() else { return };
    let (_proxy, port) = spawn_proxy(&broker).await;
    let topic = unique_topic("kafka-proxy-reconnect");

    {
        let client = connect_client(port).await;
        make_topic(&client, &topic).await;
        let produced = client
            .produce(pb::ProduceRequest {
                topic: topic.clone(),
                partition: 0,
                records: vec![record("persisted")],
                acks: pb::Acks::AcksAll,
                ..Default::default()
            })
            .await
            .expect("produce rpc");
        assert_eq!(produced.error_code, 0, "produce failed: {produced:?}");
        // client dropped here: TCP connection closes.
    }

    // A fresh connection to the same proxy process must
    // work and see the record produced by the first one.
    let client = connect_client(port).await;
    let values = consume_values(&client, &topic, 1).await;
    assert_eq!(values, vec!["persisted"]);

    let deleted = client
        .delete_topics(pb::DeleteTopicsRequest {
            topics: vec![topic.clone()],
            timeout_ms: 30_000,
            ..Default::default()
        })
        .await
        .expect("delete topics rpc");
    assert_eq!(deleted.results[0].error_code, 0, "delete failed: {deleted:?}");
}
