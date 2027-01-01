# grpc-dc for Rust

Install with `cargo add grpc-dc`. [Project home](https://browser-grpc.github.io/grpc-over-datachannels/) · [Guide](https://browser-grpc.github.io/grpc-over-datachannels/grpc-bidirectional-streaming/) · [Generate bindings](https://browser-grpc.github.io/grpc-over-datachannels/app/)

Use generated Rust clients and servers over a WebRTC DataChannel.
The runtime supports unary, client streaming, server streaming and
bidirectional streaming calls with deadlines, metadata and status.
Generate stubs from your `.proto` files with the grpc-dc protoc plugins.

```toml
[dependencies]
grpc-dc = "0.60.0"
```

Pass `shared_pb=runtime,impl_message=true` to the Rust plugin to share
the wire codec and generate `grpc_dc::Message` for every protobuf type.
With `struct_codec=true` this also connects the struct codec.

With `prost` enabled, import `grpc_dc::prost` or your own compatible
`prost` dependency. Use `grpc_dc::impl_message_via_prost!(MyMessage)`
for each local message. Enable `http2-tls` for native HTTP/2
with rustls and ALPN, or `kafka-tls` for TLS to the Kafka broker
in the proxy examples. Kafka stubs ship in `kafka-grpc`.

The `webrtc` and `connect` features require the source checkout.
Use its `rust/` directory as a Cargo path dependency and keep the
adjacent `webrtc/` and `crates/` directories in place.

## Support

If this project saves you time, Bitcoin tips help keep it maintained — gratefully accepted at [bc1qxmuahw98un4e5j84we4yptxncsy83c4pcx3dln](bitcoin:bc1qxmuahw98un4e5j84we4yptxncsy83c4pcx3dln).
