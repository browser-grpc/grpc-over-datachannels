# Swift — grpc-dc runtime

Start here if you are new to the project. The runtime in
this directory is generated, dependency-free, and speaks
the gRPC wire protocol over WebRTC DataChannels.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/swift/README.md).

## First run

```sh
    docker build -f docker/swift.Dockerfile -t grpc-dc-swift .
    docker run --rm grpc-dc-swift
```

## Use it in your project

SwiftPM: this repository is a Swift package (Package.swift at the root, listed on the Swift Package Index). Add it as a package dependency on https://github.com/browser-grpc/grpc-over-datachannels (use the newest release tag) and depend on the `GrpcDc` library product (module `Grpcdc`). Or compile the sources in `swift/grpcdc/` directly into your target — no dependencies either way. The `grpcdc.kafka.v1` stubs (KafkaMessages/KafkaGrpcDc) are part of the same module.

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-swift="$PWD/bin/protoc-gen-grpc-dc-swift" \
           --grpc-dc-swift_out=out -I proto proto/echo.proto

Or generate in the browser and download the zip:
https://browser-grpc.github.io/grpc-over-datachannels/app/

## Where things live

- Runtime: this directory (see its generated sources).
- Worked example: `examples/` (Echo in every method shape).
- Tests and shared behavior scenarios are indexed below.
- Test and example index: [`TESTS.md`](TESTS.md) — every suite and example here, plus shared matrix coverage.

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
