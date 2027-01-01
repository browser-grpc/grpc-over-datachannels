//! Both classic and KIP-848 groups use the same assignment, offset and fetch
//! rules. Only group membership and heartbeats depend on the protocol.

use crate::pb::{
    Assignment, GroupError, GroupSubscribeRequest, GroupSubscribeResponse, RecordBatch,
    TopicPartition,
};
use grpc_dc::{Code, Status};
use kafka_native::client::Broker;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::mpsc;

type Item = Result<GroupSubscribeResponse, Status>;
type Partition = (String, i32);
const BUFFERED_BATCHES: usize = 2;

/// One producer. Keep an extra slot so a full queue can still carry the
/// terminal error after all previously accepted assignments and batches.
pub(crate) struct GroupOutput {
    tx: mpsc::Sender<Item>,
    stall: Duration,
}

impl GroupOutput {
    pub fn channel(session_ms: i32) -> (Self, mpsc::Receiver<Item>) {
        let (tx, rx) = mpsc::channel(BUFFERED_BATCHES + 1);
        // Bound a stalled write to a fraction of the session so we can
        // leave the group instead of silently losing the membership.
        let ms = if session_ms > 0 {
            (session_ms / 3).clamp(1, 5000)
        } else {
            5000
        };
        (
            Self {
                tx,
                stall: Duration::from_millis(ms as u64),
            },
            rx,
        )
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }

    pub fn fail(&self, error_code: i32, message: impl Into<String>) {
        let _ = self.tx.try_send(Ok(GroupSubscribeResponse {
            group_error: Some(Box::new(GroupError {
                error_code,
                message: message.into(),
                ..Default::default()
            })),
            ..Default::default()
        }));
    }

    async fn send(&self, response: GroupSubscribeResponse) -> Result<(), ()> {
        match tokio::time::timeout(self.stall, self.tx.reserve_many(2)).await {
            Ok(Ok(mut slots)) => {
                slots.next().unwrap().send(Ok(response));
                Ok(())
            }
            Ok(Err(_closed)) => Err(()),
            Err(_elapsed) => {
                let _ = self.tx.try_send(Err(Status::new(
                    Code::ResourceExhausted,
                    "Kafka subscription reader stalled",
                )));
                Err(())
            }
        }
    }
}

pub(crate) struct Subscription<'a> {
    broker: &'a Broker,
    req: &'a GroupSubscribeRequest,
    output: &'a GroupOutput,
    reset_timestamp: i64,
    max_poll_records: usize,
    assigned: Vec<Partition>,
    positions: HashMap<Partition, i64>,
}

impl<'a> Subscription<'a> {
    pub fn new(
        broker: &'a Broker,
        req: &'a GroupSubscribeRequest,
        output: &'a GroupOutput,
    ) -> Self {
        Self {
            broker,
            req,
            output,
            reset_timestamp: if req.auto_offset_reset.eq_ignore_ascii_case("earliest") {
                -2
            } else {
                -1
            },
            max_poll_records: if req.max_poll_records > 0 {
                req.max_poll_records as usize
            } else {
                500
            },
            assigned: Vec::new(),
            positions: HashMap::new(),
        }
    }

    pub async fn assign(
        &mut self,
        generation_id: i32,
        member_id: &str,
        assigned: Vec<Partition>,
    ) -> Result<(), ()> {
        self.output
            .send(GroupSubscribeResponse {
                assignment: Some(Box::new(Assignment {
                    generation_id,
                    member_id: member_id.to_owned(),
                    partitions: assigned
                        .iter()
                        .map(|(topic, partition)| TopicPartition {
                            topic: topic.clone(),
                            partition: *partition,
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                })),
                ..Default::default()
            })
            .await?;

        // Preserve progress across cooperative rebalances. Fetch committed or
        // reset offsets only for new partitions and forget revoked positions.
        let mut positions = HashMap::with_capacity(assigned.len());
        for key @ (topic, partition) in &assigned {
            let offset = if let Some(value) = self.positions.remove(key) {
                value
            } else {
                tokio::select! {
                    _ = self.output.tx.closed() => return Err(()),
                    offset = self.initial_offset(topic, *partition) => offset,
                }
            };
            positions.insert(key.clone(), offset);
        }
        self.positions = positions;
        self.assigned = assigned;
        Ok(())
    }

    async fn initial_offset(&self, topic: &str, partition: i32) -> i64 {
        match self
            .broker
            .offset_fetch(&self.req.group_id, topic, partition)
            .await
        {
            Ok((offset, _, 0)) if offset >= 0 => offset,
            _ => self.reset_offset(topic, partition).await.unwrap_or(0),
        }
    }

    async fn reset_offset(&self, topic: &str, partition: i32) -> Option<i64> {
        match self
            .broker
            .list_offsets(
                topic,
                partition,
                self.reset_timestamp,
                self.req.read_committed,
            )
            .await
        {
            Ok((offset, _, 0)) => Some(offset),
            _ => None,
        }
    }

    pub async fn poll(&mut self) -> Result<(), ()> {
        tokio::select! {
            _ = self.output.tx.closed() => Err(()),
            result = self.fetch_partitions() => result,
        }
    }

    async fn fetch_partitions(&mut self) -> Result<(), ()> {
        let mut fetched = false;
        for key @ (topic, partition) in &self.assigned {
            let position = self.positions[key];
            let mut outcome = self
                .broker
                .fetch(
                    topic,
                    *partition,
                    position,
                    300,
                    1,
                    4 * 1024 * 1024,
                    self.req.read_committed,
                )
                .await
                .map_err(|error| self.output.fail(-1, error.message))?;
            match outcome.error_code {
                0 => {}
                // OFFSET_OUT_OF_RANGE or REPLICA_NOT_AVAILABLE. Preserve
                // the reset policy for brokers reporting either code.
                1 | 9 => {
                    if let Some(offset) = self.reset_offset(topic, *partition).await {
                        self.positions.insert(key.clone(), offset);
                    }
                    continue;
                }
                code => {
                    self.output
                        .fail(code, format!("kafka Fetch failed with error {code}"));
                    return Err(());
                }
            }
            outcome.limit(self.max_poll_records);
            let next = outcome.next_offset;
            let records = outcome.records;
            if records.is_empty() {
                if next > position {
                    self.positions.insert(key.clone(), next);
                    fetched = true;
                }
                continue;
            }
            self.output
                .send(GroupSubscribeResponse {
                    batch: Some(Box::new(RecordBatch {
                        topic: topic.clone(),
                        partition: *partition,
                        high_watermark: outcome.high_watermark,
                        records,
                        ..Default::default()
                    })),
                    ..Default::default()
                })
                .await?;
            self.positions.insert(key.clone(), next);
            fetched = true;
        }
        if !fetched {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kafka_native::client::KafkaConfig;

    fn batch(offset: i64) -> GroupSubscribeResponse {
        GroupSubscribeResponse {
            batch: Some(Box::new(RecordBatch {
                high_watermark: offset,
                ..Default::default()
            })),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn full_queue_reports_one_error_after_the_accepted_batches() {
        let (output, mut rx) = GroupOutput::channel(9);
        output.send(batch(1)).await.unwrap();
        output.send(batch(2)).await.unwrap();
        assert!(output.send(batch(3)).await.is_err());
        drop(output);
        for expected in 1..=2 {
            let item = rx.recv().await.unwrap().unwrap();
            assert_eq!(item.batch.unwrap().high_watermark, expected);
        }
        assert_eq!(
            rx.recv().await.unwrap().unwrap_err().code,
            Code::ResourceExhausted
        );
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn paused_reader_resumes_in_order_and_receives_group_errors() {
        let (output, mut rx) = GroupOutput::channel(0);
        output.send(batch(1)).await.unwrap();
        output.send(batch(2)).await.unwrap();
        let pending = output.send(batch(3));
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("producer did not wait"),
            _ = tokio::task::yield_now() => {}
        }
        assert_eq!(
            rx.recv()
                .await
                .unwrap()
                .unwrap()
                .batch
                .unwrap()
                .high_watermark,
            1
        );
        pending.await.unwrap();
        output.fail(110, "fenced");
        for expected in 2..=3 {
            assert_eq!(
                rx.recv()
                    .await
                    .unwrap()
                    .unwrap()
                    .batch
                    .unwrap()
                    .high_watermark,
                expected
            );
        }
        assert_eq!(
            rx.recv()
                .await
                .unwrap()
                .unwrap()
                .group_error
                .unwrap()
                .error_code,
            110
        );
    }

    #[tokio::test]
    async fn dropping_reader_wakes_blocked_writer() {
        let (output, rx) = GroupOutput::channel(0);
        output.send(batch(1)).await.unwrap();
        output.send(batch(2)).await.unwrap();
        let task = tokio::spawn(async move { output.send(batch(3)).await });
        tokio::task::yield_now().await;
        drop(rx);
        let result = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn cooperative_assignment_keeps_offsets_only_for_retained_partitions() {
        let broker = Broker::new(KafkaConfig {
            broker: "127.0.0.1:0".to_owned(),
            client_id: "subscription-test".to_owned(),
            tls: None,
            sasl: None,
        });
        let req = GroupSubscribeRequest::default();
        let (output, mut rx) = GroupOutput::channel(0);
        let mut sub = Subscription::new(&broker, &req, &output);
        let keep = ("events".to_owned(), 0);
        let revoke = ("events".to_owned(), 1);
        sub.positions = HashMap::from([(keep.clone(), 42), (revoke.clone(), 15)]);
        sub.assign(8, "reader", vec![keep.clone()]).await.unwrap();
        let assignment = rx.recv().await.unwrap().unwrap().assignment.unwrap();
        assert_eq!(assignment.generation_id, 8);
        assert_eq!(assignment.member_id, "reader");
        assert_eq!(assignment.partitions.len(), 1);
        assert_eq!(sub.positions[&keep], 42);
        assert!(!sub.positions.contains_key(&revoke));
        drop(rx);
        assert!(sub.assign(9, "reader", vec![]).await.is_err());
    }
}
