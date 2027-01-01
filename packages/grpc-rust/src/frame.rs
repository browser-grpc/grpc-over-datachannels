//! grpc-dc frames. Only the header crosses the language boundary. The
//! caller owns the payload, including when the transport scatters it.
//! Stream state, control-message limits and reset policy live above this
//! codec. Readers preserve unknown frame types for forward compatibility.
pub use crate::wire_gen::FRAME_HEADER_BYTES as SIZE;
use crate::wire_gen::{frame_header, frame_type as kind, MAX_PAYLOAD};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Truncated,
    Length { declared: u32, total: u64 },
    DataLimit,
    Unknown(u64),
    Range,
}

impl Error {
    /// Stable negative values in dc_session.h and the Wasm bindings.
    pub const fn code(self) -> i64 {
        match self {
            Self::Truncated => -1,
            Self::Length { .. } => -2,
            Self::DataLimit => -3,
            Self::Unknown(_) => -4,
            Self::Range => -5,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Header {
    pub kind: u8,
    pub id: u32,
    pub len: u32,
}

impl Header {
    /// 40 bits fit in every supported host, including a JS Number.
    pub fn tag(self) -> i64 {
        (i64::from(self.kind) << 32) | i64::from(self.id)
    }
}

fn check_size(kind: u8, len: u64) -> Result<(), Error> {
    if kind == kind::DATA && len > MAX_PAYLOAD as u64 {
        return Err(Error::DataLimit);
    }
    Ok(())
}

pub fn encode(kind: u64, id: u64, len: u64) -> Result<[u8; SIZE], Error> {
    #[cfg(feature = "wasm-coverage")]
    crate::control_probe::frame_write();
    let ty = match u8::try_from(kind) {
        Ok(k @ (kind::HEADERS | kind::DATA | kind::TRAILERS | kind::HALF_CLOSE | kind::RST)) => k,
        _ => return Err(Error::Unknown(kind)),
    };
    check_size(ty, len)?;
    let id = u32::try_from(id).map_err(|_| Error::Range)?;
    let len = u32::try_from(len).map_err(|_| Error::Range)?;
    Ok(frame_header(ty, id, len))
}

/// Validate framing alone. An IPC reader can then discard an oversized
/// DATA body without losing the next message or allocating either body.
pub fn split(bytes: &[u8], total: u64) -> Result<Header, Error> {
    #[cfg(feature = "wasm-coverage")]
    crate::control_probe::frame_read();
    let h: &[u8; SIZE] = bytes
        .get(..SIZE)
        .ok_or(Error::Truncated)?
        .try_into()
        .unwrap();
    let len = u32::from_be_bytes(h[5..].try_into().unwrap());
    if total != u64::from(len) + SIZE as u64 {
        return Err(Error::Length {
            declared: len,
            total,
        });
    }
    let id = u32::from_be_bytes(h[1..5].try_into().unwrap());
    Ok(Header {
        kind: h[0],
        id,
        len,
    })
}

pub fn decode(bytes: &[u8], total: u64) -> Result<Header, Error> {
    let h = split(bytes, total)?;
    check_size(h.kind, h.len.into())?;
    Ok(h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserve_unknown_frames_unsigned_ids_and_size_boundaries() {
        for ty in 0..=u8::MAX {
            for id in [0, 1, 0x8765_4321, u32::MAX] {
                for len in [0, MAX_PAYLOAD as u32, MAX_PAYLOAD as u32 + 1, u32::MAX] {
                    let h = frame_header(ty, id, len);
                    let total = u64::from(len) + SIZE as u64;
                    let raw = Header { kind: ty, id, len };
                    assert_eq!(split(&h, total), Ok(raw));
                    let read = decode(&h, total);
                    let write = encode(ty.into(), id.into(), len.into());
                    if ty == kind::DATA && len as usize > MAX_PAYLOAD {
                        assert_eq!(read, Err(Error::DataLimit));
                        assert_eq!(write, Err(Error::DataLimit));
                    } else {
                        assert_eq!(read, Ok(raw));
                        if (1..=5).contains(&ty) {
                            assert_eq!(write, Ok(h));
                        } else {
                            assert_eq!(write, Err(Error::Unknown(ty.into())));
                        }
                    }
                    assert!(matches!(decode(&h, total - 1), Err(Error::Length { .. })));
                }
            }
        }
        assert_eq!(decode(&[0; 8], 9), Err(Error::Truncated));
        assert_eq!(encode(0x102, 1, 0), Err(Error::Unknown(0x102)));
        assert_eq!(encode(1, 1 << 32, 0), Err(Error::Range));
        assert_eq!(encode(1, 0, 1 << 32), Err(Error::Range));
    }
}
