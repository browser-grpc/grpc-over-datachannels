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
use kafka_service::{streams_pb as spb, streams_service, KafkaService, StreamsService};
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
    setup_channels(broker).await.0
}

async fn setup_channels(broker: &str) -> (KafkaClient, Channel) {
    let (a, b) = loopback_pair();
    let service = Arc::new(KafkaService::new(KafkaConfig {
        broker: broker.to_string(),
        client_id: "kafka-service-crate-e2e".to_string(),
        sasl: None,
        tls: None,
    }));
    let server_transport: Arc<dyn DcTransport> = Arc::new(b);
    let streams = Arc::new(StreamsService::new(service.broker.clone()));
    let services = vec![kafka_service_fn(service), streams_service(streams)];
    tokio::spawn(Server::serve(server_transport, services));
    let channel = Channel::new(Arc::new(a));
    (KafkaClient::new(channel.clone()), channel)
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
    collect_values(client, pb::ConsumeRequest {
        topic: topic.to_string(),
        partition,
        offset: -2,
        max_records: 100,
        max_wait_ms: 2_000,
        ..Default::default()
    }, want).await
}

async fn collect_values(client: &KafkaClient, request: pb::ConsumeRequest, want: usize) -> Vec<String> {
    let mut stream = client.consume(request).await.expect("consume rpc");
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn service_no_acks_then_confirmed_produce() {
    let Some(broker) = broker_or_skip() else { return };
    let client = setup(&broker).await;
    let topic = unique_topic("kafka-service-no-acks");
    make_topic(&client, &topic, 1).await;

    // The second write on the same partition confirms that the first
    // neither waited for a reply nor consumed the next response.
    for (value, acks, offset) in [
        ("sent", pb::Acks::AcksNone, -1),
        ("confirmed", pb::Acks::AcksUnspecified, 1),
    ] {
        let sent = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            client.produce(pb::ProduceRequest {
                topic: topic.clone(),
                records: vec![record(value)],
                acks,
                ..Default::default()
            }),
        ).await.expect("produce timed out").expect("produce rpc");
        assert_eq!(sent.error_code, 0);
        assert_eq!(sent.base_offset, offset);
        if offset == -1 {
            assert_eq!(sent.log_append_time_ms, -1);
        }
    }
    assert_eq!(consume_values(&client, &topic, 0, 2).await, ["sent", "confirmed"]);
    drop_topic(&client, &topic).await;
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn service_close_aborts_concurrent_writes_on_one_session() {
    let Some(broker) = broker_or_skip() else { return };
    let client = setup(&broker).await;
    let topic = unique_topic("kafka-service-close");
    make_topic(&client, &topic, 1).await;
    let opened = client.open_producer(pb::OpenProducerRequest {
        transactional_id: topic.clone(),
        ..Default::default()
    }).await.unwrap();
    assert_eq!(opened.error_code, 0);

    let write = |value, session_id: &str| client.produce(pb::ProduceRequest {
        topic: topic.clone(),
        records: vec![record(value)],
        session_id: session_id.into(),
        ..Default::default()
    });
    let (a, b) = tokio::join!(write("a", &opened.session_id), write("b", &opened.session_id));
    let mut offsets = [a.unwrap(), b.unwrap()].map(|r| {
        assert_eq!(r.error_code, 0, "{r:?}");
        r.base_offset
    });
    offsets.sort_unstable();
    // Redpanda may allocate a control offset when the producer joins.
    assert!(offsets[0] >= 0 && offsets[1] == offsets[0] + 1, "{offsets:?}");
    let closed = client.close_producer(pb::CloseProducerRequest {
        session_id: opened.session_id,
        ..Default::default()
    }).await.unwrap();
    assert_eq!(closed.error_code, 0);
    assert_eq!(write("visible", "").await.unwrap().error_code, 0);
    let values = collect_values(&client, pb::ConsumeRequest {
        topic: topic.clone(), offset: -2, max_records: 10, max_wait_ms: 500,
        read_committed: true, ..Default::default()
    }, 1).await;
    assert_eq!(values, ["visible"]);
    drop_topic(&client, &topic).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn service_repeated_transactions() {
    let Some(broker) = broker_or_skip() else { return };
    let (client, channel) = setup_channels(&broker).await;
    let topic = unique_topic("kafka-service-txn");
    make_topic(&client, &topic, 1).await;
    // Reuse a producer after aborts. End with committed data so readers
    // must cross both abort markers. Include multi-record batches to test
    // resuming inside a batch and hide all control records.
    let txns = ["+one,two", "-early,hidden", "+three", "-late", "+four,five"];
    let mut resume = None;
    let mut all = Vec::new();
    let mut committed = Vec::new();
    let opened = client.open_producer(pb::OpenProducerRequest {
        transactional_id: topic.clone(),
        transaction_timeout_ms: 60_000,
        ..Default::default()
    }).await.unwrap();
    assert_eq!(opened.error_code, 0, "{opened:?}");
    for txn in txns {
        let commit = txn.starts_with('+');
        let values: Vec<_> = txn[1..].split(',').collect();
        all.extend_from_slice(&values);
        if commit {
            committed.extend_from_slice(&values);
        }
        let produced = client.produce(pb::ProduceRequest {
            session_id: opened.session_id.clone(),
            topic: topic.clone(),
            partition: 0,
            acks: pb::Acks::AcksAll,
            records: values.into_iter().map(record).collect(),
            ..Default::default()
        }).await.unwrap();
        assert_eq!(produced.error_code, 0, "{txn} {produced:?}");
        if txn == "+three" {
            resume = Some(produced.base_offset);
        }
        let ended = client.end_transaction(pb::EndTransactionRequest {
            session_id: opened.session_id.clone(),
            commit,
            ..Default::default()
        }).await.unwrap();
        assert_eq!(ended.error_code, 0, "{txn} {ended:?}");
    }
    client.close_producer(pb::CloseProducerRequest {
        session_id: opened.session_id,
        ..Default::default()
    }).await.unwrap();

    check_streams_isolation(&client, &channel, &topic, resume.unwrap()).await;
    let mut topics = vec![topic.clone()];
    if let Ok(jars) = std::env::var("KAFKA_E2E_ORACLE_CLASSPATH") {
        let peer = unique_topic("kafka-oracle-txn");
        make_topic(&client, &peer, 1).await;
        let status = std::process::Command::new("java")
            .args(["-XX:ActiveProcessorCount=2", "-cp", &jars, "tests/TransactionOracle.java",
                   &broker, &topic, &peer])
            .args(txns)
            .status().expect("run Kafka Java oracle");
        assert!(status.success(), "Kafka Java oracle failed: {status}");
        topics.push(peer);
    }
    for source in &topics {
        for (read_committed, expected) in [(true, &committed), (false, &all)] {
            for max_records in [100, 1] {
                let values = collect_values(&client, pb::ConsumeRequest {
                    topic: source.clone(),
                    partition: 0,
                    offset: -2,
                    max_records,
                    max_wait_ms: 500,
                    read_committed,
                    ..Default::default()
                }, expected.len()).await;
                assert_eq!(&values, expected, "{source} committed={read_committed} max={max_records}");
            }
        }
        drop_topic(&client, source).await;
    }
}

// A real group cursor between the two aborts exercises recovery and live
// reads in one run. Kafka and Redpanda assign different physical offsets.
async fn check_streams_isolation(client: &KafkaClient, channel: &Channel, source: &str, resume: i64) {
    const RPC: &str = "/grpcdc.kafka.streams.v1.KafkaStreams";
    let name = unique_topic("kafka-eos");
    let sink = format!("{name}-sink");
    make_topic(client, &sink, 1).await;
    let committed = client.commit_offset(pb::CommitOffsetRequest {
        group_id: name.clone(),
        topic: source.to_string(),
        partition: 0,
        committed_offset: resume,
        ..Default::default()
    }).await.unwrap();
    assert_eq!(committed.error_code, 0, "{committed:?}");
    let topology = spb::Topology {
        name: name.clone(),
        application_id: name.clone(),
        source_topic: source.to_string(),
        sink_topic: sink.clone(),
        processing_guarantee: spb::ProcessingGuarantee::ExactlyOnce,
        operators: vec![spb::Operator::TokenizeWords, spb::Operator::GroupByKey, spb::Operator::Count],
        ..Default::default()
    };
    let info: spb::TopologyInfo = channel.unary(&format!("{RPC}/CreateTopology"), spb::CreateTopologyRequest {
        topology: Some(Box::new(topology)),
        ..Default::default()
    }).await.unwrap();
    assert_eq!(info.state, "RUNNING");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(25);
    loop {
        let info: spb::TopologyInfo = channel.unary(
            &format!("{RPC}/DescribeTopology"), spb::DescribeTopologyRequest {
                name: name.clone(), ..Default::default()
            }
        ).await.unwrap();
        assert_eq!(info.state, "RUNNING", "{info:?}");
        let cursor = client.fetch_offset(pb::FetchOffsetRequest {
            group_id: name.clone(), topic: source.to_string(), partition: 0, ..Default::default()
        }).await.unwrap();
        if cursor.error_code == 0 && cursor.committed_offset > resume {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "{info:?}, cursor {cursor:?}");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let output = collect_values(client, pb::ConsumeRequest {
        topic: sink.clone(),
        partition: 0,
        offset: -2,
        max_records: 100,
        max_wait_ms: 500,
        read_committed: true,
        ..Default::default()
    }, 3).await;
    for (key, expected) in [("one", true), ("early", false), ("late", false), ("five", true)] {
        let result: spb::GetStoreValueResponse = channel.unary(
            &format!("{RPC}/GetStoreValue"), spb::GetStoreValueRequest {
                topology: name.clone(),
                key: key.to_string(),
                ..Default::default()
            },
        ).await.unwrap();
        assert_eq!(result.found, expected, "unexpected store entry for {key}: {result:?}");
    }
    assert_eq!(output, ["1", "1", "1"], "live transactional sink");
    let _: spb::DeleteTopologyResponse = channel.unary(
        &format!("{RPC}/DeleteTopology"), spb::DeleteTopologyRequest { name, ..Default::default() }
    ).await.unwrap();
    drop_topic(client, &sink).await;
}
