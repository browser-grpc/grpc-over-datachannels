//! Service-level integration tests: the generated
//! `KafkaClient` talks over a loopback DataChannel to
//! `KafkaService`, which speaks the Kafka protocol to a
//! real broker (Apache Kafka or Redpanda). This is the
//! same service the kafka-proxy binary hosts.
//!
//! Set KAFKA_E2E_BROKER=host:port to run. Without it the
//! tests are no-ops so plain `cargo test` stays green;
//! the standalone repo CI (scripts/run-e2e.sh) starts
//! both brokers, checks their ports, and sets the
//! variable per leg.

use futures_util::StreamExt;
use grpc_dc::{loopback_pair, Channel, DcTransport, Server};
use kafka_native::client::KafkaConfig;
use kafka_native::pb;
use kafka_service::stub::{kafka_service as kafka_service_fn, KafkaClient};
use kafka_service::KafkaService;
use std::sync::Arc;

fn broker_or_skip() -> Option<String> {
    match std::env::var("KAFKA_E2E_BROKER") {
        Ok(b) => Some(b),
        Err(_) => {
            eprintln!("KAFKA_E2E_BROKER unset: skipping");
            None
        }
    }
}

async fn setup(broker: &str) -> KafkaClient {
    let (a, b) = loopback_pair();
    let service = Arc::new(KafkaService::new(KafkaConfig {
        broker: broker.to_string(),
        client_id: "kafka-service-crate-e2e".to_string(),
        sasl: None,
        tls: None,
    }));
    let server_transport: Arc<dyn DcTransport> = Arc::new(b);
    tokio::spawn(Server::serve(server_transport, vec![kafka_service_fn(service)]));
    let client_transport: Arc<dyn DcTransport> = Arc::new(a);
    KafkaClient::new(Channel::new(client_transport))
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
        headers: vec![pb::Header {
            key: "h1".to_string(),
            value: b"hv".to_vec(),
            ..Default::default()
        }],
        ..Default::default()
    }
}

async fn make_topic(client: &KafkaClient, topic: &str, partitions: i32) {
    let created = client
        .create_topics(pb::CreateTopicsRequest {
            topics: vec![pb::NewTopic {
                name: topic.to_string(),
                num_partitions: partitions,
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
        if visible == partitions as usize {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    panic!("topic {topic} never became visible");
}

async fn drop_topic(client: &KafkaClient, topic: &str) {
    let deleted = client
        .delete_topics(pb::DeleteTopicsRequest {
            topics: vec![topic.to_string()],
            timeout_ms: 30_000,
            ..Default::default()
        })
        .await
        .expect("delete topics rpc");
    assert_eq!(deleted.results[0].error_code, 0, "delete failed: {deleted:?}");
}

async fn consume_values(client: &KafkaClient, topic: &str, partition: i32, want: usize) -> Vec<String> {
    let mut stream = client
        .consume(pb::ConsumeRequest {
            topic: topic.to_string(),
            partition,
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
async fn service_produce_consume_roundtrip() {
    let Some(broker) = broker_or_skip() else { return };
    let client = setup(&broker).await;
    let topic = unique_topic("kafka-service-e2e");
    make_topic(&client, &topic, 1).await;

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

    let values = consume_values(&client, &topic, 0, 3).await;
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

    drop_topic(&client, &topic).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn service_multi_partition_routing() {
    let Some(broker) = broker_or_skip() else { return };
    let client = setup(&broker).await;
    let topic = unique_topic("kafka-service-parts");
    make_topic(&client, &topic, 2).await;

    for (partition, value) in [(0, "p0-record"), (1, "p1-record")] {
        let produced = client
            .produce(pb::ProduceRequest {
                topic: topic.clone(),
                partition,
                records: vec![record(value)],
                acks: pb::Acks::AcksAll,
                ..Default::default()
            })
            .await
            .expect("produce rpc");
        assert_eq!(produced.error_code, 0, "produce p{partition} failed: {produced:?}");
    }
    assert_eq!(consume_values(&client, &topic, 0, 1).await, vec!["p0-record"]);
    assert_eq!(consume_values(&client, &topic, 1, 1).await, vec!["p1-record"]);

    drop_topic(&client, &topic).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn service_unknown_topic_surfaces_error() {
    let Some(broker) = broker_or_skip() else { return };
    let client = setup(&broker).await;
    let topic = unique_topic("kafka-service-missing");
    // Delete a topic that was never created: the service
    // must surface the broker error code (UNKNOWN_TOPIC_OR_
    // PARTITION), not a silent success. (Produce would not
    // do here: both fixtures auto-create topics.)
    let deleted = client
        .delete_topics(pb::DeleteTopicsRequest {
            topics: vec![topic.clone()],
            timeout_ms: 30_000,
            ..Default::default()
        })
        .await
        .expect("delete topics rpc");
    assert_ne!(deleted.results[0].error_code, 0, "expected broker error, got: {deleted:?}");
}
