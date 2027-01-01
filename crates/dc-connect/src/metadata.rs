//! Control frames shared by the Connect adapter, C ABI and Wasm.
//! The user supplies UTF-8 bytes. No host-specific duration arithmetic,
//! metadata parser or error-to-HTTP mapping is needed at this boundary.
use crate::adapter::MAX_PAYLOAD;
use crate::control;
use crate::control_json::{read_headers, read_status, status_payload, Metadata};
use crate::session_gen::Operation;
use crate::status;
use crate::wire_gen::frame_type as frame;
use std::str::from_utf8;
use std::time::Duration;

/// Called before creating a stream. Invalid traceparents are equivalent
/// to a missing parent and are never grounds to reject an application RPC.
pub(crate) fn valid(kind: u8, incoming_call: bool, body: &[u8]) -> bool {
    match kind {
        frame::HEADERS => read_headers::<Metadata>(body).is_ok_and(|h| {
            h.path.as_ref().is_some_and(|p| !p.is_empty()) == incoming_call
                && h.metadata
                    .get("grpc-timeout")
                    .is_none_or(|s| control::parse_timeout(s).is_some())
        }),
        frame::TRAILERS | frame::RST => read_status::<Metadata>(body).is_ok(),
        _ => true,
    }
}

fn value(op: Operation, raw: &str, out: &mut Vec<u8>) -> Option<i64> {
    match op {
        Operation::TimeoutRead => Some(control::timeout_ms(raw)? as i64),
        Operation::TraceRead => {
            let parent = control::parse_traceparent(raw)?;
            *out = control::format_traceparent(&parent.trace_id, &parent.span_id, parent.sampled)
                .into_bytes();
            Some(i64::from(parent.sampled))
        }
        _ => None,
    }
}

/// A negative result leaves no output bytes. For the write operation,
/// the high/low words support the full legal gRPC timeout range in ms.
pub(crate) fn step(
    op: Operation,
    id: u32,
    arg: u32,
    data: &[u8],
    out: &mut Vec<u8>,
) -> Option<i64> {
    use Operation::*;
    if data.len() > MAX_PAYLOAD {
        return None;
    }
    match op {
        TimeoutRead | TraceRead if arg == 0 => value(op, from_utf8(data).ok()?, out),
        TimeoutRead | TraceRead if arg == 1 => {
            let name = if op == TimeoutRead {
                "grpc-timeout"
            } else {
                "traceparent"
            };
            value(
                op,
                read_headers::<Metadata>(data).ok()?.metadata.get(name)?,
                out,
            )
        }
        TimeoutWrite => {
            let ms = (u64::from(id) << 32) | u64::from(arg);
            *out = control::encode_timeout(Duration::from_millis(ms)).into_bytes();
            Some(1)
        }
        StatusRead => {
            let s = read_status::<Metadata>(data).ok()?;
            *out = s.message.into_bytes();
            Some(i64::from(s.code))
        }
        StatusWrite if arg <= 16 => {
            *out = status_payload(arg as u8, from_utf8(data).ok()?)?;
            Some(1)
        }
        ConnectError if (1..=16).contains(&arg) => {
            let code = arg as u8;
            *out = status::code_to_string(code).as_bytes().to_vec();
            Some(i64::from(status::code_to_http_status(code)))
        }
        ConnectCode => Some(i64::from(status::code_from_string(from_utf8(data).ok()?)?)),
        HttpError if (100..=599).contains(&arg) => {
            Some(i64::from(status::code_from_http_status(arg as u16)))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::grpc_frame;
    use crate::session::{Operation::*, Session, INVALID};
    use crate::status::code;

    #[test]
    fn bad_metadata_leaves_capacity_and_invalid_traceparent_allows_dispatch() {
        let mut session = Session::new(true, 1).unwrap();
        assert_eq!(session.step(ControlGuard, 0, 1, &[]), 0);
        for body in [
            r#"{}"#,
            r#"["/p.S/R",{}]"#,
            r#"{"path":"/p.S/R","metadata":{"name":41}}"#,
            r#"{"path":"/p.S/R","metadata":{"grpc-timeout":"x"}}"#,
        ] {
            let packet = grpc_frame(frame::HEADERS, 1, body.as_bytes()).unwrap();
            assert_eq!(session.step(Push, 0, 0, &packet), 0);
            assert_eq!(
                read_status::<Metadata>(&session.output()[9..])
                    .unwrap()
                    .code,
                code::INVALID_ARGUMENT
            );
            assert_eq!(session.step(Active, 0, 0, &[]), 0);
            assert_eq!(session.step(Ready, 0, 0, &[]), 0);
        }
        let header = br#"{"path":"/p.S/R","metadata":{"traceparent":"invalid"}}"#;
        let request = grpc_frame(frame::HEADERS, 1, header).unwrap();
        assert_eq!(session.step(Push, 0, 0, &request), 1);
        assert_eq!(session.step(TraceRead, 0, 1, header), -1);
        assert_eq!(session.step(ControlGuard, 0, 0, &[]), INVALID);
        assert_eq!(
            session.step(Frame, 1, frame::TRAILERS as u32, br#"{"code":-1}"#),
            INVALID
        );
        assert_eq!(session.step(Ready, 0, 0, &[]), 1);
        assert_eq!(session.step(Take, 1, 0, &[]), 1);
        assert_eq!(session.step(Wait, 1, 1000, &[]), 0);
        let reset = grpc_frame(frame::RST, 1, b"[]").unwrap();
        assert_eq!(session.step(Push, 0, 0, &reset), 0);
        let local = session.take_output();
        assert_eq!(session.step(Ready, 0, 0, &[]), 1);
        assert_eq!(session.step(Take, 1, 0, &[]), 1);
        assert_eq!(session.output(), local);
        assert_eq!(session.step(Release, 1, 0, &[]), 0);
        assert_eq!(session.step(Advance, 0, 5000, &[]), -1);
    }

    #[test]
    fn escaped_statuses_respect_the_output_limit() {
        let mut session = Session::new(false, 1).unwrap();
        assert_eq!(
            session.step(StatusWrite, 0, 8, &vec![0; MAX_PAYLOAD / 6 + 1]),
            -1
        );
        assert!(session.output().is_empty());
    }

    #[test]
    fn status_and_metadata_operations_leave_an_active_cursor_intact() {
        let mut session = Session::new(false, 1).unwrap();
        assert_eq!(session.step(PbBegin, 0, 0, &[8, 1]), 1);
        assert_eq!(session.step(PbNext, 0, 0, &[]), 8);
        for code in 1..=16 {
            let http = session.step(ConnectError, 0, code, &[]);
            assert!((400..600).contains(&http));
            let name = session.take_output();
            assert_eq!(session.step(ConnectCode, 0, 0, &name), i64::from(code));
            assert_eq!(session.step(StatusWrite, 0, code, b"\0\"hello\n"), 1);
            let data = session.take_output();
            assert_eq!(session.step(StatusRead, 0, 0, &data), i64::from(code));
            assert_eq!(session.output(), b"\0\"hello\n");
        }
        assert_eq!(session.step(TimeoutRead, 0, 0, b"1\nm"), -1);
        assert!(session.output().is_empty());
        assert_eq!(session.step(PbCopy, 0, 0, &[]), 1);
        assert_eq!(session.step(PbFinish, 0, 0, &[]), 1);
        assert_eq!(session.output(), [8, 1]);
    }
}
