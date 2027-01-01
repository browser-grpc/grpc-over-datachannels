use dc_connect::scatter::{Config, Mode, Orca, Reduction, Reply, Scatter, MAX_TARGETS};
use dc_connect::status::code::*;

fn reply(code: u8) -> Reply {
    Reply {
        code,
        ..Reply::default()
    }
}

fn value(n: i64) -> Reply {
    Reply {
        value: Some(n),
        sent_bytes: 6,
        received_bytes: 4,
        code: OK,
    }
}

#[test]
fn config_requires_bounded_and_explicit_policies() {
    let base = Config::new(Mode::Broadcast, 3, 100);
    for cfg in [
        Config {
            targets: 0,
            ..base.clone()
        },
        Config {
            targets: MAX_TARGETS as u16 + 1,
            ..base.clone()
        },
        Config {
            max_in_flight: 0,
            ..base.clone()
        },
        Config {
            max_in_flight: 65,
            ..base.clone()
        },
        Config {
            max_attempts: 0,
            ..base.clone()
        },
        Config {
            max_attempts: 2,
            ..base.clone()
        },
        Config {
            max_attempts: 5,
            idempotent: true,
            ..base.clone()
        },
        Config {
            attempt_timeout_ms: Some(0),
            ..base.clone()
        },
        Config {
            attempt_timeout_ms: Some(101),
            ..base.clone()
        },
        Config {
            timeout_ms: u32::MAX,
            ..base.clone()
        },
        Config {
            mode: Mode::Partition,
            ..base.clone()
        },
        Config {
            mode: Mode::Reduce,
            ..base.clone()
        },
        Config {
            mode: Mode::Quorum,
            quorum: 4,
            ..base.clone()
        },
        Config {
            mode: Mode::FirstSuccess,
            ..base.clone()
        },
        Config {
            hedge_ms: Some(1),
            idempotent: true,
            ..base.clone()
        },
        Config {
            agree: true,
            ..base.clone()
        },
        Config {
            orca: vec![None],
            ..base.clone()
        },
        Config {
            orca: vec![
                Some(Orca {
                    cpu_utilization: Some(f64::NAN),
                    ..Orca::default()
                });
                3
            ],
            ..base.clone()
        },
        Config {
            orca: vec![
                Some(Orca {
                    mem_utilization: Some(1.01),
                    ..Orca::default()
                });
                3
            ],
            ..base.clone()
        },
        Config {
            orca: vec![Some(Orca::default()); 3],
            ..base
        },
    ] {
        assert!(Scatter::new(cfg.clone()).is_err(), "{cfg:?}");
    }
}

#[test]
fn partition_is_exact_balanced_and_stable_during_reorder_and_retry() {
    for items in [1, 2, 3, 4, 10, 99_999, u32::MAX] {
        let mut cfg = Config::new(Mode::Partition, 3, 100);
        cfg.items = items;
        cfg.idempotent = true;
        cfg.max_attempts = 2;
        cfg.orca = vec![
            None,
            Some(Orca {
                cpu_utilization: Some(0.1),
                ..Orca::default()
            }),
            None,
        ];
        let mut plan = Scatter::new(cfg).unwrap();
        let start = plan.poll(0).unwrap().start;
        assert_eq!(start.len(), items.min(3) as usize);
        assert_eq!(start[0].target, u16::from(items > 1));
        let mut ranges: Vec<_> = start.iter().map(|s| s.range.unwrap()).collect();
        ranges.sort();
        let mut end = 0;
        for [lo, hi] in ranges {
            assert_eq!(lo, end);
            assert!(hi > lo);
            assert!((hi - lo).abs_diff(items / start.len() as u32) <= 1);
            end = hi;
        }
        assert_eq!(end, items);
        let wait = plan.complete(1, 1, reply(UNAVAILABLE)).unwrap();
        assert_eq!(wait.wake_ms, Some(11));
        let retry = &plan.poll(11).unwrap().start[0];
        assert_eq!(retry.target, start[0].target);
        assert_eq!(retry.range, start[0].range);
        assert_eq!(retry.timeout_ms, 89);
    }
}

#[test]
fn hedge_uses_fresh_orca_and_cancels_the_loser_exactly_once() {
    let mut cfg = Config::new(Mode::FirstSuccess, 4, 100);
    cfg.trace = true;
    cfg.idempotent = true;
    cfg.hedge_ms = Some(12);
    cfg.max_in_flight = 2;
    let load = |cpu, app, mem, age_ms| {
        Some(Orca {
            cpu_utilization: Some(cpu),
            application_utilization: app,
            mem_utilization: Some(mem),
            age_ms,
        })
    };
    cfg.orca = vec![
        load(0.05, None, 0.1, 10_001),
        load(0.5, None, 0.1, 0),
        load(0.1, None, 0.8, 0),
        load(0.8, Some(0.1), 0.1, 0),
    ];
    let mut plan = Scatter::new(cfg).unwrap();
    let a = plan.poll(0).unwrap();
    assert_eq!(a.start.len(), 1);
    assert_eq!(a.start[0].target, 3);
    assert_eq!(a.trace[0].event, "start");
    assert_eq!(a.wake_ms, Some(12));
    assert!(plan.poll(11).unwrap().start.is_empty());
    let b = plan.poll(12).unwrap();
    assert_eq!(b.start[0].target, 1);
    assert_eq!(b.wake_ms, Some(100));
    let end = plan.complete(13, 2, value(37)).unwrap();
    assert_eq!(end.cancel, [1]);
    assert_eq!(
        end.trace.iter().map(|e| e.event).collect::<Vec<_>>(),
        ["finish", "cancel"]
    );
    let done = end.done.unwrap();
    assert_eq!(done.code, OK);
    assert_eq!(done.winners, [2]);
    assert_eq!(done.stats.hedges, 1);
    assert_eq!(done.stats.peak_active, 2);
    assert_eq!(done.stats.canceled, 1);
    assert_eq!(done.stats.received_bytes, 4);
    assert_eq!(done.outcomes[0].attempts, 0);
    let late = plan.complete(15, 1, value(0)).unwrap();
    assert_eq!(late.done, Some(done));
    assert!(late.cancel.is_empty() && late.start.is_empty() && late.trace.is_empty());
}

#[test]
fn failed_race_starts_the_next_target_without_waiting_for_a_hedge() {
    let mut cfg = Config::new(Mode::FirstSuccess, 3, 70);
    cfg.idempotent = true;
    cfg.hedge_ms = Some(30);
    let mut p = Scatter::new(cfg).unwrap();
    p.poll(0).unwrap();
    let next = p.complete(3, 1, reply(UNAVAILABLE)).unwrap();
    assert_eq!(next.start[0].target, 1);
    assert_eq!(next.wake_ms, Some(33));
    let last = p.complete(5, 2, reply(PERMISSION_DENIED)).unwrap();
    assert_eq!(last.start[0].target, 2);
    let end = p.complete(6, 3, reply(NOT_FOUND)).unwrap().done.unwrap();
    assert_eq!(end.code, UNAVAILABLE);
    assert_eq!(end.stats.hedges, 0);
    assert_eq!(end.stats.failed, 3);
}

#[test]
fn quorum_requires_distinct_peers_and_can_reject_split_votes_early() {
    let mut cfg = Config::new(Mode::Quorum, 4, 100);
    cfg.quorum = 3;
    cfg.agree = true;
    let mut p = Scatter::new(cfg.clone()).unwrap();
    p.poll(0).unwrap();
    assert!(p.complete(1, 1, reply(OK)).is_err());
    assert!(p.complete(1, 1, value(7)).unwrap().done.is_none());
    assert!(p.complete(1, 1, value(7)).unwrap().done.is_none());
    assert!(p.complete(1, 3, value(5)).unwrap().done.is_none());
    let batch = p.complete(2, 2, value(9)).unwrap();
    assert_eq!(batch.cancel, [4]);
    let done = batch.done.unwrap();
    assert_eq!(done.code, ABORTED);
    assert!(done.winners.is_empty());
    assert_eq!(done.stats.succeeded, 3);

    for agree in [true, false] {
        cfg.agree = agree;
        let mut p = Scatter::new(cfg.clone()).unwrap();
        p.poll(0).unwrap();
        p.complete(1, 4, value(3)).unwrap();
        p.complete(1, 2, value(9)).unwrap();
        let mut batch = p.complete(2, 3, value(3)).unwrap();
        if agree {
            assert!(batch.done.is_none());
            batch = p.complete(3, 1, value(3)).unwrap();
            assert!(batch.cancel.is_empty());
            assert_eq!(batch.done.as_ref().unwrap().winners, [1, 3, 4]);
        } else {
            assert_eq!(batch.cancel, [1]);
            assert_eq!(batch.done.as_ref().unwrap().winners, [2, 3, 4]);
        }
        assert_eq!(batch.done.unwrap().code, OK);
    }
}

#[test]
fn reductions_report_partial_failure_and_preserve_exact_integers() {
    for (op, expected) in [
        (Reduction::Sum, 3),
        (Reduction::Count, 2),
        (Reduction::Max, 7),
        (Reduction::Min, -4),
    ] {
        for allow in [true, false] {
            let mut cfg = Config::new(Mode::Reduce, 3, 10);
            cfg.reduce = Some(op);
            cfg.allow_partial = allow;
            let mut p = Scatter::new(cfg).unwrap();
            p.poll(0).unwrap();
            p.complete(1, 3, value(-4)).unwrap();
            p.complete(2, 2, reply(PERMISSION_DENIED)).unwrap();
            let d = p.complete(3, 1, value(7)).unwrap().done.unwrap();
            assert_eq!(d.reduced, allow.then_some(expected));
            assert_eq!(d.code, if allow { OK } else { PERMISSION_DENIED });
            assert_eq!(d.outcomes[1].code, PERMISSION_DENIED);
            assert!(d.partial);
            assert_eq!(d.winners, if allow { vec![1, 3] } else { vec![] });
        }
    }
    let mut cfg = Config::new(Mode::Reduce, 2, 10);
    cfg.reduce = Some(Reduction::Sum);
    let mut p = Scatter::new(cfg).unwrap();
    p.poll(0).unwrap();
    assert!(p.complete(1, 1, value(i64::MIN)).is_err());
    p.complete(1, 1, value((1 << 53) - 1)).unwrap();
    let d = p.complete(2, 2, value(1)).unwrap().done.unwrap();
    assert_eq!(d.code, OUT_OF_RANGE);
    assert_eq!(d.reduced, None);
}

#[test]
fn deadline_cancellation_and_late_replies_do_not_reopen_work() {
    let cfg = Config {
        max_in_flight: 1,
        ..Config::new(Mode::Broadcast, 3, 10)
    };
    for cancel in [true, false] {
        let mut p = Scatter::new(cfg.clone()).unwrap();
        let a = p.poll(2).unwrap();
        assert_eq!(a.start[0].timeout_ms, 8);
        assert_eq!(a.wake_ms, Some(10));
        assert!(p.poll(1).is_err());
        assert!(p.complete(2, 0, reply(OK)).is_err());
        assert!(p.complete(3, 2, reply(OK)).is_err());
        assert!(p.complete(3, 1, reply(17)).is_err());
        let b = p.complete(3, 1, value(11)).unwrap();
        assert_eq!(b.start.len(), 1);
        assert_eq!(b.start[0].target, 1);
        assert_eq!(b.start[0].timeout_ms, 7);
        let end = if cancel {
            p.cancel(9)
        } else {
            p.complete(10, 2, reply(OK))
        }
        .unwrap();
        assert_eq!(end.cancel, [2]);
        assert!(end.trace.is_empty());
        let d = end.done.unwrap();
        assert!(d.partial);
        assert_eq!(d.code, if cancel { CANCELED } else { DEADLINE_EXCEEDED });
        assert_eq!(d.stats.launched, 2);
        assert_eq!(d.stats.sent_bytes, 6);
        assert_eq!(d.outcomes[2].id, None);
        let dup = p.cancel(11).unwrap();
        assert!(dup.start.is_empty() && dup.cancel.is_empty());
        assert_eq!(dup.done, Some(d));
    }
}

#[test]
fn per_attempt_timeout_cancels_before_reusing_capacity() {
    let cfg = Config {
        max_attempts: 2,
        max_in_flight: 1,
        idempotent: true,
        attempt_timeout_ms: Some(4),
        retry_ms: 1,
        trace: true,
        ..Config::new(Mode::Broadcast, 2, 12)
    };
    let mut p = Scatter::new(cfg).unwrap();
    assert_eq!(p.poll(0).unwrap().wake_ms, Some(4));
    let expired = p.complete(4, 1, reply(OK)).unwrap();
    assert_eq!(expired.cancel, [1]);
    assert_eq!(expired.trace[0].code, Some(DEADLINE_EXCEEDED));
    assert_eq!(expired.start[0].target, 1);
    assert_eq!(expired.wake_ms, Some(8));
    let retry = p.complete(5, 2, reply(OK)).unwrap();
    assert_eq!(retry.start[0].target, 0);
    assert_eq!(retry.start[0].attempt, 2);
    assert_eq!(retry.wake_ms, Some(9));
    assert!(p.complete(6, 1, reply(OK)).unwrap().done.is_none());
    let d = p.complete(7, 3, reply(OK)).unwrap().done.unwrap();
    assert_eq!(d.stats.retries, 1);
    assert_eq!(d.stats.failed, 1);
    assert_eq!(d.stats.succeeded, 2);
    assert_eq!(d.winners, [3, 2]);
}

#[test]
fn bounded_schedules_make_progress_under_reordered_timeouts_and_errors() {
    use std::collections::BTreeMap;
    // A reproducible virtual driver. A timer-only run must eventually stop
    // without busy-polling, even if every transport fails to reply.
    for seed in 0..2000u32 {
        let mode = [
            Mode::Broadcast,
            Mode::FirstSuccess,
            Mode::Quorum,
            Mode::Partition,
            Mode::Reduce,
        ][seed as usize % 5];
        let n = 1 + (seed % 13) as u16;
        let limit = 1 + ((seed / 17) % 9) as u16;
        let attempts = 1 + ((seed / 23) % 4) as u8;
        let cfg = Config {
            max_in_flight: limit,
            max_attempts: attempts,
            idempotent: true,
            attempt_timeout_ms: Some(1 + seed % 13),
            retry_ms: seed % 7,
            hedge_ms: (mode == Mode::FirstSuccess && n > 1 && limit > 1).then_some(2 + seed % 4),
            items: if mode == Mode::Partition {
                seed % 37 + 1
            } else {
                0
            },
            quorum: if mode == Mode::Quorum { n / 2 + 1 } else { 0 },
            agree: mode == Mode::Quorum && seed % 2 == 1,
            reduce: (mode == Mode::Reduce).then_some(Reduction::Sum),
            trace: true,
            ..Config::new(mode, n, 43)
        };
        let mut p = Scatter::new(cfg).unwrap();
        let mut now = 0;
        let mut batch = p.poll(0).unwrap();
        let mut active = BTreeMap::new();
        let mut count = 0u32;
        let mut turns = 0;
        loop {
            turns += 1;
            assert!(turns <= 200, "stalled at seed {seed}");
            for id in batch.cancel {
                assert!(active.remove(&id).is_some());
            }
            for op in batch.start {
                count += 1;
                assert_eq!(count, op.id);
                assert!(op.attempt <= attempts);
                assert!(op.target < n && !active.values().any(|t| *t == op.target));
                assert!(now + op.timeout_ms <= 43);
                active.insert(op.id, op.target);
            }
            assert!(active.len() <= limit as usize);
            assert!(count <= u32::from(n) * u32::from(attempts));
            if let Some(d) = batch.done {
                assert!(active.is_empty());
                assert!(batch.wake_ms.is_none());
                assert_eq!(d.stats.launched, count);
                assert_eq!(d.stats.succeeded + d.stats.failed + d.stats.canceled, count);
                break;
            }
            let wake = batch.wake_ms.expect("nonterminal batch with no timer");
            assert!(wake > now && wake <= 43, "timer at seed {seed}");
            if seed % 11 == 0 || active.is_empty() || (turns + seed) % 4 == 0 || now + 1 >= wake {
                now = wake;
                batch = p.poll(now).unwrap();
            } else if seed % 17 == 0 {
                batch = p.cancel(now).unwrap();
            } else {
                now += 1;
                let id = *active
                    .keys()
                    .nth((turns + seed) as usize % active.len())
                    .unwrap();
                active.remove(&id);
                let reply = match (seed + id) % 5 {
                    0 => reply(UNAVAILABLE),
                    1 => reply(PERMISSION_DENIED),
                    _ => value((id % 3).into()),
                };
                batch = p.complete(now, id, reply).unwrap();
            }
        }
    }
}

#[test]
fn invalid_json_commands_do_not_mutate_the_session_or_leak_request_fields() {
    use dc_connect::scatter::{Session, MAX_REQUEST_BYTES};
    use serde_json::Value;
    let mut session = Session::default();
    let mut run = |input: &[u8]| serde_json::from_str::<Value>(&session.step_json(input)).unwrap();
    let start=br#"{"op":"start","config":{"targets":2,"mode":"reduce","reduce":"max","timeout_ms":25,"max_in_flight":1}}"#;
    for bad in [
        &b""[..],
        &[0xff],
        &vec![0;MAX_REQUEST_BYTES+1],
        br#"{"op":"poll","now_ms":1}"#,
        br#"{"op":"start","config":{"mode":"broadcast","targets":1,"timeout_ms":5,"header":"secret"}}"#,
        br#"{"op":"start","config":{"mode":"quorum","targets":1,"timeout_ms":5}}"#,
    ] {
        let error=run(bad);
        assert!(error["error"].is_string());
        assert!(!error.to_string().contains("secret"));
    }
    let first = run(start);
    assert_eq!(first["start"][0]["id"], 1);
    assert!(first.get("trace").is_none());
    for bad in [
        &start[..],
        br#"{"op":"poll","now_ms":1,"extra":false}"#,
        br#"{"op":"complete","now_ms":5,"id":1,"code":0}"#,
        br#"{"op":"complete","now_ms":5,"id":1,"code":0,"value":0.1}"#,
    ] {
        assert!(run(bad)["error"].is_string());
    }
    let second = run(br#"{"op":"complete","now_ms":2,"id":1,"code":0,"value":4}"#);
    assert_eq!(second["start"][0]["id"], 2);
    assert_eq!(second["start"][0]["timeout_ms"], 23);
    // Stale callback lacks a value but can no longer affect the result.
    assert!(
        run(br#"{"op":"complete","now_ms":3,"id":1,"code":0}"#)["start"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let done = run(br#"{"op":"complete","now_ms":4,"id":2,"code":0,"value":6}"#);
    assert_eq!(done["done"]["reduced"], 6);
    assert_eq!(done["done"]["stats"]["launched"], 2);
}

#[test]
fn commands_stay_bounded_even_with_full_tracing_and_simultaneous_timeouts() {
    use dc_connect::scatter::{Session, MAX_REQUEST_BYTES};
    let mut s = Session::default();
    let init=br#"{"op":"start","config":{"targets":64,"mode":"partition","items":4294967295,"max_in_flight":64,"max_attempts":4,"timeout_ms":500,"retry_ms":0,"attempt_timeout_ms":1,"trace":true,"idempotent":true}}"#;
    let mut data = s.step_json(init);
    for now in 1..=4 {
        assert!(data.len() < MAX_REQUEST_BYTES);
        let batch: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(batch["start"].as_array().unwrap().len(), 64);
        assert_eq!(batch["wake_ms"], now);
        data = s.step_json(format!(r#"{{"op":"poll","now_ms":{now}}}"#).as_bytes());
    }
    let end: serde_json::Value = serde_json::from_str(&data).unwrap();
    assert_eq!(end["done"]["stats"]["failed"], 256);
    assert_eq!(end["done"]["code"], DEADLINE_EXCEEDED);
    assert_eq!(end["cancel"].as_array().unwrap().len(), 64);
}
