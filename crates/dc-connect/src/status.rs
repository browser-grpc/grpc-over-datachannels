//! Connect <-> gRPC status mapping.
//!
//! Connect error codes are the gRPC codes, numerically:
//! canceled=1 .. unauthenticated=16 (0 is OK, no Connect
//! name). What differs per surface is spelling: Connect
//! JSON uses snake_case strings; HTTP gateways need the
//! Connect HTTP status mapping. Both tables live here so
//! every generated shim and the gateway agree.

/// Connect/gRPC code numbers (subset as constants).
pub mod code {
    pub const OK: u8 = 0;
    pub const CANCELED: u8 = 1;
    pub const UNKNOWN: u8 = 2;
    pub const INVALID_ARGUMENT: u8 = 3;
    pub const DEADLINE_EXCEEDED: u8 = 4;
    pub const NOT_FOUND: u8 = 5;
    pub const ALREADY_EXISTS: u8 = 6;
    pub const PERMISSION_DENIED: u8 = 7;
    pub const RESOURCE_EXHAUSTED: u8 = 8;
    pub const FAILED_PRECONDITION: u8 = 9;
    pub const ABORTED: u8 = 10;
    pub const OUT_OF_RANGE: u8 = 11;
    pub const UNIMPLEMENTED: u8 = 12;
    pub const INTERNAL: u8 = 13;
    pub const UNAVAILABLE: u8 = 14;
    pub const DATA_LOSS: u8 = 15;
    pub const UNAUTHENTICATED: u8 = 16;
}

const NAMES: [(u8, &str); 16] = [
    (code::CANCELED, "canceled"),
    (code::UNKNOWN, "unknown"),
    (code::INVALID_ARGUMENT, "invalid_argument"),
    (code::DEADLINE_EXCEEDED, "deadline_exceeded"),
    (code::NOT_FOUND, "not_found"),
    (code::ALREADY_EXISTS, "already_exists"),
    (code::PERMISSION_DENIED, "permission_denied"),
    (code::RESOURCE_EXHAUSTED, "resource_exhausted"),
    (code::FAILED_PRECONDITION, "failed_precondition"),
    (code::ABORTED, "aborted"),
    (code::OUT_OF_RANGE, "out_of_range"),
    (code::UNIMPLEMENTED, "unimplemented"),
    (code::INTERNAL, "internal"),
    (code::UNAVAILABLE, "unavailable"),
    (code::DATA_LOSS, "data_loss"),
    (code::UNAUTHENTICATED, "unauthenticated"),
];

/// Connect JSON spelling of a code ("invalid_argument").
/// Unknown numbers map to "unknown", matching Connect's
/// fallback behavior for unrecognized wire codes.
pub fn code_to_string(code_value: u8) -> &'static str {
    NAMES
        .iter()
        .find(|(n, _)| *n == code_value)
        .map(|(_, s)| *s)
        .unwrap_or("unknown")
}

/// Parse a Connect code string. `None` for unrecognized
/// spellings (callers fall back to their default code).
pub fn code_from_string(s: &str) -> Option<u8> {
    NAMES.iter().find(|(_, n)| *n == s).map(|(n, _)| *n)
}

/// Connect's code -> HTTP status mapping (used by the
/// gateway when it terminates Connect over HTTP).
pub fn code_to_http_status(code_value: u8) -> u16 {
    match code_value {
        code::CANCELED => 499,
        code::INVALID_ARGUMENT | code::FAILED_PRECONDITION | code::OUT_OF_RANGE => 400,
        code::DEADLINE_EXCEEDED => 504,
        code::NOT_FOUND => 404,
        code::ALREADY_EXISTS | code::ABORTED => 409,
        code::PERMISSION_DENIED => 403,
        code::RESOURCE_EXHAUSTED => 429,
        code::UNIMPLEMENTED => 501,
        code::UNAVAILABLE => 503,
        code::UNAUTHENTICATED => 401,
        _ => 500, // unknown, internal, data_loss, OK-as-error
    }
}

/// HTTP status -> Connect code (for gateway error paths
/// where the backend answered with a bare HTTP status).
pub fn code_from_http_status(status: u16) -> u8 {
    match status {
        400 => code::INVALID_ARGUMENT,
        401 => code::UNAUTHENTICATED,
        403 => code::PERMISSION_DENIED,
        404 => code::UNIMPLEMENTED, // Connect maps 404 to unimplemented on the client
        429 => code::RESOURCE_EXHAUSTED,
        502 | 503 => code::UNAVAILABLE,
        504 => code::DEADLINE_EXCEEDED,
        _ => code::UNKNOWN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_strings_round_trip_all_codes() {
        for n in 1..=16u8 {
            let s = code_to_string(n);
            assert_eq!(code_from_string(s), Some(n), "code {n} spelling {s}");
        }
        assert_eq!(code_to_string(0), "unknown");
        assert_eq!(code_to_string(99), "unknown");
        assert_eq!(code_from_string("bogus"), None);
    }

    #[test]
    fn http_mapping_spot_checks() {
        assert_eq!(code_to_http_status(code::NOT_FOUND), 404);
        assert_eq!(code_to_http_status(code::UNAUTHENTICATED), 401);
        assert_eq!(code_to_http_status(code::DEADLINE_EXCEEDED), 504);
        assert_eq!(code_to_http_status(code::UNAVAILABLE), 503);
        assert_eq!(code_from_http_status(429), code::RESOURCE_EXHAUSTED);
        assert_eq!(code_from_http_status(503), code::UNAVAILABLE);
    }
}
