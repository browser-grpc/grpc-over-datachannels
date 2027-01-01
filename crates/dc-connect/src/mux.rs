//! Stream multiplexer: many Connect streams over one
//! DataChannel, connect-bidi-web WebSocket-variant framing.
//!
//! Each DataChannel message is one mux frame:
//! `[u32 stream id][Connect envelope]`. Client-originated
//! streams use odd ids, server-originated even (WebRTC
//! convention; also prevents id collision when both peers
//! open streams). Per stream the frame sequence is:
//! headers (flag 0x06, server-bound) or data (0x00/0x01),
//! then exactly one terminal: end-stream (0x02) or reset
//! (0x07). A stream that ends without a terminal frame is
//! reported when the mux closes, never silently dropped.
//!
//! Sans-IO: `on_message` consumes one DataChannel message
//! and returns at most one event; builders return the
//! bytes to send. Backpressure is the transport's job
//! (bufferedAmount on the channel).

use crate::adapter::Adapter;
use crate::envelope::{
    EndStream, Envelope, EnvelopeError, HeadersPayload, FLAG_END_STREAM, FLAG_HEADERS, FLAG_RESET,
};
use std::collections::{HashMap, VecDeque};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MuxEvent {
    /// Peer opened a stream (headers frame received).
    Headers { stream: u32, headers: HeadersPayload },
    /// Data envelope on a stream (payload = protobuf bytes).
    Data { stream: u32, payload: Vec<u8>, compressed: bool },
    /// Terminal end-stream (trailers + optional error).
    End { stream: u32, end: EndStream },
    /// Terminal reset (peer aborted the stream).
    Reset { stream: u32, code: u8, message: String },
    /// No active consumer for this frame, including a request in flight
    /// when its server already returned a final response.
    UnknownStream { stream: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MuxError {
    Truncated,
    Envelope(EnvelopeError),
    /// Data/end frame for a stream that already terminated.
    StreamClosed(u32),
    /// Second headers frame on one stream.
    DuplicateHeaders(u32),
}

impl fmt::Display for MuxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MuxError::Truncated => write!(f, "mux frame truncated"),
            MuxError::Envelope(e) => write!(f, "mux envelope: {e}"),
            MuxError::StreamClosed(id) => write!(f, "frame for closed stream {id}"),
            MuxError::DuplicateHeaders(id) => write!(f, "duplicate headers on stream {id}"),
        }
    }
}
impl std::error::Error for MuxError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamPhase {
    /// Live in both directions.
    Live,
    /// We sent our end-stream (half-close): we will send
    /// no more data, but the peer may still send. This is
    /// the normal client end-of-request state — it must
    /// NOT reject the peer's replies.
    HalfClosedLocal,
    HalfClosedRemote,
    /// Locally finished an RPC before receiving the request half-close.
    /// This is terminal for the application and shares the bounded history.
    Draining,
    /// The client received the final response before its writer half-closed.
    /// No more responses are accepted. Only the request end is outstanding.
    ResponseEnded,
    Terminated,
}

impl StreamPhase {
    fn live(self) -> bool {
        matches!(self, Self::Live | Self::HalfClosedLocal | Self::HalfClosedRemote)
    }
}

// Keep enough history to classify late frames without growing per RPC
// for the lifetime of a long-running DataChannel.
const RECENT_TERMINALS: usize = 1024;

#[derive(Debug)]
pub struct Mux {
    client_side: bool,
    next_id: u32,
    streams: HashMap<u32, StreamPhase>,
    recent: VecDeque<u32>,
}

/// A single validated operation. Drop it to abandon the operation or
/// commit it after the host has accepted its output. The exclusive
/// borrow prevents another operation changing the mux in the meantime.
#[must_use = "the mux does not advance until commit"]
pub struct Pending<'a, T> {
    mux: &'a mut Mux,
    change: Change,
    value: T,
}

enum Change {
    None,
    Open(u32, u32),
    Phase(u32, StreamPhase),
}

impl<T> Pending<'_, T> {
    pub fn value(&self) -> &T {
        &self.value
    }

    pub fn commit(self) -> T {
        match self.change {
            Change::None => {}
            Change::Open(stream, next) => {
                self.mux.next_id = next;
                self.mux.streams.insert(stream, StreamPhase::Live);
            }
            Change::Phase(stream, phase) if phase.live() => {
                self.mux.streams.insert(stream, phase);
            }
            Change::Phase(stream, phase) => self.mux.remember(stream, phase),
        }
        self.value
    }
}

impl Mux {
    /// `client_side`: this peer originates odd stream ids.
    pub fn new(client_side: bool) -> Self {
        Mux {
            client_side,
            next_id: if client_side { 1 } else { 2 },
            streams: HashMap::new(),
            recent: VecDeque::new(),
        }
    }

    /// Prefix for a borrowed envelope. The host supplies exactly one payload
    /// of the advertised length in the same message.
    pub fn frame_header(stream: u32, flags: u8, len: u32) -> [u8; 9] {
        let mut head = [0; 9];
        head[..4].copy_from_slice(&stream.to_be_bytes());
        head[4..].copy_from_slice(&Envelope::header(flags, len));
        head
    }

    pub(crate) fn frame_bytes(stream: u32, flags: u8, payload: &[u8]) -> Vec<u8> {
        let head = Self::frame_header(stream, flags, payload.len() as u32);
        let mut out = Vec::with_capacity(head.len() + payload.len());
        out.extend_from_slice(&head);
        out.extend_from_slice(payload);
        out
    }

    /// Encode one mux frame (does not touch state).
    pub fn frame(stream: u32, env: &Envelope) -> Vec<u8> {
        Self::frame_bytes(stream, env.flags, &env.payload)
    }

    /// Open a new locally-originated stream; returns its
    /// id and the headers frame bytes to send.
    pub fn open_stream(&mut self, headers: &HeadersPayload) -> Result<(u32, Vec<u8>), MuxError> {
        self.prepare_open_stream(headers).map(Pending::commit)
    }

    /// Prepare the headers without consuming an id on serialization or copy failure.
    pub fn prepare_open_stream(
        &mut self, headers: &HeadersPayload,
    ) -> Result<Pending<'_, (u32, Vec<u8>)>, MuxError> {
        let id = self.next_id;
        let env = Envelope::headers(headers).map_err(MuxError::Envelope)?;
        Ok(self.allocate((id, Self::frame(id, &env))))
    }

    fn allocate<T>(&mut self, value: T) -> Pending<'_, T> {
        let next = self.next_id.checked_add(2).expect("stream id space exhausted");
        let change = Change::Open(self.next_id, next);
        Pending { mux: self, change, value }
    }

    /// Register a locally-originated stream whose headers are sent by other means.
    pub fn register_stream(&mut self) -> u32 {
        self.allocate(self.next_id).commit()
    }

    /// Response headers frame (server -> client on an
    /// already-open stream). Clients surface these as the
    /// call's response headers.
    pub fn response_headers_frame(
        &self,
        stream: u32,
        metadata: &[(String, String)],
    ) -> Result<Vec<u8>, MuxError> {
        let headers = HeadersPayload { path: None, metadata: metadata.to_vec() };
        let env = Envelope::headers(&headers).map_err(MuxError::Envelope)?;
        Ok(Self::frame(stream, &env))
    }

    pub fn data_frame(&self, stream: u32, payload: Vec<u8>, compressed: bool) -> Vec<u8> {
        let env = if compressed {
            Envelope::compressed(payload)
        } else {
            Envelope::data(payload)
        };
        Self::frame(stream, &env)
    }

    pub fn end_frame(&mut self, stream: u32, end: &EndStream) -> Result<Vec<u8>, MuxError> {
        self.prepare_end_frame(stream, end).map(Pending::commit)
    }

    pub fn prepare_end_frame(
        &mut self, stream: u32, end: &EndStream,
    ) -> Result<Pending<'_, Vec<u8>>, MuxError> {
        let env = Envelope::end_stream(end).map_err(MuxError::Envelope)?;
        Ok(self.finish(stream, env))
    }

    fn finish(&mut self, stream: u32, env: Envelope) -> Pending<'_, Vec<u8>> {
        let change = self.finish_change(stream);
        Pending { mux: self, change, value: Self::frame(stream, &env) }
    }

    fn finish_change(&self, stream: u32) -> Change {
        // A server can reject a request before the last data frame arrives.
        let phase = if !self.client_side && self.streams.get(&stream) == Some(&StreamPhase::Live) {
            StreamPhase::Draining
        } else {
            StreamPhase::Terminated
        };
        Change::Phase(stream, phase)
    }

    /// Half-close: send our end-stream marker as the end
    /// of *input* only. The stream stays readable: the
    /// peer's data/end frames still route. Use this for
    /// client end-of-request; `end_frame` is for the
    /// responding side's terminal end-stream. If the reader already received
    /// an early response, the writer can still finish its request exactly
    /// once, without making the call live again.
    pub fn half_close_frame(&mut self, stream: u32) -> Result<Vec<u8>, MuxError> {
        self.prepare_half_close_frame(stream).map(Pending::commit)
    }

    pub fn prepare_half_close_frame(&mut self, stream: u32) -> Result<Pending<'_, Vec<u8>>, MuxError> {
        let next = match self.streams.get(&stream) {
            Some(StreamPhase::Live) => StreamPhase::HalfClosedLocal,
            Some(StreamPhase::ResponseEnded) => StreamPhase::Terminated,
            _ => return Err(MuxError::StreamClosed(stream)),
        };
        let env = Envelope::end_stream(&EndStream::default()).map_err(MuxError::Envelope)?;
        let change = Change::Phase(stream, next);
        Ok(Pending { mux: self, change, value: Self::frame(stream, &env) })
    }

    pub fn reset_frame(&mut self, stream: u32, code: u8, message: &str) -> Vec<u8> {
        self.prepare_reset_frame(stream, code, message).commit()
    }

    pub fn prepare_reset_frame(&mut self, stream: u32, code: u8, message: &str) -> Pending<'_, Vec<u8>> {
        self.finish(stream, Envelope::reset(code, message))
    }

    pub fn is_live(&self, stream: u32) -> bool {
        self.streams.get(&stream).is_some_and(|phase| phase.live())
    }

    pub fn live_streams(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self
            .streams
            .iter()
            .filter_map(|(&id, phase)| phase.live().then_some(id))
            .collect();
        ids.sort_unstable();
        ids
    }

    /// Consume one DataChannel message (exactly one mux
    /// frame). Returns the decoded event.
    pub fn on_message(&mut self, bytes: &[u8]) -> Result<MuxEvent, MuxError> {
        self.prepare_message(bytes).map(Pending::commit)
    }

    /// Decode and validate once before the host accepts the event.
    pub fn prepare_message(&mut self, bytes: &[u8]) -> Result<Pending<'_, MuxEvent>, MuxError> {
        if bytes.len() < 4 + 5 {
            return Err(MuxError::Truncated);
        }
        let stream = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        let flags = bytes[4];
        let len = u32::from_be_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]) as usize;
        if bytes.len() - 9 != len {
            return Err(MuxError::Truncated);
        }
        let payload = &bytes[9..];

        let (deliver, change) = self.incoming(stream, flags)?;
        let value = match flags {
            FLAG_HEADERS => {
                let headers = HeadersPayload::from_json_bytes(payload).map_err(MuxError::Envelope)?;
                MuxEvent::Headers { stream, headers }
            }
            FLAG_END_STREAM => {
                let end = EndStream::from_json_bytes(payload).map_err(MuxError::Envelope)?;
                if deliver { MuxEvent::End { stream, end } } else { MuxEvent::UnknownStream { stream } }
            }
            _ if !deliver => MuxEvent::UnknownStream { stream },
            FLAG_RESET => {
                let (code, message) = parse_reset(payload);
                MuxEvent::Reset { stream, code, message }
            }
            _ => MuxEvent::Data {
                stream,
                payload: payload.to_vec(),
                compressed: flags & crate::envelope::FLAG_COMPRESSED != 0,
            },
        };
        Ok(Pending { mux: self, change, value })
    }

    // Decide whether to deliver this envelope and which transition to commit.
    // Both the event API and endpoint adapter use this ordering. The adapter
    // need not allocate a second copy of each DATA payload to get an event.
    fn incoming(&self, stream: u32, flags: u8) -> Result<(bool, Change), MuxError> {
        use StreamPhase::*;
        let phase = |p| Change::Phase(stream, p);
        match (self.streams.get(&stream).copied(), flags) {
            (Some(ResponseEnded | Terminated), _) | (Some(Draining), FLAG_HEADERS) => {
                Err(MuxError::StreamClosed(stream))
            }
            (Some(Draining), FLAG_END_STREAM | FLAG_RESET) => Ok((false, phase(Terminated))),
            (Some(Draining), _) => Ok((false, Change::None)),
            (None, FLAG_HEADERS) => Ok((true, phase(Live))),
            (Some(_), FLAG_HEADERS) if !self.client_side => Err(MuxError::DuplicateHeaders(stream)),
            (Some(_), FLAG_HEADERS) => Ok((true, Change::None)),
            (_, FLAG_RESET) => Ok((true, phase(Terminated))),
            (None, _) => Ok((false, Change::None)),
            (Some(HalfClosedRemote), _) => Err(MuxError::StreamClosed(stream)),
            (Some(previous), FLAG_END_STREAM) => {
                let next = if !self.client_side {
                    HalfClosedRemote // The server still owes a reply.
                } else if previous == Live {
                    ResponseEnded // The client may still owe its request end.
                } else {
                    Terminated
                };
                Ok((true, phase(next)))
            }
            _ => Ok((true, Change::None)),
        }
    }

    fn invalid_request(stream: u32) -> Vec<u8> {
        let reset = Envelope::reset(crate::status::code::INVALID_ARGUMENT, "invalid Connect request");
        Self::frame(stream, &reset)
    }

    /// Make a reset for a rejected opening or active request. Consume the
    /// reset locally as well as sending it to the peer. Late messages, stray
    /// DATA and peer resets never provoke a reset loop.
    pub fn server_rejection(&self, frame: &[u8]) -> Vec<u8> {
        if self.client_side || frame.len() < 5 || frame[4] == FLAG_RESET {
            return Vec::new();
        }
        let id = u32::from_be_bytes(frame[..4].try_into().unwrap());
        match self.streams.get(&id) {
            Some(phase) if phase.live() => Self::invalid_request(id),
            None if frame[4] == FLAG_HEADERS => Self::invalid_request(id),
            _ => Vec::new(),
        }
    }

    /// Translate a server endpoint frame while preserving mux ordering and
    /// bounded terminal history. Empty output means no frame to forward.
    pub fn prepare_server_frame(
        &mut self, encode: bool, frame: &[u8],
    ) -> Result<Pending<'_, Vec<u8>>, String> {
        if self.client_side {
            return Err("expected a server mux".into());
        }
        let adapter = Adapter::for_server();
        let (value, change) = if encode {
            let bytes = adapter.server_reply(frame)?;
            // server_reply has validated the grpc-dc frame, including its id.
            let stream = u32::from_be_bytes(frame[1..5].try_into().unwrap());
            if !self.is_live(stream) {
                return Err(MuxError::StreamClosed(stream).to_string());
            }
            let change = match bytes.get(4).copied() {
                Some(FLAG_END_STREAM | FLAG_RESET) => self.finish_change(stream),
                _ => Change::None,
            };
            (bytes, change)
        } else {
            let Some(&flag) = frame.get(4) else { return Err(MuxError::Truncated.to_string()) };
            let stream = u32::from_be_bytes(frame[..4].try_into().unwrap());
            let (deliver, change) = self.incoming(stream, flag).map_err(|e| e.to_string())?;
            let bytes = match adapter.to_grpc(true, frame) {
                // A malformed peer reset must still wake a blocked handler.
                Err(_) if flag == FLAG_RESET && self.is_live(stream) => {
                    adapter.to_grpc(true, &Self::invalid_request(stream))?
                }
                result => result?,
            };
            (if deliver { bytes } else { Vec::new() }, change)
        };
        Ok(Pending { mux: self, change, value })
    }

    fn retire(&mut self, stream: u32) {
        self.remember(stream, StreamPhase::Terminated);
    }

    fn remember(&mut self, stream: u32, phase: StreamPhase) {
        if self.streams.insert(stream, phase).is_some_and(|old| !old.live()) {
            return;
        }
        self.recent.push_back(stream);
        if self.recent.len() > RECENT_TERMINALS {
            if let Some(old) = self.recent.pop_front() {
                if !self.is_live(old) {
                    self.streams.remove(&old);
                }
            }
        }
    }

    /// Channel closed: streams still Live never saw a
    /// terminal frame. Callers surface these as
    /// UNAVAILABLE, not silent ends — the grpc-web#1563
    /// lesson applied to this mux.
    pub fn on_close(&mut self) -> Vec<u32> {
        self.try_close(usize::MAX).unwrap()
    }

    /// Close only if the host can report every outstanding stream.
    pub fn try_close(&mut self, capacity: usize) -> Option<Vec<u32>> {
        let live = self.live_streams();
        if live.len() > capacity {
            return None;
        }
        for id in &live {
            self.retire(*id);
        }
        for phase in self.streams.values_mut() {
            if *phase == StreamPhase::ResponseEnded {
                *phase = StreamPhase::Terminated;
            }
        }
        Some(live)
    }
}

fn parse_reset(payload: &[u8]) -> (u8, String) {
    let v: serde_json::Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(_) => return (crate::status::code::UNKNOWN, String::new()),
    };
    let code = v
        .get("code")
        .and_then(|c| c.as_str())
        .and_then(crate::status::code_from_string)
        .unwrap_or(crate::status::code::UNKNOWN);
    let message = v
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_string();
    (code, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::code;

    fn headers(path: &str) -> HeadersPayload {
        HeadersPayload {
            path: Some(path.into()),
            metadata: vec![("x-test".into(), "1".into())],
        }
    }

    #[test]
    fn client_server_conversation_over_mux_pair() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (id, frame) = client.open_stream(&headers("/echo.Echo/Bidi")).unwrap();
        assert_eq!(id, 1);
        match server.on_message(&frame).unwrap() {
            MuxEvent::Headers { stream, headers } => {
                assert_eq!(stream, 1);
                assert_eq!(headers.path.as_deref(), Some("/echo.Echo/Bidi"));
            }
            other => panic!("expected Headers, got {other:?}"),
        }
        // Interleaved data both ways keeps streams straight.
        let d = client.data_frame(1, b"one".to_vec(), false);
        match server.on_message(&d).unwrap() {
            MuxEvent::Data { stream: 1, payload, .. } => assert_eq!(payload, b"one"),
            other => panic!("expected Data, got {other:?}"),
        }
        let r = server.data_frame(1, b"reply".to_vec(), false);
        match client.on_message(&r).unwrap() {
            MuxEvent::Data { payload, .. } => assert_eq!(payload, b"reply"),
            other => panic!("expected Data, got {other:?}"),
        }
        let end = server.end_frame(1, &EndStream::ok(vec![])).unwrap();
        match client.on_message(&end).unwrap() {
            MuxEvent::End { stream: 1, .. } => {}
            other => panic!("expected End, got {other:?}"),
        }
        assert!(!client.is_live(1));
        // Frame after termination is an error, not data.
        let late = server.data_frame(1, b"late".to_vec(), false);
        assert_eq!(client.on_message(&late), Err(MuxError::StreamClosed(1)));
    }

    #[test]
    fn ids_do_not_collide_between_peers() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (c1, _) = client.open_stream(&headers("/a")).unwrap();
        let (s1, _) = server.open_stream(&headers("/b")).unwrap();
        let (c2, _) = client.open_stream(&headers("/c")).unwrap();
        assert_eq!((c1, s1, c2), (1, 2, 3));
    }

    #[test]
    fn unknown_stream_and_close_reporting() {
        let mut mux = Mux::new(true);
        let frame = Mux::frame(7, &Envelope::data(b"x".to_vec()));
        assert_eq!(mux.on_message(&frame), Ok(MuxEvent::UnknownStream { stream: 7 }));
        let (id, _) = mux.open_stream(&headers("/live")).unwrap();
        assert_eq!(mux.on_close(), vec![id]);
        assert!(mux.on_close().is_empty());
    }

    #[test]
    fn half_close_still_receives_replies() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (id, frame) = client.open_stream(&headers("/echo.Echo/Bidi")).unwrap();
        server.on_message(&frame).unwrap();
        // Client ends its input; server sees End but the
        // stream is not terminated server-side either.
        let hc = client.half_close_frame(id).unwrap();
        match server.on_message(&hc).unwrap() {
            MuxEvent::End { stream, .. } => assert_eq!(stream, id),
            other => panic!("expected End, got {other:?}"),
        }
        assert!(client.is_live(id));
        // Replies still route to the half-closed client.
        let reply = server.data_frame(id, b"still here".to_vec(), false);
        match client.on_message(&reply).unwrap() {
            MuxEvent::Data { payload, .. } => assert_eq!(payload, b"still here"),
            other => panic!("expected Data, got {other:?}"),
        }
        let end = server.end_frame(id, &EndStream::ok(vec![])).unwrap();
        assert!(matches!(client.on_message(&end).unwrap(), MuxEvent::End { .. }));
        assert!(!client.is_live(id));
    }

    #[test]
    fn early_response_drains_the_in_flight_request_without_reopening() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (id, frame) = client.open_stream(&headers("/echo.Echo/Unary")).unwrap();
        server.on_message(&frame).unwrap();
        // A handler can finish as soon as it reads one unary request or
        // reject a call before the client has sent its whole stream.
        let data = client.data_frame(id, vec![1], false);
        server.on_message(&data).unwrap();
        let half_close = client.half_close_frame(id).unwrap();
        let response = server.end_frame(id, &EndStream::ok(vec![])).unwrap();
        assert!(!server.is_live(id));
        assert!(server.live_streams().is_empty());
        assert_eq!(server.on_message(&data), Ok(MuxEvent::UnknownStream { stream: id }));
        assert_eq!(server.on_message(&half_close), Ok(MuxEvent::UnknownStream { stream: id }));
        assert_eq!(server.on_message(&half_close), Err(MuxError::StreamClosed(id)));
        assert_eq!(server.on_message(&data), Err(MuxError::StreamClosed(id)));
        assert!(matches!(client.on_message(&response), Ok(MuxEvent::End { .. })));
        assert_eq!(client.half_close_frame(id), Err(MuxError::StreamClosed(id)));
        assert!(client.on_close().is_empty());
        let (next, frame) = client.open_stream(&headers("/echo.Echo/Unary")).unwrap();
        server.on_message(&frame).unwrap();
        assert_eq!(server.on_close(), vec![next]);
    }

    #[test]
    fn response_before_request_half_close_allows_one_crossing_end() {
        for end in [EndStream::ok(vec![]), EndStream::error(code::UNIMPLEMENTED, "unknown", vec![])] {
            let mut client = Mux::new(true);
            let mut server = Mux::new(false);
            let (id, frame) = client.open_stream(&headers("/missing")).unwrap();
            server.on_message(&frame).unwrap();
            let (other, _) = client.open_stream(&headers("/other")).unwrap();
            let response = server.end_frame(id, &end).unwrap();
            // The reader has already delivered the final status when the
            // writer finishes sending its request. Neither order may fail.
            assert_eq!(client.on_message(&response), Ok(MuxEvent::End { stream: id, end }));
            assert_eq!(client.live_streams(), vec![other]);
            assert_eq!(client.on_message(&response), Err(MuxError::StreamClosed(id)));
            assert_eq!(client.on_message(&frame), Err(MuxError::StreamClosed(id)));
            let late = server.data_frame(id, b"late".to_vec(), false);
            assert_eq!(client.on_message(&late), Err(MuxError::StreamClosed(id)));
            let reset = Mux::frame(id, &Envelope::reset(code::CANCELED, "late"));
            assert_eq!(client.on_message(&reset), Err(MuxError::StreamClosed(id)));
            assert_eq!(client.try_close(0), None);
            let eof = client.half_close_frame(id).unwrap();
            assert_eq!(server.on_message(&eof), Ok(MuxEvent::UnknownStream { stream: id }));
            assert_eq!(client.half_close_frame(id), Err(MuxError::StreamClosed(id)));
            assert_eq!(client.on_close(), vec![other]);
            assert!(server.on_close().is_empty());
        }
    }

    #[test]
    fn reset_and_transport_close_do_not_allow_a_late_request_end() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (a, _) = client.open_stream(&headers("/a")).unwrap();
        let (b, _) = client.open_stream(&headers("/b")).unwrap();
        client.on_message(&server.reset_frame(a, code::CANCELED, "stop")).unwrap();
        assert_eq!(client.half_close_frame(a), Err(MuxError::StreamClosed(a)));
        client.on_message(&server.end_frame(b, &EndStream::default()).unwrap()).unwrap();
        assert!(client.on_close().is_empty());
        assert_eq!(client.half_close_frame(b), Err(MuxError::StreamClosed(b)));
    }

    #[test]
    fn early_rejections_share_the_terminal_history_and_accept_a_crossing_reset() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        for _ in 0..(2 * RECENT_TERMINALS) {
            let (id, frame) = client.open_stream(&headers("/missing")).unwrap();
            server.on_message(&frame).unwrap();
            let response = server.end_frame(id, &EndStream::ok(vec![])).unwrap();
            client.on_message(&response).unwrap();
        }
        assert_eq!(server.streams.len(), RECENT_TERMINALS);
        assert_eq!(client.streams.len(), RECENT_TERMINALS);
        assert!(client.live_streams().is_empty());
        assert_eq!(client.half_close_frame(1), Err(MuxError::StreamClosed(1)));
        assert!(server.on_close().is_empty());
        let (id, frame) = client.open_stream(&headers("/missing")).unwrap();
        server.on_message(&frame).unwrap();
        server.end_frame(id, &EndStream::ok(vec![])).unwrap();
        let reset = client.reset_frame(id, code::CANCELED, "cancel");
        assert_eq!(server.on_message(&reset), Ok(MuxEvent::UnknownStream { stream: id }));
        assert_eq!(server.on_message(&reset), Err(MuxError::StreamClosed(id)));
        assert_eq!(server.streams.len(), RECENT_TERMINALS);
    }

    #[test]
    fn reset_before_half_close_drains_only_that_request() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (id, frame) = client.open_stream(&headers("/echo.Echo/Bidi")).unwrap();
        let (other, next) = client.open_stream(&headers("/echo.Echo/Unary")).unwrap();
        server.on_message(&frame).unwrap();
        server.on_message(&next).unwrap();
        let data = client.data_frame(id, vec![1], false);
        let eof = client.half_close_frame(id).unwrap();
        let reset = server.reset_frame(id, code::RESOURCE_EXHAUSTED, "busy");
        for frame in [&data, &eof] {
            assert_eq!(server.on_message(frame), Ok(MuxEvent::UnknownStream { stream: id }));
        }
        assert_eq!(server.on_message(&data), Err(MuxError::StreamClosed(id)));
        assert!(matches!(client.on_message(&reset), Ok(MuxEvent::Reset { .. })));
        assert_eq!(server.on_close(), vec![other]);
    }

    #[test]
    fn bounded_history_preserves_live_calls_and_rejects_late_frames() {
        let mut mux = Mux::new(true);
        let keep = mux.register_stream();
        let mut last = 0;
        for _ in 0..(10 * RECENT_TERMINALS) {
            last = mux.register_stream();
            mux.reset_frame(last, code::CANCELED, "stopped");
        }
        assert_eq!(mux.streams.len(), RECENT_TERMINALS + 1);
        assert_eq!(mux.live_streams(), vec![keep]);
        let late = mux.data_frame(last, vec![], false);
        assert_eq!(mux.on_message(&late), Err(MuxError::StreamClosed(last)));
        let mut extra = mux.data_frame(keep, vec![], false);
        extra.push(1);
        assert_eq!(mux.on_message(&extra), Err(MuxError::Truncated));
    }

    #[test]
    fn remote_half_close_allows_reset_but_no_more_input() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (stream, frame) = client.open_stream(&headers("/x")).unwrap();
        server.on_message(&frame).unwrap();
        let end = client.half_close_frame(stream).unwrap();
        server.on_message(&end).unwrap();
        assert!(server.is_live(stream));
        assert_eq!(server.on_message(&end), Err(MuxError::StreamClosed(stream)));
        let data = client.data_frame(stream, vec![], false);
        assert_eq!(server.on_message(&data), Err(MuxError::StreamClosed(stream)));
        let reset = client.reset_frame(stream, code::CANCELED, "stop");
        assert!(matches!(server.on_message(&reset), Ok(MuxEvent::Reset { .. })));
    }

    #[test]
    fn reset_carries_code_and_message() {
        let mut client = Mux::new(true);
        let mut server = Mux::new(false);
        let (id, frame) = client.open_stream(&headers("/x")).unwrap();
        server.on_message(&frame).unwrap();
        let reset = server.reset_frame(id, code::UNAVAILABLE, "going away");
        match client.on_message(&reset).unwrap() {
            MuxEvent::Reset { code: c, message, .. } => {
                assert_eq!(c, code::UNAVAILABLE);
                assert_eq!(message, "going away");
            }
            other => panic!("expected Reset, got {other:?}"),
        }
        assert!(Mux::new(true).on_message(&[0, 1]).is_err());
    }
}
