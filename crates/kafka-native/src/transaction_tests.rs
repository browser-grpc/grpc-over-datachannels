use super::*;

fn data(base: i64, pid: i64, txn: bool, count: usize) -> Vec<u8> {
    let records = vec![crate::pb::Record::default(); count];
    at(
        base,
        build_record_batch(&records, 0, pid, 0, 0, txn).unwrap(),
    )
}

fn at(base: i64, mut batch: Vec<u8>) -> Vec<u8> {
    batch[..8].copy_from_slice(&base.to_be_bytes());
    batch
}

#[test]
fn aborts_end_at_their_own_marker_and_only_hide_transactional_data() {
    let batches = [
        data(0, 4, true, 2),
        data(2, 9, true, 2),
        data(4, 4, false, 1),
        at(5, build_control_batch(9, 0, false)),
        data(6, 9, true, 1),
        at(7, build_control_batch(9, 0, true)),
        data(8, 4, true, 2),
        at(10, build_control_batch(4, 0, false)),
        data(11, 4, true, 1),
        data(12, 9, true, 1),
        at(13, build_control_batch(9, 0, false)),
        data(14, 9, true, 2),
    ]
    .concat();
    let page = |offset, stable| {
        let (records, next) =
            fetch_page(&batches, offset, stable, &[(9, 12), (4, 0), (9, 2)]).unwrap();
        (
            records.into_iter().map(|r| r.offset).collect::<Vec<_>>(),
            next,
        )
    };
    assert_eq!(page(0, Some(16)), (vec![4, 6, 11, 14, 15], 16));
    assert_eq!(page(5, Some(14)), (vec![6, 11], 14));
    assert_eq!(page(12, Some(14)), (vec![], 14));
    assert_eq!(page(15, Some(14)), (vec![], 15));
    assert_eq!(
        page(1, None),
        (vec![1, 2, 3, 4, 6, 8, 9, 11, 12, 14, 15], 16)
    );
}

#[test]
fn page_progress_does_not_cross_incomplete_or_unseen_batches() {
    let mut bytes = [data(0, 7, true, 1), at(1, build_control_batch(7, 0, false))].concat();
    let trailing = data(2, 7, true, 2);
    bytes.extend_from_slice(&trailing[..trailing.len() - 1]);
    let (records, next) = fetch_page(&bytes, 0, Some(1000), &[(7, 0)]).unwrap();
    assert!(records.is_empty());
    assert_eq!(next, 2);
    let (records, next) = fetch_page(&trailing, 3, Some(1000), &[]).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].offset, 3);
    assert_eq!(next, 4);
}

#[test]
fn empty_compacted_batch_still_advances_past_its_last_offset() {
    let mut compacted = data(43, 9, true, 0);
    compacted[23..27].copy_from_slice(&6i32.to_be_bytes());
    let crc = crc32c(&compacted[21..]);
    compacted[17..21].copy_from_slice(&crc.to_be_bytes());
    let (records, next) = fetch_page(&compacted, 40, Some(55), &[]).unwrap();
    assert!(records.is_empty());
    assert_eq!(next, 50);
}

#[test]
fn only_pending_enrollments_are_repeatable() {
    let pending = |codes: &[i32]| {
        let results: Vec<_> = codes
            .iter()
            .map(|&code| ("topic".into(), 0, code))
            .collect();
        transaction_pending(&results)
    };
    for code in [3, 5, 6, 51] {
        assert!(pending(&[code]));
        assert!(pending(&[55, code]));
        for other in [0, 29, 48, 87] {
            assert!(!pending(&[code, other]));
        }
    }
    for codes in [&[][..], &[55], &[87]] {
        assert!(!pending(codes));
    }
}

// A broker connection with versions already negotiated. Drive the real
// client with deterministic replies while topic publication is delayed.
struct Replica {
    socket: TcpStream,
    port: i32,
}

impl Replica {
    async fn pair() -> (Broker, Self) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stream = TcpStream::connect(addr).await.unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        let broker = Broker::new(KafkaConfig {
            broker: addr.to_string(),
            client_id: "test".into(),
            sasl: None,
            tls: None,
        });
        let conn = Conn {
            io: Io::Plain(stream),
            corr: 0,
            poisoned: false,
            client_id: "test".into(),
            addr: addr.to_string(),
            sasl: None,
            tls: None,
            versions: HashMap::from([
                (API_FIND_COORDINATOR, (1, 4)),
                (API_ADD_PARTITIONS_TO_TXN, (1, 3)),
                (API_METADATA, (1, 12)),
                (API_PRODUCE, (1, 9)),
            ]),
        };
        broker
            .conns
            .lock()
            .await
            .insert(addr.to_string(), Arc::new(Mutex::new(conn)));
        (
            broker,
            Self {
                socket,
                port: i32::from(addr.port()),
            },
        )
    }

    async fn request(&mut self, api: i16, version: i16) -> (i32, Vec<u8>) {
        let len = self.socket.read_i32().await.unwrap();
        assert!((10..4096).contains(&len));
        let mut frame = vec![0; len as usize];
        self.socket.read_exact(&mut frame).await.unwrap();
        let mut r = R::new(&frame);
        assert_eq!(r.i16().unwrap(), api);
        assert_eq!(r.i16().unwrap(), version);
        let corr = r.i32().unwrap();
        r.str16_opt().unwrap();
        if (api, version) != (API_PRODUCE, 7) {
            r.skip_tagged().unwrap();
        }
        (corr, frame[r.pos..].to_vec())
    }

    async fn reply(&mut self, corr: i32, payload: W) {
        let mut frame = W::new();
        frame.i32(corr);
        frame.tagged_none();
        frame.bytes(&payload.0);
        self.socket.write_i32(frame.0.len() as i32).await.unwrap();
        self.socket.write_all(&frame.0).await.unwrap();
    }

    async fn coordinator(&mut self) {
        let (corr, _) = self.request(API_FIND_COORDINATOR, 4).await;
        let mut reply = W::new();
        reply.i32(0);
        reply.carr(1);
        reply.cstr("tx");
        reply.i32(1);
        reply.cstr("127.0.0.1");
        reply.i32(self.port);
        reply.i16(0);
        reply.cstr_opt(None);
        reply.tagged_none();
        reply.tagged_none();
        self.reply(corr, reply).await;
    }

    async fn enroll(&mut self, code: i16) {
        self.coordinator().await;
        let (corr, _) = self.request(API_ADD_PARTITIONS_TO_TXN, 3).await;
        let mut reply = W::new();
        reply.i32(0);
        reply.carr(1);
        reply.cstr("events");
        reply.carr(1);
        reply.i32(0);
        reply.i16(code);
        reply.tagged_none();
        reply.tagged_none();
        reply.tagged_none();
        self.reply(corr, reply).await;
    }
}

#[tokio::test]
async fn registration_waits_for_topic_then_stops_on_success() {
    let (broker, mut replica) = Replica::pair().await;
    let attempt = broker.add_partitions_to_txn("tx", 3, 1, vec![("events".into(), vec![0])]);
    let responses = async {
        for code in [3, 5, 6, 0] {
            replica.enroll(code).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let (result, _) = tokio::join!(attempt, responses);
        assert_eq!(result.unwrap(), [("events".into(), 0, 0)]);
    })
    .await
    .unwrap();
}

impl Replica {
    async fn metadata(&mut self, version: i16, error: i16, leader: i32) {
        self.metadata_reply(version, error, leader, false).await
    }

    async fn metadata_reply(&mut self, version: i16, error: i16, leader: i32, all: bool) {
        let (corr, body) = self.request(API_METADATA, version).await;
        let mut r = R::new(&body);
        if all {
            assert_eq!(r.carr().unwrap(), None);
        } else {
            assert_eq!(r.carr().unwrap(), Some(1));
            if version >= 10 {
                assert_eq!(r.take(16).unwrap(), [0; 16]);
            }
            assert_eq!(r.cstr().unwrap(), "events");
            r.skip_tagged().unwrap();
        }
        assert_eq!(r.i8().unwrap(), 0); // No topic auto-creation.
        if version <= 10 {
            assert_eq!(r.i8().unwrap(), 0); // Cluster ACLs.
        }
        assert_eq!(r.i8().unwrap(), 0); // Topic ACLs.
        r.skip_tagged().unwrap();
        assert_eq!(r.remaining(), 0);

        let mut reply = W::new();
        reply.i32(0);
        reply.carr(0);
        reply.cstr_opt(None);
        reply.i32(1);
        reply.carr(1);
        reply.i16(error);
        reply.cstr("events");
        if version >= 10 {
            reply.bytes(&[if error == 0 { 7 } else { 0 }; 16]);
        }
        reply.i8(0);
        reply.carr(1);
        reply.i16(0);
        reply.i32(0);
        reply.i32(leader);
        reply.i32(1);
        for _ in 0..3 {
            reply.carr(0);
        }
        reply.tagged_none();
        reply.i32(0);
        reply.tagged_none();
        if version <= 10 {
            reply.i32(0); // Cluster ACLs.
        }
        reply.tagged_none();
        self.reply(corr, reply).await;
    }
}

#[tokio::test]
async fn metadata_flags_and_topic_ids_follow_the_selected_version() {
    let (broker, mut replica) = Replica::pair().await;
    let topics = ["events".to_string()];
    for version in 9..=12 {
        let conn = broker.bootstrap().await.unwrap();
        conn.lock()
            .await
            .versions
            .insert(API_METADATA, (1, version));
        if version == 9 {
            assert!(broker.topic_id_maps(&topics).await.unwrap().0.is_empty());
            let (result, _) = tokio::join!(
                broker.read_metadata(&topics, false),
                replica.metadata(9, 0, 1)
            );
            let topic = &result.unwrap().topics[0];
            assert_eq!(topic.name, "events");
            assert_eq!(topic.partitions[0].leader_id, 1);
        } else {
            let (result, _) = tokio::join!(
                broker.topic_id_maps(&topics),
                replica.metadata(version, 0, 1)
            );
            assert_eq!(result.unwrap().0["events"], [7; 16]);
        }
    }
}

#[tokio::test]
async fn share_ids_wait_for_the_partition_leader_after_propagation_lag() {
    let (broker, mut replica) = Replica::pair().await;
    let topics = ["events".to_string()];
    let responses = async {
        // Exhaust the old six sleeps, then return an ID before the leader.
        for _ in 0..7 {
            replica.metadata(12, 3, -1).await;
        }
        replica.metadata(12, 0, -1).await;
        replica.metadata(12, 0, 1).await;
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let (result, _) = tokio::join!(broker.topic_id_maps(&topics), responses);
        let (by_name, by_id) = result.unwrap();
        assert_eq!(by_name["events"], [7; 16]);
        assert_eq!(by_id[&[7; 16]], "events");
    })
    .await
    .unwrap();
}

#[test]
fn enrollment_requires_a_matching_result_for_every_partition() {
    let request = [("events".into(), vec![0, 1])];
    let entry = |id| ("events".to_string(), id, 3);
    check_enrollment(&request, &[entry(1), entry(0)]).unwrap();
    for reply in [
        vec![],
        vec![entry(1)],
        vec![entry(1), entry(1)],
        vec![entry(2), entry(1)],
    ] {
        assert!(check_enrollment(&request, &reply).is_err());
    }
}

#[tokio::test]
async fn enrollment_lost_reply_is_not_replayed() {
    let (broker, mut replica) = Replica::pair().await;
    let attempt = broker.add_partitions_to_txn("tx", 3, 1, vec![("events".into(), vec![0])]);
    let close = async {
        replica.coordinator().await;
        replica.request(API_ADD_PARTITIONS_TO_TXN, 3).await;
        replica.socket.shutdown().await.unwrap();
    };
    let (result, _) = tokio::join!(attempt, close);
    assert!(result.unwrap_err().message.contains("kafka read:"));
    assert!(broker.bootstrap().await.unwrap().lock().await.poisoned);
}

#[tokio::test]
async fn no_acks_produce_finishes_without_a_response_and_preserves_framing() {
    for version in [7, 9] {
        let (broker, mut replica) = Replica::pair().await;
        let leader = broker.bootstrap().await.unwrap();
        leader
            .lock()
            .await
            .versions
            .insert(API_PRODUCE, (1, version));
        let client = async {
            let batch = data(0, -1, false, 1);
            let sent = broker
                .produce_on(&leader, "events", 2, &batch, 0, 1000, None)
                .await
                .unwrap();
            assert_eq!((sent.partition, sent.error_code), (2, 0));
            assert_eq!((sent.base_offset, sent.log_append_time_ms), (-1, -1));
            assert!(!leader.lock().await.poisoned);
            broker.topic_id_maps(&["events".into()]).await.unwrap();
        };
        let server = async {
            let (_, bytes) = replica.request(API_PRODUCE, version).await;
            let mut r = R::new(&bytes);
            if version == 7 {
                assert_eq!(r.str16_opt().unwrap(), None);
            } else {
                assert_eq!(r.cstr_opt().unwrap(), None);
            }
            assert_eq!(r.i16().unwrap(), 0);
            // A broker sends no Produce response at acks=0. The next metadata
            // exchange must still succeed on this very same connection.
            replica.metadata(12, 0, 1).await;
        };
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::join!(client, server);
        })
        .await
        .unwrap();
    }
}

#[test]
fn share_fetch_only_delivers_acquired_offsets_inside_whole_batches() {
    let bytes = [
        data(0, 1, true, 3),
        at(3, build_control_batch(1, 0, true)),
        data(4, 2, false, 5),
    ]
    .concat();
    let delivered = |ranges: &mut [(i64, i64, i32)]| {
        acquired_records(&bytes, ranges)
            .unwrap()
            .into_iter()
            .map(|(_, offset, delivery)| (offset, delivery))
            .collect::<Vec<_>>()
    };
    assert!(delivered(&mut []).is_empty());
    assert!(delivered(&mut [(3, 3, 1), (9, 11, 2)]).is_empty());
    assert_eq!(delivered(&mut [(1, 1, 2)]), [(1, 2)]);
    assert_eq!(
        delivered(&mut [(7, 7, 5), (2, 5, 1)]),
        [(2, 1), (4, 1), (5, 1), (7, 5)]
    );
}

#[tokio::test]
async fn share_fetch_requests_the_poll_limit_as_its_acquisition_batch_size() {
    for version in [1, 2] {
        let (broker, mut replica) = Replica::pair().await;
        let conn = broker.bootstrap().await.unwrap();
        conn.lock()
            .await
            .versions
            .insert(API_SHARE_FETCH, (1, version));
        let poll = broker.share_fetch(&conn, "group", "member", 0, 500, 17, &[], &[]);
        let server = async {
            let (corr, body) = replica.request(API_SHARE_FETCH, version).await;
            let mut r = R::new(&body);
            assert_eq!(r.cstr().unwrap(), "group");
            assert_eq!(r.cstr().unwrap(), "member");
            assert_eq!(r.i32().unwrap(), 0);
            assert_eq!(r.i32().unwrap(), 500);
            r.i32().unwrap(); // min bytes
            r.i32().unwrap(); // max bytes
            assert_eq!(r.i32().unwrap(), 17); // max records
            assert_eq!(r.i32().unwrap(), 17); // batch size
            if version == 2 {
                assert_eq!(r.i8().unwrap(), 0); // batch optimized
                assert_eq!(r.i8().unwrap(), 0); // no renewal
            }
            assert_eq!(r.carr_len().unwrap(), 0);
            assert_eq!(r.carr_len().unwrap(), 0);
            r.skip_tagged().unwrap();
            assert_eq!(r.remaining(), 0);
            let mut reply = W::new();
            reply.i32(0);
            reply.i16(0);
            reply.cstr_opt(None);
            reply.i32(30_000);
            reply.carr(0);
            reply.tagged_none();
            replica.reply(corr, reply).await;
        };
        let (result, _) = tokio::join!(poll, server);
        let (err, partitions) = result.unwrap();
        assert_eq!(err, 0);
        assert!(partitions.is_empty());
    }
}

#[test]
fn single_partition_replies_have_to_match_the_request() {
    for flexible in [true, false] {
        let response = |topics, name, parts, partition| {
            let mut w = W::new();
            if flexible {
                w.carr(topics);
                w.cstr(name);
                w.carr(parts);
            } else {
                w.arr32(topics);
                w.str16(name);
                w.arr32(parts);
            }
            w.i32(partition);
            w.i16(3);
            w.0
        };
        let bytes = response(1, "events", 1, 7);
        let mut r = R::new(&bytes);
        require_partition(&mut r, "events", 7, flexible).unwrap();
        assert_eq!(r.i16().unwrap(), 3);
        for bytes in [
            response(0, "events", 1, 7),
            response(2, "events", 1, 7),
            response(1, "errors", 1, 7),
            response(1, "events", 0, 7),
            response(1, "events", 2, 7),
            response(1, "events", 1, 8),
            vec![0],
        ] {
            assert!(require_partition(&mut R::new(&bytes), "events", 7, flexible).is_err());
        }
    }
}

#[tokio::test]
async fn described_members_share_one_lookup_and_keep_explicit_topic_names() {
    let (broker, mut replica) = Replica::pair().await;
    let members = vec![
        (
            crate::pb::GroupMember::default(),
            vec![([7; 16], String::new(), vec![0, 1])],
        ),
        (
            crate::pb::GroupMember::default(),
            vec![
                ([7; 16], String::new(), vec![2]),
                ([8; 16], "named".into(), vec![3]),
            ],
        ),
    ];
    let resolve = broker.resolve_members(members, |m, parts| m.assignment = parts);
    let (resolved, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(resolve, replica.metadata_reply(12, 0, 1, true))
    })
    .await
    .unwrap();
    assert_eq!(resolved.len(), 2);
    assert_eq!(resolved[0].assignment.len(), 2);
    let got: Vec<_> = resolved
        .iter()
        .flat_map(|m| m.assignment.iter())
        .map(|p| (p.topic.as_str(), p.partition))
        .collect();
    assert_eq!(
        got,
        [("events", 0), ("events", 1), ("events", 2), ("named", 3)]
    );
}
