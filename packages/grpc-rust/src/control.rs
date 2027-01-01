//! RPC metadata and wire rules shared between the runtimes, the Connect adapter
//! and native and Wasm bindings. Pure inputs, independent of a host clock.
use std::time::Duration;

/// A tag followed by a length or scalar takes at most two varints.
pub const PB_PREFIX: usize = 20;
pub const PB_RESULT: usize = 16;
pub const PB_BUFFER: i64 = -7;

/// Return the size of a complete field, while reading only its prefix.
/// A nonnegative wire type selects an untagged value (e.g. packed data).
/// Never expose pointers or copy length-delimited bodies across the ABI.
pub fn pb_scan(prefix: &[u8], total: usize, wire: i32, out: &mut [u8]) -> i64 {
    use crate::protobuf::{PbPrefix, PbProblem};
    if out.len() < PB_RESULT || total > i64::MAX as usize {
        return PB_BUFFER;
    }
    let wire = match wire {
        -1 => None,
        0 | 1 | 2 | 5 => Some(wire as u32),
        _ => return PbProblem::BadWire as i64,
    };
    match PbPrefix::scan(prefix, total, wire) {
        Ok(p) => {
            out[..4].copy_from_slice(&p.tag.to_le_bytes());
            out[4..8].copy_from_slice(&(p.start as u32).to_le_bytes());
            out[8..16].copy_from_slice(&p.bits.to_le_bytes());
            p.end as i64
        }
        Err(e) => e as i64,
    }
}

/// Encode into a caller-supplied buffer. A short output is never modified.
pub fn pb_write(value: u64, out: &mut [u8]) -> usize {
    let mut bytes = [0; 10];
    let n = crate::protobuf::pb_varint_bytes(value, &mut bytes);
    if out.len() < n {
        return 0;
    }
    out[..n].copy_from_slice(&bytes[..n]);
    n
}

/// gRPC timeout grammar (grpc-timeout metadata): `<digits><unit>`,
/// units H/M/S/m/u/n (at most 8 digits). Encoding uses
/// milliseconds, seconds, minutes or hours, rounded up so a
/// deadline never shrinks in propagation.
pub fn encode_timeout(timeout: Duration) -> String {
    let mut value = timeout.as_nanos().div_ceil(1_000_000);
    for (unit, scale) in [('m', 1), ('S', 1000), ('M', 60), ('H', 60)] {
        value = value.div_ceil(scale);
        if value <= 99_999_999 {
            return format!("{value}{unit}");
        }
    }
    "99999999H".into()
}

/// Decode a grpc-timeout value; None when malformed.
pub fn parse_timeout(text: &str) -> Option<Duration> {
    if !text.is_ascii() {
        return None;
    }
    let (digits, unit) = text.split_at(text.len().checked_sub(1)?);
    if digits.is_empty() || digits.len() > 8 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u64 = digits.parse().ok()?;
    let d = match unit {
        "H" => Duration::from_secs(n * 3600),
        "M" => Duration::from_secs(n * 60),
        "S" => Duration::from_secs(n),
        "m" => Duration::from_millis(n),
        "u" => Duration::from_micros(n),
        "n" => Duration::from_nanos(n),
        _ => return None,
    };
    Some(d)
}

/// Millisecond clocks must never round a nonzero deadline to zero.
/// The longest legal value (99,999,999 hours) fits in 49 bits.
pub fn timeout_ms(text: &str) -> Option<u64> {
    Some(parse_timeout(text)?.as_nanos().div_ceil(1_000_000) as u64)
}

/// Parsed traceparent parent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TraceParent {
    pub trace_id: String,
    pub span_id: String,
    pub sampled: bool,
}

pub fn format_traceparent(trace_id: &str, span_id: &str, sampled: bool) -> String {
    format!(
        "00-{trace_id}-{span_id}-{}",
        if sampled { "01" } else { "00" }
    )
}

pub fn parse_traceparent(value: &str) -> Option<TraceParent> {
    let (trace, span, sampled) = trace_fields(value)?;
    Some(TraceParent {
        trace_id: trace.to_owned(),
        span_id: span.to_owned(),
        sampled,
    })
}

/// Borrow the validated IDs, so a binding can safely slice the original
/// UTF-8 at the fixed W3C offsets without two intermediate allocations.
pub fn trace_fields(value: &str) -> Option<(&str, &str, bool)> {
    let mut fields = value.splitn(5, '-');
    let parts = [
        fields.next()?,
        fields.next()?,
        fields.next()?,
        fields.next()?,
    ];
    if (parts[0] == "00" && fields.next().is_some())
        || parts[0].len() != 2
        || parts[0] == "ff"
        || parts[3].len() != 2
        || parts[1].len() != 32
        || parts[2].len() != 16
        || parts[1] == "00000000000000000000000000000000"
        || parts[2] == "0000000000000000"
        || !parts
            .iter()
            .all(|s| s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    {
        return None;
    }
    let flags = u8::from_str_radix(parts[3], 16).ok()?;
    Some((parts[1], parts[2], flags & 1 == 1))
}

/// The empty filter accepts all paths. Only the trailing wildcard has a meaning.
pub fn trace_allowed(method: &str, filter: &[String]) -> bool {
    if filter.is_empty() {
        return true;
    }
    filter.iter().any(|p| {
        if let Some(prefix) = p.strip_suffix('*') {
            method.starts_with(prefix)
        } else {
            method == p
        }
    })
}
