//! The typed, inline, shared and descriptor-based Rust decoders consume
//! the same mutations of the independent shapes.Outer golden.

pub fn check_outer(golden: &[u8], roundtrip: impl Fn(&[u8]) -> Option<Vec<u8>>) {
    let word = |at| u32::from_le_bytes(golden[at..at + 4].try_into().unwrap()) as usize;
    let nested = word(16);
    let map = word(16 + 3 * 8);
    let table = word(16 + 7 * 8);
    for (offset, value) in [
        (16, 0),                     // nested message points into its parent header
        (nested + 16, 0),            // nested string points into its own header
        (16 + 2 * 8 + 4, u32::MAX), // packed count exceeds the payload
        (map, u32::MAX),             // map key exceeds the payload
        (map + 4, u32::MAX),         // map value exceeds the payload
        (table, table as u32),       // string points into its own element table
    ] {
        let mut bad = golden.to_vec();
        bad[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        assert!(roundtrip(&bad).is_none(), "offset {offset}");
    }
    let mut invalid = golden.to_vec();
    invalid[nested + word(nested + 16)] = 0xff;
    assert!(roundtrip(&invalid).is_none(), "invalid UTF-8");
    let mut short = golden[..16].to_vec();
    short[4..8].copy_from_slice(&16u32.to_le_bytes());
    short[12..16].fill(0);
    assert!(roundtrip(&short).is_none(), "missing fixed slots");

    let with_tail = |extra: &[u8]| {
        let mut data = golden.to_vec();
        data.extend_from_slice(extra);
        let len = data.len() as u32;
        data[4..8].copy_from_slice(&len.to_le_bytes());
        data
    };
    assert!(roundtrip(&with_tail(&[0x10, 1])).is_none(), "shadowed field");
    assert!(roundtrip(&with_tail(&[0x80])).is_none(), "incomplete tag");
    let valid = with_tail(&[0x80, 1, 123]); // unknown field 16
    assert_eq!(roundtrip(&valid).as_deref(), Some(valid.as_slice()));
}
