# Rust — grpc-dc runtime

Start here if you are new to the project. The runtime in
this directory is generated, dependency-free, and speaks
the gRPC wire protocol over WebRTC DataChannels.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/rust/README.md).

## First run

```sh
    cd rust && cargo test --locked --test echo_e2e
```

## Use it in your project

Add the crate by path: `grpc-dc = { path = "rust" }` in Cargo.toml. No external crates.

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-rust="$PWD/bin/protoc-gen-grpc-dc-rust" \
           --grpc-dc-rust_out=out -I proto proto/echo.proto

Or generate in the browser and download the zip:
https://browser-grpc.github.io/grpc-over-datachannels/app/

## Where things live

- Runtime: this directory (see its generated sources).
- Worked example: `examples/` (Echo in every method shape).
- Tests and shared behavior scenarios are indexed below.
- Test and example index: [`TESTS.md`](TESTS.md) — every suite and example here, plus shared matrix coverage.

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
