//! dc-connect: the shared Rust core for Connect protocol
//! over WebRTC DataChannels.
//!
//! Sans-IO: this crate owns bytes and state machines, never
//! sockets. Gateways, bridges and generated clients can use its components independently.
//!
//! - `envelope`: the Connect enveloped-message codec
//!   (flag byte + u32 length + payload), including the
//!   EndStreamResponse JSON that terminates a stream.
//! - `mux`: stream-ID multiplexing of envelopes over one
//!   DataChannel (the connect-bidi-web WebSocket variant,
//!   with the WebTransport-shaped reset frame), as a
//!   sans-IO state machine.
//! - `scatter`: optional bounded unary fan-out and response selection.
//! - `status`: Connect <-> gRPC code mapping. The codes
//!   are numerically identical; this module owns the wire
//!   spellings (snake_case strings, HTTP status mapping)
//!   so every generated shim agrees.
//!
//! The multiplexers treat payloads as opaque bytes. Optional adapters and
//! generated SDKs use the same schema-independent protobuf reader and writer.
//! Callers can keep using external message libraries and other payloads.

pub mod adapter;
pub mod control;
pub mod control_json;
#[cfg(feature = "wasm-coverage")]
pub mod control_probe;
mod wire_gen;
pub mod envelope;
pub mod frame;
mod fields;
mod metadata;
pub mod inbox;
pub mod protobuf;
pub mod session;
mod session_gen;
pub mod mux;
#[doc = include_str!("../SCATTER.md")]
pub mod scatter;
pub mod status;

pub use envelope::{EndStream, Envelope, EnvelopeDecoder, EnvelopeError, HeadersPayload};
pub use mux::{Mux, MuxError, MuxEvent};
