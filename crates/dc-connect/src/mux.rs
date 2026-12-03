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

use crate::envelope::{
    EndStream, Envelope, EnvelopeError, HeadersPayload, FLAG_END_STREAM, FLAG_HEADERS, FLAG_RESET,
};
use std::collections::HashMap;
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
    /// Peer sent data on a stream it never opened.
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
    Terminated,
}

#[derive(Debug)]
pub struct Mux {
    client_side: bool,
    next_id: u32,
    streams: HashMap<u32, StreamPhase>,
}

impl Mux {
    /// `client_side`: this peer originates odd stream ids.
    pub fn new(client_side: bool) -> Self {
        Mux {
            client_side,
            next_id: if client_side { 1 } else { 2 },
            streams: HashMap::new(),
        }
    }

    /// Encode one mux frame (does not touch state).
    pub fn frame(stream: u32, env: &Envelope) -> Vec<u8> {
        let mut out = Vec::with_capacity(4 + 5 + env.payload.len());
        out.extend_from_slice(&stream.to_be_bytes());
        out.extend_from_slice(&env.encode());
        out
    }

    /// Open a new locally-originated stream; returns its
    /// id and the headers frame bytes to send.
    pub fn open_stream(&mut self, headers: &HeadersPayload) -> Result<(u32, Vec<u8>), MuxError> {
        let id = self.next_id;
        self.next_id = self.next_id.checked_add(2).expect("stream id space exhausted");
        self.streams.insert(id, StreamPhase::Live);
        let env = Envelope::headers(headers).map_err(MuxError::Envelope)?;
        Ok((id, Self::frame(id, &env)))
    }

    /// Register a locally-originated stream whose headers
    /// are sent by other means (e.g. gRPC HEADERS in the
    /// spike transport). Id allocation still applies.
    pub fn register_stream(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.checked_add(2).expect("stream id space exhausted");
        self.streams.insert(id, StreamPhase::Live);
        id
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
        self.streams.insert(stream, StreamPhase::Terminated);
        let env = Envelope::end_stream(end).map_err(MuxError::Envelope)?;
        Ok(Self::frame(stream, &env))
    }

    /// Half-close: send our end-stream marker as the end
    /// of *input* only. The stream stays readable: the
    /// peer's data/end frames still route. Use this for
    /// client end-of-request; `end_frame` is for the
    /// responding side's terminal end-stream.
    pub fn half_close_frame(&mut self, stream: u32) -> Result<Vec<u8>, MuxError> {
        self.streams.insert(stream, StreamPhase::HalfClosedLocal);
        let env = Envelope::end_stream(&EndStream::default()).map_err(MuxError::Envelope)?;
        Ok(Self::frame(stream, &env))
    }

    pub fn reset_frame(&mut self, stream: u32, code: u8, message: &str) -> Vec<u8> {
        self.streams.insert(stream, StreamPhase::Terminated);
        Self::frame(stream, &Envelope::reset(code, message))
    }

    pub fn is_live(&self, stream: u32) -> bool {
        matches!(
            self.streams.get(&stream),
            Some(StreamPhase::Live) | Some(StreamPhase::HalfClosedLocal)
        )
    }

    pub fn live_streams(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self
            .streams
            .iter()
            .filter(|(_, p)| **p != StreamPhase::Terminated)
            .map(|(id, _)| *id)
            .collect();
        ids.sort_unstable();
        ids
    }

    /// Consume one DataChannel message (exactly one mux
    /// frame). Returns the decoded event.
    pub fn on_message(&mut self, bytes: &[u8]) -> Result<MuxEvent, MuxError> {
        if bytes.len() < 4 + 5 {
            return Err(MuxError::Truncated);
        }
        let stream = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        let flags = bytes[4];
        let len = u32::from_be_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]) as usize;
        if bytes.len() < 9 + len {
            return Err(MuxError::Truncated);
        }
        let payload = bytes[9..9 + len].to_vec();
        let env = Envelope { flags, payload: payload.clone() };

        match flags {
            FLAG_HEADERS => {
                // A headers frame on an already-open stream
                // received by a client is the *response*
                // headers (the server answering); received
                // by a server on an open stream it is a
                // protocol error. On a fresh stream it opens
                // the stream (either side).
                let existing = self.streams.get(&stream).copied();
                match existing {
                    Some(StreamPhase::Terminated) => return Err(MuxError::StreamClosed(stream)),
                    Some(_) if !self.client_side => {
                        return Err(MuxError::DuplicateHeaders(stream))
                    }
                    _ => {}
                }
                if existing.is_none() {
                    self.streams.insert(stream, StreamPhase::Live);
                }
                let headers = HeadersPayload::from_json_bytes(&payload).map_err(MuxError::Envelope)?;
                Ok(MuxEvent::Headers { stream, headers })
            }
            FLAG_END_STREAM => {
                // An end-stream from a client (received by a
                // server-side mux) is a half-close: end of
                // input, replies still flow. From a server
                // (received client-side) it is terminal.
                if self.client_side {
                    self.terminate(stream)?;
                }
                let end = EndStream::from_json_bytes(&payload).map_err(MuxError::Envelope)?;
                Ok(MuxEvent::End { stream, end })
            }
            FLAG_RESET => {
                self.terminate(stream)?;
                let (code, message) = parse_reset(&payload);
                Ok(MuxEvent::Reset { stream, code, message })
            }
            _ => {
                match self.streams.get(&stream) {
                    None => Ok(MuxEvent::UnknownStream { stream }),
                    Some(StreamPhase::Terminated) => Err(MuxError::StreamClosed(stream)),
                    Some(StreamPhase::Live) | Some(StreamPhase::HalfClosedLocal) => {
                        Ok(MuxEvent::Data {
                            stream,
                            payload,
                            compressed: env.is_compressed(),
                        })
                    }
                }
            }
        }
    }

    fn terminate(&mut self, stream: u32) -> Result<(), MuxError> {
        match self.streams.get(&stream) {
            Some(StreamPhase::Terminated) => Err(MuxError::StreamClosed(stream)),
            _ => {
                self.streams.insert(stream, StreamPhase::Terminated);
                Ok(())
            }
        }
    }

    /// Channel closed: streams still Live never saw a
    /// terminal frame. Callers surface these as
    /// UNAVAILABLE, not silent ends — the grpc-web#1563
    /// lesson applied to this mux.
    pub fn on_close(&mut self) -> Vec<u32> {
        let live = self.live_streams();
        for id in &live {
            self.streams.insert(*id, StreamPhase::Terminated);
        }
        live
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
