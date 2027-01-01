//! Portable protobuf operations for hosts that cannot borrow a Rust slice.
//! Keep one message and one bounded output per active cursor. Scalars use
//! exact-width little-endian bytes so JS and signed hosts never round u64.
use crate::adapter::MAX_PAYLOAD;
use crate::protobuf::{pb_append_tag, pb_append_varint, PbReader};
use crate::session_gen::Operation;
use std::ops::Range;

/// Structural check only. Nested messages and packed data are opaque here.
pub(crate) fn valid(data: &[u8]) -> bool {
    if data.len() > MAX_PAYLOAD {
        return false;
    }
    let mut input = PbReader::new(data);
    while !input.done() {
        if input.next().is_err() {
            return false;
        }
    }
    true
}

#[derive(Default)]
pub(crate) struct Fields {
    input: Vec<u8>,
    offset: usize,
    last: Option<Range<usize>>,
    writer: Vec<u8>,
    prefix: Vec<u8>,
}

impl Fields {
    /// Errors discard the whole cursor. Finish can never publish the
    /// prefix of a malformed message after a failed read or write.
    pub(crate) fn step(
        slot: &mut Option<Box<Self>>,
        op: Operation,
        number: u32,
        wire: u32,
        data: &[u8],
        out: &mut Vec<u8>,
    ) -> i64 {
        use Operation::*;
        if op == PbBegin {
            *slot = None;
            if data.len() > MAX_PAYLOAD {
                return -1;
            }
            *slot = Some(Box::new(Self {
                input: data.to_vec(),
                ..Self::default()
            }));
            return 1;
        }
        let Some(mut fields) = slot.take() else {
            return -1;
        };
        let result = match op {
            PbNext => fields.next(out),
            PbRaw | PbCopy => fields.last.clone().and_then(|range| {
                let raw = &fields.input[range];
                if op == PbCopy {
                    if raw.len() > MAX_PAYLOAD - fields.writer.len() {
                        return None;
                    }
                    fields.writer.extend_from_slice(raw);
                } else {
                    out.extend_from_slice(raw);
                }
                Some(1)
            }),
            PbPut => fields.put(number, wire, data).then_some(1),
            PbFinish => {
                *out = fields.writer;
                return 1;
            }
            _ => unreachable!("unsupported field operation"),
        };
        if let Some(code) = result {
            *slot = Some(fields);
            code
        } else {
            -1
        }
    }

    fn next(&mut self, out: &mut Vec<u8>) -> Option<i64> {
        let mut reader = PbReader::new(&self.input[self.offset..]);
        let Some(field) = reader.next().ok()? else {
            self.last = None;
            return Some(0);
        };
        let end = self.offset + field.raw_value.len();
        self.last = Some(self.offset..end);
        self.offset = end;
        if field.wire == 0 {
            out.extend_from_slice(&field.varint_value.to_le_bytes());
        } else {
            out.extend_from_slice(field.bytes_value);
        }
        Some(i64::from((field.number << 3) | field.wire))
    }

    fn put(&mut self, number: u32, wire: u32, data: &[u8]) -> bool {
        if !(1..=0x1fff_ffff).contains(&number) {
            return false;
        }
        // Check the exact encoded length before growing the message.
        let prefix = &mut self.prefix;
        prefix.clear();
        pb_append_tag(prefix, number, wire);
        let body = match wire {
            0 if data.len() == 8 => {
                pb_append_varint(prefix, u64::from_le_bytes(data.try_into().unwrap()));
                &[][..]
            }
            1 if data.len() == 8 => data,
            2 => {
                pb_append_varint(prefix, data.len() as u64);
                data
            }
            5 if data.len() == 4 => data,
            _ => return false,
        };
        if prefix.len() + body.len() > MAX_PAYLOAD - self.writer.len() {
            return false;
        }
        self.writer.extend_from_slice(prefix);
        self.writer.extend_from_slice(body);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{adapter::grpc_frame, session::Session, wire_gen::frame_type::*};
    use Operation::*;

    #[test]
    fn invalid_tags_lengths_and_scalar_widths_abort_only_the_edit() {
        let mut s = Session::new(false, 1).unwrap();
        assert_eq!(s.step(Open, 0, 0, &[]), 1);
        for bad in &[
            &[0u8][..],
            &[0x10, 0x80],
            &[0xfd, 0xff, 0xff, 0xff, 0x10, 0, 0, 0, 0],
            &[0x0a, 0x80, 0x80, 0x80, 0x80, 0x10],
            &[8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 2],
            &[13, 0, 0, 0],
            &[9, 0, 0, 0, 0, 0, 0, 0],
            &[0x0b, 0x0c],
        ] {
            assert_eq!(s.step(PbValidate, 0, 0, bad), 0);
            assert_eq!(s.step(PbBegin, 0, 0, bad), 1);
            assert_eq!(s.step(PbNext, 0, 0, &[]), -1);
            assert_eq!(s.step(PbFinish, 0, 0, &[]), -1);
            assert!(s.output().is_empty());
        }
        for (id, wire, n) in [
            (0, 2, 0),
            (1 << 29, 0, 8),
            (7, 0, 1),
            (1, 1, 9),
            (3, 5, 2),
            (1, 6, 8),
        ] {
            assert_eq!(s.step(PbBegin, 0, 0, &[]), 1);
            assert_eq!(s.step(PbPut, id, wire, &vec![0; n]), -1);
            assert_eq!(s.step(PbFinish, 0, 0, &[]), -1);
        }
        assert_eq!(s.step(CanSend, 1, 0, &[]), 1);
    }

    #[test]
    fn editing_checks_encoded_length_before_copying() {
        let mut s = Session::new(false, 1).unwrap();
        let data = vec![0xff; MAX_PAYLOAD];
        assert_eq!(s.step(PbBegin, 0, 0, &[]), 1);
        assert_eq!(s.step(PbPut, 1, 2, &data[..MAX_PAYLOAD - 5]), 1);
        assert_eq!(s.step(PbFinish, 0, 0, &[]), 1);
        assert_eq!(s.output().len(), MAX_PAYLOAD);
        assert!(valid(s.output()));
        assert_eq!(s.step(PbBegin, 0, 0, &[8, 1]), 1);
        assert_eq!(s.step(PbNext, 0, 0, &[]), 8);
        assert_eq!(s.step(PbPut, 1, 2, &data[..MAX_PAYLOAD - 6]), 1);
        assert_eq!(s.step(PbCopy, 0, 0, &[]), -1);
        assert_eq!(s.step(PbFinish, 0, 0, &[]), -1);
        assert_eq!(s.step(PbBegin, 0, 0, &[]), 1);
        assert_eq!(s.step(PbPut, 1, 2, &data[..MAX_PAYLOAD - 4]), -1);
        assert!(s.output().is_empty());
    }

    #[test]
    fn guarded_queue_wakes_on_malformed_data_and_keeps_other_streams() {
        let mut s = Session::new(false, 2).unwrap();
        assert_eq!(s.step(PbGuard, 0, 1, &[]), 0);
        assert_eq!(s.step(Open, 0, 0, &[]), 1);
        assert_eq!(s.step(Open, 0, 0, &[]), 3);
        assert_eq!(s.step(PbGuard, 0, 0, &[]), -2);
        assert_eq!(s.step(Sleep, 1, 2000, &[]), 0);
        assert_eq!(s.step(Frame, 1, DATA.into(), &[0]), -2);
        assert_eq!(s.step(Push, 0, 0, &grpc_frame(DATA, 1, &[0]).unwrap()), 0);
        let reset = s.take_output();
        assert_eq!(reset[0], RST);
        assert_eq!(s.step(Ready, 0, 0, &[]), 1);
        assert_eq!(s.step(Take, 1, 0, &[]), 1);
        assert_eq!(s.output(), reset);
        assert_eq!(s.step(CanSend, 3, 0, &[]), 1);
    }
}
