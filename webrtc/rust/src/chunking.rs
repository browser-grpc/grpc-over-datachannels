//! Optional binary DataChannel framing above SCTP. Hosts use the same
//! layer on native Rust, Go (FFI), and Node (WASM). Browser RTCDataChannel
//! uses the matching generated JS shim. The plain SCTP core stays unaware
//! of the RPC wire format.
use crate::dcep::{decode_open, PPID_BINARY, PPID_BINARY_EMPTY, PPID_DCEP};
pub use crate::proto_gen::{DC_CHUNK_FINAL, DC_CHUNK_MAGIC, MAX_DC_CHUNK_PAYLOAD};
use crate::proto_gen::{MAX_DC_ASSEMBLY_BYTES, MAX_SIDECAR_FRAME};
use crate::sctp::{Association, AssociationStats, Event, SendOptions};
use alloc::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    vec::Vec,
};
use core::mem;

fn chunks(data: &[u8]) -> impl Iterator<Item = Vec<u8>> + '_ {
    data.chunks(MAX_DC_CHUNK_PAYLOAD)
        .enumerate()
        .map(move |(n, part)| {
            let last = (n + 1) * MAX_DC_CHUNK_PAYLOAD >= data.len();
            let mut chunk = Vec::with_capacity(2 + part.len());
            chunk.push(DC_CHUNK_MAGIC);
            chunk.push(if last { DC_CHUNK_FINAL } else { 0 });
            chunk.extend_from_slice(part);
            chunk
        })
}

/// Encode one message. Small messages, including the empty message, are raw.
pub fn split_dc_message(data: &[u8]) -> Vec<Vec<u8>> {
    if data.len() <= MAX_DC_CHUNK_PAYLOAD {
        return alloc::vec![data.to_vec()];
    }
    chunks(data).collect()
}

#[derive(Default)]
pub struct DcChunkReassembler {
    bytes: Vec<u8>,
    dropping: bool,
}

fn is_chunk(data: &[u8]) -> bool {
    data.len() >= 2 && data[0] == DC_CHUNK_MAGIC
}

impl DcChunkReassembler {
    /// A raw message resynchronizes a stream. Once an assembly overflows,
    /// ignore the entire tail through FINAL so it cannot become a new frame.
    pub fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        if !is_chunk(data) {
            *self = Self::default();
            return Some(data.to_vec());
        }
        self.append(data, MAX_SIDECAR_FRAME)
    }

    fn append(&mut self, chunk: &[u8], allowance: usize) -> Option<Vec<u8>> {
        let final_chunk = chunk[1] & DC_CHUNK_FINAL != 0;
        let payload = &chunk[2..];
        let limit = allowance.min(MAX_SIDECAR_FRAME);
        if self.dropping
            || payload.is_empty()
            || payload.len() > limit.saturating_sub(self.bytes.len())
        {
            self.bytes = Vec::new();
            self.dropping = !final_chunk;
            return None;
        }
        let needed = self.bytes.len() + payload.len();
        if needed > self.bytes.capacity() {
            // Account for allocated capacity, including the growth margin.
            let size = needed.max(2 * self.bytes.capacity()).min(limit);
            self.bytes.reserve_exact(size - self.bytes.len());
        }
        self.bytes.extend_from_slice(payload);
        final_chunk.then(|| mem::take(&mut self.bytes))
    }
}

// At most one partial message per u16 stream. Keep a single budget for
// all live streams. Dropping an oversized suffix retains no payload bytes.
#[derive(Default)]
struct Assemblies {
    streams: BTreeMap<u16, DcChunkReassembler>,
    retained: usize,
}

impl Assemblies {
    fn take(&mut self, stream: u16) -> DcChunkReassembler {
        let state = self.streams.remove(&stream).unwrap_or_default();
        self.retained -= state.bytes.capacity();
        state
    }

    fn deliver(&mut self, event: &mut Event) -> bool {
        match event {
            Event::Data {
                stream,
                ppid: PPID_BINARY | PPID_BINARY_EMPTY,
                payload,
            } if is_chunk(payload) => {
                let mut state = self.take(*stream);
                if let Some(whole) = state.append(payload, MAX_DC_ASSEMBLY_BYTES - self.retained) {
                    *payload = whole;
                    return true;
                }
                if state.dropping || !state.bytes.is_empty() {
                    self.retained += state.bytes.capacity();
                    self.streams.insert(*stream, state);
                }
                false
            }
            Event::StreamReset { stream } | Event::Data { stream, .. } => {
                self.take(*stream);
                true
            }
            Event::Closed => {
                *self = Self::default();
                true
            }
            Event::Connected => true,
        }
    }
}

/// The packet-in, packet-out adapter used by DataChannel endpoint hosts.
/// Framing is off by default. Enable on both peers of a reliable ordered channel.
pub struct DcAssociation {
    inner: Association,
    chunks: Option<Assemblies>,
    // OPEN is sent by only one endpoint, but selects a policy for both.
    // Keep it across framing toggles. Reliable ordered streams need no entry.
    unframed: BTreeSet<u16>,
}

impl DcAssociation {
    pub fn new_client(local: u16, remote: u16) -> Self {
        Self {
            inner: Association::new_client(local, remote),
            chunks: None,
            unframed: BTreeSet::new(),
        }
    }

    pub fn new_server(local: u16, remote: u16) -> Self {
        Self {
            inner: Association::new_server(local, remote),
            chunks: None,
            unframed: BTreeSet::new(),
        }
    }

    pub fn set_chunk_messages(&mut self, enabled: bool) {
        if enabled != self.chunks.is_some() {
            self.chunks = enabled.then(Assemblies::default);
        }
    }

    pub fn stats(&self) -> AssociationStats {
        self.inner.stats()
    }

    pub fn is_established(&self) -> bool {
        self.inner.is_established()
    }

    pub fn connect(&mut self, now_ms: u64) -> Vec<u8> {
        self.inner.connect(now_ms)
    }

    fn observe_open(&mut self, stream: u16, payload: &[u8]) {
        if let Some(params) = decode_open(payload) {
            if params.send_options() == SendOptions::default() {
                self.unframed.remove(&stream);
            } else {
                self.unframed.insert(stream);
            }
        }
    }

    pub fn send_data(
        &mut self,
        stream: u16,
        ppid: u32,
        payload: &[u8],
        opts: SendOptions,
        now_ms: u64,
    ) -> Vec<Vec<u8>> {
        self.send_cow(stream, ppid, Cow::Borrowed(payload), opts, now_ms)
    }

    /// Transfer a host-owned message into the send queue.
    pub fn send_data_owned(
        &mut self,
        stream: u16,
        ppid: u32,
        payload: Vec<u8>,
        opts: SendOptions,
        now_ms: u64,
    ) -> Vec<Vec<u8>> {
        self.send_cow(stream, ppid, Cow::Owned(payload), opts, now_ms)
    }

    fn send_cow(
        &mut self,
        stream: u16,
        ppid: u32,
        payload: Cow<'_, [u8]>,
        opts: SendOptions,
        now_ms: u64,
    ) -> Vec<Vec<u8>> {
        if ppid == PPID_DCEP {
            self.observe_open(stream, &payload);
        }
        // The framing prefix only marks FINAL. An unordered FINAL may arrive
        // first, and a partial-reliability policy can abandon a middle piece.
        // Preserve one SCTP user message and its original delivery policy.
        if self.chunks.is_none()
            || ppid != PPID_BINARY
            || payload.len() <= MAX_DC_CHUNK_PAYLOAD
            || opts != SendOptions::default()
            || self.unframed.contains(&stream)
        {
            return self.inner.send_cow(stream, ppid, payload, opts, now_ms);
        }
        let mut packets = Vec::new();
        for chunk in chunks(&payload) {
            packets.extend(self.inner.send_cow(stream, ppid, Cow::Owned(chunk), opts, now_ms));
        }
        packets
    }

    fn receive(&mut self, mut result: (Vec<Vec<u8>>, Vec<Event>)) -> (Vec<Vec<u8>>, Vec<Event>) {
        result.1.retain_mut(|event| {
            match event {
                Event::Data {
                    stream,
                    ppid: PPID_DCEP,
                    payload,
                } => self.observe_open(*stream, payload),
                Event::Data { stream, .. } if self.unframed.contains(stream) => return true,
                Event::StreamReset { stream } => {
                    self.unframed.remove(stream);
                }
                Event::Closed => self.unframed.clear(),
                _ => {}
            }
            match &mut self.chunks {
                Some(chunks) => chunks.deliver(event),
                None => true,
            }
        });
        result
    }

    pub fn handle_packet(&mut self, packet: &[u8], now_ms: u64) -> (Vec<Vec<u8>>, Vec<Event>) {
        let result = self.inner.handle_packet(packet, now_ms);
        self.receive(result)
    }

    pub fn tick(&mut self, now_ms: u64) -> (Vec<Vec<u8>>, Vec<Event>) {
        let result = self.inner.tick(now_ms);
        self.receive(result)
    }

    pub fn close_stream(&mut self, stream: u16) -> Vec<Vec<u8>> {
        if let Some(chunks) = &mut self.chunks {
            chunks.take(stream);
        }
        self.inner.close_stream(stream)
    }

    pub fn close(&mut self, now_ms: u64) -> Vec<Vec<u8>> {
        self.chunks = None;
        self.unframed.clear();
        self.inner.close(now_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dcep::PPID_STRING;

    fn data(stream: u16, bytes: &[u8]) -> Event {
        Event::Data {
            stream,
            ppid: PPID_BINARY,
            payload: bytes.to_vec(),
        }
    }

    #[test]
    fn small_raw_exact_boundary_and_large_round_trip() {
        for size in [
            0,
            1,
            MAX_DC_CHUNK_PAYLOAD,
            MAX_DC_CHUNK_PAYLOAD + 1,
            MAX_SIDECAR_FRAME,
        ] {
            let bytes = vec![7; size];
            let chunks = split_dc_message(&bytes);
            if size <= MAX_DC_CHUNK_PAYLOAD {
                assert_eq!(chunks, [bytes]);
                continue;
            }
            assert_eq!(&chunks[0][..2], &[0xf0, 0]);
            assert_eq!(&chunks.last().unwrap()[..2], &[0xf0, 1]);
            let mut decoder = DcChunkReassembler::default();
            let messages: Vec<_> = chunks
                .iter()
                .filter_map(|part| decoder.push(part))
                .collect();
            assert_eq!(messages, [bytes]);
            assert_eq!(decoder.bytes.capacity(), 0);
        }
    }

    #[test]
    fn reject_overflow_through_final_and_recover() {
        let mut decoder = DcChunkReassembler::default();
        let part = [0xf0, 0, 1, 2];
        let end = [0xf0, 1, 3];
        assert_eq!(decoder.append(&part, 3), None);
        assert_eq!(decoder.append(&part, 3), None);
        assert_eq!(decoder.bytes.capacity(), 0);
        assert_eq!(decoder.push(&end), None);
        assert_eq!(decoder.push(&part), None);
        assert_eq!(decoder.push(&end), Some(vec![1, 2, 3]));
        assert_eq!(decoder.push(&[0xf0, 0]), None);
        assert_eq!(decoder.push(&end), None);
        assert_eq!(decoder.push(&part), None);
        assert_eq!(decoder.push(b"raw"), Some(b"raw".to_vec()));
        assert_eq!(decoder.bytes.capacity(), 0);
    }

    #[test]
    fn only_binary_frames_share_a_budget_and_resets_release_it() {
        let mut rx = Assemblies::default();
        let mut first = data(1, &[0xf0, 0, 5]);
        let mut other = data(2, &[0xf0, 0, 6]);
        assert!(!rx.deliver(&mut first));
        assert!(!rx.deliver(&mut other));
        assert_eq!(rx.retained, 2);
        let mut complete = data(1, &[0xf0, 1, 7]);
        assert!(rx.deliver(&mut complete));
        assert_eq!(complete, data(1, &[5, 7]));
        assert_eq!(rx.retained, 1);
        assert!(rx.deliver(&mut Event::StreamReset { stream: 2 }));
        assert_eq!(rx.retained, 0);
        assert!(!rx.deliver(&mut first));
        let mut text = Event::Data {
            stream: 1,
            ppid: PPID_STRING,
            payload: vec![0xf0, 0, 8],
        };
        assert!(rx.deliver(&mut text));
        assert_eq!(rx.retained, 0);
        assert!(!rx.deliver(&mut other));
        assert!(rx.deliver(&mut Event::Closed));
        assert!(rx.streams.is_empty());
        assert_eq!(rx.retained, 0);
    }

    #[test]
    fn aggregate_limit_never_delivers_a_truncated_frame() {
        let mut rx = Assemblies::default();
        let mut part = data(0, &[0xf0, 0, 4, 5]);
        // Model other streams already occupying all but three bytes.
        rx.retained = MAX_DC_ASSEMBLY_BYTES - 3;
        assert!(!rx.deliver(&mut part));
        assert_eq!(rx.retained, MAX_DC_ASSEMBLY_BYTES - 1);
        assert!(!rx.deliver(&mut data(1, &[0xf0, 0, 6, 7])));
        assert_eq!(rx.retained, MAX_DC_ASSEMBLY_BYTES - 1);
        assert!(!rx.deliver(&mut data(1, &[0xf0, 1, 8])));
        let mut end = data(0, &[0xf0, 1, 9]);
        assert!(rx.deliver(&mut end));
        assert_eq!(end, data(0, &[4, 5, 9]));
        assert_eq!(rx.retained, MAX_DC_ASSEMBLY_BYTES - 3);
    }

    #[test]
    fn only_reliable_ordered_sends_are_split_on_the_wire() {
        // A receiver with no framer observes the actual SCTP user messages.
        // Reassembly must never depend on FINAL arriving last on a PR or
        // unordered channel. These options also cover callers without DCEP.
        let body: Vec<_> = (0..2 * MAX_DC_CHUNK_PAYLOAD + 17)
            .map(|i| (i % 251) as u8)
            .collect();
        let ordered = SendOptions::default();
        for opts in [
            ordered,
            SendOptions {
                unordered: true,
                ..ordered
            },
            SendOptions {
                max_lifetime_ms: Some(20),
                ..ordered
            },
            SendOptions {
                max_retransmits: Some(0),
                ..ordered
            },
        ] {
            let mut sender = DcAssociation::new_client(5000, 5000);
            let mut receiver = Association::new_server(5000, 5000);
            sender.set_chunk_messages(true);
            // Queue the application message during the handshake. Feed
            // each SCTP reply back until the link has drained.
            let mut flight = vec![sender.connect(0)];
            assert!(sender.send_data(0, PPID_BINARY, &body, opts, 0).is_empty());
            let mut events = Vec::new();
            for _ in 0..512 {
                if flight.is_empty() {
                    break;
                }
                let mut next = Vec::new();
                for packet in flight {
                    let (acks, deliveries) = receiver.handle_packet(&packet, 0);
                    events.extend(deliveries);
                    for ack in acks {
                        next.extend(sender.handle_packet(&ack, 0).0);
                    }
                }
                flight = next;
            }
            assert!(flight.is_empty() && receiver.is_established() && sender.is_established());
            assert_eq!(events.first(), Some(&Event::Connected));
            let events = &events[1..];
            let expected = if opts == ordered {
                split_dc_message(&body)
            } else {
                vec![body.clone()]
            };
            assert_eq!(events.len(), expected.len(), "{opts:?}");
            for (event, part) in events.iter().zip(expected) {
                assert_eq!(event, &data(0, &part));
            }
        }
    }

    #[test]
    fn dcep_policy_applies_to_both_directions_until_stream_reset() {
        use crate::dcep::{encode_open, ChannelParams, Reliability};
        for (ordered, reliability) in [
            (false, Reliability::Reliable),
            (true, Reliability::MaxRetransmits(0)),
            (true, Reliability::MaxLifetimeMs(20)),
        ] {
            let open = encode_open(&ChannelParams {
                ordered,
                reliability,
                ..Default::default()
            });
            let mut client = DcAssociation::new_client(5000, 5000);
            let mut server = DcAssociation::new_server(5000, 5000);
            client.send_data(7, PPID_DCEP, &open, SendOptions::default(), 0);
            let event = Event::Data {
                stream: 7,
                ppid: PPID_DCEP,
                payload: open,
            };
            server.receive((vec![], vec![event]));
            for assoc in [&mut client, &mut server] {
                // Chunking can be enabled after OPEN. Keep unrelated reliable
                // streams framed. After a reset, stream 7 can be reused.
                assoc.set_chunk_messages(true);
                let raw = data(7, &[0xf0, 1, 55]);
                let pass = assoc.receive((vec![], vec![raw.clone(), data(8, &[0xf0, 0, 6])]));
                assert_eq!(pass.1, [raw]);
                let reset = Event::StreamReset { stream: 7 };
                let reassembled = assoc.receive((
                    vec![],
                    vec![
                        reset.clone(),
                        data(7, &[0xf0, 0, 1]),
                        data(8, &[0xf0, 1, 7]),
                        data(7, &[0xf0, 1, 2]),
                    ],
                ));
                assert_eq!(reassembled.1, [reset, data(8, &[6, 7]), data(7, &[1, 2])]);
            }
        }
    }

    #[test]
    fn disabled_by_default_toggle_releases_half_messages() {
        let mut assoc = DcAssociation::new_server(5000, 5000);
        let part = data(0, &[0xf0, 0, 4]);
        let input = || (vec![], vec![part.clone()]);
        assert_eq!(assoc.receive(input()), input());
        assoc.set_chunk_messages(true);
        assert!(assoc.receive(input()).1.is_empty());
        assoc.set_chunk_messages(true);
        assert_eq!(assoc.chunks.as_ref().unwrap().retained, 1);
        assoc.set_chunk_messages(false);
        assert!(assoc.chunks.is_none());
        assert_eq!(assoc.receive(input()), input());
    }
}
