// SPDX-License-Identifier: Apache-2.0
use dc_connect::{
    control::{pb_scan, pb_write, PB_PREFIX, PB_RESULT},
    protobuf::{pb_append_varint, PbPrefix, PbProblem, PbReader},
};

#[test]
fn varints_append_to_existing_messages_without_padding() {
    let mut bytes = vec![0x08];
    for value in [0, 127, 128, 300, 16383, 16384, u64::MAX] {
        pb_append_varint(&mut bytes, value);
    }
    assert_eq!(
        bytes,
        [
            0x08, 0, 127, 0x80, 1, 0xac, 2, 0xff, 0x7f, 0x80, 0x80, 1, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 1,
        ]
    );
}

#[test]
fn every_unsigned_width_and_every_truncation() {
    for width in 0..=64 {
        let max = ((1u128 << width) - 1) as u64;
        for word in [max, max / 2 + 1] {
            let mut written = [0; 10];
            let n = pb_write(word, &mut written);
            assert_eq!(n, (64 - word.leading_zeros() as usize).max(1).div_ceil(7));
            let mut other = Vec::new();
            pb_append_varint(&mut other, word);
            assert_eq!(other, &written[..n]);
            assert_eq!(PbReader::new(&other).varint().unwrap(), word);
            for short in 0..n {
                let mut dest = [42; 10];
                assert_eq!(pb_write(word, &mut dest[..short]), 0);
                assert_eq!(dest, [42; 10]);
                assert_eq!(
                    PbPrefix::scan(&other[..short], n, Some(0)),
                    Err(PbProblem::TruncatedVarint)
                );
            }
            let field = PbPrefix::scan(&other, n, Some(0)).unwrap();
            assert_eq!((field.bits, field.end), (word, n));
        }
    }
}

#[test]
fn tagged_reader_and_host_result_share_field_spans() {
    let mut data = vec![
        8, 0xff, 0, 17, 1, 2, 3, 4, 5, 6, 7, 8, 29, 9, 10, 11, 12, 34, 0, 42, 0x80, 1,
    ];
    data.extend(0..128);
    let mut reader = PbReader::new(&data);
    let mut rest = data.as_slice();
    for (tag, start, size, bits) in [
        (8, 1, 3, 127u64),
        (17, 1, 9, 0x0807_0605_0403_0201),
        (29, 1, 5, 0x0c0b_0a09),
        (34, 2, 2, 0),
        (42, 3, 131, 0),
    ] {
        let mut out = [0; PB_RESULT];
        let prefix = &rest[..rest.len().min(PB_PREFIX)];
        assert_eq!(pb_scan(prefix, rest.len(), -1, &mut out), size as i64);
        assert_eq!(u32::from_le_bytes(out[..4].try_into().unwrap()), tag);
        assert_eq!(
            u32::from_le_bytes(out[4..8].try_into().unwrap()) as usize,
            start
        );
        assert_eq!(u64::from_le_bytes(out[8..].try_into().unwrap()), bits);
        let f = reader.next().unwrap().unwrap();
        assert_eq!(f.number << 3 | f.wire, tag);
        assert_eq!(f.raw_value, &rest[..size]);
        if f.wire != 0 {
            assert_eq!(f.bytes_value, &rest[start..size]);
        }
        assert_eq!(f.fixed_value | f.varint_value, bits);
        rest = &rest[size..];
    }
    assert!(reader.done());
    assert!(rest.is_empty());
}

#[test]
fn malformed_prefix_never_writes_output_or_advances_reader() {
    let mut bytes = vec![10];
    pb_append_varint(&mut bytes, u64::MAX);
    for sample in [
        &[0][..],
        &[11],
        &[8, 128],
        &[9, 2],
        &[13, 1, 2, 3],
        &[10, 1],
        &bytes,
    ] {
        let mut out = [42; PB_RESULT];
        assert!(pb_scan(sample, sample.len(), -1, &mut out) < 0);
        assert_eq!(out, [42; PB_RESULT]);
        let mut reader = PbReader::new(sample);
        let error = reader.next().unwrap_err();
        assert_eq!(reader.next().unwrap_err(), error);
    }
}
