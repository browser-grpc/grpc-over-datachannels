//! Direct `Broker` integration tests against a real broker
//! (Apache Kafka or Redpanda): the in-process library with
//! no gRPC and no proxy process.
//!
//! Set KAFKA_E2E_BROKER=host:port to run. Without it the
//! tests are no-ops so plain `cargo test` stays green on
//! machines without a broker (unit tests still run). The
//! standalone kafka-native repo CI (scripts/run-e2e.sh)
//! starts both brokers and sets the variable per leg, and
//! checks the broker port is open first, so a silent skip
//! there cannot pass.

use kafka_native::client::KafkaConfig;
use kafka_native::{pb, Broker};

fn broker_or_skip() -> Option<String> {
    match std::env::var("KAFKA_E2E_BROKER") {
        Ok(b) => Some(b),
        Err(_) => {
            eprintln!("KAFKA_E2E_BROKER unset: skipping");
            None
        }
    }
}

fn test_broker(client_id: &str) -> Option<Broker> {
    broker_or_skip().map(|broker| {
        Broker::new(KafkaConfig {
            broker,
            client_id: client_id.to_string(),
            sasl: None,
            tls: None,
        })
    })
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
    pb::Record { value: value.as_bytes().to_vec(), ..Default::default() }
}

async fn make_topic(broker: &Broker, topic: &str) {
    let created = broker
        .create_topics(vec![(topic.to_string(), 1, 1)], 30_000, false)
        .await
        .expect("create topic");
    assert_eq!(created[0].1, 0, "create failed: {created:?}");
    // Wait for leader election via metadata.
    for _ in 0..50 {
        let meta = broker.metadata(vec![topic.to_string()], false).await.expect("metadata");
        let ready = meta
            .topics
            .iter()
            .find(|t| t.name == *topic)
            .map(|t| t.partitions.iter().any(|p| p.leader_id >= 0))
            .unwrap_or(false);
        if ready {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    panic!("topic {topic} never got a leader");
}

async fn drop_topic(broker: &Broker, topic: &str) {
    let deleted = broker.delete_topics(vec![topic.to_string()], 30_000).await.expect("delete topics");
    assert_eq!(deleted[0].1, 0, "delete failed: {deleted:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broker_produce_fetch_roundtrip() {
    let Some(broker) = test_broker("kafka-native-crate-e2e") else { return };
    let topic = unique_topic("kafka-native-e2e");
    make_topic(&broker, &topic).await;

    let produced = broker
        .produce(&topic, 0, &[record("one"), record("two"), record("three")], -1, 30_000, 0, -1, -1, -1, None)
        .await
        .expect("produce");
    assert_eq!(produced.error_code, 0, "produce failed, error_code={}", produced.error_code);
    assert_eq!(produced.base_offset, 0);

    let (earliest, _, err) = broker.list_offsets(&topic, 0, -2, false).await.expect("list offsets");
    assert_eq!(err, 0);
    assert_eq!(earliest, 0);
    let (latest, _, err) = broker.list_offsets(&topic, 0, -1, false).await.expect("list offsets");
    assert_eq!(err, 0);
    assert_eq!(latest, 3);

    let fetched = broker
        .fetch(&topic, 0, 0, 2_000, 1, 4 * 1024 * 1024, false)
        .await
        .expect("fetch");
    assert_eq!(fetched.error_code, 0, "fetch failed, error_code={}", fetched.error_code);
    let values: Vec<String> = fetched
        .records
        .iter()
        .map(|r| String::from_utf8(r.value.clone()).expect("utf8"))
        .collect();
    assert_eq!(values, vec!["one", "two", "three"]);
    let offsets: Vec<i64> = fetched.records.iter().map(|r| r.offset).collect();
    assert_eq!(offsets, vec![0, 1, 2]);
    assert_eq!(fetched.high_watermark, 3);

    // Fetch from a mid-log offset: brokers return whole
    // record batches, so the batch holding offset 2 (all
    // three records, produced together) comes back; the
    // records at/after the requested offset are the tail.
    let tail = broker
        .fetch(&topic, 0, 2, 2_000, 1, 4 * 1024 * 1024, false)
        .await
        .expect("fetch tail");
    let tail_values: Vec<String> = tail
        .records
        .iter()
        .filter(|r| r.offset >= 2)
        .map(|r| String::from_utf8(r.value.clone()).expect("utf8"))
        .collect();
    assert_eq!(tail_values, vec!["three"]);

    drop_topic(&broker, &topic).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broker_admin_partitions_configs_groups() {
    let Some(broker) = test_broker("kafka-native-crate-admin-e2e") else { return };
    let topic = unique_topic("kafka-native-admin");
    make_topic(&broker, &topic).await;

    // CreatePartitions 1 -> 3, verified through metadata.
    let err = broker.create_partitions(&topic, 3, false, 30_000).await.expect("create partitions");
    assert_eq!(err, 0, "create partitions error {err}");
    let mut partitions = 0;
    for _ in 0..50 {
        let meta = broker.metadata(vec![topic.clone()], false).await.expect("metadata");
        partitions = meta
            .topics
            .iter()
            .find(|t| t.name == topic)
            .map(|t| t.partitions.len())
            .unwrap_or(0);
        if partitions == 3 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(partitions, 3);

    // AlterConfigs then DescribeConfigs until the value is
    // visible (config propagation is eventually consistent).
    // Resource type 2 = TOPIC (Kafka wire code), op 0 = SET.
    let err = broker
        .alter_configs(
            2,
            &topic,
            &[("max.message.bytes".to_string(), "12345".to_string(), 0)],
            false,
        )
        .await
        .expect("alter configs");
    assert_eq!(err, 0, "alter configs error {err}");
    let mut visible = String::new();
    for _ in 0..50 {
        let (err, values) = broker
            .describe_configs(2, &topic, &["max.message.bytes".to_string()], false)
            .await
            .expect("describe configs");
        assert_eq!(err, 0, "describe configs error {err}");
        visible = values
            .iter()
            .find(|v| v.name == "max.message.bytes")
            .map(|v| v.value.clone())
            .unwrap_or_default();
        if visible == "12345" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(visible, "12345");

    // ListGroups runs against the live broker (no members
    // needed for the call itself).
    let (err, _groups) = broker.list_groups().await.expect("list groups");
    assert_eq!(err, 0, "list groups error {err}");

    drop_topic(&broker, &topic).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broker_delete_records_advances_earliest() {
    let Some(broker) = test_broker("kafka-native-crate-delete-e2e") else { return };
    let topic = unique_topic("kafka-native-delete");
    make_topic(&broker, &topic).await;

    let produced = broker
        .produce(&topic, 0, &[record("a"), record("b"), record("c")], -1, 30_000, 0, -1, -1, -1, None)
        .await
        .expect("produce");
    assert_eq!(produced.error_code, 0, "produce failed, error_code={}", produced.error_code);

    // Delete up to offset 2; earliest must advance (poll:
    // log truncation propagates asynchronously).
    let (_low_watermark, err) = broker.delete_records(&topic, 0, 2).await.expect("delete records");
    assert_eq!(err, 0, "delete records error {err}");
    let mut earliest = -1;
    for _ in 0..50 {
        let (off, _, err) = broker.list_offsets(&topic, 0, -2, false).await.expect("list offsets");
        assert_eq!(err, 0);
        earliest = off;
        if earliest == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(earliest, 2);

    drop_topic(&broker, &topic).await;
}
