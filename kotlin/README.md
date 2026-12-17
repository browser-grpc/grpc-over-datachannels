# Kotlin — grpc-dc runtime

Generated, dependency-free gRPC-over-DataChannels runtime
with Echo stubs, examples, and tests in this directory.

Run commands from the repository root. For a guided first run with Docker Compose, open [the Echo project](../examples/beginner/kotlin/README.md).

## First run (Docker, no toolchain install)

    docker build -f docker/kotlin.Dockerfile -t grpc-dc-kotlin .
    docker run --rm grpc-dc-kotlin

## Regenerate stubs for your schema

Install protoc and Node 22+. Try Echo, then replace the input path with your schema.

    mkdir -p out
    protoc --plugin=protoc-gen-grpc-dc-kotlin="$PWD/bin/protoc-gen-grpc-dc-kotlin" \
           --grpc-dc-kotlin_out=out -I proto proto/echo.proto

Test and example index: [`TESTS.md`](TESTS.md).

Full project quickstart: [`../QUICKSTART.md`](../QUICKSTART.md).
