//! dc-connect: the shared Rust core for Connect protocol
//! over WebRTC DataChannels.
//!
//! Sans-IO: this crate owns bytes and state machines, never
//! sockets. It provides the three pieces every hosting
//! (gateway, bridge, generated FFI/Wasm shim) needs:
//!
//! - `envelope`: the Connect enveloped-message codec
//!   (flag byte + u32 length + payload), including the
//!   EndStreamResponse JSON that terminates a stream.
//! - `mux`: stream-ID multiplexing of envelopes over one
//!   DataChannel (the connect-bidi-web WebSocket variant,
//!   with the WebTransport-shaped reset frame), as a
//!   sans-IO state machine.
//! - `status`: Connect <-> gRPC code mapping. The codes
//!   are numerically identical; this module owns the wire
//!   spellings (snake_case strings, HTTP status mapping)
//!   so every generated shim agrees.
//!
//! The crate knows nothing about protobuf messages: payloads
//! are bytes, serialization lives in the host language (or
//! in protobuf-es/connect-go on the JS/Go side).

pub mod adapter;
mod wire_gen;
pub mod envelope;
pub mod mux;
pub mod status;

pub use envelope::{EndStream, Envelope, EnvelopeDecoder, EnvelopeError, HeadersPayload};
pub use mux::{Mux, MuxError, MuxEvent};
