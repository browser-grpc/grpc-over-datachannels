//! gRPC service implementation: maps the generated Kafka
//! service onto the Kafka protocol client. The proxy holds
//! producer sessions (idempotence/transactions) and consumer
//! group memberships on behalf of clients.

use kafka_native::client::{
    coordinator_pending, decode_assignment, decode_subscription, encode_assignment, encode_subscription,
    Broker,
    KafkaConfig, API_CONSUMER_GROUP_HEARTBEAT,
};
use grpc_dc::{CallCtx, ResponseStream, Status};
use crate::subscription::{GroupOutput, Subscription};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

/// (group, topic, partition) maps to the next offset and its metadata.
pub type StagedOffsets = HashMap<(String, String, i32), (i64, String)>;

pub struct ProducerSession {
    pub producer_id: i64,
    pub producer_epoch: i16,
    pub transactional_id: String,
    pub sequences: Mutex<HashMap<(String, i32), i32>>,
    pub txn_partitions: Mutex<HashSet<(String, i32)>>,
    pub txn_groups: Mutex<HashSet<String>>,
    pub txn_offsets: Mutex<StagedOffsets>,
}

impl ProducerSession {
    fn new(producer_id: i64, producer_epoch: i16, transactional_id: String) -> Self {
        Self {
            producer_id,
            producer_epoch,
            transactional_id,
            sequences: Mutex::default(),
            txn_partitions: Mutex::default(),
            txn_groups: Mutex::default(),
            txn_offsets: Mutex::default(),
        }
    }

    // The caller holds txn_partitions throughout the operation. Only
    // registered partitions and groups start a transaction at the broker.
    // A staged offset alone can be discarded locally.
    async fn finish(
        &self,
        broker: &Broker,
        partitions: &mut HashSet<(String, i32)>,
        commit: bool,
    ) -> Result<i32, Status> {
        let mut groups = self.txn_groups.lock().await;
        if !partitions.is_empty() || !groups.is_empty() {
            let err = broker.end_txn(
                &self.transactional_id, self.producer_id, self.producer_epoch, commit,
            ).await?;
            if err != 0 {
                return Ok(err);
            }
        }
        partitions.clear();
        groups.clear();
        self.txn_offsets.lock().await.clear();
        Ok(0)
    }
}

#[derive(Clone)]
pub struct GroupSession {
    pub generation_id: i32,
    pub member_id: String,
    pub group_instance_id: Option<String>,
    /// Set when a duplicate static subscribe supersedes this
    /// session inside the same service (KIP-848 brokers reject
    /// the duplicate join until the owner leaves, so the
    /// service ends the older member itself).
    pub superseded: Arc<std::sync::atomic::AtomicBool>,
}

pub struct KafkaService {
    pub broker: Arc<Broker>,
    pub sessions: Mutex<HashMap<String, Arc<ProducerSession>>>,
    pub groups: Arc<Mutex<HashMap<String, GroupSession>>>,
    pub share_sessions: Mutex<HashMap<String, Arc<ShareSession>>>,
    session_counter: AtomicU64,
    round_robin: AtomicI32,
}

/// KIP-932 share group member held by the service (the
/// SharePoll/ShareAck session counterpart of ProducerSession).
pub struct ShareSession {
    coordinator: Arc<Mutex<kafka_native::client::Conn>>,
    group_id: String,
    topic_ids: HashMap<String, [u8; 16]>,
    state: Mutex<ShareSessionState>,
}

struct ShareSessionState {
    member_id: String,
    member_epoch: i32,
    heartbeat_interval_ms: i32,
    last_heartbeat: tokio::time::Instant,
    assignment: Vec<([u8; 16], Vec<i32>)>,
    id_to_name: HashMap<[u8; 16], String>,
    // ShareFetch and ShareAcknowledge consume one ordered sequence.
    // Zero opens it, a positive value continues it and -1 closes it.
    fetch_epoch: i32,
}

impl ShareSessionState {
    fn advance(&mut self) {
        self.fetch_epoch = self.fetch_epoch.checked_add(1).unwrap_or(1);
    }
}

impl KafkaService {
    pub fn new(cfg: KafkaConfig) -> KafkaService {
        KafkaService {
            broker: Arc::new(Broker::new(cfg)),
            sessions: Mutex::new(HashMap::new()),
            groups: Arc::new(Mutex::new(HashMap::new())),
            share_sessions: Mutex::new(HashMap::new()),
            session_counter: AtomicU64::new(0),
            round_robin: AtomicI32::new(0),
        }
    }

    async fn producer_session(&self, id: &str) -> Result<Arc<ProducerSession>, Status> {
        self.sessions.lock().await.get(id).cloned()
            .ok_or_else(|| Status::new(grpc_dc::Code::NotFound, "unknown producer session"))
    }

    // Serialize enrollment, sequence allocation and completion for one
    // producer. A queued request may race CloseProducer while waiting.
    async fn lock_producer<'a>(
        &self,
        id: &str,
        producer: &'a Arc<ProducerSession>,
    ) -> Result<tokio::sync::MutexGuard<'a, HashSet<(String, i32)>>, Status> {
        let partitions = producer.txn_partitions.lock().await;
        if !Arc::ptr_eq(&self.producer_session(id).await?, producer) {
            return Err(Status::new(grpc_dc::Code::NotFound, "closed producer session"));
        }
        Ok(partitions)
    }

    async fn resolve_partition(&self, topic: &str, partition: i32) -> Result<i32, Status> {
        if partition >= 0 {
            return Ok(partition);
        }
        let meta = self.broker.metadata(vec![topic.to_string()], false).await?;
        for t in &meta.topics {
            if t.name == topic && !t.partitions.is_empty() {
                let n = t.partitions.len() as i32;
                let pick = self.round_robin.fetch_add(1, Ordering::Relaxed).rem_euclid(n);
                return Ok(pick);
            }
        }
        Ok(0)
    }
}

fn codec_of(c: crate::pb::Compression) -> u8 {
    match c {
        crate::pb::Compression::CompressionGzip => 1,
        crate::pb::Compression::CompressionSnappy => 2,
        crate::pb::Compression::CompressionLz4 => 3,
        crate::pb::Compression::CompressionZstd => 4,
        _ => 0,
    }
}

fn acks_of(a: crate::pb::Acks) -> i16 {
    match a {
        crate::pb::Acks::AcksNone => 0,
        crate::pb::Acks::AcksLeader => 1,
        _ => -1,
    }
}

#[grpc_dc::async_trait]
impl crate::stub::Kafka for KafkaService {
    async fn metadata(
        &self,
        req: crate::pb::MetadataRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::MetadataResponse, Status> {
        self.broker.metadata(req.topics.clone(), req.allow_auto_topic_creation).await
    }

    async fn open_producer(
        &self,
        req: crate::pb::OpenProducerRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::OpenProducerResponse, Status> {
        let tid = if req.transactional_id.is_empty() { None } else { Some(req.transactional_id.as_str()) };
        let timeout = if req.transaction_timeout_ms > 0 { req.transaction_timeout_ms } else { 60_000 };
        let (pid, epoch, err) = self.broker.init_producer_id(tid, timeout).await?;
        let mut out = crate::pb::OpenProducerResponse {
            producer_id: pid,
            producer_epoch: epoch as i32,
            error_code: err,
            ..Default::default()
        };
        if err == 0 {
            let id = format!(
                "sess-{}-{}",
                pid,
                self.session_counter.fetch_add(1, Ordering::Relaxed)
            );
            out.session_id = id.clone();
            self.sessions.lock().await.insert(
                id,
                Arc::new(ProducerSession::new(pid, epoch, req.transactional_id)),
            );
        }
        Ok(out)
    }

    async fn close_producer(
        &self,
        req: crate::pb::CloseProducerRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CloseProducerResponse, Status> {
        let session = self.sessions.lock().await.remove(&req.session_id);
        if let Some(session) = session {
            let mut parts = session.txn_partitions.lock().await;
            if !session.transactional_id.is_empty() {
                let error_code = session.finish(&self.broker, &mut parts, false).await?;
                return Ok(crate::pb::CloseProducerResponse { error_code, ..Default::default() });
            }
        }
        Ok(crate::pb::CloseProducerResponse::default())
    }

    async fn end_transaction(
        &self,
        req: crate::pb::EndTransactionRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::EndTransactionResponse, Status> {
        let session = self.producer_session(&req.session_id).await?;
        let mut parts = self.lock_producer(&req.session_id, &session).await?;
        if session.transactional_id.is_empty() {
            return Ok(crate::pb::EndTransactionResponse { error_code: -1, ..Default::default() });
        }
        // Offsets staged through CommitOffset(session_id) are
        // attached to this transaction first (AddOffsetsToTxn per
        // group, then TxnOffsetCommit per partition) so they
        // commit or abort atomically with the records.
        if req.commit {
            let offsets = session.txn_offsets.lock().await.clone();
            if !offsets.is_empty() {
                let mut enrolled = session.txn_groups.lock().await;
                for (group, _, _) in offsets.keys() {
                    if enrolled.contains(group) {
                        continue;
                    }
                    let err = self
                        .broker
                        .add_offsets_to_txn(
                            &session.transactional_id,
                            group,
                            session.producer_id,
                            session.producer_epoch,
                        )
                        .await?;
                    if err != 0 {
                        return Ok(crate::pb::EndTransactionResponse {
                            error_code: err,
                            ..Default::default()
                        });
                    }
                    enrolled.insert(group.clone());
                }
                drop(enrolled);
                for ((group, topic, partition), (offset, metadata)) in &offsets {
                    let err = self
                        .broker
                        .txn_offset_commit(
                            &session.transactional_id,
                            group,
                            session.producer_id,
                            session.producer_epoch,
                            topic,
                            *partition,
                            *offset,
                            metadata,
                        )
                        .await?;
                    if err != 0 {
                        return Ok(crate::pb::EndTransactionResponse {
                            error_code: err,
                            ..Default::default()
                        });
                    }
                }
            }
        }
        let err = session.finish(&self.broker, &mut parts, req.commit).await?;
        Ok(crate::pb::EndTransactionResponse { error_code: err, ..Default::default() })
    }

    async fn produce(
        &self,
        req: crate::pb::ProduceRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::ProduceResponse, Status> {
        let partition = self.resolve_partition(&req.topic, req.partition).await?;
        let session = if req.session_id.is_empty() {
            None
        } else {
            Some(self.producer_session(&req.session_id).await?)
        };
        let mut locked = match &session {
            Some(s) => Some((s, self.lock_producer(&req.session_id, s).await?)),
            None => None,
        };
        let (producer_id, producer_epoch, base_sequence, transactional_id) = match &mut locked {
            Some((s, parts)) => {
                if !s.transactional_id.is_empty() {
                    let key = (req.topic.clone(), partition);
                    if !parts.contains(&key) {
                        let results = self
                            .broker
                            .add_partitions_to_txn(
                                &s.transactional_id,
                                s.producer_id,
                                s.producer_epoch,
                                vec![(req.topic.clone(), vec![partition])],
                            )
                            .await?;
                        if let Some((_, _, err)) = results.first() {
                            if *err != 0 {
                                return Ok(crate::pb::ProduceResponse {
                                    partition,
                                    error_code: *err,
                                    ..Default::default()
                                });
                            }
                        }
                        parts.insert(key);
                    }
                }
                let seq = {
                    let seqs = s.sequences.lock().await;
                    *seqs.get(&(req.topic.clone(), partition)).unwrap_or(&0)
                };
                (
                    s.producer_id,
                    s.producer_epoch,
                    seq,
                    if s.transactional_id.is_empty() {
                        None
                    } else {
                        Some(s.transactional_id.clone())
                    },
                )
            }
            None => (-1, -1, -1, None),
        };
        let timeout = if req.timeout_ms > 0 { req.timeout_ms } else { 30_000 };
        let outcome = self
            .broker
            .produce(
                &req.topic,
                partition,
                &req.records,
                acks_of(req.acks),
                timeout,
                codec_of(req.compression),
                producer_id,
                producer_epoch,
                base_sequence,
                transactional_id.as_deref(),
            )
            .await?;
        if outcome.error_code == 0 {
            if let Some(s) = &session {
                let mut seqs = s.sequences.lock().await;
                let entry = seqs.entry((req.topic.clone(), partition)).or_insert(0);
                *entry += req.records.len() as i32;
            }
        }
        Ok(crate::pb::ProduceResponse {
            partition: outcome.partition,
            base_offset: outcome.base_offset,
            log_append_time_ms: outcome.log_append_time_ms,
            error_code: outcome.error_code,
            ..Default::default()
        })
    }

    async fn consume(
        &self,
        req: crate::pb::ConsumeRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<crate::pb::ConsumeResponse>, Status> {
        let broker = self.broker.clone();
        let max_records = if req.max_records > 0 { req.max_records as usize } else { 500 };
        let max_wait = if req.max_wait_ms > 0 { req.max_wait_ms } else { 500 };
        struct State {
            broker: Arc<Broker>,
            req: crate::pb::ConsumeRequest,
            offset: Option<i64>,
            max_records: usize,
            max_wait: i32,
            done: bool,
        }
        let stream = futures_util::stream::unfold(
            State { broker, req, offset: None, max_records, max_wait, done: false },
            |mut st| async move {
                if st.done {
                    return None;
                }
                // Resolve the start offset once.
                if st.offset.is_none() {
                    let start = if st.req.offset >= 0 {
                        st.req.offset
                    } else {
                        match st
                            .broker
                            .list_offsets(
                                &st.req.topic,
                                st.req.partition,
                                st.req.offset,
                                st.req.read_committed,
                            )
                            .await
                        {
                            Ok((off, _, err)) => {
                                if err != 0 {
                                    st.done = true;
                                    return Some((
                                        Ok(crate::pb::ConsumeResponse {
                                            topic: st.req.topic.clone(),
                                            partition: st.req.partition,
                                            error_code: err,
                                            ..Default::default()
                                        }),
                                        st,
                                    ));
                                }
                                off
                            }
                            Err(e) => {
                                st.done = true;
                                return Some((Err(e), st));
                            }
                        }
                    };
                    st.offset = Some(start);
                }
                loop {
                    let offset = st.offset.unwrap();
                    match st
                        .broker
                        .fetch(
                            &st.req.topic,
                            st.req.partition,
                            offset,
                            st.max_wait,
                            1,
                            4 * 1024 * 1024,
                            st.req.read_committed,
                        )
                        .await
                    {
                        Ok(mut outcome) => {
                            if outcome.error_code != 0 {
                                st.done = true;
                                return Some((
                                    Ok(crate::pb::ConsumeResponse {
                                        topic: st.req.topic.clone(),
                                        partition: st.req.partition,
                                        high_watermark: outcome.high_watermark,
                                        error_code: outcome.error_code,
                                        ..Default::default()
                                    }),
                                    st,
                                ));
                            }
                            outcome.limit(st.max_records);
                            st.offset = Some(outcome.next_offset);
                            if outcome.records.is_empty() {
                                if outcome.next_offset == offset {
                                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                }
                                continue;
                            }
                            return Some((
                                Ok(crate::pb::ConsumeResponse {
                                    topic: st.req.topic.clone(),
                                    partition: st.req.partition,
                                    high_watermark: outcome.high_watermark,
                                    error_code: 0,
                                    records: outcome.records,
                                    ..Default::default()
                                }),
                                st,
                            ));
                        }
                        Err(e) => {
                            st.done = true;
                            return Some((Err(e), st));
                        }
                    }
                }
            },
        );
        Ok(Box::pin(stream))
    }

    async fn subscribe(
        &self,
        req: crate::pb::GroupSubscribeRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<crate::pb::GroupSubscribeResponse>, Status> {
        if req.group_id.is_empty() {
            return Err(Status::invalid_argument("group_id is required"));
        }
        if req.topics.is_empty() {
            return Err(Status::invalid_argument("at least one topic is required"));
        }
        let (tx, rx) = GroupOutput::channel(req.session_timeout_ms);
        let broker = self.broker.clone();
        let groups = self.groups.clone();
        tokio::spawn(async move {
            run_subscribe(broker, groups, req, tx).await;
        });
        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        });
        Ok(Box::pin(stream))
    }

    async fn list_offsets(
        &self,
        req: crate::pb::ListOffsetsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::ListOffsetsResponse, Status> {
        let (offset, timestamp_ms, error_code) =
            self.broker
                .list_offsets(&req.topic, req.partition, req.timestamp, req.read_committed)
                .await?;
        Ok(crate::pb::ListOffsetsResponse {
            offset,
            timestamp_ms,
            error_code,
            ..Default::default()
        })
    }

    async fn commit_offset(
        &self,
        req: crate::pb::CommitOffsetRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CommitOffsetResponse, Status> {
        if !req.session_id.is_empty() {
            // Transactional commit: stage the offset on the
            // producer session. EndTransaction attaches it with
            // AddOffsetsToTxn + TxnOffsetCommit so it becomes
            // visible exactly when the transaction commits.
            let session = self.producer_session(&req.session_id).await?;
            let _parts = self.lock_producer(&req.session_id, &session).await?;
            if session.transactional_id.is_empty() {
                return Ok(crate::pb::CommitOffsetResponse {
                    error_code: -1,
                    ..Default::default()
                });
            }
            session.txn_offsets.lock().await.insert(
                (req.group_id.clone(), req.topic.clone(), req.partition),
                (req.committed_offset, req.metadata.clone()),
            );
            return Ok(crate::pb::CommitOffsetResponse { error_code: 0, ..Default::default() });
        }
        // A commit can race a rebalance (a departing member's
        // leave landing after the new member synced): the
        // broker then answers ILLEGAL_GENERATION (22) or
        // UNKNOWN_MEMBER_ID (25) for the session snapshot we
        // just read, while the subscribe loop is mid-rejoin.
        // Retry against the live session (bounded by the
        // group session timeout) so the commit lands on the
        // current generation once the rebalance settles.
        let mut error_code = -1;
        for attempt in 0..100 {
            let session = self.groups.lock().await.get(&req.group_id).cloned();
            let had_session = session.is_some();
            let (generation_id, member_id, group_instance_id) = match session {
                Some(session) => (
                    session.generation_id,
                    session.member_id,
                    session.group_instance_id,
                ),
                None => (-1, String::new(), None),
            };
            error_code = self
                .broker
                .offset_commit(
                    &req.group_id,
                    generation_id,
                    &member_id,
                    group_instance_id.as_deref(),
                    &req.topic,
                    req.partition,
                    req.committed_offset,
                    &req.metadata,
                )
                .await?;
            if !(had_session && matches!(error_code, 22 | 25 | 110 | 111)) || attempt == 99 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        Ok(crate::pb::CommitOffsetResponse { error_code, ..Default::default() })
    }

    async fn fetch_offset(
        &self,
        req: crate::pb::FetchOffsetRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::FetchOffsetResponse, Status> {
        let (committed_offset, metadata, error_code) =
            self.broker.offset_fetch(&req.group_id, &req.topic, req.partition).await?;
        Ok(crate::pb::FetchOffsetResponse {
            committed_offset,
            metadata,
            error_code,
            ..Default::default()
        })
    }

    async fn create_topics(
        &self,
        req: crate::pb::CreateTopicsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CreateTopicsResponse, Status> {
        let topics = req
            .topics
            .iter()
            .map(|topic| (topic.name.clone(), topic.num_partitions, topic.replication_factor))
            .collect();
        let timeout_ms = if req.timeout_ms > 0 { req.timeout_ms } else { 30_000 };
        let results = self.broker.create_topics(topics, timeout_ms, req.validate_only).await?;
        Ok(crate::pb::CreateTopicsResponse {
            results: results
                .into_iter()
                .map(|(name, error_code)| crate::pb::TopicError {
                    name,
                    error_code,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        })
    }

    async fn delete_topics(
        &self,
        req: crate::pb::DeleteTopicsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DeleteTopicsResponse, Status> {
        let timeout_ms = if req.timeout_ms > 0 { req.timeout_ms } else { 30_000 };
        let results = self.broker.delete_topics(req.topics.clone(), timeout_ms).await?;
        Ok(crate::pb::DeleteTopicsResponse {
            results: results
                .into_iter()
                .map(|(name, error_code)| crate::pb::TopicError {
                    name,
                    error_code,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        })
    }

    async fn describe_configs(
        &self,
        req: crate::pb::DescribeConfigsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DescribeConfigsResponse, Status> {
        let (error_code, values) = self
            .broker
            .describe_configs(
                req.resource_type.to_i32() as i8,
                &req.resource_name,
                &req.config_keys,
                req.include_synonyms,
            )
            .await?;
        Ok(crate::pb::DescribeConfigsResponse { error_code, values, ..Default::default() })
    }

    async fn alter_configs(
        &self,
        req: crate::pb::AlterConfigsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::AlterConfigsResponse, Status> {
        let entries: Vec<(String, String, i8)> = req
            .entries
            .iter()
            .map(|e| (e.name.clone(), e.value.clone(), e.op.to_i32() as i8))
            .collect();
        let error_code = self
            .broker
            .alter_configs(req.resource_type.to_i32() as i8, &req.resource_name, &entries, req.validate_only)
            .await?;
        Ok(crate::pb::AlterConfigsResponse { error_code, ..Default::default() })
    }

    async fn create_partitions(
        &self,
        req: crate::pb::CreatePartitionsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CreatePartitionsResponse, Status> {
        let error_code = self
            .broker
            .create_partitions(&req.topic, req.total_count, req.validate_only, req.timeout_ms)
            .await?;
        Ok(crate::pb::CreatePartitionsResponse { error_code, ..Default::default() })
    }

    async fn delete_records(
        &self,
        req: crate::pb::DeleteRecordsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DeleteRecordsResponse, Status> {
        let (low_watermark, error_code) =
            self.broker.delete_records(&req.topic, req.partition, req.before_offset).await?;
        Ok(crate::pb::DeleteRecordsResponse {
            low_watermark,
            error_code,
            ..Default::default()
        })
    }

    async fn list_groups(
        &self,
        _req: crate::pb::ListGroupsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::ListGroupsResponse, Status> {
        let (error_code, groups) = self.broker.list_groups().await?;
        Ok(crate::pb::ListGroupsResponse { error_code, groups, ..Default::default() })
    }

    async fn describe_groups(
        &self,
        req: crate::pb::DescribeGroupsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DescribeGroupsResponse, Status> {
        let groups = self.broker.describe_groups(&req.group_ids).await?;
        Ok(crate::pb::DescribeGroupsResponse { groups, ..Default::default() })
    }

    async fn describe_share_groups(
        &self,
        req: crate::pb::DescribeShareGroupsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DescribeShareGroupsResponse, Status> {
        let mut groups = Vec::new();
        for group_id in &req.group_ids {
            // Share groups are managed by the group
            // coordinator (the broker rejects client
            // FindCoordinator key type 2 with error 42).
            let conn = self.broker.coordinator_fresh(group_id, 0).await?;
            groups.push(self.broker.share_group_describe(&conn, group_id).await?);
        }
        Ok(crate::pb::DescribeShareGroupsResponse {
            groups,
            ..Default::default()
        })
    }

    async fn delete_groups(
        &self,
        req: crate::pb::DeleteGroupsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DeleteGroupsResponse, Status> {
        let results = self
            .broker
            .delete_groups(&req.group_ids)
            .await?
            .into_iter()
            .map(|(group_id, error_code)| crate::pb::GroupErrorResult {
                group_id,
                error_code,
                ..Default::default()
            })
            .collect();
        Ok(crate::pb::DeleteGroupsResponse { results, ..Default::default() })
    }

    async fn delete_group_offsets(
        &self,
        req: crate::pb::DeleteGroupOffsetsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DeleteGroupOffsetsResponse, Status> {
        let error_code = self
            .broker
            .delete_group_offsets(&req.group_id, &req.topic, &req.partitions)
            .await?;
        Ok(crate::pb::DeleteGroupOffsetsResponse { error_code, ..Default::default() })
    }

    async fn describe_acls(
        &self,
        req: crate::pb::DescribeAclsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DescribeAclsResponse, Status> {
        let default_acl = crate::pb::Acl::default();
        let filter = req.filter.as_deref().unwrap_or(&default_acl);
        let (error_code, acls) = self.broker.describe_acls(filter).await?;
        Ok(crate::pb::DescribeAclsResponse { error_code, acls, ..Default::default() })
    }

    async fn create_acls(
        &self,
        req: crate::pb::CreateAclsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CreateAclsResponse, Status> {
        let error_codes = self.broker.create_acls(&req.acls).await?;
        Ok(crate::pb::CreateAclsResponse { error_codes, ..Default::default() })
    }

    async fn delete_acls(
        &self,
        req: crate::pb::DeleteAclsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DeleteAclsResponse, Status> {
        let error_codes = self.broker.delete_acls(&req.filters).await?;
        Ok(crate::pb::DeleteAclsResponse { error_codes, ..Default::default() })
    }

    async fn list_transactions(
        &self,
        _req: crate::pb::ListTransactionsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::ListTransactionsResponse, Status> {
        let (error_code, transactions) = self.broker.list_transactions().await?;
        Ok(crate::pb::ListTransactionsResponse {
            error_code,
            transactions,
            ..Default::default()
        })
    }

    async fn open_share_group(
        &self,
        req: crate::pb::OpenShareGroupRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::OpenShareGroupResponse, Status> {
        let coordinator = self.broker.coordinator_fresh(&req.group_id, 0).await?;
        coordinator.lock().await.require_share_session()?;
        let (by_name, by_id) = self.broker.topic_id_maps(&req.topics).await?;
        if by_name.is_empty() {
            return Ok(crate::pb::OpenShareGroupResponse {
                error_code: -1,
                ..Default::default()
            });
        }
        let mut beat = None;
        for _ in 0..20 {
            let b = self
                .broker
                .share_heartbeat(
                    &coordinator,
                    &req.group_id,
                    "",
                    0,
                    if req.group_instance_id.is_empty() {
                        None
                    } else {
                        Some(req.group_instance_id.as_str())
                    },
                    Some(&req.topics),
                )
                .await?;
            if coordinator_pending(b.error_code) {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                continue;
            }
            beat = Some(b);
            break;
        }
        let Some(beat) = beat else {
            return Ok(crate::pb::OpenShareGroupResponse {
                error_code: 16,
                ..Default::default()
            });
        };
        if beat.error_code != 0 {
            return Ok(crate::pb::OpenShareGroupResponse {
                error_code: beat.error_code,
                ..Default::default()
            });
        }
        // The joining heartbeat's assignment is usually empty;
        // the coordinator delivers partitions on the next
        // heartbeat(s). Settle (bounded) so OpenShareGroup
        // returns with the member's real assignment.
        let mut beat = beat;
        let settle_deadline = tokio::time::Instant::now()
            + std::time::Duration::from_secs(15);
        while beat
            .assignment
            .as_ref()
            .map(|a| a.iter().all(|(_, parts)| parts.is_empty()))
            .unwrap_or(true)
            && tokio::time::Instant::now() < settle_deadline
        {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let next = self
                .broker
                .share_heartbeat(
                    &coordinator,
                    &req.group_id,
                    &beat.member_id.clone(),
                    beat.member_epoch,
                    None,
                    None,
                )
                .await?;
            if next.error_code != 0 {
                return Ok(crate::pb::OpenShareGroupResponse {
                    error_code: next.error_code,
                    ..Default::default()
                });
            }
            beat = next;
        }
        let assignment = beat.assignment.clone().unwrap_or_default();
        let partitions: Vec<crate::pb::TopicPartition> = assignment
            .iter()
            .flat_map(|(id, parts)| {
                let topic = by_id.get(id).cloned().unwrap_or_default();
                parts.iter().map(move |partition| crate::pb::TopicPartition {
                    topic: topic.clone(),
                    partition: *partition,
                    ..Default::default()
                }).collect::<Vec<_>>()
            })
            .collect();
        let session_id = format!(
            "share-{}",
            self.session_counter.fetch_add(1, Ordering::Relaxed)
        );
        self.share_sessions.lock().await.insert(
            session_id.clone(),
            Arc::new(ShareSession {
                coordinator,
                group_id: req.group_id.clone(),
                topic_ids: by_name,
                state: Mutex::new(ShareSessionState {
                    member_id: beat.member_id.clone(),
                    member_epoch: beat.member_epoch,
                    heartbeat_interval_ms: beat.heartbeat_interval_ms,
                    last_heartbeat: tokio::time::Instant::now(),
                    assignment,
                    id_to_name: by_id,
                    fetch_epoch: 0,
                }),
            }),
        );
        Ok(crate::pb::OpenShareGroupResponse {
            session_id,
            error_code: 0,
            assignment: Some(Box::new(crate::pb::Assignment {
                generation_id: beat.member_epoch,
                member_id: beat.member_id.clone(),
                partitions,
                ..Default::default()
            })),
            ..Default::default()
        })
    }

    async fn share_poll(
        &self,
        req: crate::pb::SharePollRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::SharePollResponse, Status> {
        let Some(session) = self
            .share_sessions
            .lock()
            .await
            .get(&req.session_id)
            .cloned()
        else {
            return Ok(crate::pb::SharePollResponse {
                error_code: -1,
                ..Default::default()
            });
        };
        // Keep the session locked until the broker consumes this epoch.
        // A concurrent poll, acknowledgement or close must follow it.
        let mut state = session.state.lock().await;
        if state.fetch_epoch < 0 {
            return Ok(crate::pb::SharePollResponse { error_code: -1, ..Default::default() });
        }
        let interval = std::time::Duration::from_millis(
            (state.heartbeat_interval_ms.max(1_000) / 3) as u64,
        );
        if state.last_heartbeat.elapsed() >= interval {
            let beat = self.broker.share_heartbeat(
                &session.coordinator,
                &session.group_id,
                &state.member_id,
                state.member_epoch,
                None,
                None,
            ).await?;
            if beat.error_code != 0 {
                return Ok(crate::pb::SharePollResponse {
                    error_code: beat.error_code,
                    ..Default::default()
                });
            }
            state.member_epoch = beat.member_epoch;
            state.heartbeat_interval_ms = beat.heartbeat_interval_ms;
            state.last_heartbeat = tokio::time::Instant::now();
            if let Some(assignment) = beat.assignment {
                state.assignment = assignment;
            }
        }
        let max_records = if req.max_records > 0 { req.max_records } else { 100 };
        let max_wait = if req.max_wait_ms > 0 { req.max_wait_ms } else { 500 };
        let (error_code, parts) = self
            .broker
            .share_fetch(
                &session.coordinator,
                &session.group_id,
                &state.member_id,
                state.fetch_epoch,
                max_wait,
                max_records,
                &state.assignment,
                &[],
            )
            .await?;
        if error_code == 0 {
            state.advance();
        }
        let mut records = Vec::new();
        let mut first_partition_error = 0;
        for part in parts {
            if part.error_code != 0 && first_partition_error == 0 {
                first_partition_error = part.error_code;
            }
            let topic = state.id_to_name
                .get(&part.topic_id)
                .cloned()
                .unwrap_or_default();
            for (rec, offset, delivery) in part.records {
                records.push(crate::pb::SharePollRecord {
                    topic: topic.clone(),
                    partition: part.partition,
                    offset,
                    key: rec.key,
                    value: rec.value,
                    headers: rec.headers,
                    timestamp_ms: rec.timestamp_ms,
                    delivery_count: delivery,
                    null_key: rec.key_null,
                    ..Default::default()
                });
            }
        }
        Ok(crate::pb::SharePollResponse {
            records,
            error_code: if error_code != 0 { error_code } else { first_partition_error },
            ..Default::default()
        })
    }

    async fn share_ack(
        &self,
        req: crate::pb::ShareAckRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::ShareAckResponse, Status> {
        let Some(session) = self
            .share_sessions
            .lock()
            .await
            .get(&req.session_id)
            .cloned()
        else {
            return Ok(crate::pb::ShareAckResponse {
                error_code: -1,
                ..Default::default()
            });
        };
        // Bind acknowledgements to the IDs used for delivery. A topic
        // recreated under the same name must never receive an old ack.
        let mut per_partition: HashMap<([u8; 16], i32), Vec<(i64, u8)>> = HashMap::new();
        for entry in &req.entries {
            if !(1..=3).contains(&entry.ack_type) || entry.partition < 0 || entry.offset < 0 {
                return Err(Status::new(grpc_dc::Code::InvalidArgument, "invalid share acknowledgement"));
            }
            let Some(id) = session.topic_ids.get(&entry.topic) else {
                return Ok(crate::pb::ShareAckResponse {
                    error_code: -1,
                    ..Default::default()
                });
            };
            per_partition
                .entry((*id, entry.partition))
                .or_default()
                .push((entry.offset, entry.ack_type as u8));
        }
        let mut acks: Vec<kafka_native::client::PartitionAcks> = Vec::new();
        for ((id, partition), mut entries) in per_partition {
            entries.sort_unstable();
            let mut batches: Vec<kafka_native::client::ShareAckBatch> = Vec::new();
            for (offset, ack_type) in entries {
                match batches.last_mut() {
                    Some(last) if last.last_offset == offset => {
                        return Err(Status::new(grpc_dc::Code::InvalidArgument, "duplicate share acknowledgement"));
                    }
                    Some(last)
                        if last.ack_type == ack_type && last.last_offset.checked_add(1) == Some(offset) =>
                    {
                        last.last_offset = offset;
                    }
                    _ => batches.push(kafka_native::client::ShareAckBatch {
                        first_offset: offset,
                        last_offset: offset,
                        ack_type,
                    }),
                }
            }
            acks.push((id, partition, batches));
        }
        let mut state = session.state.lock().await;
        if state.fetch_epoch <= 0 {
            return Ok(crate::pb::ShareAckResponse { error_code: -1, ..Default::default() });
        }
        let error_code = self.broker.share_acknowledge(
            &session.coordinator,
            &session.group_id,
            &state.member_id,
            state.fetch_epoch,
            &acks,
        ).await?;
        if error_code == 0 {
            state.advance();
        }
        Ok(crate::pb::ShareAckResponse {
            error_code,
            ..Default::default()
        })
    }

    async fn close_share_group(
        &self,
        req: crate::pb::CloseShareGroupRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::CloseShareGroupResponse, Status> {
        let session = self.share_sessions.lock().await.remove(&req.session_id);
        let Some(session) = session else {
            return Ok(crate::pb::CloseShareGroupResponse {
                error_code: -1,
                ..Default::default()
            });
        };
        let mut state = session.state.lock().await;
        let opened = std::mem::replace(&mut state.fetch_epoch, -1) > 0;
        // The final acknowledgement releases the fetch session and its
        // outstanding locks. Always try to leave the group as well.
        let released = if opened {
            self.broker.share_acknowledge(
                &session.coordinator,
                &session.group_id,
                &state.member_id,
                -1,
                &[],
            ).await
        } else {
            Ok(0)
        };
        let leave = self.broker.share_heartbeat(
            &session.coordinator,
            &session.group_id,
            &state.member_id,
            -1,
            None,
            Some(&[]),
        ).await;
        let error_code = match released? {
            0 => leave?.error_code,
            err => err,
        };
        Ok(crate::pb::CloseShareGroupResponse {
            error_code,
            ..Default::default()
        })
    }

    async fn describe_transactions(
        &self,
        req: crate::pb::DescribeTransactionsRequest,
        _ctx: CallCtx,
    ) -> Result<crate::pb::DescribeTransactionsResponse, Status> {
        let transactions = self.broker.describe_transactions(&req.transactional_ids).await?;
        Ok(crate::pb::DescribeTransactionsResponse { transactions, ..Default::default() })
    }
}

pub(crate) async fn compute_assignments(
    broker: &Broker,
    protocol: &str,
    members: &[(String, Option<String>, Vec<u8>)],
) -> Result<Vec<(String, Vec<u8>)>, Status> {
    let mut member_topics: Vec<(String, Vec<String>)> = members
        .iter()
        .map(|(member_id, _, subscription)| (member_id.clone(), decode_subscription(subscription)))
        .collect();
    member_topics.sort_by(|a, b| a.0.cmp(&b.0));

    let mut all_topics = std::collections::BTreeSet::new();
    for (_, topics) in &member_topics {
        for topic in topics {
            all_topics.insert(topic.clone());
        }
    }

    let metadata = broker
        .partition_metadata(&all_topics.into_iter().collect::<Vec<_>>())
        .await?;
    let mut partitions_by_topic: std::collections::BTreeMap<String, Vec<i32>> =
        std::collections::BTreeMap::new();
    for topic in metadata.topics {
        if topic.error_code != 0 {
            continue;
        }
        let mut partitions: Vec<i32> = topic
            .partitions
            .iter()
            .filter(|partition| partition.error_code == 0)
            .map(|partition| partition.id)
            .collect();
        partitions.sort_unstable();
        partitions_by_topic.insert(topic.name, partitions);
    }

    let mut assigned: HashMap<String, Vec<(String, i32)>> = member_topics
        .iter()
        .map(|(member_id, _)| (member_id.clone(), Vec::new()))
        .collect();

    if protocol == "roundrobin" {
        let mut pairs: Vec<(String, i32)> = Vec::new();
        for (topic, partitions) in &partitions_by_topic {
            for partition in partitions {
                pairs.push((topic.clone(), *partition));
            }
        }
        pairs.sort();
        let mut cursor = 0usize;
        for (topic, partition) in pairs {
            for _ in 0..member_topics.len() {
                let (member_id, topics) = &member_topics[cursor % member_topics.len()];
                cursor += 1;
                if topics.contains(&topic) {
                    assigned
                        .get_mut(member_id)
                        .expect("assignment member")
                        .push((topic.clone(), partition));
                    break;
                }
            }
        }
    } else {
        // Kafka's range assignor: contiguous ranges, assigned
        // independently for each topic.
        for (topic, partitions) in &partitions_by_topic {
            let subscribers: Vec<&(String, Vec<String>)> = member_topics
                .iter()
                .filter(|(_, topics)| topics.contains(topic))
                .collect();
            if subscribers.is_empty() {
                continue;
            }
            let base = partitions.len() / subscribers.len();
            let extra = partitions.len() % subscribers.len();
            let mut cursor = 0usize;
            for (index, (member_id, _)) in subscribers.iter().enumerate() {
                let count = base + usize::from(index < extra);
                for partition in &partitions[cursor..cursor + count] {
                    assigned
                        .get_mut(member_id.as_str())
                        .expect("assignment member")
                        .push((topic.clone(), *partition));
                }
                cursor += count;
            }
        }
    }

    Ok(member_topics
        .iter()
        .map(|(member_id, _)| {
            let partitions = assigned.get(member_id).cloned().unwrap_or_default();
            (member_id.clone(), encode_assignment(&partitions))
        })
        .collect())
}

enum Sub848 {
    Done,
    Fallback,
}

/// KIP-848 next-gen consumer protocol membership
/// (ConsumerGroupHeartbeat, API 68): the broker assigns
/// partitions server-side by topic id; the member heartbeats
/// its current assignment back and adopts replacements as
/// they arrive. Returns Fallback only when the joining
/// heartbeat proves the broker will not run this group under
/// the new protocol (UNSUPPORTED_VERSION, or no topic ids),
/// so the caller can run the classic protocol instead.
async fn run_subscribe_848(
    broker: Arc<Broker>,
    groups: Arc<Mutex<HashMap<String, GroupSession>>>,
    req: &crate::pb::GroupSubscribeRequest,
    tx: &GroupOutput,
    coordinator: Arc<Mutex<kafka_native::client::Conn>>,
) -> Sub848 {
    let group_instance_id = if req.group_instance_id.is_empty() {
        None
    } else {
        Some(req.group_instance_id.clone())
    };
    let mut member_id = String::new();
    let mut member_epoch = 0i32;
    // Static takeover: a KIP-848 broker rejects a duplicate
    // instance join until the owner leaves (no instant fencing
    // like classic JoinGroup). Both subscribes usually live in
    // this one service, so fence here: flag the live session
    // superseded; its loop reports the fencing and leaves,
    // and the join below retries through the ownership window.
    let superseded = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if group_instance_id.is_some() {
        let map = groups.lock().await;
        if let Some(session) = map.get(&req.group_id) {
            if session.group_instance_id == group_instance_id {
                session
                    .superseded
                    .store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    'membership: loop {
        if tx.is_closed() {
            return Sub848::Done;
        }
        let (_by_name, by_id) = match broker.topic_id_maps(&req.topics).await {
            Ok(maps) if !maps.1.is_empty() => maps,
            _ => return Sub848::Fallback,
        };

        // Joining heartbeat: epoch 0, no current assignment.
        // A static member whose instance id is owned by a live
        // member gets STALE_MEMBER_EPOCH (111) with the owner's
        // member id in the response; re-heartbeating under that
        // id (at its current epoch) fences the owner and takes
        // the membership over.
        let mut current: Vec<([u8; 16], Vec<i32>)> = Vec::new();
        let mut join_epoch = member_epoch;
        let mut join_attempts = 0u32;
        let join = loop {
            join_attempts += 1;
            let beat = match broker
                .consumer_heartbeat(
                    &coordinator,
                    &req.group_id,
                    &member_id,
                    join_epoch,
                    group_instance_id.as_deref(),
                    300_000,
                    &req.topics,
                    &current,
                )
                .await
            {
                Ok(beat) => beat,
                Err(error) => {
                    tx.fail(-1, error.message);
                    return Sub848::Done;
                }
            };
            if beat.error_code == 111
                && member_id.is_empty()
                && !beat.member_id.is_empty()
            {
                member_id = beat.member_id.clone();
                join_epoch = beat.member_epoch;
                continue;
            }
            // A seeded static id the broker has forgotten:
            // drop it and join as a fresh member.
            if beat.error_code == 25 && !member_id.is_empty() {
                member_id.clear();
                join_epoch = 0;
                continue;
            }
            // Static ownership window: the previous member
            // (usually superseded by this very subscribe) has
            // not left yet; the broker rejects with
            // STALE_MEMBER_EPOCH (111) until it does.
            if beat.error_code == 111
                && group_instance_id.is_some()
                && join_attempts < 100
            {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                continue;
            }
            break beat;
        };
        // UNSUPPORTED_VERSION (35): the broker advertises the
        // API but will not run consumer groups (e.g. the new
        // coordinator protocol is disabled): classic fallback.
        if join.error_code == 35 && member_id.is_empty() {
            return Sub848::Fallback;
        }
        // Transient coordinator states (14/15/16): retry.
        if coordinator_pending(join.error_code) {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            continue 'membership;
        }
        if join.error_code != 0 {
            tx.fail(
                join.error_code,
                format!(
                    "kafka ConsumerGroupHeartbeat failed with error {} {}",
                    join.error_code, join.error_message
                ),
            );
            return Sub848::Done;
        }
        member_id = join.member_id.clone();
        member_epoch = join.member_epoch;
        if let Some(assignment) = &join.assignment {
            current = assignment.clone();
        }
        let mut heartbeat_interval = std::time::Duration::from_millis(
            (join.heartbeat_interval_ms.max(1_000)) as u64,
        );

        let resolve = |current: &Vec<([u8; 16], Vec<i32>)>| -> Vec<(String, i32)> {
            let mut out = Vec::new();
            for (id, partitions) in current {
                if let Some(name) = by_id.get(id) {
                    for partition in partitions {
                        out.push((name.clone(), *partition));
                    }
                }
            }
            out
        };
        let assigned = resolve(&current);

        groups.lock().await.insert(
            req.group_id.clone(),
            GroupSession {
                generation_id: member_epoch,
                member_id: member_id.clone(),
                group_instance_id: group_instance_id.clone(),
                superseded: superseded.clone(),
            },
        );
        let mut subscription = Subscription::new(&broker, req, tx);
        let active = subscription.assign(member_epoch, &member_id, assigned).await.is_ok();

        let mut last_heartbeat = tokio::time::Instant::now() - heartbeat_interval;
        let mut rejoin = false;

        'poll: loop {
            if !active || tx.is_closed() {
                break 'poll;
            }
            if superseded.load(std::sync::atomic::Ordering::SeqCst) {
                tx.fail(
                    110,
                    "kafka member fenced by a duplicate instance",
                );
                break 'poll;
            }
            if last_heartbeat.elapsed() >= heartbeat_interval {
                let beat = match broker
                    .consumer_heartbeat(
                        &coordinator,
                        &req.group_id,
                        &member_id,
                        member_epoch,
                        group_instance_id.as_deref(),
                        300_000,
                        &req.topics,
                        &current,
                    )
                    .await
                {
                    Ok(beat) => beat,
                    Err(error) => {
                        tx.fail(-1, error.message);
                        break 'poll;
                    }
                };
                match beat.error_code {
                    0 => {
                        member_epoch = beat.member_epoch;
                        heartbeat_interval = std::time::Duration::from_millis(
                            (beat.heartbeat_interval_ms.max(1_000)) as u64,
                        );
                        if let Some(assignment) = &beat.assignment {
                            if *assignment != current {
                                current = assignment.clone();
                                let next = resolve(&current);
                                groups.lock().await.insert(
                                    req.group_id.clone(),
                                    GroupSession {
                                        generation_id: member_epoch,
                                        member_id: member_id.clone(),
                                        group_instance_id: group_instance_id
                                            .clone(),
                                        superseded: superseded.clone(),
                                    },
                                );
                                if subscription.assign(member_epoch, &member_id, next).await.is_err() {
                                    break 'poll;
                                }
                            }
                        }
                    }
                    // FENCED_MEMBER_EPOCH (110) for a static
                    // member: a duplicate instance took it over;
                    // surface the fencing (silently rejoining
                    // would fence the other member in turn).
                    // STALE_MEMBER_EPOCH (111), and 110 for
                    // dynamic members: rejoin with epoch 0 under
                    // the same member id. UNKNOWN_MEMBER_ID (25):
                    // the broker forgot us; rejoin fresh.
                    110 | 111 if group_instance_id.is_some() => {
                        tx.fail(
                            beat.error_code,
                            "kafka member fenced by a duplicate instance",
                        );
                        break 'poll;
                    }
                    110 | 111 => {
                        rejoin = true;
                        break 'poll;
                    }
                    25 => {
                        member_id.clear();
                        member_epoch = 0;
                        rejoin = true;
                        break 'poll;
                    }
                    error_code => {
                        tx.fail(
                            error_code,
                            format!(
                                "kafka ConsumerGroupHeartbeat failed with error {error_code}"
                            ),
                        );
                        break 'poll;
                    }
                }
                last_heartbeat = tokio::time::Instant::now();
            }

            if subscription.poll().await.is_err() {
                break 'poll;
            }
        }

        if !rejoin {
            // Final exit: drop the commit-offset session and
            // leave via a heartbeat with epoch -1 (there is no
            // LeaveGroup under KIP-848). On a rejoin the member
            // must NOT leave first.
            let mut active_groups = groups.lock().await;
            if active_groups
                .get(&req.group_id)
                .is_some_and(|session| session.member_id == member_id)
            {
                active_groups.remove(&req.group_id);
            }
            drop(active_groups);
            if !member_id.is_empty() {
                let _ = broker
                    .consumer_heartbeat(
                        &coordinator,
                        &req.group_id,
                        &member_id,
                        -1,
                        group_instance_id.as_deref(),
                        300_000,
                        &req.topics,
                        &current,
                    )
                    .await;
            }
            return Sub848::Done;
        }
    }
}

async fn run_subscribe(
    broker: Arc<Broker>,
    groups: Arc<Mutex<HashMap<String, GroupSession>>>,
    req: crate::pb::GroupSubscribeRequest,
    tx: GroupOutput,
) {
    let session_timeout_ms = if req.session_timeout_ms > 0 {
        req.session_timeout_ms
    } else {
        45_000
    };
    let group_instance_id = if req.group_instance_id.is_empty() {
        None
    } else {
        Some(req.group_instance_id.clone())
    };
    let mut member_id = String::new();

    // KIP-848: when the coordinator advertises
    // ConsumerGroupHeartbeat, run the next-gen consumer
    // protocol first; it falls back to the classic protocol
    // below when the broker refuses (UNSUPPORTED_VERSION on
    // the joining heartbeat, or topic ids unavailable).
    // group_protocol "consumer" requires KIP-848, "classic"
    // skips it entirely.
    let protocol = req.group_protocol.to_ascii_lowercase();
    let want_848 = protocol != "classic";
    let force_848 = protocol == "consumer";
    if want_848 {
        let coordinator = broker.coordinator_fresh(&req.group_id, 0).await;
        let supported = match &coordinator {
            Ok(conn) => conn.lock().await.has_api(API_CONSUMER_GROUP_HEARTBEAT),
            Err(_) => false,
        };
        if supported {
            match run_subscribe_848(
                broker.clone(),
                groups.clone(),
                &req,
                &tx,
                coordinator.expect("coordinator checked above"),
            )
            .await
            {
                Sub848::Done => return,
                Sub848::Fallback => {
                    if force_848 {
                        tx.fail(
                            -1,
                            "KIP-848 consumer protocol unavailable on this broker",
                        );
                        return;
                    }
                }
            }
        } else if force_848 {
            tx.fail(
                -1,
                "KIP-848 consumer protocol unavailable on this broker",
            );
            return;
        }
    }

    'membership: loop {
        if tx.is_closed() {
            return;
        }

        let coordinator = match broker.coordinator_fresh(&req.group_id, 0).await {
            Ok(conn) => conn,
            Err(error) => {
                tx.fail(-1, error.message);
                return;
            }
        };
        let subscription = encode_subscription(&req.topics);
        let protocols = vec![
            ("range".to_string(), subscription.clone()),
            ("roundrobin".to_string(), subscription),
        ];
        let join = match broker
            .join_group(
                &coordinator,
                &req.group_id,
                &member_id,
                group_instance_id.as_deref(),
                session_timeout_ms,
                300_000,
                protocols,
            )
            .await
        {
            Ok(join) => join,
            Err(error) => {
                tx.fail(-1, error.message);
                return;
            }
        };

        // MEMBER_ID_REQUIRED carries the broker-assigned ID;
        // retry immediately with it, matching Kafka clients.
        if join.error_code == 79 && !join.member_id.is_empty() {
            member_id = join.member_id;
            continue 'membership;
        }
        // Transient coordinator states on a fresh broker:
        // COORDINATOR_LOAD_IN_PROGRESS (14),
        // COORDINATOR_NOT_AVAILABLE (15), NOT_COORDINATOR (16).
        // Rediscover and retry instead of failing the subscription.
        if coordinator_pending(join.error_code) {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            continue 'membership;
        }
        if join.error_code != 0 {
            tx.fail(
                join.error_code,
                format!("kafka JoinGroup failed with error {}", join.error_code),
            );
            return;
        }
        member_id = join.member_id.clone();

        let assignments = if join.leader_id == member_id {
            match compute_assignments(&broker, &join.protocol_name, &join.members).await {
                Ok(assignments) => assignments,
                Err(error) => {
                    tx.fail(-1, error.message);
                    let _ = broker
                        .leave_group(
                            &coordinator,
                            &req.group_id,
                            &member_id,
                            group_instance_id.as_deref(),
                        )
                        .await;
                    return;
                }
            }
        } else {
            Vec::new()
        };

        let (sync_error, assignment_bytes) = match broker
            .sync_group(
                &coordinator,
                &req.group_id,
                join.generation_id,
                &member_id,
                group_instance_id.as_deref(),
                &join.protocol_name,
                assignments,
            )
            .await
        {
            Ok(result) => result,
            Err(error) => {
                tx.fail(-1, error.message);
                let _ = broker
                    .leave_group(
                        &coordinator,
                        &req.group_id,
                        &member_id,
                        group_instance_id.as_deref(),
                    )
                    .await;
                return;
            }
        };
        if matches!(sync_error, 22 | 25 | 27) {
            if sync_error == 25 {
                member_id.clear();
            }
            continue 'membership;
        }
        if sync_error != 0 {
            tx.fail(
                sync_error,
                format!("kafka SyncGroup failed with error {sync_error}"),
            );
            let _ = broker
                .leave_group(
                    &coordinator,
                    &req.group_id,
                    &member_id,
                    group_instance_id.as_deref(),
                )
                .await;
            return;
        }

        let assigned = decode_assignment(&assignment_bytes);
        groups.lock().await.insert(
            req.group_id.clone(),
            GroupSession {
                generation_id: join.generation_id,
                member_id: member_id.clone(),
                group_instance_id: group_instance_id.clone(),
                superseded: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            },
        );
        let mut subscription = Subscription::new(&broker, &req, &tx);
        let active = subscription.assign(join.generation_id, &member_id, assigned).await.is_ok();

        let heartbeat_interval = std::time::Duration::from_millis(
            ((session_timeout_ms / 3).max(1_000)) as u64,
        );
        let mut last_heartbeat = tokio::time::Instant::now() - heartbeat_interval;
        let mut rejoin = false;

        'poll: loop {
            if !active || tx.is_closed() {
                break 'poll;
            }
            if last_heartbeat.elapsed() >= heartbeat_interval {
                match broker
                    .heartbeat(
                        &coordinator,
                        &req.group_id,
                        join.generation_id,
                        &member_id,
                        group_instance_id.as_deref(),
                    )
                    .await
                {
                    Ok(0) => {
                    }
                    Ok(22 | 27) => {
                        rejoin = true;
                        break 'poll;
                    }
                    Ok(25) => {
                        member_id.clear();
                        rejoin = true;
                        break 'poll;
                    }
                    Ok(error_code) => {
                        tx.fail(
                            error_code,
                            format!("kafka Heartbeat failed with error {error_code}"),
                        );
                        break 'poll;
                    }
                    Err(error) => {
                        tx.fail(-1, error.message);
                        break 'poll;
                    }
                }
                last_heartbeat = tokio::time::Instant::now();
            }

            if subscription.poll().await.is_err() {
                break 'poll;
            }
        }

        if !rejoin {
            // Final exit: drop the commit-offset session and
            // leave the group. On a rejoin (rebalance /
            // heartbeat 22/25/27) the member must NOT leave:
            // leaving first makes the broker forget the
            // member id, and the rejoin then fails with
            // UNKNOWN_MEMBER_ID (25).
            let mut active_groups = groups.lock().await;
            if active_groups
                .get(&req.group_id)
                .is_some_and(|session| session.member_id == member_id)
            {
                active_groups.remove(&req.group_id);
            }
            drop(active_groups);
            let _ = broker
                .leave_group(
                    &coordinator,
                    &req.group_id,
                    &member_id,
                    group_instance_id.as_deref(),
                )
                .await;
            return;
        }
    }
}

#[cfg(test)]
mod producer_tests {
    use super::*;
    use crate::stub::Kafka;

    #[tokio::test]
    async fn close_drains_one_producer_without_blocking_other_sessions() {
        let service = KafkaService::new(KafkaConfig {
            broker: "127.0.0.1:0".into(), client_id: "test".into(), sasl: None, tls: None,
        });
        let first = Arc::new(ProducerSession::new(1, 0, "first".into()));
        let second = Arc::new(ProducerSession::new(2, 0, "second".into()));
        service.sessions.lock().await.extend([
            ("first".into(), first.clone()), ("second".into(), second.clone()),
        ]);
        let guard = service.lock_producer("first", &first).await.unwrap();
        let closing = service.close_producer(crate::pb::CloseProducerRequest {
            session_id: "first".into(), ..Default::default()
        }, CallCtx::detached("close"));
        tokio::pin!(closing);
        tokio::select! {
            biased;
            _ = &mut closing => panic!("closed during an active write"),
            _ = tokio::task::yield_now() => {}
        }
        assert!(!service.sessions.try_lock().expect("sessions held while closing").contains_key("first"));
        drop(service.lock_producer("second", &second).await.unwrap());
        drop(guard);
        closing.await.unwrap();
        assert!(service.lock_producer("first", &first).await.is_err());
    }

    #[tokio::test]
    async fn unfinished_local_offsets_and_idle_sessions_need_no_broker_abort() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = KafkaService::new(KafkaConfig {
            broker: listener.local_addr().unwrap().to_string(),
            client_id: "test".into(),
            sasl: None,
            tls: None,
        });
        let ctx = || CallCtx::detached("test");
        for mode in ["idle", "staged", "discard"] {
            let session = Arc::new(ProducerSession::new(1, 0, "transaction".into()));
            service.sessions.lock().await.insert(mode.into(), session.clone());
            let client = async {
                if mode != "idle" {
                    let staged = service.commit_offset(crate::pb::CommitOffsetRequest {
                        session_id: mode.into(), group_id: "group".into(), topic: "events".into(),
                        committed_offset: 7, ..Default::default()
                    }, ctx()).await.unwrap();
                    assert_eq!(staged.error_code, 0);
                    assert_eq!(session.txn_offsets.lock().await.len(), 1);
                }
                if mode == "discard" {
                    let ended = service.end_transaction(crate::pb::EndTransactionRequest {
                        session_id: mode.into(), commit: false, ..Default::default()
                    }, ctx()).await.unwrap();
                    assert_eq!(ended.error_code, 0);
                    assert!(session.txn_offsets.lock().await.is_empty());
                }
                service.close_producer(crate::pb::CloseProducerRequest {
                    session_id: mode.into(), ..Default::default()
                }, ctx()).await.unwrap();
                assert!(service.sessions.lock().await.is_empty());
            };
            tokio::select! {
                () = client => {}
                _ = listener.accept() => panic!("unexpected broker request for {mode} producer"),
            }
        }
    }
}
